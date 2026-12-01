/**
 * Motore Ibrido "Local-First" (Opzione A) con Scudo Privacy Pre-Escalation:
 * 1. Livello 1 (Sempre prima in Locale):
 *    - PDF Digitale -> lettura nativa istantanea (`pdfjs-dist`, < 100ms, mai OCR cloud).
 *    - Foto / PDF Scansionato -> Magic Scan + OCR locale (`tesseract.js`) + classificazione locale.
 *    - Scudo Privacy Pre-Escalation:
 *      (a) Se l'utente attiva `strictLocalOnly` ("Solo Locale"), ZERO chiamate OCR cloud.
 *      (b) Anche se il documento non è stato classificato con certezza, se il testo grezzo contiene
 *          un Codice Fiscale, un IBAN o frammenti medici/anagrafici/busta paga, blocca comunque
 *          l'escalation cloud.
 * 2. Livello 2 (Escalation automatica su OCR privato Google Drive SOLO se serve e non è sensibile).
 * 3. Livello 3 (Conferma utente solo per le vere eccezioni).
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
  privacyShieldBlocked: boolean;
  availableFolders: string[];
  availableCategories: string[];
}

export interface HybridEscalationOptions {
  strictLocalOnly?: boolean;
  syncFinanceExcel?: boolean;
  rawText?: string;
}

export function evaluateAnalysisConfidence(
  a: ScanAnalysisResult,
  syncFinanceExcel = false
): boolean {
  if (a.docKind === 'busta_paga' || a.docKind === 'salute' || a.docKind === 'documento') {
    return true;
  }
  if (a.docKind === 'scontrino') {
    // Se il collegamento Excel Finanze è spento, lo scanner archivia solo il PDF:
    // uno scontrino riconosciuto è già pronto senza bloccarsi su importo o contanti/carta!
    if (!syncFinanceExcel) return true;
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
 * Rilevatore pre-escalation sul testo grezzo: intercetta Codice Fiscale, IBAN o frammenti
 * sanitari/identità/busta paga anche quando la foto è parzialmente leggibile.
 */
export function containsSensitiveTextPatterns(rawText: string): boolean {
  if (!rawText) return false;
  const compact = rawText.replace(/\s+/g, ' ');
  // Codice Fiscale italiano (16 caratteri)
  if (/\b[A-Z]{6}\d{2}[A-EHLMPR-T]\d{2}[A-Z]\d{3}[A-Z]\b/i.test(compact)) return true;
  // IBAN italiano
  if (/\bIT\s*\d{2}\s*[A-Z]\s*\d{5}\s*\d{5}\s*[A-Z0-9]{12}\b/i.test(compact)) return true;
  // Parole parziali sensibili (salute, identità, busta paga)
  if (
    /\b(?:pazient|sanitar|ospedal|diagnos|terapi|refert|ricett|emocrom|ulss|irpef|inps|cedolin|stipend|anagraf|nascit|identit|passaport|patent|tessera\s*sanit)/i.test(
      compact
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Esegue l'escalation automatica su OCR privato Google Drive SOLO quando:
 * - `strictLocalOnly` è falso
 * - Il documento NON è un PDF digitale
 * - Il classificatore locale NON è sicuro (`!confident`)
 * - Il documento NON rientra nello Scudo Privacy (né per tipo né per pattern sensibili nel testo)
 */
export async function runHybridEscalationIfNeeded(
  creds: HubCredentials,
  localAnalysis: ScanAnalysisResult,
  pdfBase64: string,
  origFileName: string,
  onProgress?: LocalProgressCallback,
  options: HybridEscalationOptions = {}
): Promise<{
  analysis: ScanAnalysisResult;
  escalatedToDriveOcr: boolean;
  privacyShieldBlocked: boolean;
  availableFolders: string[];
  availableCategories: string[];
}> {
  const syncExcel = Boolean(options.syncFinanceExcel);
  const localConfident = evaluateAnalysisConfidence(localAnalysis, syncExcel);

  const sensitiveBlocked =
    Boolean(options.strictLocalOnly) ||
    isSensitiveLocalOnlyDocument(localAnalysis) ||
    containsSensitiveTextPatterns(options.rawText || localAnalysis.ocrPreview || '');

  if (localConfident || localAnalysis.sourceType === 'digital_pdf' || sensitiveBlocked) {
    return {
      analysis: {
        ...localAnalysis,
        confident: localConfident,
        shouldAddToExcel: syncExcel ? localAnalysis.shouldAddToExcel : false,
      },
      escalatedToDriveOcr: false,
      privacyShieldBlocked: !localConfident && sensitiveBlocked,
      availableFolders: SCANNER_TARGET_FOLDERS,
      availableCategories: EXCEL_EXPENSE_CATEGORIES,
    };
  }

  onProgress?.('Verifica approfondita con OCR privato Drive...', 0.88);
  try {
    const cloudRes = await analyzeScanRemote(creds, pdfBase64, origFileName);
    const cloudConfident = evaluateAnalysisConfidence(cloudRes.analysis, syncExcel);
    return {
      analysis: {
        ...cloudRes.analysis,
        sourceType: 'cloud_ocr',
        confident: cloudConfident,
        shouldAddToExcel: syncExcel ? cloudRes.analysis.shouldAddToExcel : false,
        lowTextQuality: false,
      },
      escalatedToDriveOcr: true,
      privacyShieldBlocked: false,
      availableFolders:
        cloudRes.availableFolders.length > 0 ? cloudRes.availableFolders : SCANNER_TARGET_FOLDERS,
      availableCategories:
        cloudRes.availableCategories.length > 0
          ? cloudRes.availableCategories
          : EXCEL_EXPENSE_CATEGORIES,
    };
  } catch {
    return {
      analysis: { ...localAnalysis, confident: localConfident },
      escalatedToDriveOcr: false,
      privacyShieldBlocked: false,
      availableFolders: SCANNER_TARGET_FOLDERS,
      availableCategories: EXCEL_EXPENSE_CATEGORIES,
    };
  }
}

/**
 * Elabora un singolo file (PDF o Immagine) attraverso l'intera pipeline ibrida Local-First.
 */
export async function processSingleFileHybrid(
  creds: HubCredentials,
  file: File,
  onProgress?: LocalProgressCallback,
  options: { strictLocalOnly?: boolean; syncFinanceExcel?: boolean } = {}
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
      onProgress,
      {
        strictLocalOnly: options.strictLocalOnly,
        syncFinanceExcel: options.syncFinanceExcel,
        rawText: extracted.text,
      }
    );

    return {
      pdfBase64,
      pdfSizeKB: Math.max(1, Math.round(byteLength / 1024)),
      origFileName: file.name,
      analysis: hybrid.analysis,
      escalatedToDriveOcr: hybrid.escalatedToDriveOcr,
      privacyShieldBlocked: hybrid.privacyShieldBlocked,
      availableFolders: hybrid.availableFolders,
      availableCategories: hybrid.availableCategories,
    };
  }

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
    onProgress,
    {
      strictLocalOnly: options.strictLocalOnly,
      syncFinanceExcel: options.syncFinanceExcel,
      rawText: ocrRes.text,
    }
  );

  return {
    pdfBase64,
    pdfSizeKB: Math.max(1, Math.round(byteLength / 1024)),
    origFileName,
    analysis: hybrid.analysis,
    escalatedToDriveOcr: hybrid.escalatedToDriveOcr,
    privacyShieldBlocked: hybrid.privacyShieldBlocked,
    availableFolders: hybrid.availableFolders,
    availableCategories: hybrid.availableCategories,
  };
}
