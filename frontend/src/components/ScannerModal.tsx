import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  ChevronLeft,
  ChevronRight,
  Cloud,
  Crop,
  Eye,
  FileText,
  FileUp,
  Image,
  ImagePlus,
  Layers,
  Loader2,
  Lock,
  Maximize2,
  RotateCcw,
  RotateCw,
  ShieldCheck,
  Trash2,
  Wallet,
  X,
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
  excelAddedCount: number;
  errors: string[];
  lastState: HubState | null;
}

interface ScannerModalProps {
  creds: HubCredentials;
  onClose: () => void;
  onCompleted: (newState: HubState, toastMessage: string) => void;
  embedded?: boolean;
}

type ScannerMode = 'auto' | 'manual';
type ModalStage = 'pick' | 'crop' | 'analyzing' | 'confirm' | 'done' | 'batch';

const MODE_STORAGE_KEY = 'ai_mission_control_scanner_mode_v1';
const STRICT_LOCAL_KEY = 'ai_mission_control_scanner_strict_local_v1';
const SYNC_EXCEL_KEY = 'ai_mission_control_scanner_sync_excel_v1';

function loadSavedMode(): ScannerMode {
  try {
    return localStorage.getItem(MODE_STORAGE_KEY) === 'manual' ? 'manual' : 'auto';
  } catch {
    return 'auto';
  }
}

function loadStrictLocal(): boolean {
  try {
    return localStorage.getItem(STRICT_LOCAL_KEY) === '1';
  } catch {
    return false;
  }
}

function loadSyncExcel(): boolean {
  try {
    return localStorage.getItem(SYNC_EXCEL_KEY) === '1';
  } catch {
    return false;
  }
}

function formatFolderLabel(path: string): string {
  if (!path) return 'Seleziona cartella';
  const last = path.split('/').pop() || path;
  return last.replace(/_/g, ' ');
}

function shortSourceLabel(sourceType?: ScanSourceType): { text: string; color: string } {
  switch (sourceType) {
    case 'digital_pdf':
      return { text: 'PDF Digitale · Locale', color: 'text-[#64d2ff]' };
    case 'cloud_ocr':
      return { text: 'OCR Privato Drive', color: 'text-[#0a84ff]' };
    default:
      return { text: 'Letto sul dispositivo', color: 'text-[#30d158]' };
  }
}

export default function ScannerModal({
  creds,
  onClose,
  onCompleted,
  embedded = false,
}: ScannerModalProps) {
  const [mode, setMode] = useState<ScannerMode>(() => loadSavedMode());
  const [strictLocalOnly, setStrictLocalOnly] = useState<boolean>(() => loadStrictLocal());
  const [syncFinanceExcel, setSyncFinanceExcel] = useState<boolean>(() => loadSyncExcel());
  const [stage, setStage] = useState<ModalStage>('pick');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [progressLabel, setProgressLabel] = useState<string>('Elaborazione sul dispositivo...');
  const [progressPct, setProgressPct] = useState<number>(0);

  const [pages, setPages] = useState<ScannedPageDraft[]>([]);
  const [activeIdx, setActiveIdx] = useState<number>(0);
  const [viewMode, setViewMode] = useState<'corners' | 'preview'>('corners');
  const [draggingCorner, setDraggingCorner] = useState<number | null>(null);

  const [pdfBase64, setPdfBase64] = useState<string>('');
  const [pdfSizeKB, setPdfSizeKB] = useState<number>(0);
  const [origFileName, setOrigFileName] = useState<string>('Scansione.pdf');

  const [analysis, setAnalysis] = useState<ScanAnalysisResult | null>(null);
  const [foldersList, setFoldersList] = useState<string[]>(SCANNER_TARGET_FOLDERS);
  const [categoriesList, setCategoriesList] = useState<string[]>(EXCEL_EXPENSE_CATEGORIES);
  const [detailsOpen, setDetailsOpen] = useState<boolean>(false);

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

  const [autoDoneInfo, setAutoDoneInfo] = useState<{
    message: string;
    fileName: string;
    targetFolder: string;
    sourceType?: ScanSourceType;
    excelStatus: 'added' | 'skipped_duplicate' | 'skipped_card' | 'skipped_off';
    amount: number;
    isIncome: boolean;
    merchant: string;
    excelCategory: string;
    state: HubState;
  } | null>(null);
  const [undoingAuto, setUndoingAuto] = useState(false);

  const [batchState, setBatchState] = useState<BatchProgressState | null>(null);
  const [batchExceptions, setBatchExceptions] = useState<BatchExceptionItem[]>([]);
  const [activeBatchExceptionId, setActiveBatchExceptionId] = useState<string | null>(null);

  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const addPageInputRef = useRef<HTMLInputElement | null>(null);
  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const cropBoxRef = useRef<HTMLDivElement | null>(null);
  const amountInputRef = useRef<HTMLInputElement | null>(null);

  const activePage = pages[activeIdx] || null;

  const updateMode = (next: ScannerMode) => {
    setMode(next);
    try {
      localStorage.setItem(MODE_STORAGE_KEY, next);
    } catch {
      // Ignore
    }
  };

  const toggleStrictLocal = () => {
    setStrictLocalOnly((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(STRICT_LOCAL_KEY, next ? '1' : '0');
      } catch {
        // Ignore
      }
      return next;
    });
  };

  const toggleSyncFinanceExcel = () => {
    setSyncFinanceExcel((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SYNC_EXCEL_KEY, next ? '1' : '0');
      } catch {
        // Ignore
      }
      return next;
    });
  };

  const resetForNextScan = () => {
    setPages([]);
    setActiveIdx(0);
    setViewMode('corners');
    setPdfBase64('');
    setPdfSizeKB(0);
    setOrigFileName('Scansione.pdf');
    setAnalysis(null);
    setDetailsOpen(false);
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
    setDetailsOpen(false);
    if (availFolders && availFolders.length > 0) setFoldersList(availFolders);
    if (availCats && availCats.length > 0) setCategoriesList(availCats);

    setEditFileName(a.proposedFileName);
    setEditFolder(a.targetFolder);
    setEditDate(a.docDate);
    setEditMerchant(a.merchant);
    setEditAmount(a.amount > 0 ? a.amount.toFixed(2).replace('.', ',') : '');
    setEditIsIncome(a.isIncome);
    setEditAddToExcel(syncFinanceExcel ? a.shouldAddToExcel : false);
    setEditCategory(a.excelCategory || (availCats?.[0] ?? EXCEL_EXPENSE_CATEGORIES[0]));
  };

  const finalizeHybridAnalysis = async (
    hybridAnalysis: ScanAnalysisResult,
    b64: string,
    sourceFileName: string,
    availFolders?: string[],
    availCats?: string[]
  ) => {
    if (mode === 'auto' && hybridAnalysis.confident) {
      setProgressLabel('Archiviazione su Google Drive...');
      setProgressPct(94);

      const wantedExcel =
        syncFinanceExcel &&
        hybridAnalysis.shouldAddToExcel &&
        Math.abs(hybridAnalysis.amount || 0) > 0;

      const res = await commitScanRemote(creds, {
        pdfBase64: b64,
        originalFileName: sourceFileName,
        fileName: hybridAnalysis.proposedFileName,
        targetFolder: hybridAnalysis.targetFolder,
        docDate: hybridAnalysis.docDate,
        merchant: hybridAnalysis.merchant,
        amount: Math.abs(hybridAnalysis.amount || 0),
        isIncome: hybridAnalysis.isIncome,
        addToExcel: wantedExcel,
        excelCategory: hybridAnalysis.excelCategory,
        sourceType: hybridAnalysis.sourceType,
        autoCheckDuplicate: true,
      });

      const isDupSkipped =
        wantedExcel && /gi[aà]\s+presente\s+in\s+excel/i.test(res.message || '');
      const excelStatus: 'added' | 'skipped_duplicate' | 'skipped_card' | 'skipped_off' =
        wantedExcel && !isDupSkipped
          ? 'added'
          : isDupSkipped || hybridAnalysis.duplicateFound
          ? 'skipped_duplicate'
          : !syncFinanceExcel
          ? 'skipped_off'
          : hybridAnalysis.paymentMethod === 'ELETTRONICO'
          ? 'skipped_card'
          : 'skipped_off';

      setAutoDoneInfo({
        message: res.message,
        fileName: res.fileName,
        targetFolder: hybridAnalysis.targetFolder,
        sourceType: hybridAnalysis.sourceType,
        excelStatus,
        amount: Math.abs(hybridAnalysis.amount || 0),
        isIncome: hybridAnalysis.isIncome,
        merchant: hybridAnalysis.merchant,
        excelCategory: hybridAnalysis.excelCategory,
        state: res.state,
      });
      setPages([]);
      setPdfBase64('');
      setStage('pick');
      return;
    }

    let enriched = { ...hybridAnalysis };
    if (syncFinanceExcel && enriched.amount > 0 && enriched.sourceType !== 'cloud_ocr') {
      setProgressLabel('Controllo anti-duplicati...');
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
          advice: `Già presente sul conto (${dup.d} · ${dup.m}): archivia solo il PDF.`,
        };
      }
    }

    populateConfirmForm(enriched, availFolders, availCats);
    setStage('confirm');
  };

  const runBatchQueue = async (files: File[]) => {
    setErrorMsg(null);
    setPages([]);
    setActiveBatchExceptionId(null);
    setBatchExceptions([]);
    setStage('batch');

    let archivedLocal = 0;
    let archivedEscalated = 0;
    let excelAddedCount = 0;
    const collectedExceptions: BatchExceptionItem[] = [];
    const errors: string[] = [];
    let latestState: HubState | null = null;

    setBatchState({
      running: true,
      total: files.length,
      processed: 0,
      currentFileName: files[0]?.name || '',
      currentStepLabel: 'Avvio coda sul dispositivo...',
      archivedLocal: 0,
      archivedEscalated: 0,
      excelAddedCount: 0,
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
              currentStepLabel: 'Lettura sul dispositivo...',
            }
          : prev
      );

      try {
        const res = await processSingleFileHybrid(
          creds,
          f,
          (lbl) => {
            setBatchState((prev) => (prev ? { ...prev, currentStepLabel: lbl } : prev));
          },
          { strictLocalOnly, syncFinanceExcel }
        );

        if (res.analysis.confident) {
          setBatchState((prev) =>
            prev ? { ...prev, currentStepLabel: 'Archiviazione su Drive...' } : prev
          );
          const wantedExcel =
            syncFinanceExcel &&
            res.analysis.shouldAddToExcel &&
            Math.abs(res.analysis.amount || 0) > 0;
          const committed = await commitScanRemote(creds, {
            pdfBase64: res.pdfBase64,
            originalFileName: res.origFileName,
            fileName: res.analysis.proposedFileName,
            targetFolder: res.analysis.targetFolder,
            docDate: res.analysis.docDate,
            merchant: res.analysis.merchant,
            amount: Math.abs(res.analysis.amount || 0),
            isIncome: res.analysis.isIncome,
            addToExcel: wantedExcel,
            excelCategory: res.analysis.excelCategory,
            sourceType: res.analysis.sourceType,
            autoCheckDuplicate: true,
          });
          latestState = committed.state;
          if (wantedExcel && !/gi[aà]\s+presente\s+in\s+excel/i.test(committed.message || '')) {
            excelAddedCount++;
          }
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
        errors.push(`${f.name}: ${err instanceof Error ? err.message : 'errore'}`);
      }

      setBatchState({
        running: i + 1 < files.length,
        total: files.length,
        processed: i + 1,
        currentFileName: f.name,
        currentStepLabel: i + 1 < files.length ? 'File successivo...' : 'Completato',
        archivedLocal,
        archivedEscalated,
        excelAddedCount,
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
    populateConfirmForm(item.analysis, item.availableFolders, item.availableCategories);
    setStage('confirm');
  };

  const processImageDraftsHybrid = async (drafts: ScannedPageDraft[], sourceName: string) => {
    setErrorMsg(null);
    setProgressLabel('Ritaglio e miglioramento immagine...');
    setProgressPct(15);
    setStage('analyzing');

    try {
      await new Promise((r) => setTimeout(r, 35));
      const processed = drafts.map((pg) =>
        warpAndEnhanceDocument(pg.sourceCanvas, pg.corners, pg.filter)
      );

      setProgressLabel('Creazione PDF...');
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

      setProgressLabel('Classificazione locale...');
      setProgressPct(82);
      const localAnalysis = analyzeScannedTextLocally(ocrRes.text, sourceName, 'local_ocr_photo');

      const hybrid = await runHybridEscalationIfNeeded(
        creds,
        localAnalysis,
        b64,
        sourceName,
        (lbl, p01) => {
          setProgressLabel(lbl);
          if (typeof p01 === 'number') setProgressPct(Math.round(p01 * 100));
        },
        { strictLocalOnly, syncFinanceExcel, rawText: ocrRes.text }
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
      setErrorMsg(err instanceof Error ? err.message : 'Impossibile caricare la foto.');
    }
  };

  const handleDirectPdfsSelected = async (fileList: FileList | File[]) => {
    const pdfs = Array.from(fileList).filter(
      (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
    );
    if (pdfs.length === 0) return;

    if (mode === 'auto' && pdfs.length > 1) {
      await runBatchQueue(pdfs);
      return;
    }

    const file = pdfs[0];
    setErrorMsg(null);
    setPages([]);
    setOrigFileName(file.name);
    setProgressLabel('Verifica PDF sul dispositivo...');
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
        extracted.isDigital ? 'PDF digitale riconosciuto!' : 'Classificazione locale...'
      );
      setProgressPct(82);

      const localAnalysis = analyzeScannedTextLocally(extracted.text, file.name, sourceType);

      const hybrid = await runHybridEscalationIfNeeded(
        creds,
        localAnalysis,
        b64,
        file.name,
        (lbl, p01) => {
          setProgressLabel(lbl);
          if (typeof p01 === 'number') setProgressPct(Math.round(p01 * 100));
        },
        { strictLocalOnly, syncFinanceExcel, rawText: extracted.text }
      );

      await finalizeHybridAnalysis(
        hybrid.analysis,
        b64,
        file.name,
        hybrid.availableFolders,
        hybrid.availableCategories
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Errore analisi PDF.');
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

      const wantedExcel = editAddToExcel && Math.abs(parsedAmt) > 0;
      const isDupSkipped =
        wantedExcel && /gi[aà]\s+presente\s+in\s+excel/i.test(res.message || '');
      const excelStatus: 'added' | 'skipped_duplicate' | 'skipped_card' | 'skipped_off' =
        wantedExcel && !isDupSkipped
          ? 'added'
          : isDupSkipped || analysis?.duplicateFound
          ? 'skipped_duplicate'
          : analysis?.paymentMethod === 'ELETTRONICO'
          ? 'skipped_card'
          : 'skipped_off';

      setAutoDoneInfo({
        message: res.message,
        fileName: res.fileName,
        targetFolder: editFolder,
        sourceType: analysis?.sourceType,
        excelStatus,
        amount: Math.abs(parsedAmt),
        isIncome: editIsIncome,
        merchant: editMerchant.trim() || analysis?.merchant || '',
        excelCategory: editCategory,
        state: res.state,
      });
      setPages([]);
      setPdfBase64('');
      setSubmitting(false);
      setStage('pick');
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
      setAutoDoneInfo(null);
      onCompleted(res.state, res.message || 'Scansione annullata e rimossa da Drive.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Impossibile annullare.');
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

  const srcMeta = shortSourceLabel(analysis?.sourceType || autoDoneInfo?.sourceType);
  const parsedEditAmt = parseFloat(String(editAmount).replace(',', '.')) || 0;

  // Titolo dinamico barra superiore Apple iOS
  const navTitle =
    stage === 'pick'
      ? 'Nuova Scansione'
      : stage === 'crop'
      ? 'Ritaglio'
      : stage === 'analyzing'
      ? 'Elaborazione'
      : stage === 'batch'
      ? 'Coda File'
      : stage === 'done'
      ? 'Completato'
      : analysis?.docKind === 'scontrino'
      ? 'Scontrino'
      : analysis?.docKindLabel || 'Conferma';

  return (
    <div
      className={
        embedded
          ? 'w-full max-w-2xl mx-auto'
          : 'fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4'
      }
    >
      <div
        className={
          embedded
            ? 'w-full rounded-[28px] bg-[#1d2129] flex flex-col overflow-hidden text-[#e3e6ec]'
            : 'w-full max-w-lg rounded-t-[28px] sm:rounded-[28px] bg-[#1d2129] shadow-2xl flex flex-col max-h-[94dvh] overflow-hidden text-[#e3e6ec]'
        }
      >
        {/* Grabber solo se modale mobile */}
        {!embedded && (
          <div className="pt-2.5 pb-0.5 flex justify-center sm:hidden shrink-0">
            <div className="w-10 h-1 rounded-full bg-white/20" />
          </div>
        )}

        {/* Top Bar Material 3 */}
        <div className="px-5 py-4 border-b border-white/[0.06] flex items-center justify-between gap-2 shrink-0">
          <div className="w-20 flex items-center justify-start">
            {stage === 'confirm' && activeBatchExceptionId ? (
              <button
                type="button"
                onClick={() => {
                  setActiveBatchExceptionId(null);
                  setStage('batch');
                }}
                className="text-[14px] font-medium text-[#6dd5be] inline-flex items-center gap-0.5 cursor-pointer"
              >
                <ChevronLeft className="h-4 w-4 -ml-1" /> Coda
              </button>
            ) : stage === 'confirm' && pages.length > 0 ? (
              <button
                type="button"
                onClick={() => setStage('crop')}
                className="text-[14px] font-medium text-[#6dd5be] inline-flex items-center gap-0.5 cursor-pointer"
              >
                <ChevronLeft className="h-4 w-4 -ml-1" /> Ritaglio
              </button>
            ) : stage === 'crop' ? (
              <button
                type="button"
                onClick={resetForNextScan}
                className="text-[14px] font-medium text-[#6dd5be] inline-flex items-center gap-0.5 cursor-pointer"
              >
                <ChevronLeft className="h-4 w-4 -ml-1" /> Indietro
              </button>
            ) : null}
          </div>

          <h3 className="text-[17px] font-semibold tracking-tight text-[#e3e6ec] truncate text-center">
            {navTitle}
          </h3>

          <div className="w-20 flex items-center justify-end">
            {embedded ? (
              stage !== 'pick' ? (
                <button
                  type="button"
                  onClick={resetForNextScan}
                  className="text-[13px] font-medium text-[#9aa0a6] hover:text-white cursor-pointer"
                >
                  Reset
                </button>
              ) : null
            ) : stage === 'done' ? (
              <button
                type="button"
                onClick={handleCloseModal}
                className="text-[14px] font-semibold text-[#6dd5be] cursor-pointer"
              >
                Fine
              </button>
            ) : (
              <button
                type="button"
                onClick={handleCloseModal}
                aria-label="Chiudi"
                className="h-8 w-8 rounded-full bg-[#262b35] hover:bg-[#303642] flex items-center justify-center text-[#9aa0a6] hover:text-white transition cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        {/* Corpo Scorrevole */}
        <div className="px-4 py-4 overflow-y-auto space-y-4 flex-1">
          {errorMsg && (
            <div className="rounded-xl bg-[#ff453a]/15 border border-[#ff453a]/30 px-3.5 py-2.5 text-[13px] text-[#ff9f9a] flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-[#ff453a]" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* ==================== STEP 1: SCELTA ==================== */}
          {stage === 'pick' && (
            <div
              className="space-y-4"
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
              {/* Segmented Control iOS: Automatica / Manuale */}
              <div className="space-y-2">
                <div className="grid grid-cols-2 rounded-[10px] bg-white/[0.1] p-[2px] text-[13px] font-semibold">
                  <button
                    type="button"
                    onClick={() => updateMode('auto')}
                    className={`py-1.5 rounded-[8px] transition cursor-pointer ${
                      mode === 'auto'
                        ? 'bg-[#636366] text-white shadow'
                        : 'text-[#aeaeb2] hover:text-white'
                    }`}
                  >
                    Automatica
                  </button>
                  <button
                    type="button"
                    onClick={() => updateMode('manual')}
                    className={`py-1.5 rounded-[8px] transition cursor-pointer ${
                      mode === 'manual'
                        ? 'bg-[#636366] text-white shadow'
                        : 'text-[#aeaeb2] hover:text-white'
                    }`}
                  >
                    Manuale
                  </button>
                </div>
                <p className="text-center text-[12px] text-[#8e8e93] px-2">
                  {mode === 'auto'
                    ? '1 o 50 file: legge sul dispositivo, archivia subito e ti chiede conferma solo se ha dubbi.'
                    : 'Regola manualmente bordi, filtri, multipagina e verifica ogni campo prima di salvare.'}
                </p>
              </div>

              {/* Input nascosti */}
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

              {/* Bottone Primario Google Health Material 3: Scatta Foto */}
              <button
                type="button"
                onClick={() => cameraInputRef.current?.click()}
                className="w-full rounded-[22px] bg-[#005144] hover:bg-[#006152] active:scale-[0.99] p-4 flex items-center gap-3.5 text-left transition cursor-pointer"
              >
                <div className="h-12 w-12 rounded-2xl bg-[#6dd5be]/20 flex items-center justify-center shrink-0">
                  <Camera className="h-6 w-6 text-[#8bf5df]" />
                </div>
                <div>
                  <div className="text-[16px] font-semibold text-[#8bf5df]">Scatta Foto</div>
                  <div className="text-[12px] text-[#8bf5df]/80">Scontrini, referti e documenti cartacei</div>
                </div>
              </button>

              {/* Lista Raggruppata iOS: Libreria Foto + File PDF */}
              <div className="rounded-[12px] bg-[#262b35] overflow-hidden divide-y divide-white/[0.08]">
                <button
                  type="button"
                  onClick={() => galleryInputRef.current?.click()}
                  className="w-full px-4 py-3.5 flex items-center justify-between hover:bg-white/[0.04] transition cursor-pointer"
                >
                  <div className="flex items-center gap-3">
                    <div className="h-8 w-8 rounded-lg bg-[#30d158]/20 flex items-center justify-center text-[#30d158]">
                      <Image className="h-4 w-4" />
                    </div>
                    <div className="text-left">
                      <div className="text-[15px] text-white">Libreria Foto</div>
                      <div className="text-[12px] text-[#8e8e93]">
                        {mode === 'auto' ? 'Seleziona 1 o più foto (Batch)' : 'Unisci più foto in un unico PDF'}
                      </div>
                    </div>
                  </div>
                  <ChevronRight className="h-4 w-4 text-[#636366]" />
                </button>

                <button
                  type="button"
                  onClick={() => pdfInputRef.current?.click()}
                  className="w-full px-4 py-3.5 flex items-center justify-between hover:bg-white/[0.04] transition cursor-pointer"
                >
                  <div className="flex items-center gap-3">
                    <div className="h-8 w-8 rounded-lg bg-[#5e5ce6]/25 flex items-center justify-center text-[#7d7aff]">
                      <FileUp className="h-4 w-4" />
                    </div>
                    <div className="text-left">
                      <div className="text-[15px] text-white">Scegli File PDF</div>
                      <div className="text-[12px] text-[#8e8e93]">
                        Riconosce subito i PDF digitali (anche multipli)
                      </div>
                    </div>
                  </div>
                  <ChevronRight className="h-4 w-4 text-[#636366]" />
                </button>
              </div>

              {/* Impostazioni Rapide stile iOS (Excel Finanze + Solo Locale) */}
              <div className="rounded-[12px] bg-[#262b35] overflow-hidden divide-y divide-white/[0.08]">
                <div className="px-4 py-3 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="h-8 w-8 rounded-lg bg-[#ff9f0a]/15 flex items-center justify-center text-[#ff9f0a] shrink-0">
                      <Wallet className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-[14px] font-medium text-white">Collega a Excel Finanze</div>
                      <div className="text-[11px] text-[#8e8e93] leading-snug">
                        {syncFinanceExcel
                          ? 'Attivo: registra scontrini in contanti anche su Excel.'
                          : 'Spento: ponte puro verso Drive (solo archivio PDF).'}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={syncFinanceExcel}
                    onClick={toggleSyncFinanceExcel}
                    className={`relative inline-flex h-[31px] w-[51px] shrink-0 cursor-pointer rounded-full p-[2px] transition-colors ${
                      syncFinanceExcel ? 'bg-[#30d158]' : 'bg-[#39393d]'
                    }`}
                  >
                    <span
                      className={`inline-block h-[27px] w-[27px] transform rounded-full bg-white shadow transition ${
                        syncFinanceExcel ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>

                <div className="px-4 py-3 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="h-8 w-8 rounded-lg bg-[#30d158]/15 flex items-center justify-center text-[#30d158] shrink-0">
                      <ShieldCheck className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-[14px] font-medium text-white">Solo Locale (No OCR Drive)</div>
                      <div className="text-[11px] text-[#8e8e93] leading-snug">
                        {strictLocalOnly
                          ? 'Attivo: zero chiamate OCR verso Drive, 100% sul dispositivo.'
                          : 'Ibrido: usa OCR Drive solo se una foto è illeggibile (mai su dati sensibili).'}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={strictLocalOnly}
                    onClick={toggleStrictLocal}
                    className={`relative inline-flex h-[31px] w-[51px] shrink-0 cursor-pointer rounded-full p-[2px] transition-colors ${
                      strictLocalOnly ? 'bg-[#30d158]' : 'bg-[#39393d]'
                    }`}
                  >
                    <span
                      className={`inline-block h-[27px] w-[27px] transform rounded-full bg-white shadow transition ${
                        strictLocalOnly ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ==================== STEP 2: RITAGLIO (MANUALE) ==================== */}
          {stage === 'crop' && activePage && (
            <div className="space-y-3.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="inline-flex rounded-[9px] bg-white/[0.1] p-[2px] text-[12px] font-semibold">
                  <button
                    type="button"
                    onClick={() => setViewMode('corners')}
                    className={`rounded-[7px] px-3 py-1 inline-flex items-center gap-1 transition cursor-pointer ${
                      viewMode === 'corners' ? 'bg-[#636366] text-white' : 'text-[#aeaeb2]'
                    }`}
                  >
                    <Crop className="h-3.5 w-3.5" /> Bordi
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode('preview')}
                    className={`rounded-[7px] px-3 py-1 inline-flex items-center gap-1 transition cursor-pointer ${
                      viewMode === 'preview' ? 'bg-[#636366] text-white' : 'text-[#aeaeb2]'
                    }`}
                  >
                    <Eye className="h-3.5 w-3.5" /> Anteprima
                  </button>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={rotateActivePage}
                    className="rounded-lg bg-[#262b35] hover:bg-[#3a3a3c] px-2.5 py-1.5 text-[12px] text-white inline-flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCw className="h-3.5 w-3.5" /> Ruota
                  </button>
                  <button
                    type="button"
                    onClick={resetActiveCornersFull}
                    className="rounded-lg bg-[#262b35] hover:bg-[#3a3a3c] px-2.5 py-1.5 text-[12px] text-white inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Maximize2 className="h-3.5 w-3.5" /> Tutto
                  </button>
                  <button
                    type="button"
                    onClick={removeActivePage}
                    className="rounded-lg bg-[#ff453a]/15 hover:bg-[#ff453a]/25 p-1.5 text-[#ff453a] cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="rounded-[14px] bg-black p-3 flex justify-center items-center min-h-[260px]">
                {viewMode === 'corners' ? (
                  <div
                    ref={cropBoxRef}
                    onPointerMove={(e) => {
                      if (draggingCorner !== null) {
                        e.preventDefault();
                        handlePointerMoveCorner(e.clientX, e.clientY);
                      }
                    }}
                    className="relative inline-block select-none touch-none max-h-[48dvh]"
                  >
                    <img
                      src={activePage.sourcePreviewUrl}
                      alt="Documento originale"
                      draggable={false}
                      className="max-h-[48dvh] w-auto rounded-lg block pointer-events-none"
                    />
                    <svg
                      viewBox="0 0 100 100"
                      preserveAspectRatio="none"
                      className="absolute inset-0 w-full h-full pointer-events-none"
                    >
                      <polygon
                        points={activePage.corners.map((c) => `${c.x * 100},${c.y * 100}`).join(' ')}
                        fill="rgba(10, 132, 255, 0.16)"
                        stroke="#0a84ff"
                        strokeWidth="1"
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
                        style={{ left: `${pt.x * 100}%`, top: `${pt.y * 100}%` }}
                        className="absolute -translate-x-1/2 -translate-y-1/2 h-8 w-8 rounded-full flex items-center justify-center cursor-grab active:cursor-grabbing"
                      >
                        <span className="h-5 w-5 rounded-full bg-[#0a84ff] border-[3px] border-white shadow-lg" />
                      </div>
                    ))}
                  </div>
                ) : (
                  <img
                    src={liveWarpedPreviewUrl}
                    alt="Anteprima scannerizzata"
                    className="max-h-[48dvh] w-auto rounded-lg shadow-xl"
                  />
                )}
              </div>

              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5">
                  {(
                    [
                      ['magic', 'Nitido'],
                      ['bw', 'B/N'],
                      ['color', 'Colore'],
                    ] as [ScanFilterMode, string][]
                  ).map(([fMode, label]) => (
                    <button
                      key={fMode}
                      type="button"
                      onClick={() => {
                        updateActiveFilter(fMode);
                        setViewMode('preview');
                      }}
                      className={`rounded-lg px-3 py-1.5 text-[12px] font-medium transition cursor-pointer ${
                        activePage.filter === fMode
                          ? 'bg-[#0a84ff] text-white'
                          : 'bg-[#262b35] text-[#aeaeb2] hover:text-white'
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
                          ? 'bg-[#0a84ff] text-white'
                          : 'bg-[#262b35] text-[#8e8e93] hover:text-white'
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
                    className="rounded-lg bg-[#262b35] hover:bg-[#3a3a3c] px-2.5 py-1.5 text-[12px] text-[#0a84ff] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <ImagePlus className="h-3.5 w-3.5" /> Pagina
                  </button>
                </div>
              </div>

              <button
                type="button"
                onClick={() => void processImageDraftsHybrid(pages, origFileName)}
                className="w-full h-[50px] rounded-[14px] bg-[#0a84ff] hover:bg-[#2191ff] text-[16px] font-semibold text-white transition cursor-pointer"
              >
                Continua ({pages.length} {pages.length === 1 ? 'pagina' : 'pagine'})
              </button>
            </div>
          )}

          {/* ==================== STEP 2.5: ANALISI IN CORSO ==================== */}
          {stage === 'analyzing' && (
            <div className="py-12 flex flex-col items-center justify-center text-center space-y-4">
              <Loader2 className="h-8 w-8 animate-spin text-[#0a84ff]" />
              <div className="space-y-1">
                <div className="text-[15px] font-semibold text-white">{progressLabel}</div>
                <p className="text-[12px] text-[#8e8e93] max-w-xs">
                  {strictLocalOnly
                    ? 'Modalità Solo Locale attiva sul dispositivo.'
                    : 'Lettura privata sul dispositivo.'}
                </p>
              </div>
              <div className="w-full max-w-[240px] h-1.5 rounded-full bg-white/10 overflow-hidden">
                <div
                  className="h-full rounded-full bg-[#0a84ff] transition-all duration-300"
                  style={{ width: `${Math.max(8, Math.min(100, progressPct))}%` }}
                />
              </div>
            </div>
          )}

          {/* ==================== STEP BATCH: CODA MULTI-FILE ==================== */}
          {stage === 'batch' && batchState && (
            <div className="space-y-4">
              <div className="rounded-[14px] bg-[#262b35] p-4 space-y-3">
                <div className="flex items-center gap-3">
                  {batchState.running ? (
                    <Loader2 className="h-5 w-5 animate-spin text-[#0a84ff] shrink-0" />
                  ) : (
                    <Layers className="h-5 w-5 text-[#30d158] shrink-0" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="text-[15px] font-semibold text-white">
                      {batchState.running
                        ? `File ${batchState.processed + 1} di ${batchState.total}`
                        : `Completati ${batchState.processed} di ${batchState.total}`}
                    </div>
                    <div className="text-[12px] text-[#8e8e93] truncate">
                      {batchState.running
                        ? `${batchState.currentFileName} · ${batchState.currentStepLabel}`
                        : 'Tutti i file sicuri sono già archiviati.'}
                    </div>
                  </div>
                </div>

                <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-[#0a84ff] transition-all duration-300"
                    style={{
                      width: `${Math.max(
                        5,
                        Math.round((batchState.processed / Math.max(1, batchState.total)) * 100)
                      )}%`,
                    }}
                  />
                </div>

                <div className="grid grid-cols-3 gap-2 pt-1 text-center">
                  <div className="rounded-xl bg-[#111318] p-2.5">
                    <div className="text-[18px] font-bold text-[#30d158]">
                      {batchState.archivedLocal}
                    </div>
                    <div className="text-[11px] text-[#8e8e93]">Locale</div>
                  </div>
                  <div className="rounded-xl bg-[#111318] p-2.5">
                    <div className="text-[18px] font-bold text-[#0a84ff]">
                      {batchState.archivedEscalated}
                    </div>
                    <div className="text-[11px] text-[#8e8e93]">OCR Drive</div>
                  </div>
                  <div className="rounded-xl bg-[#111318] p-2.5">
                    <div className="text-[18px] font-bold text-[#ff9f0a]">
                      {batchExceptions.length}
                    </div>
                    <div className="text-[11px] text-[#8e8e93]">Da confermare</div>
                  </div>
                </div>
                {syncFinanceExcel && (
                  <div className="rounded-xl bg-[#111318] px-3 py-2 flex items-center justify-between text-[12px]">
                    <span className="text-[#8e8e93] flex items-center gap-1.5">
                      <Wallet className="h-3.5 w-3.5 text-[#ff9f0a]" />
                      Registrati su Excel Finanze
                    </span>
                    <span className="font-semibold text-[#30d158]">
                      {batchState.excelAddedCount} moviment{batchState.excelAddedCount === 1 ? 'o' : 'i'}
                    </span>
                  </div>
                )}
              </div>

              {!batchState.running && batchExceptions.length > 0 && (
                <div className="space-y-2.5">
                  <div className="px-1 text-[12px] font-medium uppercase tracking-wider text-[#8e8e93]">
                    Richiedono conferma ({batchExceptions.length})
                  </div>
                  <div className="rounded-[12px] bg-[#262b35] overflow-hidden divide-y divide-white/[0.08] max-h-52 overflow-y-auto">
                    {batchExceptions.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => openBatchExceptionForConfirm(item)}
                        className="w-full px-4 py-3 text-left flex items-center justify-between gap-3 hover:bg-white/[0.04] transition cursor-pointer"
                      >
                        <div className="min-w-0">
                          <div className="text-[14px] font-medium text-white truncate">
                            {item.origFileName}
                          </div>
                          <div className="text-[12px] text-[#8e8e93] truncate">
                            {formatFolderLabel(item.analysis.targetFolder)}
                          </div>
                        </div>
                        <ChevronRight className="h-4 w-4 text-[#ff9f0a] shrink-0" />
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => openBatchExceptionForConfirm(batchExceptions[0])}
                    className="w-full h-[50px] rounded-[14px] bg-[#ff9f0a] hover:bg-[#ffb340] text-[16px] font-semibold text-black transition cursor-pointer"
                  >
                    Conferma eccezioni ({batchExceptions.length})
                  </button>
                </div>
              )}

              {batchState.errors.length > 0 && (
                <div className="rounded-xl bg-[#ff453a]/15 p-3 text-[12px] text-[#ff9f9a] space-y-1">
                  {batchState.errors.map((e, i) => (
                    <div key={i}>• {e}</div>
                  ))}
                </div>
              )}

              {!batchState.running && (
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={resetForNextScan}
                    className="w-full h-[46px] rounded-[14px] bg-[#262b35] hover:bg-[#3a3a3c] text-[15px] font-medium text-white transition cursor-pointer"
                  >
                    Scansiona altri file
                  </button>
                  <button
                    type="button"
                    onClick={handleCloseModal}
                    className="w-full h-[50px] rounded-[14px] bg-[#0a84ff] hover:bg-[#2191ff] text-[16px] font-semibold text-white transition cursor-pointer"
                  >
                    Fine
                  </button>
                </div>
              )}
            </div>
          )}

          {/* ==================== STEP 3 (AUTO DONE) ==================== */}
          {stage === 'done' && autoDoneInfo && (
            <div className="py-4 space-y-5">
              <div className="flex flex-col items-center text-center space-y-3">
                <div className="h-16 w-16 rounded-full bg-[#30d158]/15 flex items-center justify-center">
                  <Check className="h-8 w-8 text-[#30d158]" />
                </div>
                <div className="space-y-1">
                  <h4 className="text-[20px] font-semibold text-white">Archiviato</h4>
                  <p className="text-[13px] text-[#8e8e93]">
                    {formatFolderLabel(autoDoneInfo.targetFolder)} ·{' '}
                    <span className={srcMeta.color}>{srcMeta.text}</span>
                  </p>
                </div>
                <div className="w-full rounded-[12px] bg-[#262b35] px-3.5 py-2.5 text-[12px] font-mono text-[#aeaeb2] break-all">
                  {autoDoneInfo.fileName}
                </div>

                {/* Riepilogo esplicito: cosa è successo su Drive & su Excel Finanze */}
                <div className="w-full rounded-[12px] bg-[#262b35] overflow-hidden divide-y divide-white/[0.08] text-left">
                  <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                    <span className="text-[13px] text-[#8e8e93]">Google Drive</span>
                    <span className="text-[13px] font-medium text-[#30d158]">
                      Archiviato ✓
                    </span>
                  </div>
                  <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                    <span className="text-[13px] text-[#8e8e93]">Excel Finanze</span>
                    {autoDoneInfo.excelStatus === 'added' ? (
                      <span className="text-[13px] font-semibold text-[#30d158]">
                        {autoDoneInfo.isIncome ? '+' : '-'}€ {autoDoneInfo.amount.toFixed(2).replace('.', ',')} aggiunto ✓
                      </span>
                    ) : autoDoneInfo.excelStatus === 'skipped_duplicate' ? (
                      <span className="text-[12px] font-medium text-[#64d2ff]">
                        Già sul conto (solo PDF)
                      </span>
                    ) : autoDoneInfo.excelStatus === 'skipped_card' ? (
                      <span className="text-[12px] font-medium text-[#aeaeb2]">
                        Carta/POS (solo PDF)
                      </span>
                    ) : (
                      <span className="text-[12px] font-medium text-[#8e8e93]">
                        Non modificato (solo PDF)
                      </span>
                    )}
                  </div>
                  {autoDoneInfo.excelStatus === 'added' && (
                    <div className="px-3.5 py-2 text-[12px] text-[#aeaeb2] flex items-center justify-between gap-2">
                      <span className="truncate">{autoDoneInfo.merchant}</span>
                      <span className="text-[#ff9f0a] shrink-0">
                        {autoDoneInfo.isIncome ? 'Entrate' : autoDoneInfo.excelCategory}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              <div className="space-y-2.5 pt-2">
                <button
                  type="button"
                  onClick={resetForNextScan}
                  className="w-full h-[50px] rounded-[14px] bg-[#0a84ff] hover:bg-[#2191ff] text-[16px] font-semibold text-white transition cursor-pointer"
                >
                  Scansiona un altro
                </button>
                <button
                  type="button"
                  disabled={undoingAuto}
                  onClick={handleUndoAutoCommit}
                  className="w-full h-[44px] rounded-[14px] bg-[#262b35] hover:bg-[#3a3a3c] text-[15px] font-medium text-[#ff453a] inline-flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                >
                  {undoingAuto ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <RotateCcw className="h-4 w-4" />
                  )}
                  Annulla archiviazione
                </button>
              </div>
            </div>
          )}

          {/* ==================== STEP 3: CONFERMA (STILE APPLE iOS) ==================== */}
          {stage === 'confirm' && analysis && (
            <form id="scanner-confirm-form" onSubmit={handleCommit} className="space-y-5">
              {/* Card Riepilogo Compatta (unico blocco al posto dei due banner giganti) */}
              <div className="rounded-[12px] bg-[#262b35] p-3.5 flex items-center gap-3">
                <div className="h-11 w-11 rounded-[10px] bg-[#0a84ff]/15 flex items-center justify-center shrink-0">
                  <FileText className="h-5 w-5 text-[#0a84ff]" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[15px] font-semibold text-white truncate">
                      {editMerchant || analysis.docKindLabel}
                    </span>
                    {analysis.duplicateFound ? (
                      <span className="shrink-0 text-[11px] font-medium px-2 py-0.5 rounded-full bg-[#30d158]/15 text-[#30d158]">
                        Già sul conto
                      </span>
                    ) : editAddToExcel && parsedEditAmt <= 0 ? (
                      <span className="shrink-0 text-[11px] font-medium px-2 py-0.5 rounded-full bg-[#ff9f0a]/15 text-[#ff9f0a]">
                        Manca importo
                      </span>
                    ) : editAddToExcel ? (
                      <span className="shrink-0 text-[11px] font-medium px-2 py-0.5 rounded-full bg-[#30d158]/15 text-[#30d158]">
                        Contanti · € {parsedEditAmt.toFixed(2).replace('.', ',')}
                      </span>
                    ) : syncFinanceExcel && analysis.docKind === 'scontrino' && parsedEditAmt <= 0 ? (
                      <span className="shrink-0 text-[11px] font-medium px-2 py-0.5 rounded-full bg-[#ff9f0a]/15 text-[#ff9f0a]">
                        Verifica pagamento
                      </span>
                    ) : (
                      <span className="shrink-0 text-[11px] font-medium px-2 py-0.5 rounded-full bg-white/10 text-[#aeaeb2]">
                        Solo PDF
                      </span>
                    )}
                  </div>
                  <div className="text-[12px] text-[#8e8e93] mt-0.5 flex items-center gap-1.5 flex-wrap">
                    <span>PDF {pdfSizeKB} KB</span>
                    <span>·</span>
                    <span className={`inline-flex items-center gap-1 ${srcMeta.color}`}>
                      <Lock className="h-3 w-3" /> {srcMeta.text}
                    </span>
                  </div>
                </div>
              </div>

              {/* Sezione Archiviazione (sempre in primo piano: Cartella + Data) */}
              <div className="space-y-2">
                <div className="px-1 text-[12px] font-medium uppercase tracking-wider text-[#8e8e93]">
                  Archiviazione
                </div>
                <div className="rounded-[12px] bg-[#262b35] overflow-hidden divide-y divide-white/[0.08]">
                  <div className="px-3.5 py-2.5 flex items-center justify-between gap-3">
                    <span className="text-[15px] text-white shrink-0">Cartella</span>
                    <select
                      value={editFolder}
                      onChange={(e) => setEditFolder(e.target.value)}
                      className="min-w-0 max-w-[215px] bg-transparent text-right text-[15px] text-[#0a84ff] focus:outline-none truncate cursor-pointer"
                    >
                      {!foldersList.includes(editFolder) && editFolder && (
                        <option value={editFolder} className="bg-[#262b35] text-white">
                          {formatFolderLabel(editFolder)}
                        </option>
                      )}
                      {foldersList.map((f) => (
                        <option key={f} value={f} className="bg-[#262b35] text-white">
                          {formatFolderLabel(f)}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="px-3.5 py-2.5 flex items-center justify-between gap-3">
                    <span className="text-[15px] text-white shrink-0">Data</span>
                    <input
                      type="date"
                      required
                      value={editDate}
                      onChange={(e) => setEditDate(e.target.value)}
                      className="bg-transparent text-right text-[15px] text-[#aeaeb2] focus:text-white focus:outline-none min-w-0 max-w-[165px]"
                    />
                  </div>
                </div>
              </div>

              {/* Sezione Finanze Adattiva:
                  - Su Scontrini/Buste Paga con sync attivo -> Segmented Control Carta/Contanti
                  - Su tutti gli altri documenti (o sync spento) -> singolo toggle discreto spento */}
              {syncFinanceExcel &&
              (analysis.docKind === 'scontrino' || analysis.docKind === 'busta_paga') ? (
                <div className="space-y-2">
                  <div className="px-1 text-[12px] font-medium uppercase tracking-wider text-[#8e8e93]">
                    Pagamento · Excel Finanze
                  </div>
                  <div className="grid grid-cols-2 rounded-[10px] bg-white/[0.1] p-[2px] text-[13px] font-semibold">
                    <button
                      type="button"
                      onClick={() => setEditAddToExcel(false)}
                      className={`py-1.5 rounded-[8px] transition cursor-pointer ${
                        !editAddToExcel
                          ? 'bg-[#636366] text-white shadow'
                          : 'text-[#aeaeb2] hover:text-white'
                      }`}
                    >
                      Carta / Banca
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditAddToExcel(true);
                        setTimeout(() => amountInputRef.current?.focus(), 60);
                      }}
                      className={`py-1.5 rounded-[8px] transition cursor-pointer ${
                        editAddToExcel
                          ? 'bg-[#636366] text-white shadow'
                          : 'text-[#aeaeb2] hover:text-white'
                      }`}
                    >
                      Contanti
                    </button>
                  </div>
                  <p className="px-1 text-[12px] text-[#8e8e93] leading-snug">
                    {editAddToExcel
                      ? 'Aggiunge il movimento alle spese mensili su Excel senza toccare il saldo bancario.'
                      : 'Archivia solo il PDF su Drive. I pagamenti elettronici arrivano già dal conto.'}
                  </p>
                </div>
              ) : (
                <div className="rounded-[12px] bg-[#262b35] px-3.5 py-2.5 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Wallet className="h-4 w-4 text-[#ff9f0a] shrink-0" />
                    <span className="text-[14px] text-white truncate">Registra in Excel Finanze</span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={editAddToExcel}
                    onClick={() => {
                      const next = !editAddToExcel;
                      setEditAddToExcel(next);
                      if (next) setTimeout(() => amountInputRef.current?.focus(), 60);
                    }}
                    className={`relative inline-flex h-[31px] w-[51px] shrink-0 cursor-pointer rounded-full p-[2px] transition-colors ${
                      editAddToExcel ? 'bg-[#30d158]' : 'bg-[#39393d]'
                    }`}
                  >
                    <span
                      className={`inline-block h-[27px] w-[27px] transform rounded-full bg-white shadow transition ${
                        editAddToExcel ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>
              )}

              {editAddToExcel && (
                <div className="rounded-[12px] bg-[#262b35] overflow-hidden divide-y divide-white/[0.08]">
                  <div className="px-3.5 py-2.5 flex items-center justify-between gap-3">
                    <label className="text-[15px] text-white shrink-0">Importo</label>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setEditIsIncome((v) => !v)}
                        className={`px-2 py-0.5 rounded-md text-[12px] font-semibold cursor-pointer ${
                          editIsIncome
                            ? 'bg-[#30d158]/20 text-[#30d158]'
                            : 'bg-[#ff453a]/20 text-[#ff453a]'
                        }`}
                      >
                        {editIsIncome ? '+ Entrata' : '- Spesa'}
                      </button>
                      <div className="flex items-center gap-1">
                        <span className="text-[15px] text-[#8e8e93]">€</span>
                        <input
                          ref={amountInputRef}
                          required
                          inputMode="decimal"
                          placeholder="0,00"
                          value={editAmount}
                          onChange={(e) => setEditAmount(e.target.value)}
                          className="w-24 bg-transparent text-right text-[16px] font-semibold text-white placeholder-[#636366] focus:outline-none"
                        />
                      </div>
                    </div>
                  </div>

                  <div className="px-3.5 py-2.5 flex items-center justify-between gap-3">
                    <label className="text-[15px] text-white shrink-0">Esercente</label>
                    <input
                      required
                      value={editMerchant}
                      onChange={(e) => setEditMerchant(e.target.value)}
                      className="min-w-0 flex-1 bg-transparent text-right text-[15px] text-[#aeaeb2] focus:text-white focus:outline-none"
                    />
                  </div>

                  {!editIsIncome && (
                    <div className="px-3.5 py-2.5 flex items-center justify-between gap-3">
                      <label className="text-[15px] text-white shrink-0">Categoria</label>
                      <select
                        value={editCategory}
                        onChange={(e) => setEditCategory(e.target.value)}
                        className="min-w-0 max-w-[200px] bg-transparent text-right text-[15px] text-[#0a84ff] focus:outline-none cursor-pointer"
                      >
                        {categoriesList.map((c) => (
                          <option key={c} value={c} className="bg-[#262b35] text-white">
                            {c}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              )}

              {/* Riga Espandibile "Dettagli file e lettura" (chiusa di default) */}
              <div className="rounded-[12px] bg-[#262b35] overflow-hidden">
                <button
                  type="button"
                  onClick={() => setDetailsOpen((v) => !v)}
                  className="w-full px-3.5 py-2.5 flex items-center justify-between text-[14px] text-[#aeaeb2] hover:text-white transition cursor-pointer"
                >
                  <span>Dettagli file e lettura</span>
                  <ChevronRight
                    className={`h-4 w-4 transition-transform ${detailsOpen ? 'rotate-90' : ''}`}
                  />
                </button>

                {detailsOpen && (
                  <div className="border-t border-white/[0.08] px-3.5 py-3 space-y-3">
                    <div>
                      <div className="text-[11px] text-[#8e8e93] mb-1">Nome file PDF</div>
                      <input
                        required
                        value={editFileName}
                        onChange={(e) => setEditFileName(e.target.value)}
                        className="w-full rounded-lg bg-[#111318] px-2.5 py-2 text-[12px] font-mono text-[#e5e5ea] focus:outline-none border border-white/10"
                      />
                    </div>

                    {!strictLocalOnly &&
                      analysis.sourceType !== 'digital_pdf' &&
                      analysis.sourceType !== 'cloud_ocr' && (
                        <button
                          type="button"
                          disabled={retryingCloudOcr}
                          onClick={handleOptionalCloudOcrRetry}
                          className="w-full py-2 rounded-lg bg-[#111318] hover:bg-white/[0.06] text-[13px] font-medium text-[#0a84ff] inline-flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                        >
                          {retryingCloudOcr ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Cloud className="h-3.5 w-3.5" />
                          )}
                          Riprova lettura con OCR Drive
                        </button>
                      )}

                    {analysis.ocrPreview && (
                      <div className="text-[11px] font-mono text-[#8e8e93] bg-[#111318] rounded-lg p-2.5 leading-relaxed break-words">
                        {analysis.ocrPreview}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </form>
          )}
        </div>

        {/* Pop-up dal basso NON sovrapposto (docked nel footer flex quando finisce la lettura) */}
        {autoDoneInfo && stage === 'pick' && (
          <div className="animate-scanner-slide-up border-t border-white/[0.1] bg-[#171a21] px-4 pt-3 pb-4 shrink-0 space-y-2.5">
            <div className="flex items-start justify-between gap-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="h-8 w-8 rounded-full bg-[#30d158]/20 flex items-center justify-center shrink-0">
                  <Check className="h-4 w-4 text-[#30d158]" />
                </div>
                <div className="min-w-0">
                  <div className="text-[14px] font-semibold text-white truncate">
                    File caricato in {formatFolderLabel(autoDoneInfo.targetFolder)}
                  </div>
                  <div className="text-[11px] text-[#8e8e93] flex items-center gap-1.5 flex-wrap">
                    <span className={srcMeta.color}>{srcMeta.text}</span>
                    <span>·</span>
                    <span className="font-mono text-[#aeaeb2] truncate max-w-[200px]">
                      {autoDoneInfo.fileName}
                    </span>
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setAutoDoneInfo(null)}
                aria-label="Chiudi notifica"
                className="h-6 w-6 rounded-full bg-white/[0.08] hover:bg-white/[0.15] flex items-center justify-center text-[#8e8e93] hover:text-white shrink-0 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="rounded-[10px] bg-[#111318] px-3 py-2 flex items-center justify-between gap-2 text-[12px]">
              <span className="text-[#8e8e93]">Excel Finanze</span>
              {autoDoneInfo.excelStatus === 'added' ? (
                <span className="font-semibold text-[#30d158] truncate">
                  {autoDoneInfo.isIncome ? '+' : '-'}€ {autoDoneInfo.amount.toFixed(2).replace('.', ',')} aggiunto ✓ · {autoDoneInfo.merchant} ({autoDoneInfo.isIncome ? 'Entrate' : autoDoneInfo.excelCategory})
                </span>
              ) : autoDoneInfo.excelStatus === 'skipped_duplicate' ? (
                <span className="font-medium text-[#64d2ff]">
                  Già sul conto (solo PDF)
                </span>
              ) : autoDoneInfo.excelStatus === 'skipped_card' ? (
                <span className="font-medium text-[#aeaeb2]">
                  Carta/POS (solo PDF)
                </span>
              ) : (
                <span className="font-medium text-[#8e8e93]">
                  Non modificato (solo PDF)
                </span>
              )}
            </div>

            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                disabled={undoingAuto}
                onClick={handleUndoAutoCommit}
                className="rounded-lg bg-[#ff453a]/15 hover:bg-[#ff453a]/25 px-3 py-1.5 text-[12px] font-medium text-[#ff453a] inline-flex items-center gap-1 transition cursor-pointer disabled:opacity-50"
              >
                {undoingAuto ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="h-3.5 w-3.5" />
                )}
                Annulla
              </button>
              <button
                type="button"
                onClick={handleCloseModal}
                className="rounded-lg bg-[#0a84ff]/15 hover:bg-[#0a84ff]/25 px-3 py-1.5 text-[12px] font-semibold text-[#0a84ff] transition cursor-pointer"
              >
                Torna alla Dashboard
              </button>
            </div>
          </div>
        )}

        {/* Barra CTA fissa in basso per la schermata Conferma */}
        {stage === 'confirm' && analysis && (
          <div className="px-4 pt-3 pb-5 border-t border-white/[0.06] bg-[#1d2129] shrink-0">
            <button
              type="submit"
              form="scanner-confirm-form"
              disabled={submitting}
              className="w-full h-[52px] rounded-full bg-[#6dd5be] hover:bg-[#82e2cc] disabled:opacity-60 text-[15px] font-semibold text-[#00382e] inline-flex items-center justify-center gap-2 transition cursor-pointer"
            >
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" /> Archiviazione...
                </>
              ) : activeBatchExceptionId && batchExceptions.length > 1 ? (
                `Archivia e Prossima (${batchExceptions.length - 1} rim.)`
              ) : editAddToExcel && parsedEditAmt > 0 ? (
                `Archivia e registra € ${parsedEditAmt.toFixed(2).replace('.', ',')}`
              ) : (
                'Archivia su Drive'
              )}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
