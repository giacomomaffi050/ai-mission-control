import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  CheckCircle2,
  Crop,
  Eye,
  FileText,
  FileUp,
  FolderOpen,
  ImagePlus,
  Loader2,
  Maximize2,
  RotateCw,
  Sparkles,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import { analyzeScanRemote, commitScanRemote } from '../api/hubClient';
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
import type { HubCredentials, HubState, ScanAnalysisResult } from '../types';

interface ScannedPageDraft {
  id: string;
  file: File;
  rotation: number;
  sourceCanvas: HTMLCanvasElement;
  sourcePreviewUrl: string;
  corners: QuadCorners;
  filter: ScanFilterMode;
}

interface ScannerModalProps {
  creds: HubCredentials;
  onClose: () => void;
  onCompleted: (newState: HubState, toastMessage: string) => void;
}

type ModalStage = 'pick' | 'crop' | 'analyzing' | 'confirm';

export default function ScannerModal({ creds, onClose, onCompleted }: ScannerModalProps) {
  const [stage, setStage] = useState<ModalStage>('pick');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Multi-page image scanner state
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
  const [foldersList, setFoldersList] = useState<string[]>([]);
  const [categoriesList, setCategoriesList] = useState<string[]>([]);

  const [editFileName, setEditFileName] = useState('');
  const [editFolder, setEditFolder] = useState('');
  const [editDate, setEditDate] = useState('');
  const [editMerchant, setEditMerchant] = useState('');
  const [editAmount, setEditAmount] = useState('');
  const [editIsIncome, setEditIsIncome] = useState(false);
  const [editAddToExcel, setEditAddToExcel] = useState(false);
  const [editCategory, setEditCategory] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const addPageInputRef = useRef<HTMLInputElement | null>(null);
  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const cropBoxRef = useRef<HTMLDivElement | null>(null);

  const activePage = pages[activeIdx] || null;

  // Live preview del documento raddrizzato quando l'utente commuta su "Anteprima Scanner"
  const liveWarpedPreviewUrl = useMemo(() => {
    if (!activePage || viewMode !== 'preview') return '';
    try {
      return warpAndEnhanceDocument(activePage.sourceCanvas, activePage.corners, activePage.filter).dataUrl;
    } catch {
      return activePage.sourcePreviewUrl;
    }
  }, [activePage, viewMode]);

  const appendImageFiles = async (fileList: FileList | File[]) => {
    const arr = Array.from(fileList).filter(f => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name));
    if (arr.length === 0) return;
    setErrorMsg(null);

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
          sourcePreviewUrl: canvas.toDataURL('image/jpeg', 0.82),
          corners,
          filter: 'magic',
        });
      }

      setPages(prev => {
        const combined = [...prev, ...built];
        setActiveIdx(combined.length - built.length);
        return combined;
      });
      if (pages.length === 0 && arr[0]) {
        const stem = arr[0].name.replace(/\.[^.]+$/, '');
        setOrigFileName(`${stem}.pdf`);
      }
      setViewMode('corners');
      setStage('crop');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Impossibile caricare la foto selezionata.');
    }
  };

  const handleDirectPdfSelected = async (file: File | undefined) => {
    if (!file) return;
    setErrorMsg(null);
    setOrigFileName(file.name);
    setStage('analyzing');

    try {
      const { pdfBase64: b64, byteLength } = await fileToBase64Pdf(file);
      setPdfBase64(b64);
      setPdfSizeKB(Math.max(1, Math.round(byteLength / 1024)));
      await runCloudOcrAnalysis(b64, file.name);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Errore caricamento PDF.');
      setStage('pick');
    }
  };

  const rotateActivePage = async () => {
    if (!activePage) return;
    const nextRot = (activePage.rotation + 90) % 360;
    const canvas = await loadImageToCanvas(activePage.file, nextRot);
    const corners = detectDocumentCorners(canvas);
    setPages(prev =>
      prev.map((p, i) =>
        i === activeIdx
          ? {
              ...p,
              rotation: nextRot,
              sourceCanvas: canvas,
              sourcePreviewUrl: canvas.toDataURL('image/jpeg', 0.82),
              corners,
            }
          : p
      )
    );
  };

  const updateActiveFilter = (filter: ScanFilterMode) => {
    setPages(prev => prev.map((p, i) => (i === activeIdx ? { ...p, filter } : p)));
  };

  const resetActiveCornersFull = () => {
    setPages(prev => prev.map((p, i) => (i === activeIdx ? { ...p, corners: defaultFullQuad(0.015) } : p)));
  };

  const removeActivePage = () => {
    if (pages.length <= 1) {
      setPages([]);
      setStage('pick');
      return;
    }
    setPages(prev => prev.filter((_, i) => i !== activeIdx));
    setActiveIdx(prev => Math.max(0, prev - 1));
  };

  const handlePointerMoveCorner = useCallback(
    (clientX: number, clientY: number) => {
      if (draggingCorner === null || !cropBoxRef.current) return;
      const rect = cropBoxRef.current.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const nx = Math.max(0.005, Math.min(0.995, (clientX - rect.left) / rect.width));
      const ny = Math.max(0.005, Math.min(0.995, (clientY - rect.top) / rect.height));

      setPages(prev =>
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

  const buildPdfAndAnalyze = async () => {
    if (pages.length === 0) return;
    setErrorMsg(null);
    setStage('analyzing');

    try {
      // Lascia un frame alla UI per mostrare lo stato di elaborazione
      await new Promise(r => setTimeout(r, 40));
      const processed = pages.map(pg => warpAndEnhanceDocument(pg.sourceCanvas, pg.corners, pg.filter));
      const { pdfBase64: b64, byteLength } = await buildPdfBase64FromJpegPages(processed);
      setPdfBase64(b64);
      setPdfSizeKB(Math.max(1, Math.round(byteLength / 1024)));
      await runCloudOcrAnalysis(b64, origFileName);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Errore durante la generazione del PDF.');
      setStage('crop');
    }
  };

  const runCloudOcrAnalysis = async (b64: string, sourceName: string) => {
    try {
      const res = await analyzeScanRemote(creds, b64, sourceName);
      const a = res.analysis;
      setAnalysis(a);
      setFoldersList(res.availableFolders);
      setCategoriesList(res.availableCategories);

      setEditFileName(a.proposedFileName);
      setEditFolder(a.targetFolder);
      setEditDate(a.docDate);
      setEditMerchant(a.merchant);
      setEditAmount(a.amount > 0 ? a.amount.toFixed(2) : '');
      setEditIsIncome(a.isIncome);
      setEditAddToExcel(a.shouldAddToExcel);
      setEditCategory(a.excelCategory || res.availableCategories[0] || '');
      setStage('confirm');
    } catch (err) {
      setErrorMsg(
        `Analisi OCR cloud fallita: ${err instanceof Error ? err.message : String(err)}`
      );
      setStage(pages.length > 0 ? 'crop' : 'pick');
    }
  };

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
      });
      onCompleted(res.state, res.message);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Errore salvataggio su Drive.');
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-2 sm:p-4">
      <div className="w-full max-w-2xl rounded-3xl border border-white/12 bg-slate-900 shadow-2xl flex flex-col max-h-[94dvh] overflow-hidden">
        {/* Header Modale */}
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="h-9 w-9 rounded-xl bg-gradient-to-br from-emerald-500 to-indigo-500 flex items-center justify-center">
              <Camera className="h-4 w-4 text-white" />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-semibold text-white">
                Scanner Documenti, Scontrini & Upload PDF
              </h3>
              <p className="text-[11px] text-slate-400">
                Ritaglio PDF 100% locale · OCR privato Drive · Riconciliazione Contanti
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl p-2 text-slate-400 hover:bg-white/10 hover:text-white transition cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Corpo Scorrevole */}
        <div className="p-5 overflow-y-auto space-y-4 flex-1">
          {errorMsg && (
            <div className="rounded-2xl border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs text-rose-200 flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* STEP 1: SCELTA FOTO O PDF */}
          {stage === 'pick' && (
            <div
              className="space-y-3 py-2"
              onDragOver={e => e.preventDefault()}
              onDrop={e => {
                e.preventDefault();
                const files = Array.from(e.dataTransfer.files || []);
                const pdf = files.find(f => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'));
                if (pdf) {
                  void handleDirectPdfSelected(pdf);
                } else if (files.length > 0) {
                  void appendImageFiles(files);
                }
              }}
            >
              <input
                ref={photoInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={e => {
                  if (e.target.files?.length) void appendImageFiles(e.target.files);
                  e.target.value = '';
                }}
              />

              <button
                type="button"
                onClick={() => photoInputRef.current?.click()}
                className="w-full rounded-2xl border border-emerald-500/30 bg-gradient-to-br from-emerald-500/15 to-indigo-500/15 hover:from-emerald-500/25 hover:to-indigo-500/25 p-6 text-left transition cursor-pointer group"
              >
                <div className="flex items-center gap-4">
                  <div className="h-12 w-12 rounded-2xl bg-emerald-500/20 border border-emerald-400/30 flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                    <Camera className="h-6 w-6 text-emerald-300" />
                  </div>
                  <div>
                    <div className="text-sm sm:text-base font-semibold text-white">
                      Scatta Foto o Scegli dalla Galleria
                    </div>
                    <div className="text-xs text-slate-300 mt-1 leading-relaxed">
                      Ideale per <strong>scontrini</strong>, <strong>referti cartacei</strong> o <strong>documenti</strong> (anche multipagina): raddrizza i bordi, rimuove le ombre come CamScanner e crea il PDF.
                    </div>
                  </div>
                </div>
              </button>

              <input
                ref={pdfInputRef}
                type="file"
                accept="application/pdf,.pdf"
                className="hidden"
                onChange={e => {
                  void handleDirectPdfSelected(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />

              <button
                type="button"
                onClick={() => pdfInputRef.current?.click()}
                className="w-full rounded-2xl border border-white/10 bg-white/[0.04] hover:bg-white/[0.08] p-5 text-left transition cursor-pointer group"
              >
                <div className="flex items-center gap-4">
                  <div className="h-12 w-12 rounded-2xl bg-indigo-500/15 border border-indigo-400/25 flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                    <FileUp className="h-6 w-6 text-indigo-300" />
                  </div>
                  <div>
                    <div className="text-sm sm:text-base font-semibold text-white">
                      Carica un File PDF già pronto
                    </div>
                    <div className="text-xs text-slate-400 mt-1 leading-relaxed">
                      Hai scaricato una <strong>busta paga</strong>, degli <strong>esami del sangue</strong> o una <strong>fattura</strong> in PDF? Caricalo qui: lo rinomina e lo archivia nella cartella esatta.
                    </div>
                  </div>
                </div>
              </button>
            </div>
          )}

          {/* STEP 2: RITAGLIO PROSPETTICO 4 ANGOLI & FILTRO NITIDO ("CAMSCANNER") */}
          {stage === 'crop' && activePage && (
            <div className="space-y-4">
              {/* Switch Ritaglia Bordi vs Anteprima Scanner */}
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

              {/* Area Immagine Interattiva */}
              <div className="rounded-2xl bg-slate-950 border border-white/10 p-3 flex justify-center items-center min-h-[280px]">
                {viewMode === 'corners' ? (
                  <div
                    ref={cropBoxRef}
                    onPointerMove={e => {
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

                    {/* Poligono SVG di ritaglio */}
                    <svg
                      viewBox="0 0 100 100"
                      preserveAspectRatio="none"
                      className="absolute inset-0 w-full h-full pointer-events-none"
                    >
                      <polygon
                        points={activePage.corners.map(c => `${c.x * 100},${c.y * 100}`).join(' ')}
                        fill="rgba(16, 185, 129, 0.16)"
                        stroke="#34d399"
                        strokeWidth="0.9"
                      />
                    </svg>

                    {/* 4 Maniglie Angoli Trascinabili col dito o mouse */}
                    {activePage.corners.map((pt, cIdx) => (
                      <div
                        key={cIdx}
                        onPointerDown={e => {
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

              {/* Scelta Filtro Scanner */}
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5">
                  {(
                    [
                      ['magic', '✨ Nitido (Magic)'],
                      ['bw', '🖤 B/N Scontrino'],
                      ['color', '🎨 Foto Colore'],
                    ] as [ScanFilterMode, string][]
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => {
                        updateActiveFilter(mode);
                        setViewMode('preview');
                      }}
                      className={`rounded-xl px-3 py-1.5 text-xs font-medium border transition cursor-pointer ${
                        activePage.filter === mode
                          ? 'bg-emerald-500/20 border-emerald-400/50 text-emerald-200'
                          : 'bg-white/[0.03] border-white/10 text-slate-400 hover:text-white'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {/* Paginazione Multipagina */}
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
                    onChange={e => {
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
                onClick={buildPdfAndAnalyze}
                className="w-full rounded-2xl bg-gradient-to-r from-emerald-500 to-indigo-500 hover:from-emerald-400 hover:to-indigo-400 py-3.5 text-sm font-semibold text-white shadow-lg flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <Sparkles className="h-4 w-4" />
                Crea PDF ({pages.length} {pages.length === 1 ? 'pagina' : 'pagine'}) e Leggi Dati →
              </button>
            </div>
          )}

          {/* STEP 2.5: CARICAMENTO OCR IN CORSO */}
          {stage === 'analyzing' && (
            <div className="py-14 flex flex-col items-center justify-center text-center space-y-3">
              <div className="h-14 w-14 rounded-2xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center">
                <Loader2 className="h-7 w-7 animate-spin text-indigo-400" />
              </div>
              <div className="text-sm font-semibold text-white">
                Lettura OCR privata e controllo Excel Finanze in corso...
              </div>
              <p className="text-xs text-slate-400 max-w-sm">
                Il PDF ({pdfSizeKB} KB) viene analizzato direttamente nel tuo Google Drive personale senza cedere dati a terzi.
              </p>
            </div>
          )}

          {/* STEP 3: CONFERMA INTELLIGENTE (CARTELLA + NOME + CONTANTI EXCEL) */}
          {stage === 'confirm' && analysis && (
            <form onSubmit={handleCommit} className="space-y-4">
              {/* Banner Esito Analisi + Check Duplicati */}
              <div
                className={`rounded-2xl border p-4 space-y-1.5 ${
                  analysis.duplicateFound
                    ? 'border-emerald-500/35 bg-emerald-950/30'
                    : editAddToExcel
                    ? 'border-amber-500/40 bg-amber-950/30'
                    : 'border-indigo-500/30 bg-indigo-950/25'
                }`}
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-0.5 text-xs font-semibold text-white">
                    <FileText className="h-3.5 w-3.5 text-emerald-400" />
                    {analysis.docKindLabel} · PDF {pdfSizeKB} KB
                  </span>
                  {analysis.paymentMethod !== 'SCONOSCIUTO' && (
                    <span className="text-[11px] font-medium text-slate-300">
                      Metodo rilevato: <strong>{analysis.paymentMethod}</strong>
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-200 leading-relaxed">{analysis.advice}</p>
              </div>

              {/* Campi File & Destinazione Drive */}
              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-medium text-slate-400 mb-1">
                    Nome File PDF Finale (Search-First)
                  </label>
                  <input
                    required
                    value={editFileName}
                    onChange={e => setEditFileName(e.target.value)}
                    className="w-full rounded-xl border border-white/12 bg-slate-950 px-3.5 py-2.5 text-xs sm:text-sm font-mono text-emerald-300 focus:border-indigo-500 focus:outline-none"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-400 mb-1 flex items-center gap-1">
                      <FolderOpen className="h-3.5 w-3.5 text-indigo-400" /> Cartella Google Drive
                    </label>
                    <select
                      value={editFolder}
                      onChange={e => setEditFolder(e.target.value)}
                      className="w-full rounded-xl border border-white/12 bg-slate-950 px-3 py-2.5 text-xs sm:text-sm text-white focus:border-indigo-500 focus:outline-none"
                    >
                      {!foldersList.includes(editFolder) && editFolder && (
                        <option value={editFolder}>{editFolder}</option>
                      )}
                      {foldersList.map(f => (
                        <option key={f} value={f}>
                          {f}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-400 mb-1">Data Documento</label>
                    <input
                      type="date"
                      required
                      value={editDate}
                      onChange={e => setEditDate(e.target.value)}
                      className="w-full rounded-xl border border-white/12 bg-slate-950 px-3 py-2.5 text-xs sm:text-sm text-white focus:border-indigo-500 focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              {/* Box Registrazione Spesa / Entrata in Contanti sull'Excel */}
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
                    onClick={() => setEditAddToExcel(v => !v)}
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
                        onChange={e => setEditMerchant(e.target.value)}
                        className="w-full rounded-xl border border-white/12 bg-slate-900 px-3 py-2 text-xs text-white"
                      />
                    </div>

                    <div>
                      <label className="block text-xs text-slate-400 mb-1">Importo (€)</label>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => setEditIsIncome(v => !v)}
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
                          onChange={e => setEditAmount(e.target.value)}
                          className="w-full rounded-xl border border-white/12 bg-slate-900 px-3 py-2 text-xs text-white font-semibold"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs text-slate-400 mb-1">Categoria Excel</label>
                      <select
                        value={editCategory}
                        onChange={e => setEditCategory(e.target.value)}
                        disabled={editIsIncome}
                        className="w-full rounded-xl border border-white/12 bg-slate-900 px-3 py-2 text-xs text-white disabled:opacity-50"
                      >
                        {categoriesList.map(c => (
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
                    Mostra estratto testo letto dall&apos;OCR
                  </summary>
                  <p className="mt-1.5 rounded-xl bg-slate-950 p-2.5 font-mono text-slate-400 leading-relaxed">
                    {analysis.ocrPreview}
                  </p>
                </details>
              )}

              <div className="flex items-center gap-2.5 pt-1">
                {pages.length > 0 && (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => setStage('crop')}
                    className="rounded-xl border border-white/12 bg-white/[0.04] hover:bg-white/[0.08] px-4 py-3 text-xs font-medium text-slate-300 transition cursor-pointer"
                  >
                    ← Ritaglia
                  </button>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="flex-1 rounded-2xl bg-gradient-to-r from-emerald-500 to-indigo-500 hover:from-emerald-400 hover:to-indigo-400 disabled:opacity-60 py-3 px-4 text-xs sm:text-sm font-semibold text-white shadow-lg flex items-center justify-center gap-2 transition cursor-pointer"
                >
                  {submitting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <CheckCircle2 className="h-4 w-4" />
                  )}
                  {submitting
                    ? 'Archiviazione in corso...'
                    : editAddToExcel
                    ? 'Conferma: Salva PDF su Drive + Registra in Excel'
                    : 'Conferma: Archivia PDF su Google Drive'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
