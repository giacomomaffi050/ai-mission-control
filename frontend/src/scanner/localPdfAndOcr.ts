/**
 * Motore 100% Locale (RAM del dispositivo) per:
 * 1. Rilevamento immediato "PDF Digitale" vs "PDF Scansionato" tramite `pdfjs-dist` (< 100ms).
 * 2. Estrazione testo nativa da PDF digitali senza alcuna scansione né OCR.
 * 3. OCR 100% locale via `tesseract.js` (WebAssembly in Web Worker) per foto e PDF-immagine.
 *    Nessun testo del documento lascia mai il dispositivo!
 */
import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { createWorker, type Worker as TesseractWorker } from 'tesseract.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;

export interface LocalPdfExtractionResult {
  isDigital: boolean;
  pageCount: number;
  text: string;
  ocrConfidence?: number;
}

export type LocalProgressCallback = (label: string, progress01?: number) => void;

// Senza questi percorsi tesseract.js scaricherebbe il motore da un sito esterno, che potrebbe leggere la chiave dell'Hub
const OCR_BASE = new URL('tesseract', document.baseURI).href;

let cachedTesseractWorker: Promise<TesseractWorker> | null = null;
let activeProgressCb: LocalProgressCallback | null = null;

async function getItalianOcrWorker(): Promise<TesseractWorker> {
  if (!cachedTesseractWorker) {
    cachedTesseractWorker = createWorker('ita', 1, {
      workerPath: `${OCR_BASE}/worker.min.js`,
      corePath: OCR_BASE,
      langPath: OCR_BASE,
      workerBlobURL: false,
      logger: (m) => {
        if (!activeProgressCb) return;
        if (m.status === 'loading tesseract core' || m.status === 'loading language traineddata') {
          activeProgressCb('Caricamento motore OCR locale (solo prima volta)...', m.progress);
        } else if (m.status === 'recognizing text') {
          activeProgressCb('Lettura OCR locale sul dispositivo...', m.progress);
        }
      },
    }).catch((err) => {
      cachedTesseractWorker = null;
      throw err;
    });
  }
  return cachedTesseractWorker;
}

/**
 * Esegue OCR 100% locale in RAM su una o più immagini (dataUrl JPEG o HTMLCanvasElement).
 */
export async function runLocalOcrOnImages(
  images: (string | HTMLCanvasElement)[],
  onProgress?: LocalProgressCallback
): Promise<{ text: string; confidence: number }> {
  if (images.length === 0) return { text: '', confidence: 0 };

  activeProgressCb = onProgress || null;
  try {
    onProgress?.('Avvio motore OCR locale...', 0.05);
    const worker = await getItalianOcrWorker();

    const texts: string[] = [];
    let confSum = 0;
    // Analizza fino alle prime 2 pagine per velocità (data, emittente e totale sono lì)
    const pagesToRead = images.slice(0, 2);

    for (let i = 0; i < pagesToRead.length; i++) {
      const prefix = pagesToRead.length > 1 ? `Pagina ${i + 1}/${pagesToRead.length}: ` : '';
      activeProgressCb = (lbl, p) => onProgress?.(`${prefix}${lbl}`, p);
      const res = await worker.recognize(pagesToRead[i]);
      if (res?.data?.text) {
        texts.push(res.data.text);
      }
      confSum += res?.data?.confidence || 0;
    }

    return {
      text: texts.join('\n\n').slice(0, 18000),
      confidence: Math.round(confSum / pagesToRead.length),
    };
  } finally {
    activeProgressCb = null;
  }
}

/**
 * Ispeziona un file PDF 100% in locale:
 * - Se contiene già testo selezionabile (>= 45 caratteri alfanumerici), restituisce subito
 *   `isDigital: true` senza fare alcuna scansione né OCR.
 * - Se è un PDF scansionato (solo immagini), renderizza le prime 2 pagine in RAM ed esegue
 *   OCR locale con Tesseract WebAssembly.
 */
export async function inspectAndExtractPdfLocally(
  file: File,
  onProgress?: LocalProgressCallback
): Promise<LocalPdfExtractionResult> {
  onProgress?.('Verifica formato PDF in locale...', 0.1);
  const arrayBuf = await file.arrayBuffer();
  const dataCopy = new Uint8Array(arrayBuf.slice(0));

  const loadingTask = pdfjsLib.getDocument({ data: dataCopy });
  const pdf = await loadingTask.promise;
  const pageCount = pdf.numPages;

  // 1. Prova estrazione testo digitale nativo (prime 3 pagine)
  const maxTextPages = Math.min(pageCount, 3);
  const pageTexts: string[] = [];

  for (let p = 1; p <= maxTextPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const lines: string[] = [];
    let currentLine = '';

    for (const item of content.items) {
      if (!('str' in item)) continue;
      const str = item.str;
      if (str) {
        currentLine += (currentLine && !currentLine.endsWith(' ') ? ' ' : '') + str;
      }
      if (item.hasEOL) {
        if (currentLine.trim()) lines.push(currentLine.trim());
        currentLine = '';
      }
    }
    if (currentLine.trim()) lines.push(currentLine.trim());
    if (lines.length > 0) pageTexts.push(lines.join('\n'));
  }

  const combinedText = pageTexts.join('\n\n').trim();
  const alphaNumCount = (combinedText.match(/[A-Za-zÀ-ÿ0-9]/g) || []).length;

  // Se c'è un vero layer di testo digitale (>= 45 caratteri alfanumerici), finito!
  if (alphaNumCount >= 45) {
    await loadingTask.destroy();
    return {
      isDigital: true,
      pageCount,
      text: combinedText.slice(0, 18000),
    };
  }

  // 2. PDF Scansionato (solo immagine): renderizza in RAM le prime 2 pagine e applica OCR locale
  onProgress?.('PDF scansionato rilevato: preparazione OCR locale...', 0.25);
  const maxOcrPages = Math.min(pageCount, 2);
  const canvases: HTMLCanvasElement[] = [];

  for (let p = 1; p <= maxOcrPages; p++) {
    const page = await pdf.getPage(p);
    const baseVp = page.getViewport({ scale: 1 });
    const targetScale = Math.min(2.2, Math.max(1.2, 1500 / Math.max(baseVp.width, baseVp.height)));
    const vp = page.getViewport({ scale: targetScale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(vp.width));
    canvas.height = Math.max(1, Math.round(vp.height));
    const ctx = canvas.getContext('2d');
    if (ctx) {
      await page.render({ canvasContext: ctx, viewport: vp, canvas }).promise;
      canvases.push(canvas);
    }
  }

  await loadingTask.destroy();

  const ocrRes = await runLocalOcrOnImages(canvases, onProgress);
  return {
    isDigital: false,
    pageCount,
    text: ocrRes.text,
    ocrConfidence: ocrRes.confidence,
  };
}
