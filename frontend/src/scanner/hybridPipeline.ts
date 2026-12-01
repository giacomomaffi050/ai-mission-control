/**
 * Motore Ibrido "Local-First" (Opzione A):
 * 1. Livello 1 (Sempre prima in Locale):
 *    - PDF Digitale -> lettura nativa istantanea (`pdfjs-dist`, < 100ms, mai OCR cloud).
 *    - Foto / PDF Scansionato -> Magic Scan + OCR locale (`tesseract.js`) + classificazione locale.
 *    - Scudo Privacy: documenti sensibili (Salute, Identità, Buste Paga) restano sempre in locale.
 * 2. Livello 2 (Escalation automatica su OCR privato Google Drive SOLO se serve):
 *    - Se il Livello 1 su una foto/scansione ha dubbi (es. scontrino sbiadito senza totale o
 *      documento non riconosciuto), esegue automaticamente una seconda lettura con l'OCR privato
 *      del tuo Google Drive (100% nel tuo account Google, zero API terze parti).
 * 3. Livello 3 (Conferma utente solo per le vere eccezioni):
 *    - Se anche il Livello 2 resta incerto, restituisce `confident: false` così l'app chiede
 *      conferma solo per quel singolo file (anche in modalità Batch da 50 file!).
 */
import { analyzeScanRemote } from '../api/hubClient';
import type { HubCredentials, ScanAnalysisResult, ScanSourceType } from '../types';
import {
  buildPdfBase64FromJpegPages,
  detectDocumentCorners,
  fileToBase64Pdf,
  loadImageToCanvas,
  warpAndEnhanceDocument,
} from './documentScanner';
import {
  analyzeScannedTextLocally,
  EXCEL_EXPENSE_CATEGORIES,
  SCANNER_TARGET_FOLDERS,
} from './localClassifier';
import {
  inspectAndExtractPdfLocally,
  runLocalOcrOnImages,
  type LocalProgressCallback,
} from './localPdfAndOcr';

export interface HybridProcessResult {
  pdfBase64: string;
  pdfSizeKB: number;
  origFileName: string;
  analysis: ScanAnalysisResult;
  escalatedToDriveOcr: boolean;
  availableFolders: string[];
  availableCategories: string[];
}

export function evaluateAnalysisConfidence(a: ScanAnalysisResult): boolean {
  if (a.docKind === 'busta_paga' || a.docKind === 'salute' || a.docKind === 'documento') {
    return true;
  }
  if (a.docKind === 'scontrino') {
    return (
      a.amount > 0 &&
      (a.paymentMethod === 'CONTANTI' ||
        a.paymentMethod === 'ELETTRONICO' ||
        Boolean(a.duplicateFound))
    );
  }
  return false;
}

export function isSensitiveLocalOnlyDocument(a: ScanAnalysisResult): boolean {
  return (
    a.docKind === 'salute' ||
    a.docKind === 'busta_paga' ||
    a.targetFolder === 'Personale/Documenti_Identita'
  );
}

/**
 * Esegue l'escalation automatica su OCR privato Google Drive SOLO quando:
 * - Il documento NON è un PDF digitale (già perfetto in locale)
 * - Il classificatore locale NON è sicuro (`!confident`)
 * - Il documento NON rientra nello Scudo Privacy (Salute, Identità, Busta Paga)
 */
export async function runHybridEscalationIfNeeded(
  creds: HubCredentials,
  localAnalysis: ScanAnalysisResult,
  pdfBase64: string,
  origFileName: string,
  onProgress?: LocalProgressCallback
): Promise<{
  analysis: ScanAnalysisResult;
  escalatedToDriveOcr: boolean;
  availableFolders: string[];
  availableCategories: string[];
}> {
  const localConfident =
    typeof localAnalysis.confident === 'boolean'
      ? localAnalysis.confident
      : evaluateAnalysisConfidence(localAnalysis);

  if (
    localConfident ||
    localAnalysis.sourceType === 'digital_pdf' ||
    isSensitiveLocalOnlyDocument(localAnalysis)
  ) {
    return {
      analysis: { ...localAnalysis, confident: localConfident },
      escalatedToDriveOcr: false,
      availableFolders: SCANNER_TARGET_FOLDERS,
      availableCategories: EXCEL_EXPENSE_CATEGORIES,
    };
  }

  onProgress?.('Verifica approfondita con OCR privato Drive...', 0.88);
  try {
    const cloudRes = await analyzeScanRemote(creds, pdfBase64, origFileName);
    const cloudConfident = evaluateAnalysisConfidence(cloudRes.analysis);
    return {
      analysis: {
        ...cloudRes.analysis,
        sourceType: 'cloud_ocr',
        confident: cloudConfident,
        lowTextQuality: false,
      },
      escalatedToDriveOcr: true,
      availableFolders:
        cloudRes.availableFolders.length > 0 ? cloudRes.availableFolders : SCANNER_TARGET_FOLDERS,
      availableCategories:
        cloudRes.availableCategories.length > 0
          ? cloudRes.availableCategories
          : EXCEL_EXPENSE_CATEGORIES,
    };
  } catch {
    // Se il cloud non è raggiungibile, degrada con grazia al risultato locale
    return {
      analysis: { ...localAnalysis, confident: localConfident },
      escalatedToDriveOcr: false,
      availableFolders: SCANNER_TARGET_FOLDERS,
      availableCategories: EXCEL_EXPENSE_CATEGORIES,
    };
  }
}

/**
 * Elabora un singolo file (PDF o Immagine) attraverso l'intera pipeline ibrida Local-First.
 * Usato sia per la scansione singola in Auto sia per la Coda Batch multi-file (es. 50 foto/PDF).
 */
export async function processSingleFileHybrid(
  creds: HubCredentials,
  file: File,
  onProgress?: LocalProgressCallback
): Promise<HybridProcessResult> {
  const isPdf =
    file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');

  if (isPdf) {
    onProgress?.('Verifica formato PDF in locale...', 0.1);
    const [{ pdfBase64, byteLength }, extracted] = await Promise.all([
      fileToBase64Pdf(file),
      inspectAndExtractPdfLocally(file, (lbl, p01) => {
        onProgress?.(lbl, typeof p01 === 'number' ? 0.12 + p01 * 0.65 : 0.45);
      }),
    ]);

    const sourceType: ScanSourceType = extracted.isDigital ? 'digital_pdf' : 'local_ocr_pdf';
    onProgress?.(
      extracted.isDigital
        ? 'PDF digitale rilevato! Classificazione locale...'
        : 'Classificazione locale del PDF scansionato...',
      0.8
    );

    const localAnalysis = analyzeScannedTextLocally(extracted.text, file.name, sourceType);
    const hybrid = await runHybridEscalationIfNeeded(
      creds,
      localAnalysis,
      pdfBase64,
      file.name,
      onProgress
    );

    return {
      pdfBase64,
      pdfSizeKB: Math.max(1, Math.round(byteLength / 1024)),
      origFileName: file.name,
      analysis: hybrid.analysis,
      escalatedToDriveOcr: hybrid.escalatedToDriveOcr,
      availableFolders: hybrid.availableFolders,
      availableCategories: hybrid.availableCategories,
    };
  }

  // File Immagine: auto-ritaglio + Magic Scan + PDF compatto + OCR locale + eventuale escalation Drive
  onProgress?.('Ritaglio automatico e filtro nitido in locale...', 0.12);
  const canvas = await loadImageToCanvas(file, 0);
  const corners = detectDocumentCorners(canvas);
  const warped = warpAndEnhanceDocument(canvas, corners, 'magic');

  onProgress?.('Creazione PDF compatto sul dispositivo...', 0.3);
  const { pdfBase64, byteLength } = await buildPdfBase64FromJpegPages([warped]);
  const origFileName = `${file.name.replace(/\.[^.]+$/, '')}.pdf`;

  const ocrRes = await runLocalOcrOnImages([warped.dataUrl], (lbl, p01) => {
    onProgress?.(lbl, typeof p01 === 'number' ? 0.32 + p01 * 0.48 : 0.6);
  });

  onProgress?.('Classificazione locale del documento...', 0.82);
  const localAnalysis = analyzeScannedTextLocally(ocrRes.text, origFileName, 'local_ocr_photo');
  const hybrid = await runHybridEscalationIfNeeded(
    creds,
    localAnalysis,
    pdfBase64,
    origFileName,
    onProgress
  );

  return {
    pdfBase64,
    pdfSizeKB: Math.max(1, Math.round(byteLength / 1024)),
    origFileName,
    analysis: hybrid.analysis,
    escalatedToDriveOcr: hybrid.escalatedToDriveOcr,
    availableFolders: hybrid.availableFolders,
    availableCategories: hybrid.availableCategories,
  };
}
