import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  CheckCircle2,
  Cloud,
  Crop,
  Eye,
  FileCheck2,
  FileText,
  FileUp,
  FolderOpen,
  Image,
  ImagePlus,
  Layers,
  Loader2,
  Lock,
  Maximize2,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Wallet,
  X,
  Zap,
} from 'lucide-react';
import {
  analyzeScanRemote,
  checkScanDuplicateRemote,
  commitScanRemote,
  undoLastOperationRemote,
} from '../api/hubClient';
import {
  buildPdfBase64FromJpegPages,
  defaultFullQuad,
  detectDocumentCorners,
  fileToBase64Pdf,
  loadImageToCanvas,
  warpAndEnhanceDocument,
  type QuadCorners,
  type ScanFilterMode,
} from '../scanner/documentScanner';
import {
  processSingleFileHybrid,
  runHybridEscalationIfNeeded,
} from '../scanner/hybridPipeline';
import {
  analyzeScannedTextLocally,
  EXCEL_EXPENSE_CATEGORIES,
  SCANNER_TARGET_FOLDERS,
} from '../scanner/localClassifier';
import {
  inspectAndExtractPdfLocally,
  runLocalOcrOnImages,
} from '../scanner/localPdfAndOcr';
import type { HubCredentials, HubState, ScanAnalysisResult, ScanSourceType } from '../types';

interface ScannedPageDraft {
  id: string;
  file: File;
  rotation: number;
  sourceCanvas: HTMLCanvasElement;
  sourcePreviewUrl: string;
  corners: QuadCorners;
  filter: ScanFilterMode;
}

interface BatchExceptionItem {
  id: string;
  origFileName: string;
  pdfBase64: string;
  pdfSizeKB: number;
  analysis: ScanAnalysisResult;
  availableFolders: string[];
  availableCategories: string[];
}

interface BatchProgressState {
  running: boolean;
  total: number;
  processed: number;
  currentFileName: string;
  currentStepLabel: string;
  archivedLocal: number;
  archivedEscalated: number;
  errors: string[];
  lastState: HubState | null;
}

interface ScannerModalProps {
  creds: HubCredentials;
  onClose: () => void;
  onCompleted: (newState: HubState, toastMessage: string) => void;
}

type ScannerMode = 'auto' | 'manual';
type ModalStage = 'pick' | 'crop' | 'analyzing' | 'confirm' | 'done' | 'batch';

const MODE_STORAGE_KEY = 'ai_mission_control_scanner_mode_v1';

function loadSavedMode(): ScannerMode {
  try {
    const raw = localStorage.getItem(MODE_STORAGE_KEY);
    return raw === 'manual' ? 'manual' : 'auto';
  } catch {
    return 'auto';
  }
}

function sourceTypeBadge(sourceType?: ScanSourceType): { label: string; tone: string } {
  switch (sourceType) {
    case 'digital_pdf':
      return {
        label: 'PDF Digitale (lettura istantanea locale)',
        tone: 'bg-sky-500/20 text-sky-200 border-sky-400/35',
      };
    case 'local_ocr_pdf':
      return {
        label: 'PDF Scansionato · OCR 100% Locale',
        tone: 'bg-emerald-500/20 text-emerald-200 border-emerald-400/35',
      };
    case 'cloud_ocr':
      return {
        label: 'OCR Privato Drive (Escalation)',
        tone: 'bg-indigo-500/20 text-indigo-200 border-indigo-400/35',
      };
    default:
      return {
        label: 'OCR 100% Locale sul dispositivo',
        tone: 'bg-emerald-500/20 text-emerald-200 border-emerald-400/35',
      };
  }
}

export default function ScannerModal({ creds, onClose, onCompleted }: ScannerModalProps) {
  const [mode, setMode] = useState<ScannerMode>(() => loadSavedMode());
  const [stage, setStage] = useState<ModalStage>('pick');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Stato di avanzamento analisi singola
  const [progressLabel, setProgressLabel] = useState<string>('Elaborazione sul dispositivo...');
  const [progressPct, setProgressPct] = useState<number>(0);

  // Multi-page image scanner state (Manuale o singolo documento)
  const [pages, setPages] = useState<ScannedPageDraft[]>([]);
  const [activeIdx, setActiveIdx] = useState<number>(0);
  const [viewMode, setViewMode] = useState<'corners' | 'preview'>('corners');
  const [draggingCorner, setDraggingCorner] = useState<number | null>(null);

  // Generated or uploaded PDF state
  const [pdfBase64, setPdfBase64] = useState<string>('');
  const [pdfSizeKB, setPdfSizeKB] = useState<number>(0);
  const [origFileName, setOrigFileName] = useState<string>('Scansione.pdf');

  // Analysis & editable confirmation fields
  const [analysis, setAnalysis] = useState<ScanAnalysisResult | null>(null);
  const [smartFallbackReason, setSmartFallbackReason] = useState<string | null>(null);
  const [foldersList, setFoldersList] = useState<string[]>(SCANNER_TARGET_FOLDERS);
  const [categoriesList, setCategoriesList] = useState<string[]>(EXCEL_EXPENSE_CATEGORIES);

  const [editFileName, setEditFileName] = useState('');
  const [editFolder, setEditFolder] = useState('');
  const [editDate, setEditDate] = useState('');
  const [editMerchant, setEditMerchant] = useState('');
  const [editAmount, setEditAmount] = useState('');
  const [editIsIncome, setEditIsIncome] = useState(false);
  const [editAddToExcel, setEditAddToExcel] = useState(false);
  const [editCategory, setEditCategory] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [retryingCloudOcr, setRetryingCloudOcr] = useState(false);

  // Auto-commit done state
  const [autoDoneInfo, setAutoDoneInfo] = useState<{
    message: string;
    fileName: string;
    targetFolder: string;
    sourceType?: ScanSourceType;
    state: HubState;
  } | null>(null);
  const [undoingAuto, setUndoingAuto] = useState(false);

  // Batch Queue ("Sole Eccezioni" per N foto/PDF in modalità Auto)
  const [batchState, setBatchState] = useState<BatchProgressState | null>(null);
  const [batchExceptions, setBatchExceptions] = useState<BatchExceptionItem[]>([]);
  const [activeBatchExceptionId, setActiveBatchExceptionId] = useState<string | null>(null);

  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const addPageInputRef = useRef<HTMLInputElement | null>(null);
  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const cropBoxRef = useRef<HTMLDivElement | null>(null);

  const activePage = pages[activeIdx] || null;

  const updateMode = (next: ScannerMode) => {
    setMode(next);
    try {
      localStorage.setItem(MODE_STORAGE_KEY, next);
    } catch {
      // Ignore
    }
  };

  const resetForNextScan = () => {
    setPages([]);
    setActiveIdx(0);
    setViewMode('corners');
    setPdfBase64('');
    setPdfSizeKB(0);
    setOrigFileName('Scansione.pdf');
    setAnalysis(null);
    setSmartFallbackReason(null);
    setAutoDoneInfo(null);
    setBatchState(null);
    setBatchExceptions([]);
    setActiveBatchExceptionId(null);
    setErrorMsg(null);
    setSubmitting(false);
    setStage('pick');
  };

  const liveWarpedPreviewUrl = useMemo(() => {
    if (!activePage || viewMode !== 'preview') return '';
    try {
      return warpAndEnhanceDocument(activePage.sourceCanvas, activePage.corners, activePage.filter).dataUrl;
    } catch {
      return activePage.sourcePreviewUrl;
    }
  }, [activePage, viewMode]);

  const populateConfirmForm = (
    a: ScanAnalysisResult,
    availFolders?: string[],
    availCats?: string[]
  ) => {
    setAnalysis(a);
    if (availFolders && availFolders.length > 0) setFoldersList(availFolders);
    if (availCats && availCats.length > 0) setCategoriesList(availCats);

    setEditFileName(a.proposedFileName);
    setEditFolder(a.targetFolder);
    setEditDate(a.docDate);
    setEditMerchant(a.merchant);
    setEditAmount(a.amount > 0 ? a.amount.toFixed(2) : '');
    setEditIsIncome(a.isIncome);
    setEditAddToExcel(a.shouldAddToExcel);
    setEditCategory(a.excelCategory || (availCats?.[0] ?? EXCEL_EXPENSE_CATEGORIES[0]));
  };

  /**
   * Applica il risultato della pipeline ibrida (Locale -> eventuale Escalation Drive OCR):
   * - In `auto` + `confident`: archivia SUBITO in 1 invio.
   * - Altrimenti: verifica anti-duplicato leggera (se non già fatta dal cloud) e apre la conferma.
   */
  const finalizeHybridAnalysis = async (
    hybridAnalysis: ScanAnalysisResult,
    b64: string,
    sourceFileName: string,
    availFolders?: string[],
    availCats?: string[]
  ) => {
    if (mode === 'auto' && hybridAnalysis.confident) {
      setProgressLabel('Archiviazione rapida su Google Drive...');
      setProgressPct(94);

      const res = await commitScanRemote(creds, {
        pdfBase64: b64,
        originalFileName: sourceFileName,
        fileName: hybridAnalysis.proposedFileName,
        targetFolder: hybridAnalysis.targetFolder,
        docDate: hybridAnalysis.docDate,
        merchant: hybridAnalysis.merchant,
        amount: Math.abs(hybridAnalysis.amount || 0),
        isIncome: hybridAnalysis.isIncome,
        addToExcel: hybridAnalysis.shouldAddToExcel && Math.abs(hybridAnalysis.amount || 0) > 0,
        excelCategory: hybridAnalysis.excelCategory,
        sourceType: hybridAnalysis.sourceType,
        autoCheckDuplicate: true,
      });

      setAutoDoneInfo({
        message: res.message,
        fileName: res.fileName,
        targetFolder: hybridAnalysis.targetFolder,
        sourceType: hybridAnalysis.sourceType,
        state: res.state,
      });
      setStage('done');
      return;
    }

    // Se non è già passato dall'OCR Drive (che include già il controllo duplicati), fa check leggero
    let enriched = { ...hybridAnalysis };
    if (enriched.amount > 0 && enriched.sourceType !== 'cloud_ocr') {
      setProgressLabel('Controllo anti-duplicati Excel (solo data e importo)...');
      setProgressPct(93);
      const dup = await checkScanDuplicateRemote(
        creds,
        enriched.docDate,
        enriched.amount,
        enriched.isIncome
      );
      if (dup) {
        enriched = {
          ...enriched,
          duplicateFound: dup,
          shouldAddToExcel: false,
          advice: `✅ Già presente nell'Excel Finanze (${dup.d} · ${dup.m} · ${dup.a < 0 ? '-' : '+'}€ ${Math.abs(dup.a).toFixed(2)}): verrà salvato solo il PDF.`,
        };
      }
    }

    if (mode === 'auto' && !hybridAnalysis.confident) {
      setSmartFallbackReason(
        hybridAnalysis.docKind === 'scontrino'
          ? 'Anche dopo la doppia verifica, conferma totale o metodo di pagamento (Contanti / Carta).'
          : 'Documento non riconosciuto con certezza: scegli la cartella prima di archiviare.'
      );
    } else {
      setSmartFallbackReason(null);
    }

    populateConfirmForm(enriched, availFolders, availCats);
    setStage('confirm');
  };

  /**
   * CODA BATCH IBRIDA ("Sole Eccezioni"):
   * Elabora N file (foto e/o PDF) in sequenza. Archivia subito tutti quelli sicuri
   * (in locale o tramite escalation OCR Drive) e raccoglie SOLO i pochi dubbi da confermare.
   */
  const runBatchQueue = async (files: File[]) => {
    setErrorMsg(null);
    setPages([]);
    setActiveBatchExceptionId(null);
    setBatchExceptions([]);
    setStage('batch');

    let archivedLocal = 0;
    let archivedEscalated = 0;
    const collectedExceptions: BatchExceptionItem[] = [];
    const errors: string[] = [];
    let latestState: HubState | null = null;

    setBatchState({
      running: true,
      total: files.length,
      processed: 0,
      currentFileName: files[0]?.name || '',
      currentStepLabel: 'Avvio coda ibrida sul dispositivo...',
      archivedLocal: 0,
      archivedEscalated: 0,
      errors: [],
      lastState: null,
    });

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      setBatchState((prev) =>
        prev
          ? {
              ...prev,
              currentFileName: f.name,
              currentStepLabel: 'Analisi locale sul dispositivo...',
            }
          : prev
      );

      try {
        const res = await processSingleFileHybrid(creds, f, (lbl) => {
          setBatchState((prev) => (prev ? { ...prev, currentStepLabel: lbl } : prev));
        });

        if (res.analysis.confident) {
          setBatchState((prev) =>
            prev ? { ...prev, currentStepLabel: 'Archiviazione su Google Drive...' } : prev
          );
          const committed = await commitScanRemote(creds, {
            pdfBase64: res.pdfBase64,
            originalFileName: res.origFileName,
            fileName: res.analysis.proposedFileName,
            targetFolder: res.analysis.targetFolder,
            docDate: res.analysis.docDate,
            merchant: res.analysis.merchant,
            amount: Math.abs(res.analysis.amount || 0),
            isIncome: res.analysis.isIncome,
            addToExcel:
              res.analysis.shouldAddToExcel && Math.abs(res.analysis.amount || 0) > 0,
            excelCategory: res.analysis.excelCategory,
            sourceType: res.analysis.sourceType,
            autoCheckDuplicate: true,
          });
          latestState = committed.state;
          if (res.escalatedToDriveOcr) {
            archivedEscalated++;
          } else {
            archivedLocal++;
          }
        } else {
          collectedExceptions.push({
            id: `exc_${i}_${Date.now()}`,
            origFileName: res.origFileName,
            pdfBase64: res.pdfBase64,
            pdfSizeKB: res.pdfSizeKB,
            analysis: res.analysis,
            availableFolders: res.availableFolders,
            availableCategories: res.availableCategories,
          });
          setBatchExceptions([...collectedExceptions]);
        }
      } catch (err) {
        errors.push(`${f.name}: ${err instanceof Error ? err.message : 'errore elaborazione'}`);
      }

      setBatchState({
        running: i + 1 < files.length,
        total: files.length,
        processed: i + 1,
        currentFileName: f.name,
        currentStepLabel: i + 1 < files.length ? 'Passo al file successivo...' : 'Elaborazione completata',
        archivedLocal,
        archivedEscalated,
        errors: [...errors],
        lastState: latestState,
      });
    }
  };

  const openBatchExceptionForConfirm = (item: BatchExceptionItem) => {
    setActiveBatchExceptionId(item.id);
    setPdfBase64(item.pdfBase64);
    setPdfSizeKB(item.pdfSizeKB);
    setOrigFileName(item.origFileName);
    setPages([]);
    setErrorMsg(null);
    setSmartFallbackReason(
      `Eccezione Batch (${item.origFileName}): conferma i dati e passa subito alla prossima.`
    );
    populateConfirmForm(item.analysis, item.availableFolders, item.availableCategories);
    setStage('confirm');
  };

  /**
   * Elabora le pagine immagine (1 documento singolo o multipagina manuale)
   * con pipeline Ibrida: Locale -> eventuale Escalation OCR privato Drive.
   */
  const processImageDraftsHybrid = async (drafts: ScannedPageDraft[], sourceName: string) => {
    setErrorMsg(null);
    setSmartFallbackReason(null);
    setProgressLabel('Raddrizzamento prospettico e filtro nitido in locale...');
    setProgressPct(15);
    setStage('analyzing');

    try {
      await new Promise((r) => setTimeout(r, 35));
      const processed = drafts.map((pg) =>
        warpAndEnhanceDocument(pg.sourceCanvas, pg.corners, pg.filter)
      );

      setProgressLabel('Creazione PDF compatto nella RAM del dispositivo...');
      setProgressPct(32);
      const { pdfBase64: b64, byteLength } = await buildPdfBase64FromJpegPages(processed);
      setPdfBase64(b64);
      setPdfSizeKB(Math.max(1, Math.round(byteLength / 1024)));

      const ocrRes = await runLocalOcrOnImages(
        processed.map((p) => p.dataUrl),
        (label, p01) => {
          setProgressLabel(label);
          if (typeof p01 === 'number') {
            setProgressPct(Math.round(32 + p01 * 48));
          }
        }
      );

      setProgressLabel('Classificazione locale del documento...');
      setProgressPct(82);
      const localAnalysis = analyzeScannedTextLocally(ocrRes.text, sourceName, 'local_ocr_photo');

      // Livello 2: Escalation automatica su OCR privato Drive SOLO se il locale non è sicuro
      const hybrid = await runHybridEscalationIfNeeded(
        creds,
        localAnalysis,
        b64,
        sourceName,
        (lbl, p01) => {
          setProgressLabel(lbl);
          if (typeof p01 === 'number') setProgressPct(Math.round(p01 * 100));
        }
      );

      await finalizeHybridAnalysis(
        hybrid.analysis,
        b64,
        sourceName,
        hybrid.availableFolders,
        hybrid.availableCategories
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Errore durante la scansione.');
      setStage(drafts.length > 0 ? 'crop' : 'pick');
    }
  };

  const appendImageFiles = async (fileList: FileList | File[]) => {
    const arr = Array.from(fileList).filter(
      (f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name)
    );
    if (arr.length === 0) return;
    setErrorMsg(null);

    // In modalità Auto da 'pick', se selezioni 2+ foto -> Coda Batch ("Sole Eccezioni")!
    if (mode === 'auto' && stage === 'pick' && arr.length > 1) {
      await runBatchQueue(arr);
      return;
    }

    try {
      const built: ScannedPageDraft[] = [];
      for (const file of arr) {
        const canvas = await loadImageToCanvas(file, 0);
        const corners = detectDocumentCorners(canvas);
        built.push({
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          file,
          rotation: 0,
          sourceCanvas: canvas,
          sourcePreviewUrl: canvas.toDataURL('image/jpeg', 0.8),
          corners,
          filter: 'magic',
        });
      }

      const stem = arr[0].name.replace(/\.[^.]+$/, '');
      const nextOrigName = pages.length === 0 ? `${stem}.pdf` : origFileName;
      if (pages.length === 0) {
        setOrigFileName(nextOrigName);
      }

      const combined = [...pages, ...built];
      setPages(combined);
      setActiveIdx(combined.length - built.length);
      setViewMode('corners');

      if (mode === 'auto' && stage === 'pick') {
        await processImageDraftsHybrid(combined, nextOrigName);
      } else {
        setStage('crop');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Impossibile caricare la foto selezionata.');
    }
  };

  const handleDirectPdfsSelected = async (fileList: FileList | File[]) => {
    const pdfs = Array.from(fileList).filter(
      (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
    );
    if (pdfs.length === 0) return;

    // Più PDF insieme in Auto -> Coda Batch!
    if (mode === 'auto' && pdfs.length > 1) {
      await runBatchQueue(pdfs);
      return;
    }

    const file = pdfs[0];
    setErrorMsg(null);
    setSmartFallbackReason(null);
    setPages([]);
    setOrigFileName(file.name);
    setProgressLabel('Verifica formato PDF in locale...');
    setProgressPct(10);
    setStage('analyzing');

    try {
      const [{ pdfBase64: b64, byteLength }, extracted] = await Promise.all([
        fileToBase64Pdf(file),
        inspectAndExtractPdfLocally(file, (label, p01) => {
          setProgressLabel(label);
          if (typeof p01 === 'number') {
            setProgressPct(Math.round(15 + p01 * 65));
          }
        }),
      ]);

      setPdfBase64(b64);
      setPdfSizeKB(Math.max(1, Math.round(byteLength / 1024)));

      const sourceType: ScanSourceType = extracted.isDigital ? 'digital_pdf' : 'local_ocr_pdf';
      setProgressLabel(
        extracted.isDigital
          ? 'PDF digitale rilevato! Classificazione istantanea in locale...'
          : 'Classificazione locale del PDF scansionato...'
      );
      setProgressPct(82);

      const localAnalysis = analyzeScannedTextLocally(extracted.text, file.name, sourceType);

      // Se è un PDF digitale resta 100% locale; se è un PDF scansionato incerto, scala su OCR Drive
      const hybrid = await runHybridEscalationIfNeeded(
        creds,
        localAnalysis,
        b64,
        file.name,
        (lbl, p01) => {
          setProgressLabel(lbl);
          if (typeof p01 === 'number') setProgressPct(Math.round(p01 * 100));
        }
      );

      await finalizeHybridAnalysis(
        hybrid.analysis,
        b64,
        file.name,
        hybrid.availableFolders,
        hybrid.availableCategories
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Errore analisi locale del PDF.');
      setStage('pick');
    }
  };

  const handleOptionalCloudOcrRetry = async () => {
    if (!pdfBase64 || retryingCloudOcr) return;
    setRetryingCloudOcr(true);
    setErrorMsg(null);
    try {
      const res = await analyzeScanRemote(creds, pdfBase64, origFileName);
      populateConfirmForm(
        { ...res.analysis, sourceType: 'cloud_ocr', lowTextQuality: false },
        res.availableFolders,
        res.availableCategories
      );
      setSmartFallbackReason(null);
    } catch (err) {
      setErrorMsg(
        `OCR privato Drive non riuscito: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setRetryingCloudOcr(false);
    }
  };

  const rotateActivePage = async () => {
    if (!activePage) return;
    const nextRot = (activePage.rotation + 90) % 360;
    const canvas = await loadImageToCanvas(activePage.file, nextRot);
    const corners = detectDocumentCorners(canvas);
    setPages((prev) =>
      prev.map((p, i) =>
        i === activeIdx
          ? {
              ...p,
              rotation: nextRot,
              sourceCanvas: canvas,
              sourcePreviewUrl: canvas.toDataURL('image/jpeg', 0.8),
              corners,
            }
          : p
      )
    );
  };

  const updateActiveFilter = (filter: ScanFilterMode) => {
    setPages((prev) => prev.map((p, i) => (i === activeIdx ? { ...p, filter } : p)));
  };

  const resetActiveCornersFull = () => {
    setPages((prev) =>
      prev.map((p, i) => (i === activeIdx ? { ...p, corners: defaultFullQuad(0.015) } : p))
    );
  };

  const removeActivePage = () => {
    if (pages.length <= 1) {
      setPages([]);
      setStage('pick');
      return;
    }
    setPages((prev) => prev.filter((_, i) => i !== activeIdx));
    setActiveIdx((prev) => Math.max(0, prev - 1));
  };

  const handlePointerMoveCorner = useCallback(
    (clientX: number, clientY: number) => {
      if (draggingCorner === null || !cropBoxRef.current) return;
      const rect = cropBoxRef.current.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const nx = Math.max(0.005, Math.min(0.995, (clientX - rect.left) / rect.width));
      const ny = Math.max(0.005, Math.min(0.995, (clientY - rect.top) / rect.height));

      setPages((prev) =>
        prev.map((p, idx) => {
          if (idx !== activeIdx) return p;
          const nextCorners: QuadCorners = [
            { ...p.corners[0] },
            { ...p.corners[1] },
            { ...p.corners[2] },
            { ...p.corners[3] },
          ];
          nextCorners[draggingCorner] = { x: nx, y: ny };
          return { ...p, corners: nextCorners };
        })
      );
    },
    [activeIdx, draggingCorner]
  );

  useEffect(() => {
    if (draggingCorner === null) return;
    const onUp = () => setDraggingCorner(null);
    window.addEventListener('pointerup', onUp);
    return () => window.removeEventListener('pointerup', onUp);
  }, [draggingCorner]);

  const handleCommit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pdfBase64 || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);

    const parsedAmt = parseFloat(String(editAmount).replace(',', '.')) || 0;
    try {
      const res = await commitScanRemote(creds, {
        pdfBase64,
        originalFileName: origFileName,
        fileName: editFileName.trim(),
        targetFolder: editFolder,
        docDate: editDate,
        merchant: editMerchant.trim(),
        amount: Math.abs(parsedAmt),
        isIncome: editIsIncome,
        addToExcel: editAddToExcel && Math.abs(parsedAmt) > 0,
        excelCategory: editCategory,
        sourceType: analysis?.sourceType,
      });

      // Se stavamo risolvendo un'eccezione della Coda Batch, passa subito alla prossima!
      if (activeBatchExceptionId) {
        const remaining = batchExceptions.filter((x) => x.id !== activeBatchExceptionId);
        setBatchExceptions(remaining);
        setBatchState((prev) =>
          prev
            ? {
                ...prev,
                archivedLocal: prev.archivedLocal + 1,
                lastState: res.state,
              }
            : prev
        );
        setSubmitting(false);

        if (remaining.length > 0) {
          openBatchExceptionForConfirm(remaining[0]);
        } else {
          setActiveBatchExceptionId(null);
          setStage('batch');
        }
        return;
      }

      onCompleted(res.state, res.message);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Errore salvataggio su Drive.');
      setSubmitting(false);
    }
  };

  const handleUndoAutoCommit = async () => {
    if (!autoDoneInfo || undoingAuto) return;
    setUndoingAuto(true);
    setErrorMsg(null);
    try {
      const res = await undoLastOperationRemote(creds, 'scanner_docs_cloud');
      onCompleted(res.state, res.message || 'Scansione annullata e rimossa da Drive.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Impossibile annullare l’archiviazione.');
      setUndoingAuto(false);
    }
  };

  const handleCloseModal = () => {
    if (autoDoneInfo) {
      onCompleted(autoDoneInfo.state, autoDoneInfo.message);
      return;
    }
    if (batchState?.lastState) {
      const totalOk = batchState.archivedLocal + batchState.archivedEscalated;
      onCompleted(
        batchState.lastState,
        `Coda completata: ${totalOk} file archiviati su Google Drive.`
      );
      return;
    }
    onClose();
  };

  const srcBadge = sourceTypeBadge(analysis?.sourceType || autoDoneInfo?.sourceType);

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-2 sm:p-4">
      <div className="w-full max-w-2xl rounded-3xl border border-white/12 bg-slate-900 shadow-2xl flex flex-col max-h-[94dvh] overflow-hidden">
        {/* Header Modale + Selettore Rapida (Auto) / Manuale */}
        <div className="px-5 py-4 border-b border-white/[0.08] flex flex-col gap-3 shrink-0">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="h-9 w-9 rounded-xl bg-gradient-to-br from-emerald-500 to-indigo-500 flex items-center justify-center shrink-0">
                <Camera className="h-4 w-4 text-white" />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm sm:text-base font-semibold text-white truncate">
                  Scanner Documenti, Scontrini &amp; PDF
                </h3>
                <p className="text-[11px] text-slate-400 flex items-center gap-1.5 truncate">
                  <Lock className="h-3 w-3 text-emerald-400 shrink-0" />
                  <span>Ibrido Local-First · Escalation OCR Drive solo se serve</span>
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={handleCloseModal}
              className="rounded-xl p-2 text-slate-400 hover:bg-white/10 hover:text-white transition cursor-pointer shrink-0"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {(stage === 'pick' || stage === 'crop') && (
            <div className="grid grid-cols-2 gap-1.5 rounded-2xl border border-white/10 bg-slate-950/90 p-1">
              <button
                type="button"
                onClick={() => updateMode('auto')}
                className={`rounded-xl px-3 py-2 text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer ${
                  mode === 'auto'
                    ? 'bg-gradient-to-r from-emerald-500 to-teal-500 text-slate-950 shadow'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <Zap className="h-3.5 w-3.5" />
                Rapida (Auto + Batch)
              </button>
              <button
                type="button"
                onClick={() => updateMode('manual')}
                className={`rounded-xl px-3 py-2 text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer ${
                  mode === 'manual'
                    ? 'bg-indigo-500 text-white shadow'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                Manuale
              </button>
            </div>
          )}
        </div>

        {/* Corpo Scorrevole */}
        <div className="p-5 overflow-y-auto space-y-4 flex-1">
          {errorMsg && (
            <div className="rounded-2xl border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs text-rose-200 flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* STEP 1: SCELTA FOTO DIRETTA, GALLERIA O PDF */}
          {stage === 'pick' && (
            <div
              className="space-y-3 py-1"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const files = Array.from(e.dataTransfer.files || []);
                if (files.length === 0) return;
                if (mode === 'auto' && files.length > 1) {
                  void runBatchQueue(files);
                  return;
                }
                const pdfs = files.filter(
                  (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
                );
                if (pdfs.length > 0) {
                  void handleDirectPdfsSelected(pdfs);
                } else {
                  void appendImageFiles(files);
                }
              }}
            >
              <div
                className={`rounded-2xl border px-3.5 py-2.5 text-xs leading-relaxed ${
                  mode === 'auto'
                    ? 'border-emerald-500/25 bg-emerald-500/[0.07] text-emerald-100'
                    : 'border-indigo-500/25 bg-indigo-500/[0.07] text-indigo-100'
                }`}
              >
                {mode === 'auto' ? (
                  <>
                    <strong>Ibrido Local-First (1 o 50 file):</strong> legge prima sul dispositivo; se uno scontrino è sbiadito scala in automatico sull&apos;OCR privato Drive. Archivia subito i file sicuri e ti chiede conferma <strong>solo per eventuali dubbi</strong>.
                  </>
                ) : (
                  <>
                    <strong>Controllo totale:</strong> regola i 4 angoli, ruota, scegli il filtro, unisci più pagine in un unico PDF e verifica ogni campo prima del salvataggio.
                  </>
                )}
              </div>

              <input
                ref={cameraInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) void appendImageFiles(e.target.files);
                  e.target.value = '';
                }}
              />
              <input
                ref={galleryInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) void appendImageFiles(e.target.files);
                  e.target.value = '';
                }}
              />
              <input
                ref={pdfInputRef}
                type="file"
                accept="application/pdf,.pdf"
                multiple
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) void handleDirectPdfsSelected(e.target.files);
                  e.target.value = '';
                }}
              />

              <button
                type="button"
                onClick={() => cameraInputRef.current?.click()}
                className="w-full rounded-2xl border border-emerald-500/35 bg-gradient-to-br from-emerald-500/20 to-indigo-500/15 hover:from-emerald-500/30 hover:to-indigo-500/25 p-5 text-left transition cursor-pointer group"
              >
                <div className="flex items-center gap-4">
                  <div className="h-12 w-12 rounded-2xl bg-emerald-500/25 border border-emerald-400/35 flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                    <Camera className="h-6 w-6 text-emerald-300" />
                  </div>
                  <div>
                    <div className="text-sm sm:text-base font-semibold text-white">
                      Scatta Foto Subito
                    </div>
                    <div className="text-xs text-slate-300 mt-0.5 leading-relaxed">
                      Apre subito la fotocamera per <strong>scontrini</strong> e <strong>documenti cartacei</strong>.
                    </div>
                  </div>
                </div>
              </button>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => galleryInputRef.current?.click()}
                  className="rounded-2xl border border-white/10 bg-white/[0.04] hover:bg-white/[0.08] p-4 text-left transition cursor-pointer group"
                >
                  <div className="flex items-center gap-3">
                    <div className="h-10 w-10 rounded-xl bg-teal-500/15 border border-teal-400/25 flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                      <Image className="h-5 w-5 text-teal-300" />
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-white">
                        {mode === 'auto' ? 'Galleria (1 o Batch)' : 'Galleria / Multipagina'}
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        {mode === 'auto'
                          ? 'Seleziona anche 20–50 foto insieme'
                          : 'Unisci più foto in un unico PDF'}
                      </div>
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => pdfInputRef.current?.click()}
                  className="rounded-2xl border border-white/10 bg-white/[0.04] hover:bg-white/[0.08] p-4 text-left transition cursor-pointer group"
                >
                  <div className="flex items-center gap-3">
                    <div className="h-10 w-10 rounded-xl bg-indigo-500/15 border border-indigo-400/25 flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                      <FileUp className="h-5 w-5 text-indigo-300" />
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-white">Carica PDF</div>
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        Rileva subito i PDF digitali (anche multipli)
                      </div>
                    </div>
                  </div>
                </button>
              </div>
            </div>
          )}

          {/* STEP 2: RITAGLIO PROSPETTICO 4 ANGOLI (MODALITÀ MANUALE) */}
          {stage === 'crop' && activePage && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="inline-flex rounded-xl border border-white/10 bg-slate-950 p-1">
                  <button
                    type="button"
                    onClick={() => setViewMode('corners')}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer ${
                      viewMode === 'corners' ? 'bg-indigo-500 text-white' : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    <Crop className="h-3.5 w-3.5" /> 1. Regola Bordi
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode('preview')}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer ${
                      viewMode === 'preview' ? 'bg-emerald-500 text-slate-950 font-semibold' : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    <Eye className="h-3.5 w-3.5" /> 2. Anteprima Scanner
                  </button>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={rotateActivePage}
                    title="Ruota di 90°"
                    className="rounded-xl border border-white/10 bg-white/[0.05] hover:bg-white/10 px-2.5 py-1.5 text-xs text-slate-200 inline-flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCw className="h-3.5 w-3.5" /> Ruota
                  </button>
                  <button
                    type="button"
                    onClick={resetActiveCornersFull}
                    title="Seleziona pagina intera"
                    className="rounded-xl border border-white/10 bg-white/[0.05] hover:bg-white/10 px-2.5 py-1.5 text-xs text-slate-200 inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Maximize2 className="h-3.5 w-3.5" /> Tutto
                  </button>
                  <button
                    type="button"
                    onClick={removeActivePage}
                    title="Rimuovi questa pagina"
                    className="rounded-xl border border-rose-500/25 bg-rose-500/10 hover:bg-rose-500/20 p-1.5 text-rose-300 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="rounded-2xl bg-slate-950 border border-white/10 p-3 flex justify-center items-center min-h-[280px]">
                {viewMode === 'corners' ? (
                  <div
                    ref={cropBoxRef}
                    onPointerMove={(e) => {
                      if (draggingCorner !== null) {
                        e.preventDefault();
                        handlePointerMoveCorner(e.clientX, e.clientY);
                      }
                    }}
                    className="relative inline-block select-none touch-none max-h-[52dvh]"
                  >
                    <img
                      src={activePage.sourcePreviewUrl}
                      alt="Documento originale"
                      draggable={false}
                      className="max-h-[52dvh] w-auto rounded-lg block pointer-events-none"
                    />

                    <svg
                      viewBox="0 0 100 100"
                      preserveAspectRatio="none"
                      className="absolute inset-0 w-full h-full pointer-events-none"
                    >
                      <polygon
                        points={activePage.corners.map((c) => `${c.x * 100},${c.y * 100}`).join(' ')}
                        fill="rgba(16, 185, 129, 0.16)"
                        stroke="#34d399"
                        strokeWidth="0.9"
                      />
                    </svg>

                    {activePage.corners.map((pt, cIdx) => (
                      <div
                        key={cIdx}
                        onPointerDown={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                          setDraggingCorner(cIdx);
                        }}
                        style={{
                          left: `${pt.x * 100}%`,
                          top: `${pt.y * 100}%`,
                        }}
                        className="absolute -translate-x-1/2 -translate-y-1/2 h-8 w-8 rounded-full flex items-center justify-center cursor-grab active:cursor-grabbing"
                      >
                        <span className="h-5 w-5 rounded-full bg-emerald-400 border-[3px] border-slate-950 shadow-lg" />
                      </div>
                    ))}
                  </div>
                ) : (
                  <img
                    src={liveWarpedPreviewUrl}
                    alt="Anteprima scannerizzata"
                    className="max-h-[52dvh] w-auto rounded-lg shadow-xl border border-white/15"
                  />
                )}
              </div>

              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5">
                  {(
                    [
                      ['magic', '✨ Nitido (Magic)'],
                      ['bw', '🖤 B/N Scontrino'],
                      ['color', '🎨 Foto Colore'],
                    ] as [ScanFilterMode, string][]
                  ).map(([fMode, label]) => (
                    <button
                      key={fMode}
                      type="button"
                      onClick={() => {
                        updateActiveFilter(fMode);
                        setViewMode('preview');
                      }}
                      className={`rounded-xl px-3 py-1.5 text-xs font-medium border transition cursor-pointer ${
                        activePage.filter === fMode
                          ? 'bg-emerald-500/20 border-emerald-400/50 text-emerald-200'
                          : 'bg-white/[0.03] border-white/10 text-slate-400 hover:text-white'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-1.5">
                  {pages.map((p, idx) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setActiveIdx(idx)}
                      className={`h-7 w-7 rounded-lg text-xs font-semibold transition cursor-pointer ${
                        idx === activeIdx
                          ? 'bg-indigo-500 text-white'
                          : 'bg-white/[0.06] text-slate-400 hover:text-white'
                      }`}
                    >
                      {idx + 1}
                    </button>
                  ))}

                  <input
                    ref={addPageInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files?.length) void appendImageFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => addPageInputRef.current?.click()}
                    className="rounded-lg border border-dashed border-white/20 hover:border-indigo-400 px-2.5 py-1 text-xs text-slate-300 inline-flex items-center gap-1 cursor-pointer"
                  >
                    <ImagePlus className="h-3.5 w-3.5 text-indigo-400" /> + Pagina
                  </button>
                </div>
              </div>

              <button
                type="button"
                onClick={() => void processImageDraftsHybrid(pages, origFileName)}
                className="w-full rounded-2xl bg-gradient-to-r from-emerald-500 to-indigo-500 hover:from-emerald-400 hover:to-indigo-400 py-3.5 text-sm font-semibold text-white shadow-lg flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <Sparkles className="h-4 w-4" />
                Crea PDF ({pages.length} {pages.length === 1 ? 'pagina' : 'pagine'}) e Analizza →
              </button>
            </div>
          )}

          {/* STEP 2.5: ANALISI IBRIDA IN CORSO */}
          {stage === 'analyzing' && (
            <div className="py-12 flex flex-col items-center justify-center text-center space-y-4">
              <div className="h-14 w-14 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center">
                <Loader2 className="h-7 w-7 animate-spin text-emerald-400" />
              </div>
              <div className="space-y-1">
                <div className="text-sm font-semibold text-white">{progressLabel}</div>
                <p className="text-xs text-slate-400 max-w-sm">
                  Motore Local-First: prima legge sul dispositivo, poi usa l&apos;OCR privato Drive solo se necessario.
                </p>
              </div>
              <div className="w-full max-w-xs h-1.5 rounded-full bg-white/10 overflow-hidden">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-indigo-400 transition-all duration-300"
                  style={{ width: `${Math.max(8, Math.min(100, progressPct))}%` }}
                />
              </div>
            </div>
          )}

          {/* STEP BATCH: CODA MULTI-FILE ("SOLE ECCEZIONI") */}
          {stage === 'batch' && batchState && (
            <div className="space-y-4 py-2">
              <div className="rounded-2xl border border-white/10 bg-slate-950/80 p-5 space-y-3.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    {batchState.running ? (
                      <Loader2 className="h-5 w-5 animate-spin text-emerald-400 shrink-0" />
                    ) : (
                      <Layers className="h-5 w-5 text-emerald-400 shrink-0" />
                    )}
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-white">
                        {batchState.running
                          ? `Elaborazione ${batchState.processed + 1} di ${batchState.total}...`
                          : `Coda completata (${batchState.processed}/${batchState.total})`}
                      </div>
                      <div className="text-xs text-slate-400 truncate">
                        {batchState.running
                          ? `${batchState.currentFileName} · ${batchState.currentStepLabel}`
                          : 'I file sicuri sono già archiviati su Drive.'}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="w-full h-2 rounded-full bg-white/10 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-indigo-400 transition-all duration-300"
                    style={{
                      width: `${Math.max(
                        5,
                        Math.round((batchState.processed / Math.max(1, batchState.total)) * 100)
                      )}%`,
                    }}
                  />
                </div>

                <div className="grid grid-cols-3 gap-2 pt-1 text-center">
                  <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/20 p-2.5">
                    <div className="text-lg font-bold text-emerald-300">
                      {batchState.archivedLocal}
                    </div>
                    <div className="text-[11px] text-slate-400">Archiviati Locale</div>
                  </div>
                  <div className="rounded-xl bg-indigo-500/10 border border-indigo-500/20 p-2.5">
                    <div className="text-lg font-bold text-indigo-300">
                      {batchState.archivedEscalated}
                    </div>
                    <div className="text-[11px] text-slate-400">Escalation Drive</div>
                  </div>
                  <div className="rounded-xl bg-amber-500/10 border border-amber-500/20 p-2.5">
                    <div className="text-lg font-bold text-amber-300">
                      {batchExceptions.length}
                    </div>
                    <div className="text-[11px] text-slate-400">Da confermare</div>
                  </div>
                </div>
              </div>

              {/* Lista SOLO delle eccezioni dubbie */}
              {!batchState.running && batchExceptions.length > 0 && (
                <div className="space-y-2.5">
                  <div className="text-xs font-semibold text-amber-200 flex items-center justify-between">
                    <span>Solo questi {batchExceptions.length} file richiedono conferma:</span>
                  </div>

                  <div className="space-y-2 max-h-56 overflow-y-auto">
                    {batchExceptions.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => openBatchExceptionForConfirm(item)}
                        className="w-full rounded-xl border border-amber-500/25 bg-amber-500/[0.06] hover:bg-amber-500/[0.14] px-3.5 py-2.5 text-left flex items-center justify-between gap-3 transition cursor-pointer"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-white truncate">
                            {item.origFileName}
                          </div>
                          <div className="text-[11px] text-slate-400 truncate">
                            {item.analysis.docKindLabel} · {item.analysis.targetFolder}
                          </div>
                        </div>
                        <span className="text-xs font-semibold text-amber-300 shrink-0">
                          Conferma →
                        </span>
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    onClick={() => openBatchExceptionForConfirm(batchExceptions[0])}
                    className="w-full rounded-2xl bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 py-3 text-sm font-semibold text-slate-950 shadow-lg transition cursor-pointer"
                  >
                    Conferma eccezioni in sequenza ({batchExceptions.length}) →
                  </button>
                </div>
              )}

              {batchState.errors.length > 0 && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200 space-y-1">
                  {batchState.errors.map((e, i) => (
                    <div key={i}>• {e}</div>
                  ))}
                </div>
              )}

              {!batchState.running && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                  <button
                    type="button"
                    onClick={resetForNextScan}
                    className="rounded-2xl border border-white/12 bg-white/[0.05] hover:bg-white/10 py-3 text-xs font-semibold text-white transition cursor-pointer"
                  >
                    Scansiona altri file
                  </button>
                  <button
                    type="button"
                    onClick={handleCloseModal}
                    className="rounded-2xl bg-gradient-to-r from-emerald-500 to-indigo-500 hover:from-emerald-400 hover:to-indigo-400 py-3 text-xs font-semibold text-white transition cursor-pointer"
                  >
                    Chiudi e torna alla Dashboard
                  </button>
                </div>
              )}
            </div>
          )}

          {/* STEP 3 (AUTO DONE): ARCHIVIAZIONE RAPIDA COMPLETATA */}
          {stage === 'done' && autoDoneInfo && (
            <div className="py-4 space-y-5">
              <div className="rounded-2xl border border-emerald-500/35 bg-emerald-950/30 p-5 text-center space-y-3">
                <div className="mx-auto h-12 w-12 rounded-2xl bg-emerald-500/20 border border-emerald-400/40 flex items-center justify-center">
                  <CheckCircle2 className="h-6 w-6 text-emerald-300" />
                </div>
                <div>
                  <div className="mb-2">
                    <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${srcBadge.tone}`}>
                      <FileCheck2 className="h-3 w-3" /> {srcBadge.label}
                    </span>
                  </div>
                  <h4 className="text-base font-semibold text-white">Archiviato in automatico!</h4>
                  <p className="text-xs text-emerald-200/90 mt-1 font-mono break-all">
                    {autoDoneInfo.fileName}
                  </p>
                  <p className="text-xs text-slate-300 mt-1.5">{autoDoneInfo.message}</p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <button
                  type="button"
                  onClick={resetForNextScan}
                  className="sm:col-span-2 rounded-2xl bg-gradient-to-r from-emerald-500 to-indigo-500 hover:from-emerald-400 hover:to-indigo-400 py-3 text-sm font-semibold text-white shadow-lg flex items-center justify-center gap-2 transition cursor-pointer"
                >
                  <Camera className="h-4 w-4" /> Scansiona un altro
                </button>
                <button
                  type="button"
                  disabled={undoingAuto}
                  onClick={handleUndoAutoCommit}
                  className="rounded-2xl border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 py-3 text-xs font-semibold text-rose-200 flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                >
                  {undoingAuto ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RotateCcw className="h-3.5 w-3.5" />
                  )}
                  Annulla
                </button>
              </div>

              <button
                type="button"
                onClick={handleCloseModal}
                className="w-full rounded-xl border border-white/10 bg-white/[0.04] hover:bg-white/[0.08] py-2.5 text-xs font-medium text-slate-300 transition cursor-pointer"
              >
                Chiudi e torna alla Dashboard
              </button>
            </div>
          )}

          {/* STEP 3 (MANUALE O SMART FALLBACK O ECCEZIONE BATCH): CONFERMA */}
          {stage === 'confirm' && analysis && (
            <form onSubmit={handleCommit} className="space-y-4">
              {smartFallbackReason && (
                <div className="rounded-2xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-xs text-amber-100 flex items-start gap-2.5">
                  <Zap className="h-4 w-4 shrink-0 text-amber-300 mt-0.5" />
                  <span>{smartFallbackReason}</span>
                </div>
              )}

              <div
                className={`rounded-2xl border p-4 space-y-2 ${
                  analysis.duplicateFound
                    ? 'border-emerald-500/35 bg-emerald-950/30'
                    : editAddToExcel
                    ? 'border-amber-500/40 bg-amber-950/30'
                    : 'border-indigo-500/30 bg-indigo-950/25'
                }`}
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-0.5 text-xs font-semibold text-white">
                      <FileText className="h-3.5 w-3.5 text-emerald-400" />
                      {analysis.docKindLabel} · PDF {pdfSizeKB} KB
                    </span>
                    <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${srcBadge.tone}`}>
                      <Lock className="h-3 w-3" /> {srcBadge.label}
                    </span>
                  </div>

                  {analysis.paymentMethod !== 'SCONOSCIUTO' && (
                    <span className="text-[11px] font-medium text-slate-300">
                      Metodo: <strong>{analysis.paymentMethod}</strong>
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-200 leading-relaxed">{analysis.advice}</p>

                {analysis.sourceType !== 'digital_pdf' && analysis.sourceType !== 'cloud_ocr' && (
                  <div className="pt-1 flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-[11px] text-slate-400">
                      Vuoi una seconda lettura su testo difficile?
                    </span>
                    <button
                      type="button"
                      disabled={retryingCloudOcr}
                      onClick={handleOptionalCloudOcrRetry}
                      className="rounded-lg border border-indigo-400/30 bg-indigo-500/15 hover:bg-indigo-500/25 px-2.5 py-1 text-[11px] font-medium text-indigo-200 inline-flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                    >
                      {retryingCloudOcr ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Cloud className="h-3 w-3" />
                      )}
                      Riprova con OCR privato Drive
                    </button>
                  </div>
                )}
              </div>

              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-medium text-slate-400 mb-1">
                    Nome File PDF Finale
                  </label>
                  <input
                    required
                    value={editFileName}
                    onChange={(e) => setEditFileName(e.target.value)}
                    className="w-full rounded-xl border border-white/12 bg-slate-950 px-3.5 py-2.5 text-xs sm:text-sm font-mono text-emerald-300 focus:border-indigo-500 focus:outline-none"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2 min-w-0">
                    <label className="block text-xs font-medium text-slate-400 mb-1 flex items-center gap-1">
                      <FolderOpen className="h-3.5 w-3.5 text-indigo-400" /> Cartella Google Drive
                    </label>
                    <select
                      value={editFolder}
                      onChange={(e) => setEditFolder(e.target.value)}
                      className="w-full rounded-xl border border-white/12 bg-slate-950 px-3 py-2.5 text-xs sm:text-sm text-white focus:border-indigo-500 focus:outline-none"
                    >
                      {!foldersList.includes(editFolder) && editFolder && (
                        <option value={editFolder}>{editFolder}</option>
                      )}
                      {foldersList.map((f) => (
                        <option key={f} value={f}>
                          {f}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="min-w-0">
                    <label className="block text-xs font-medium text-slate-400 mb-1">Data Documento</label>
                    <input
                      type="date"
                      required
                      value={editDate}
                      onChange={(e) => setEditDate(e.target.value)}
                      className="w-full min-w-0 max-w-full rounded-xl border border-white/12 bg-slate-950 px-3 py-2.5 text-xs sm:text-sm text-white focus:border-indigo-500 focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              <div className="rounded-2xl border border-white/10 bg-slate-950/70 p-4 space-y-3.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <Wallet className="h-4 w-4 text-amber-400 shrink-0" />
                    <div>
                      <div className="text-xs sm:text-sm font-semibold text-white">
                        Aggiungi movimento al file Excel Finanze (Contanti / Fuori Conto)
                      </div>
                      <div className="text-[11px] text-slate-400">
                        Aggiorna spese mensili e grafici lasciando intatto il saldo del conto bancario
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={editAddToExcel}
                    onClick={() => setEditAddToExcel((v) => !v)}
                    className={`relative inline-flex h-7 w-12 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                      editAddToExcel ? 'bg-amber-500' : 'bg-slate-700'
                    }`}
                  >
                    <span
                      className={`pointer-events-none inline-block h-6 w-6 transform rounded-full bg-white shadow transition ${
                        editAddToExcel ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>

                {editAddToExcel && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-white/[0.06]">
                    <div>
                      <label className="block text-xs text-slate-400 mb-1">Esercente / Voce</label>
                      <input
                        required
                        value={editMerchant}
                        onChange={(e) => setEditMerchant(e.target.value)}
                        className="w-full rounded-xl border border-white/12 bg-slate-900 px-3 py-2 text-xs text-white"
                      />
                    </div>

                    <div>
                      <label className="block text-xs text-slate-400 mb-1">Importo (€)</label>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => setEditIsIncome((v) => !v)}
                          className={`rounded-xl px-2.5 py-2 text-xs font-bold border cursor-pointer ${
                            editIsIncome
                              ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                              : 'bg-rose-500/20 border-rose-500/40 text-rose-300'
                          }`}
                        >
                          {editIsIncome ? '+ Entrata' : '- Spesa'}
                        </button>
                        <input
                          required
                          inputMode="decimal"
                          placeholder="0.00"
                          value={editAmount}
                          onChange={(e) => setEditAmount(e.target.value)}
                          className="w-full rounded-xl border border-white/12 bg-slate-900 px-3 py-2 text-xs text-white font-semibold"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs text-slate-400 mb-1">Categoria Excel</label>
                      <select
                        value={editCategory}
                        onChange={(e) => setEditCategory(e.target.value)}
                        disabled={editIsIncome}
                        className="w-full rounded-xl border border-white/12 bg-slate-900 px-3 py-2 text-xs text-white disabled:opacity-50"
                      >
                        {categoriesList.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
              </div>

              {analysis.ocrPreview && (
                <details className="text-[11px] text-slate-500">
                  <summary className="cursor-pointer hover:text-slate-300">
                    Mostra estratto testo letto
                  </summary>
                  <p className="mt-1.5 rounded-xl bg-slate-950 p-2.5 font-mono text-slate-400 leading-relaxed">
                    {analysis.ocrPreview}
                  </p>
                </details>
              )}

              <div className="flex items-center gap-2.5 pt-1">
                {activeBatchExceptionId ? (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setActiveBatchExceptionId(null);
                      setStage('batch');
                    }}
                    className="rounded-2xl border border-white/12 bg-white/[0.04] hover:bg-white/[0.08] px-4 py-3 text-xs font-medium text-slate-300 transition cursor-pointer"
                  >
                    ← Lista Batch
                  </button>
                ) : pages.length > 0 ? (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => setStage('crop')}
                    className="rounded-2xl border border-white/12 bg-white/[0.04] hover:bg-white/[0.08] px-4 py-3 text-xs font-medium text-slate-300 transition cursor-pointer"
                  >
                    ← Ritaglio
                  </button>
                ) : null}

                <button
                  type="submit"
                  disabled={submitting}
                  className="flex-1 rounded-2xl bg-gradient-to-r from-emerald-500 to-indigo-500 hover:from-emerald-400 hover:to-indigo-400 disabled:opacity-60 py-3 text-sm font-semibold text-white shadow-lg flex items-center justify-center gap-2 transition cursor-pointer"
                >
                  {submitting ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" /> Archiviazione su Drive...
                    </>
                  ) : (
                    <>
                      <Check className="h-4 w-4" />
                      {activeBatchExceptionId && batchExceptions.length > 1
                        ? `Conferma e Prossima (${batchExceptions.length - 1} rim.)`
                        : 'Conferma e Archivia su Drive'}
                    </>
                  )}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
