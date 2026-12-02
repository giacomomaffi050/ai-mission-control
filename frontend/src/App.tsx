import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Bell,
  Bot,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cloud,
  Copy,
  Download,
  FileSpreadsheet,
  Home,
  ImageUp,
  KeyRound,
  Laptop,
  Loader2,
  LogOut,
  Play,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
  ScanLine,
  Settings,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import {
  clearStoredCredentials,
  consumeUrlSetupHash,
  fetchHubState,
  loadCachedHubState,
  loadPersistentCredentialsFallback,
  loadStoredCredentials,
  parseCredentialsFromQrPayload,
  registerNewAgentRemote,
  runAgentNowRemote,
  runCeoAuditRemote,
  saveStoredCredentials,
  toggleAgentRemote,
  undoLastOperationRemote,
} from './api/hubClient';
import type { AgentItem, AgentRun, HubCredentials, HubState } from './types';
import ScannerModal from './components/ScannerModal';

type NavSection = 'today' | 'scanner' | 'activity' | 'system';
type FilterTab = 'all' | 'cloud' | 'mac' | 'active';

const AGENT_DISPLAY_OVERRIDES: Record<string, { name: string; subtitle: string }> = {
  drive_ocr_cloud: {
    name: 'Archibo',
    subtitle: 'Legge, rinomina e ordina automaticamente i file su Google Drive',
  },
  mac_desktop_sync: {
    name: 'Swipo',
    subtitle: 'Pulisce la Scrivania del Mac e porta i file su Google Drive',
  },
};

function applyAgentDisplayOverrides(list: AgentItem[]): AgentItem[] {
  return list.map((a) => {
    const ov = AGENT_DISPLAY_OVERRIDES[a.id];
    return ov ? { ...a, name: ov.name, subtitle: ov.subtitle } : a;
  });
}

function formatItalianDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Mai eseguito';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.replace('T', ' ').slice(0, 16);

  const now = new Date();
  const isToday =
    d.getDate() === now.getDate() &&
    d.getMonth() === now.getMonth() &&
    d.getFullYear() === now.getFullYear();

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    d.getDate() === yesterday.getDate() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getFullYear() === yesterday.getFullYear();

  const hm = d.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
  if (isToday) return `Oggi, ${hm}`;
  if (isYesterday) return `Ieri, ${hm}`;
  return d.toLocaleDateString('it-IT', { day: '2-digit', month: 'short' }) + ` · ${hm}`;
}

function isMacOnline(macHeartbeatAt: string | null): boolean {
  if (!macHeartbeatAt) return false;
  const ms = new Date(macHeartbeatAt).getTime();
  if (Number.isNaN(ms)) return false;
  return Date.now() - ms <= 4 * 60 * 1000;
}

async function decodeQrFromImageFile(file: File): Promise<string | null> {
  const bitmapUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Immagine non leggibile'));
      el.src = bitmapUrl;
    });
    const maxDim = 1200;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    const imageData = ctx.getImageData(0, 0, w, h);
    const decoded = jsQR(imageData.data, w, h, { inversionAttempts: 'attemptBoth' });
    return decoded?.data || null;
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}

export default function App() {
  const [creds, setCreds] = useState<HubCredentials | null>(() => {
    return consumeUrlSetupHash() || loadStoredCredentials();
  });

  const [hubState, setHubState] = useState<HubState | null>(() => loadCachedHubState());
  const [loading, setLoading] = useState<boolean>(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; kind: 'ok' | 'warn' | 'err' } | null>(null);
  const [sysNotifEnabled, setSysNotifEnabled] = useState<boolean>(() => {
    try {
      return (
        typeof Notification !== 'undefined' &&
        Notification.permission === 'granted' &&
        localStorage.getItem('ai_mission_control_sys_notif_v1') !== '0'
      );
    } catch {
      return false;
    }
  });
  const lastSeenRunIdsRef = useRef<Record<string, string>>({});
  const lastCeoAlertStampRef = useRef<string>('');

  // Navigation (Google Health: Oggi · Scanner · Attività · Sistema)
  const [activeNav, setActiveNav] = useState<NavSection>('today');
  const [filterTab, setFilterTab] = useState<FilterTab>('all');
  const [activityAgentFilter, setActivityAgentFilter] = useState<string>('all');
  const [expandedAgents, setExpandedAgents] = useState<Record<string, boolean>>({});
  const [expandedRuns, setExpandedRuns] = useState<Record<string, boolean>>({});
  const [busyAction, setBusyAction] = useState<Record<string, string>>({});
  const [confirmUndoAgentId, setConfirmUndoAgentId] = useState<string | null>(null);

  // Modals
  const [showQrModal, setShowQrModal] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [copiedLink, setCopiedLink] = useState(false);
  const [showAddModal, setShowAddModal] = useState(false);

  // Login & QR Scanner state
  const [showManualForm, setShowManualForm] = useState(false);
  const [cameraActive, setCameraActive] = useState(false);
  const [dragOverQr, setDragOverQr] = useState(false);
  const [inputUrl, setInputUrl] = useState('');
  const [inputKey, setInputKey] = useState('');
  const [loginTesting, setLoginTesting] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanFrameRef = useRef<number | null>(null);
  const qrFileInputRef = useRef<HTMLInputElement | null>(null);

  // Plug-and-Play New Agent Wizard
  const [newAgentTemplate, setNewAgentTemplate] = useState<'mac' | 'cloud' | 'passive'>('mac');
  const [newAgentId, setNewAgentId] = useState('');
  const [newAgentName, setNewAgentName] = useState('');
  const [newAgentSub, setNewAgentSub] = useState('');
  const [newAgentSchedule, setNewAgentSchedule] = useState('Ogni giorno · 09:00');
  const [newAgentIntervalHours, setNewAgentIntervalHours] = useState<string>('24');
  const [newAgentAutoRetry, setNewAgentAutoRetry] = useState<boolean>(true);
  const [newAgentWebhookUrl, setNewAgentWebhookUrl] = useState<string>('');
  const [copiedSdkSnippet, setCopiedSdkSnippet] = useState<boolean>(false);

  const notifyUser = useCallback(
    (title: string, text: string, kind: 'ok' | 'warn' | 'err' = 'ok') => {
      const isAttention = kind === 'err' || kind === 'warn';
      const isAppVisible =
        typeof document !== 'undefined' && document.visibilityState === 'visible';

      // Fuori dall'app -> Notifica di sistema nativa (iPhone PWA / Mac)
      if (
        !isAppVisible &&
        sysNotifEnabled &&
        typeof Notification !== 'undefined' &&
        Notification.permission === 'granted'
      ) {
        try {
          new Notification(isAttention ? `⚠️ ${title}` : `✓ ${title}`, {
            body: text,
            tag: `mc_${kind}_${Date.now()}`,
          });
          return;
        } catch {
          // Fallback a notifica interna
        }
      }

      // Dentro l'app -> Notifica interna Material 3 (distinta tra Attenzione e Info)
      setToast({ text: title ? `${title} · ${text}` : text, kind });
      setTimeout(
        () => {
          setToast((prev) => (prev?.text === (title ? `${title} · ${text}` : text) ? null : prev));
        },
        isAttention ? 6000 : 4000
      );
    },
    [sysNotifEnabled]
  );

  const showToast = useCallback(
    (text: string, kind: 'ok' | 'warn' | 'err' = 'ok') => {
      notifyUser('', text, kind);
    },
    [notifyUser]
  );

  const handleToggleSystemNotifications = async () => {
    if (typeof Notification === 'undefined') {
      showToast('Notifiche di sistema non supportate su questo browser (su iPhone aggiungi l’app a Home).', 'warn');
      return;
    }
    if (sysNotifEnabled) {
      setSysNotifEnabled(false);
      try {
        localStorage.setItem('ai_mission_control_sys_notif_v1', '0');
      } catch {
        // Ignore
      }
      showToast('Notifiche di sistema disattivate', 'ok');
      return;
    }
    const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    if (perm === 'granted') {
      setSysNotifEnabled(true);
      try {
        localStorage.setItem('ai_mission_control_sys_notif_v1', '1');
      } catch {
        // Ignore
      }
      showToast('Notifiche di sistema attive su questo dispositivo', 'ok');
    } else {
      showToast('Permesso notifiche negato nelle impostazioni del browser', 'warn');
    }
  };

  useEffect(() => {
    if (creds) return;
    loadPersistentCredentialsFallback().then((recovered) => {
      if (recovered) setCreds(recovered);
    });
  }, [creds]);

  const stopCameraScanner = useCallback(() => {
    if (scanFrameRef.current !== null) {
      cancelAnimationFrame(scanFrameRef.current);
      scanFrameRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCameraActive(false);
  }, []);

  useEffect(() => {
    return () => stopCameraScanner();
  }, [stopCameraScanner]);

  const verifyAndApplyCredentials = useCallback(
    async (candidate: HubCredentials) => {
      setLoginTesting(true);
      setSyncError(null);
      try {
        const fresh = await fetchHubState(candidate);
        saveStoredCredentials(candidate);
        stopCameraScanner();
        setCreds(candidate);
        setHubState(fresh);
        showToast('Accesso effettuato! Dispositivo memorizzato.', 'ok');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setSyncError(
          msg === 'UNAUTHORIZED'
            ? 'Chiave di accesso nel QR non valida.'
            : `Impossibile contattare il Cloud Hub (${msg}).`
        );
      } finally {
        setLoginTesting(false);
      }
    },
    [showToast, stopCameraScanner]
  );

  const handleQrRawDecoded = useCallback(
    async (rawText: string) => {
      const parsed = parseCredentialsFromQrPayload(rawText);
      if (!parsed) {
        setSyncError('QR Code letto, ma non contiene credenziali AI Mission Control valide.');
        return;
      }
      await verifyAndApplyCredentials(parsed);
    },
    [verifyAndApplyCredentials]
  );

  const startCameraScanner = async () => {
    setSyncError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setSyncError('Fotocamera non supportata in questa finestra: usa "Carica Immagine QR".');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      streamRef.current = stream;
      setCameraActive(true);

      requestAnimationFrame(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play();
        }
      });

      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });

      const tick = () => {
        const vid = videoRef.current;
        if (vid && vid.readyState === vid.HAVE_ENOUGH_DATA && ctx) {
          canvas.width = vid.videoWidth;
          canvas.height = vid.videoHeight;
          ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
          const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const hit = jsQR(imgData.data, canvas.width, canvas.height, {
            inversionAttempts: 'dontInvert',
          });
          if (hit?.data) {
            stopCameraScanner();
            void handleQrRawDecoded(hit.data);
            return;
          }
        }
        scanFrameRef.current = requestAnimationFrame(tick);
      };
      scanFrameRef.current = requestAnimationFrame(tick);
    } catch {
      setSyncError('Permesso fotocamera negato o assente: puoi usare "Carica Immagine QR".');
      stopCameraScanner();
    }
  };

  const handleQrImagePicked = async (file: File | null | undefined) => {
    if (!file) return;
    setSyncError(null);
    setLoginTesting(true);
    try {
      const raw = await decodeQrFromImageFile(file);
      if (!raw) {
        setSyncError('Nessun QR Code rilevato nell’immagine selezionata.');
        setLoginTesting(false);
        return;
      }
      await handleQrRawDecoded(raw);
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Errore lettura immagine QR');
      setLoginTesting(false);
    }
  };

  const refreshState = useCallback(
    async (activeCreds?: HubCredentials, silent = false) => {
      const target = activeCreds || creds;
      if (!target) return;
      if (!silent) setLoading(true);
      setSyncError(null);
      try {
        const fresh = await fetchHubState(target);
        // Rileva nuove operazioni completate in background e invia notifica immediata
        const prevMap = lastSeenRunIdsRef.current;
        const isFirstLoad = Object.keys(prevMap).length === 0;
        for (const ag of applyAgentDisplayOverrides(fresh.agents || [])) {
          const latestRun = ag.runs?.[0];
          if (!latestRun) continue;
          if (!isFirstLoad && prevMap[ag.id] && prevMap[ag.id] !== latestRun.id) {
            const isErr = latestRun.status === 'error';
            const isWarn = latestRun.status === 'warning' || latestRun.status === 'undone';
            notifyUser(
              ag.name,
              latestRun.summary || (isErr ? 'Operazione non riuscita' : 'Operazione completata'),
              isErr ? 'err' : isWarn ? 'warn' : 'ok'
            );
          }
          prevMap[ag.id] = latestRun.id;
        }
        // Notifica CEO Supervisor se compare un nuovo avviso di attenzione
        if (fresh.ceoReport?.overallStatus === 'attention' && fresh.ceoReport.lastAuditAt) {
          if (
            lastCeoAlertStampRef.current &&
            lastCeoAlertStampRef.current !== fresh.ceoReport.lastAuditAt
          ) {
            notifyUser('CEO Supervisor', fresh.ceoReport.summary, 'warn');
          }
          lastCeoAlertStampRef.current = fresh.ceoReport.lastAuditAt;
        } else if (fresh.ceoReport?.lastAuditAt && !lastCeoAlertStampRef.current) {
          lastCeoAlertStampRef.current = fresh.ceoReport.lastAuditAt;
        }
        setHubState(fresh);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setSyncError(msg);
        if (!silent) showToast(`Errore sincronizzazione: ${msg}`, 'err');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [creds, notifyUser, showToast]
  );

  useEffect(() => {
    if (!creds) return;
    refreshState(creds, false);
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') {
        refreshState(creds, true);
      }
    }, 25000);
    return () => clearInterval(interval);
  }, [creds, refreshState]);

  const hasActiveOrQueuedJobs = useMemo(() => {
    if (!hubState) return false;
    if ((hubState.macQueue?.length ?? 0) > 0) return true;
    return hubState.agents.some((a) => a.status === 'running');
  }, [hubState]);

  useEffect(() => {
    if (!creds || !hasActiveOrQueuedJobs) return;
    const fast = setInterval(() => {
      if (document.visibilityState === 'visible') {
        refreshState(creds, true);
      }
    }, 4000);
    return () => clearInterval(fast);
  }, [creds, hasActiveOrQueuedJobs, refreshState]);

  const magicPairingUrl = useMemo(() => {
    if (!creds || typeof window === 'undefined') return '';
    const base = window.location.origin + window.location.pathname;
    const params = new URLSearchParams({
      setup: creds.hubUrl,
      key: creds.masterKey,
    });
    return `${base}#${params.toString()}`;
  }, [creds]);

  useEffect(() => {
    if (!showQrModal || !magicPairingUrl) return;
    QRCode.toDataURL(magicPairingUrl, {
      width: 320,
      margin: 2,
      color: { dark: '#111318', light: '#ffffff' },
    })
      .then(setQrDataUrl)
      .catch(() => setQrDataUrl(''));
  }, [showQrModal, magicPairingUrl]);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUrl = inputUrl.trim();
    const cleanKey = inputKey.trim();
    if (!cleanUrl || !cleanKey) return;
    await verifyAndApplyCredentials({ hubUrl: cleanUrl, masterKey: cleanKey });
  };

  const handleToggleAgent = async (agent: AgentItem) => {
    if (!creds || busyAction[agent.id]) return;
    const nextEnabled = !agent.enabled;

    const prevState = hubState;
    if (hubState) {
      setHubState({
        ...hubState,
        agents: hubState.agents.map((a) =>
          a.id === agent.id ? { ...a, enabled: nextEnabled, status: nextEnabled ? 'healthy' : 'paused' } : a
        ),
      });
    }

    setBusyAction((prev) => ({ ...prev, [agent.id]: 'toggle' }));
    try {
      const res = await toggleAgentRemote(creds, agent.id, nextEnabled);
      setHubState(res.state);
      showToast(res.message, nextEnabled ? 'ok' : 'warn');
    } catch (err) {
      if (prevState) setHubState(prevState);
      showToast(`Errore toggle: ${err instanceof Error ? err.message : String(err)}`, 'err');
    } finally {
      setBusyAction((prev) => {
        const copy = { ...prev };
        delete copy[agent.id];
        return copy;
      });
    }
  };

  const handleRunNow = async (agent: AgentItem) => {
    if (!creds || busyAction[agent.id]) return;
    setBusyAction((prev) => ({ ...prev, [agent.id]: 'run' }));
    try {
      const res = await runAgentNowRemote(creds, agent.id);
      setHubState(res.state);
      showToast(res.message, res.queued ? 'warn' : 'ok');
    } catch (err) {
      showToast(`Errore avvio: ${err instanceof Error ? err.message : String(err)}`, 'err');
    } finally {
      setBusyAction((prev) => {
        const copy = { ...prev };
        delete copy[agent.id];
        return copy;
      });
    }
  };

  const handleConfirmUndo = async (agent: AgentItem) => {
    if (!creds || busyAction[agent.id]) return;
    setConfirmUndoAgentId(null);
    setBusyAction((prev) => ({ ...prev, [agent.id]: 'undo' }));
    try {
      const res = await undoLastOperationRemote(creds, agent.id);
      setHubState(res.state);
      setExpandedAgents((prev) => ({ ...prev, [agent.id]: true }));
      showToast(res.message, res.queued ? 'warn' : 'ok');
    } catch (err) {
      showToast(`Annullamento non eseguito: ${err instanceof Error ? err.message : String(err)}`, 'err');
    } finally {
      setBusyAction((prev) => {
        const copy = { ...prev };
        delete copy[agent.id];
        return copy;
      });
    }
  };

  const handleRunCeoAudit = async () => {
    if (!creds || busyAction._ceo) return;
    setBusyAction((prev) => ({ ...prev, _ceo: 'audit' }));
    try {
      const res = await runCeoAuditRemote(creds);
      setHubState(res.state);
      const kind =
        res.ceoReport.overallStatus === 'attention'
          ? 'warn'
          : 'ok';
      notifyUser('CEO Supervisor', res.message, kind);
    } catch (err) {
      showToast(
        `Errore audit CEO: ${err instanceof Error ? err.message : String(err)}`,
        'err'
      );
    } finally {
      setBusyAction((prev) => {
        const copy = { ...prev };
        delete copy._ceo;
        return copy;
      });
    }
  };

  const handleAddAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!creds || !newAgentId.trim() || !newAgentName.trim()) return;
    setBusyAction((prev) => ({ ...prev, _new: 'add' }));
    const isMac = newAgentTemplate === 'mac';
    const isWebhook = newAgentTemplate === 'cloud' && Boolean(newAgentWebhookUrl.trim());
    const parsedHours = Number(newAgentIntervalHours);
    const intervalHours =
      Number.isFinite(parsedHours) && parsedHours > 0 ? Math.round(parsedHours) : null;

    try {
      const res = await registerNewAgentRemote(creds, {
        id: newAgentId.trim(),
        name: newAgentName.trim(),
        subtitle: newAgentSub.trim() || 'Agente AI Plug-and-Play supervisionato dal CEO',
        platform: isMac ? 'macos_launchd' : 'custom',
        platformBadge: isMac ? 'Agente Mac' : 'Cloud Agent',
        runsWhenMacOff: !isMac,
        scheduleLabel: newAgentSchedule.trim() || 'Automatico',
        canRunNow: isMac || isWebhook,
        canUndo: false,
        manifest: {
          expectedIntervalHours: intervalHours,
          maxRunningMinutes: 15,
          autoRetry: newAgentAutoRetry,
          dispatchType: isMac ? 'mac_queue' : isWebhook ? 'webhook' : 'passive',
          webhookUrl: isWebhook ? newAgentWebhookUrl.trim() : '',
        },
      });
      setHubState(res.state);
      setShowAddModal(false);
      setNewAgentId('');
      setNewAgentName('');
      setNewAgentSub('');
      setNewAgentWebhookUrl('');
      notifyUser('CEO Supervisor', 'Nuovo agente registrato sotto supervisione!', 'ok');
    } catch (err) {
      showToast(`Errore registrazione: ${err instanceof Error ? err.message : String(err)}`, 'err');
    } finally {
      setBusyAction((prev) => {
        const copy = { ...prev };
        delete copy._new;
        return copy;
      });
    }
  };

  const sdkSnippetText = useMemo(() => {
    const slug =
      (newAgentId || 'mio_nuovo_agente')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '_') || 'mio_nuovo_agente';
    const displayName = (newAgentName || 'Mio Nuovo Agente').trim();
    const hoursNum = Number(newAgentIntervalHours) > 0 ? Math.round(Number(newAgentIntervalHours)) : 24;
    if (newAgentTemplate === 'mac') {
      return `from hub_sdk import HubClient, AgentManifest

hub = HubClient()
hub.register_manifest(
    AgentManifest(
        id="${slug}",
        name="${displayName}",
        expected_interval_hours=${hoursNum},
        auto_retry=${newAgentAutoRetry ? 'True' : 'False'},
    ),
    local_run_cmd=["/usr/bin/python3", "percorso/script.py"],
)
if hub.is_enabled("${slug}"):
    # ... logica agente ...
    hub.report_run("${slug}", "Operazione completata", status="success")`;
    }
    return `from hub_sdk import HubClient

hub = HubClient()
if hub.is_enabled("${slug}"):
    # ... logica agente ...
    hub.report_run("${slug}", "Operazione completata", status="success")`;
  }, [newAgentId, newAgentName, newAgentIntervalHours, newAgentAutoRetry, newAgentTemplate]);

  const toggleExpandAgent = (agent: AgentItem) => {
    const willOpen = !expandedAgents[agent.id];
    setExpandedAgents((prev) => ({ ...prev, [agent.id]: willOpen }));
    if (willOpen && agent.runs?.[0]) {
      setExpandedRuns((prev) => ({ ...prev, [agent.runs[0].id]: true }));
    }
  };

  const toggleExpandRun = (runId: string) => {
    setExpandedRuns((prev) => ({ ...prev, [runId]: !prev[runId] }));
  };

  const agents = useMemo(
    () => applyAgentDisplayOverrides(hubState?.agents || []),
    [hubState?.agents]
  );
  const macOnline = isMacOnline(hubState?.macHeartbeatAt || null);
  const pendingMacQueue = hubState?.macQueue || [];

  const filteredAgents = agents.filter((a) => {
    if (filterTab === 'cloud') return a.runsWhenMacOff;
    if (filterTab === 'mac') return !a.runsWhenMacOff;
    if (filterTab === 'active') return a.enabled;
    return true;
  });

  const activeCount = agents.filter((a) => a.enabled).length;
  const cloudCount = agents.filter((a) => a.runsWhenMacOff).length;
  const totalRunsRecorded = agents.reduce((acc, a) => acc + (a.runs?.length || 0), 0);

  // Diario cronologico unificato per la scheda "Attività"
  const timelineRuns = useMemo(() => {
    const items: { agent: AgentItem; run: AgentRun }[] = [];
    for (const ag of agents) {
      if (activityAgentFilter !== 'all' && ag.id !== activityAgentFilter) continue;
      for (const r of ag.runs || []) {
        items.push({ agent: ag, run: r });
      }
    }
    items.sort((a, b) => new Date(b.run.timestamp).getTime() - new Date(a.run.timestamp).getTime());
    return items;
  }, [agents, activityAgentFilter]);

  // === SCHERMATA ACCESSO QR (GOOGLE HEALTH MATERIAL 3) ===
  if (!creds) {
    return (
      <div
        className="min-h-dvh bg-[#111318] flex items-center justify-center px-4 py-10"
        onDragOver={(e) => {
          e.preventDefault();
          setDragOverQr(true);
        }}
        onDragLeave={() => setDragOverQr(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOverQr(false);
          const droppedFile = e.dataTransfer.files?.[0];
          if (droppedFile) void handleQrImagePicked(droppedFile);
        }}
        onPaste={(e) => {
          const item = Array.from(e.clipboardData.items).find((i) => i.type.startsWith('image/'));
          if (item) {
            const f = item.getAsFile();
            if (f) void handleQrImagePicked(f);
            return;
          }
          const pastedText = e.clipboardData.getData('text');
          const maybeCreds = parseCredentialsFromQrPayload(pastedText);
          if (maybeCreds) {
            e.preventDefault();
            void verifyAndApplyCredentials(maybeCreds);
          }
        }}
      >
        <div
          className={`w-full max-w-md rounded-[28px] p-7 shadow-2xl transition ${
            dragOverQr ? 'bg-[#005144]/40 ring-2 ring-[#6dd5be]' : 'bg-[#1d2129]'
          }`}
        >
          <div className="flex items-center gap-3.5 mb-5">
            <div className="h-12 w-12 rounded-2xl bg-[#005144] flex items-center justify-center shrink-0">
              <Bot className="h-6 w-6 text-[#8bf5df]" />
            </div>
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-[#e3e6ec]">AI Mission Control</h1>
              <p className="text-xs text-[#9aa0a6]">Accesso rapido con QR Code · Ricorda dispositivo</p>
            </div>
          </div>

          <p className="text-sm text-[#c4c7c5] leading-relaxed mb-6">
            Accedi una sola volta con il tuo <strong className="text-white">QR Code personale</strong>: il dispositivo resterà collegato in automatico.
          </p>

          {cameraActive ? (
            <div className="mb-5 rounded-[22px] overflow-hidden bg-black relative">
              <video ref={videoRef} playsInline muted className="w-full h-60 object-cover" />
              <div className="absolute inset-0 pointer-events-none border-[3px] border-[#6dd5be]/70 m-8 rounded-2xl" />
              <div className="p-3.5 bg-[#171a21] flex items-center justify-between">
                <span className="text-xs text-[#8bf5df] flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full bg-[#6dd5be] animate-ping" />
                  Inquadra il QR Code...
                </span>
                <button
                  type="button"
                  onClick={stopCameraScanner}
                  className="rounded-full bg-[#262b35] hover:bg-[#303642] px-3 py-1 text-xs text-white cursor-pointer"
                >
                  Chiudi
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-3 mb-5">
              <button
                type="button"
                disabled={loginTesting}
                onClick={startCameraScanner}
                className="w-full rounded-full bg-[#6dd5be] hover:bg-[#82e2cc] disabled:opacity-60 py-3.5 px-5 text-sm font-semibold text-[#00382e] flex items-center justify-center gap-2.5 transition cursor-pointer"
              >
                {loginTesting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Camera className="h-4 w-4" />}
                Scansiona QR Code
              </button>

              <input
                ref={qrFileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  void handleQrImagePicked(f);
                  e.target.value = '';
                }}
              />

              <button
                type="button"
                disabled={loginTesting}
                onClick={() => qrFileInputRef.current?.click()}
                className="w-full rounded-full bg-[#262b35] hover:bg-[#303642] disabled:opacity-60 py-3 px-4 text-sm font-medium text-[#e3e6ec] flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <ImageUp className="h-4 w-4 text-[#6dd5be]" />
                Carica o trascina Immagine QR
              </button>
            </div>
          )}

          {syncError && (
            <div className="mb-4 rounded-2xl bg-[#ffb4ab]/15 px-4 py-3 text-xs text-[#ffb4ab]">
              {syncError}
            </div>
          )}

          <div className="border-t border-white/[0.08] pt-4">
            <button
              type="button"
              onClick={() => setShowManualForm((v) => !v)}
              className="w-full flex items-center justify-between text-xs text-[#9aa0a6] hover:text-white transition cursor-pointer"
            >
              <span>Inserisci manualmente URL e Chiave</span>
              {showManualForm ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
            </button>

            {showManualForm && (
              <form onSubmit={handleLoginSubmit} className="space-y-3.5 mt-4">
                <div>
                  <label className="block text-xs text-[#9aa0a6] mb-1">URL Hub Cloud</label>
                  <input
                    type="url"
                    required
                    placeholder="https://script.google.com/macros/s/.../exec"
                    value={inputUrl}
                    onChange={(e) => setInputUrl(e.target.value)}
                    className="w-full rounded-2xl bg-[#262b35] px-4 py-3 text-sm text-white placeholder-[#747775] focus:outline-none focus:ring-2 focus:ring-[#6dd5be]"
                  />
                </div>
                <div>
                  <label className="block text-xs text-[#9aa0a6] mb-1">Chiave Segreta Master</label>
                  <div className="relative">
                    <KeyRound className="h-4 w-4 text-[#9aa0a6] absolute left-3.5 top-3.5" />
                    <input
                      type="password"
                      required
                      placeholder="••••••••••••••••••••••••••••••••"
                      value={inputKey}
                      onChange={(e) => setInputKey(e.target.value)}
                      className="w-full rounded-2xl bg-[#262b35] pl-10 pr-4 py-3 text-sm text-white placeholder-[#747775] focus:outline-none focus:ring-2 focus:ring-[#6dd5be]"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={loginTesting}
                  className="w-full rounded-full bg-[#005144] hover:bg-[#006152] disabled:opacity-60 text-[#8bf5df] font-semibold py-3 text-sm transition flex items-center justify-center gap-2 cursor-pointer"
                >
                  {loginTesting ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
                  Sblocca con Chiave
                </button>
              </form>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Activity Ring calculation (Google Health signature visual)
  const ringRadius = 38;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const activeRatio = agents.length > 0 ? activeCount / agents.length : 1;
  const ringOffset = ringCircumference * (1 - activeRatio);

  const navItems: { id: NavSection; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
    { id: 'today', label: 'Oggi', icon: Home },
    { id: 'scanner', label: 'Scanner', icon: ScanLine },
    { id: 'activity', label: 'Attività', icon: Clock },
    { id: 'system', label: 'Sistema', icon: Settings },
  ];

  const pageHeading =
    activeNav === 'today'
      ? 'Oggi'
      : activeNav === 'scanner'
      ? 'Scanner'
      : activeNav === 'activity'
      ? 'Attività'
      : 'Sistema';

  return (
    <div className="min-h-dvh bg-[#111318] text-[#e3e6ec] flex flex-col md:flex-row">
      {/* ==================== DESKTOP / MAC LEFT NAVIGATION RAIL ==================== */}
      <aside className="hidden md:flex md:flex-col md:w-20 lg:w-64 shrink-0 bg-[#171a21] border-r border-white/[0.06] sticky top-0 h-dvh py-5 px-3 lg:px-4 justify-between">
        <div className="space-y-6">
          {/* Brand */}
          <div className="flex items-center gap-3 px-1.5">
            <div className="h-10 w-10 rounded-2xl bg-[#005144] flex items-center justify-center shrink-0">
              <Bot className="h-5 w-5 text-[#8bf5df]" />
            </div>
            <div className="hidden lg:block min-w-0">
              <div className="text-[15px] font-semibold text-[#e3e6ec] truncate">Mission Control</div>
              <div className="text-[11px] text-[#6dd5be] flex items-center gap-1">
                <Cloud className="h-3 w-3" /> Cloud 24/7
              </div>
            </div>
          </div>

          {/* Extended FAB Material 3 */}
          <button
            type="button"
            onClick={() => setActiveNav('scanner')}
            className="w-full h-14 rounded-[18px] bg-[#005144] hover:bg-[#006152] text-[#8bf5df] flex items-center justify-center lg:justify-start lg:px-4 gap-3 font-semibold text-sm transition cursor-pointer shadow-lg shadow-black/20"
            title="Nuova Scansione / PDF"
          >
            <Camera className="h-5 w-5 shrink-0" />
            <span className="hidden lg:inline">Scansiona / PDF</span>
          </button>

          {/* Nav Links */}
          <nav className="space-y-1.5">
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeNav === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveNav(item.id)}
                  className={`w-full h-12 rounded-full flex items-center justify-center lg:justify-start lg:px-4 gap-3.5 text-sm font-medium transition cursor-pointer ${
                    isActive
                      ? 'bg-[#005144] text-[#8bf5df]'
                      : 'text-[#9aa0a6] hover:bg-white/[0.05] hover:text-[#e3e6ec]'
                  }`}
                >
                  <Icon className="h-5 w-5 shrink-0" />
                  <span className="hidden lg:inline">{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        {/* Bottom Status on Mac Sidebar */}
        <div className="space-y-2">
          <div className="rounded-2xl bg-[#1d2129] p-3 flex items-center justify-center lg:justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span
                className={`h-2.5 w-2.5 rounded-full shrink-0 ${
                  macOnline ? 'bg-[#6dd5be]' : 'bg-[#747775]'
                }`}
              />
              <span className="hidden lg:inline text-xs text-[#c4c7c5] truncate">
                {macOnline ? 'Mac Online' : 'Mac Spento'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => refreshState(creds, false)}
              disabled={loading}
              title="Aggiorna stato"
              className="hidden lg:flex h-7 w-7 rounded-full hover:bg-white/10 items-center justify-center text-[#9aa0a6] hover:text-white cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-[#6dd5be]' : ''}`} />
            </button>
          </div>
        </div>
      </aside>

      {/* ==================== MAIN CONTENT AREA ==================== */}
      <div className="flex-1 min-w-0 flex flex-col pb-24 md:pb-10">
        {/* Top App Bar (Google Health clean header) */}
        <header className="sticky top-0 z-30 bg-[#111318]/90 backdrop-blur-md px-5 sm:px-8 py-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <h1 className="text-[26px] sm:text-[28px] font-semibold tracking-tight text-[#e3e6ec] truncate">
              {pageHeading}
            </h1>
            {hubState?.updatedAt && (
              <span className="hidden sm:inline-flex items-center rounded-full bg-[#1d2129] px-3 py-1 text-xs text-[#9aa0a6]">
                Sync {formatItalianDateTime(hubState.updatedAt)}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span className="md:hidden inline-flex items-center gap-1.5 rounded-full bg-[#1d2129] px-3 py-1.5 text-xs text-[#c4c7c5]">
              <span className={`h-2 w-2 rounded-full ${macOnline ? 'bg-[#6dd5be]' : 'bg-[#747775]'}`} />
              {macOnline ? 'Mac' : 'Cloud'}
            </span>
            <button
              type="button"
              onClick={() => refreshState(creds, false)}
              disabled={loading}
              title="Aggiorna stato"
              className="h-10 w-10 rounded-full bg-[#1d2129] hover:bg-[#262b35] flex items-center justify-center text-[#c4c7c5] transition cursor-pointer"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin text-[#6dd5be]' : ''}`} />
            </button>
          </div>
        </header>

        {/* Floating Snackbar Material 3 */}
        {toast && (
          <div className="fixed bottom-24 md:bottom-6 right-4 left-4 sm:left-auto sm:w-96 z-50 pointer-events-none">
            <div
              className={`pointer-events-auto rounded-2xl px-4 py-3.5 shadow-2xl text-sm flex items-center gap-3 ${
                toast.kind === 'err'
                  ? 'bg-[#690005] text-[#ffdad6]'
                  : toast.kind === 'warn'
                  ? 'bg-[#4f3200] text-[#ffddb3]'
                  : 'bg-[#005144] text-[#8bf5df]'
              }`}
            >
              {toast.kind === 'err' ? (
                <AlertTriangle className="h-4 w-4 shrink-0" />
              ) : (
                <CheckCircle2 className="h-4 w-4 shrink-0" />
              )}
              <span className="leading-snug font-medium">{toast.text}</span>
            </div>
          </div>
        )}

        <main className="w-full max-w-5xl mx-auto px-4 sm:px-8 pt-2 space-y-6 flex-1">
          {syncError && (
            <div className="rounded-2xl bg-[#ffb4ab]/15 px-4 py-3 text-xs text-[#ffb4ab] flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{syncError}</span>
            </div>
          )}

          {/* ==================== TAB 1: OGGI (GOOGLE HEALTH OVERVIEW) ==================== */}
          {activeNav === 'today' && (
            <>
              {hubState?.ceoReport?.overallStatus === 'attention' && (
                <button
                  type="button"
                  onClick={() => setActiveNav('system')}
                  className="w-full rounded-[22px] bg-[#4f3200]/70 hover:bg-[#4f3200] px-4 py-3.5 text-left flex items-center justify-between gap-3 transition cursor-pointer"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <AlertTriangle className="h-5 w-5 text-[#ffb77c] shrink-0" />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-[#ffddb3]">
                        CEO Supervisor · Richiesta attenzione
                      </div>
                      <div className="text-xs text-[#ffddb3]/90 truncate">
                        {hubState.ceoReport.summary}
                      </div>
                    </div>
                  </div>
                  <ChevronRight className="h-4 w-4 text-[#ffddb3] shrink-0" />
                </button>
              )}

              {/* Hero Activity Ring Card (Google Health Style) */}
              <section className="rounded-[28px] bg-[#1d2129] p-5 sm:p-6">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-5">
                  <div className="flex items-center gap-5">
                    {/* Circular Progress Ring */}
                    <div className="relative h-24 w-24 shrink-0 flex items-center justify-center">
                      <svg className="h-24 w-24 -rotate-90" viewBox="0 0 96 96">
                        <circle
                          cx="48"
                          cy="48"
                          r={ringRadius}
                          fill="none"
                          stroke="#262b35"
                          strokeWidth="9"
                        />
                        <circle
                          cx="48"
                          cy="48"
                          r={ringRadius}
                          fill="none"
                          stroke="#6dd5be"
                          strokeWidth="9"
                          strokeLinecap="round"
                          strokeDasharray={ringCircumference}
                          strokeDashoffset={ringOffset}
                          className="transition-all duration-500"
                        />
                      </svg>
                      <div className="absolute inset-0 flex flex-col items-center justify-center">
                        <span className="text-xl font-bold text-white tabular-nums">
                          {activeCount}/{agents.length}
                        </span>
                        <span className="text-[10px] text-[#9aa0a6] uppercase tracking-wider">
                          Attivi
                        </span>
                      </div>
                    </div>

                    <div className="space-y-1.5 min-w-0">
                      <div className="text-lg sm:text-xl font-semibold text-[#e3e6ec]">
                        {activeCount === agents.length
                          ? 'Tutti gli agenti attivi'
                          : `${activeCount} agenti operativi`}
                      </div>
                      <p className="text-xs sm:text-sm text-[#9aa0a6]">
                        {cloudCount} autonomi nel Cloud 24/7 · {totalRunsRecorded} sessioni registrate
                      </p>
                      <div className="pt-1 flex items-center gap-2 flex-wrap">
                        <button
                          type="button"
                          onClick={() => setActiveNav('scanner')}
                          className="rounded-full bg-[#6dd5be] hover:bg-[#82e2cc] px-4 py-2 text-xs font-semibold text-[#00382e] inline-flex items-center gap-1.5 transition cursor-pointer"
                        >
                          <Camera className="h-3.5 w-3.5" /> Scansiona documento
                        </button>
                        <button
                          type="button"
                          onClick={() => setActiveNav('activity')}
                          className="rounded-full bg-[#262b35] hover:bg-[#303642] px-4 py-2 text-xs font-medium text-[#e3e6ec] transition cursor-pointer"
                        >
                          Vedi diario
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Mini Stat Tiles */}
                  <div className="grid grid-cols-3 sm:grid-cols-1 gap-2 sm:w-44 shrink-0">
                    <div className="rounded-2xl bg-[#262b35] px-3.5 py-2.5 flex items-center justify-between gap-2">
                      <span className="text-[11px] text-[#9aa0a6]">Cloud</span>
                      <span className="text-sm font-semibold text-[#a8c7fa] tabular-nums">{cloudCount}</span>
                    </div>
                    <div className="rounded-2xl bg-[#262b35] px-3.5 py-2.5 flex items-center justify-between gap-2">
                      <span className="text-[11px] text-[#9aa0a6]">Sessioni</span>
                      <span className="text-sm font-semibold text-[#6dd5be] tabular-nums">{totalRunsRecorded}</span>
                    </div>
                    <div className="rounded-2xl bg-[#262b35] px-3.5 py-2.5 flex items-center justify-between gap-2">
                      <span className="text-[11px] text-[#9aa0a6]">Mac</span>
                      <span
                        className={`text-xs font-semibold ${
                          pendingMacQueue.length > 0
                            ? 'text-[#ffb77c]'
                            : macOnline
                            ? 'text-[#6dd5be]'
                            : 'text-[#9aa0a6]'
                        }`}
                      >
                        {pendingMacQueue.length > 0
                          ? `${pendingMacQueue.length} coda`
                          : macOnline
                          ? 'Online'
                          : 'Spento'}
                      </span>
                    </div>
                  </div>
                </div>
              </section>

              {/* Filter Chips Material 3 */}
              <div className="flex items-center gap-2 overflow-x-auto pb-1">
                {(
                  [
                    ['all', `Tutti (${agents.length})`],
                    ['cloud', `Cloud (${cloudCount})`],
                    ['mac', `Mac (${agents.length - cloudCount})`],
                    ['active', `Attivi (${activeCount})`],
                  ] as [FilterTab, string][]
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setFilterTab(key)}
                    className={`rounded-full px-4 py-2 text-xs font-medium whitespace-nowrap transition cursor-pointer ${
                      filterTab === key
                        ? 'bg-[#005144] text-[#8bf5df]'
                        : 'bg-[#1d2129] text-[#9aa0a6] hover:bg-[#262b35] hover:text-white'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {/* Agent Cards (2-col on large Mac screens, 1-col on mobile) */}
              <section className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                {filteredAgents.map((agent) => {
                  const isExpanded = Boolean(expandedAgents[agent.id]);
                  const actionInFlight = busyAction[agent.id];
                  const queuedForThisAgent = pendingMacQueue.filter((q) => q.agentId === agent.id);
                  const hasUndoableRun =
                    agent.canUndo &&
                    (agent.platform === 'github_actions' ||
                      agent.platform === 'macos_launchd' ||
                      (agent.runs || []).some((r) => r.canUndo && !r.undone));

                  return (
                    <div
                      key={agent.id}
                      className={`rounded-[28px] bg-[#1d2129] transition-all flex flex-col justify-between ${
                        !agent.enabled ? 'opacity-70' : ''
                      }`}
                    >
                      <div className="p-5 space-y-4">
                        {/* Header Card */}
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex items-start gap-3.5 min-w-0">
                            <div
                              className={`h-11 w-11 rounded-2xl flex items-center justify-center shrink-0 ${
                                agent.id.includes('scanner')
                                  ? 'bg-[#005144] text-[#8bf5df]'
                                  : agent.runsWhenMacOff
                                  ? 'bg-[#004a77] text-[#c2e7ff]'
                                  : 'bg-[#262b35] text-[#c4c7c5]'
                              }`}
                            >
                              {agent.id.includes('scanner') ? (
                                <ScanLine className="h-5 w-5" />
                              ) : agent.runsWhenMacOff ? (
                                <Cloud className="h-5 w-5" />
                              ) : (
                                <Laptop className="h-5 w-5" />
                              )}
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <h2 className="text-[16px] font-semibold text-[#e3e6ec] truncate">
                                  {agent.name}
                                </h2>
                                <span
                                  className={`h-2 w-2 rounded-full shrink-0 ${
                                    !agent.enabled
                                      ? 'bg-[#747775]'
                                      : agent.status === 'error'
                                      ? 'bg-[#ffb4ab]'
                                      : agent.status === 'running'
                                      ? 'bg-[#a8c7fa] animate-pulse'
                                      : 'bg-[#6dd5be]'
                                  }`}
                                />
                              </div>
                              <p className="text-xs text-[#9aa0a6] mt-0.5 line-clamp-2">{agent.subtitle}</p>
                            </div>
                          </div>

                          {/* Material 3 Switch */}
                          <button
                            type="button"
                            role="switch"
                            aria-checked={agent.enabled}
                            disabled={Boolean(actionInFlight)}
                            onClick={() => handleToggleAgent(agent)}
                            className={`relative inline-flex h-8 w-[52px] shrink-0 cursor-pointer rounded-full p-1 transition-colors ${
                              agent.enabled ? 'bg-[#6dd5be]' : 'bg-[#303642]'
                            } ${actionInFlight === 'toggle' ? 'opacity-60' : ''}`}
                          >
                            <span
                              className={`inline-block h-6 w-6 transform rounded-full shadow transition ${
                                agent.enabled
                                  ? 'translate-x-5 bg-[#00382e]'
                                  : 'translate-x-0 bg-[#9aa0a6]'
                              }`}
                            />
                          </button>
                        </div>

                        {/* Last Summary Pill */}
                        <div className="rounded-2xl bg-[#262b35] px-4 py-3 space-y-1">
                          <div className="flex items-center justify-between gap-2 text-[11px] text-[#9aa0a6]">
                            <span>{agent.scheduleLabel}</span>
                            <span>{formatItalianDateTime(agent.lastRunAt)}</span>
                          </div>
                          <p className="text-[13px] text-[#e3e6ec] truncate">
                            {agent.lastSummary || 'Pronto all’uso'}
                          </p>
                          {queuedForThisAgent.length > 0 && (
                            <span className="inline-block mt-1 rounded-full bg-[#4f3200] px-2.5 py-0.5 text-[11px] font-medium text-[#ffddb3]">
                              In coda ({queuedForThisAgent[0].commandType === 'UNDO_LAST' ? 'Annullamento' : 'Esecuzione'})
                            </span>
                          )}
                        </div>

                        {/* Action Pills */}
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <div className="flex items-center gap-2 flex-wrap">
                            {agent.id.includes('scanner') && (
                              <button
                                type="button"
                                disabled={!agent.enabled}
                                onClick={() => setActiveNav('scanner')}
                                className="rounded-full bg-[#6dd5be] hover:bg-[#82e2cc] disabled:opacity-40 px-4 py-2 text-xs font-semibold text-[#00382e] inline-flex items-center gap-1.5 transition cursor-pointer"
                              >
                                <Camera className="h-3.5 w-3.5" /> Scansiona
                              </button>
                            )}

                            {agent.canRunNow && (
                              <button
                                type="button"
                                disabled={Boolean(actionInFlight)}
                                onClick={() => handleRunNow(agent)}
                                className="rounded-full bg-[#005144] hover:bg-[#006152] disabled:opacity-50 px-4 py-2 text-xs font-semibold text-[#8bf5df] inline-flex items-center gap-1.5 transition cursor-pointer"
                              >
                                {actionInFlight === 'run' ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <Play className="h-3.5 w-3.5 fill-current" />
                                )}
                                Esegui
                              </button>
                            )}

                            {agent.canUndo && (
                              <button
                                type="button"
                                disabled={Boolean(actionInFlight) || !hasUndoableRun}
                                onClick={() =>
                                  setConfirmUndoAgentId((prev) => (prev === agent.id ? null : agent.id))
                                }
                                className="rounded-full bg-[#262b35] hover:bg-[#303642] disabled:opacity-35 px-3.5 py-2 text-xs font-medium text-[#ffb77c] inline-flex items-center gap-1.5 transition cursor-pointer"
                              >
                                {actionInFlight === 'undo' ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <RotateCcw className="h-3.5 w-3.5" />
                                )}
                                Annulla
                              </button>
                            )}

                            {agent.targetUrl && (
                              <a
                                href={agent.targetUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="rounded-full bg-[#262b35] hover:bg-[#303642] px-3.5 py-2 text-xs font-medium text-[#a8c7fa] inline-flex items-center gap-1 transition"
                              >
                                <FileSpreadsheet className="h-3.5 w-3.5" />
                                File
                                <ArrowUpRight className="h-3 w-3" />
                              </a>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={() => toggleExpandAgent(agent)}
                            className="rounded-full bg-[#262b35] hover:bg-[#303642] px-3.5 py-2 text-xs font-medium text-[#c4c7c5] inline-flex items-center gap-1 transition cursor-pointer ml-auto"
                          >
                            {isExpanded ? 'Chiudi' : `Log (${agent.runs?.length || 0})`}
                            {isExpanded ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>

                        {/* Confirm Undo Inline */}
                        {confirmUndoAgentId === agent.id && (
                          <div className="rounded-2xl bg-[#4f3200]/50 p-3.5 flex items-center justify-between gap-3 flex-wrap">
                            <p className="text-xs text-[#ffddb3]">
                              <strong>Annullare l&apos;ultima operazione?</strong>
                            </p>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => handleConfirmUndo(agent)}
                                className="rounded-full bg-[#ffb77c] hover:bg-[#ffc899] px-3.5 py-1.5 text-xs font-semibold text-[#3d2400] cursor-pointer"
                              >
                                Conferma
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmUndoAgentId(null)}
                                className="rounded-full bg-[#262b35] px-3 py-1.5 text-xs text-[#c4c7c5] cursor-pointer"
                              >
                                Annulla
                              </button>
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Expandable Runs inside Card */}
                      {isExpanded && (
                        <div className="border-t border-white/[0.06] px-5 py-4 space-y-2">
                          {!agent.runs || agent.runs.length === 0 ? (
                            <p className="text-xs text-[#9aa0a6]">Nessuna esecuzione registrata.</p>
                          ) : (
                            agent.runs.slice(0, 5).map((run: AgentRun) => {
                              const runOpen = Boolean(expandedRuns[run.id]);
                              return (
                                <div key={run.id} className="rounded-2xl bg-[#262b35] overflow-hidden">
                                  <button
                                    type="button"
                                    onClick={() => toggleExpandRun(run.id)}
                                    className="w-full px-3.5 py-2.5 text-left flex items-center justify-between gap-2 hover:bg-white/[0.03] cursor-pointer"
                                  >
                                    <div className="flex items-center gap-2 min-w-0">
                                      <span
                                        className={`rounded-full px-2 py-0.5 text-[10px] font-semibold shrink-0 ${
                                          run.status === 'undone' || run.undone
                                            ? 'bg-[#4f3200] text-[#ffddb3]'
                                            : run.status === 'error'
                                            ? 'bg-[#690005] text-[#ffdad6]'
                                            : 'bg-[#005144] text-[#8bf5df]'
                                        }`}
                                      >
                                        {run.undone ? 'Annullato' : run.status === 'error' ? 'Errore' : 'OK'}
                                      </span>
                                      <span className="text-xs text-[#e3e6ec] truncate">{run.summary}</span>
                                    </div>
                                    <span className="text-[11px] text-[#9aa0a6] shrink-0">
                                      {formatItalianDateTime(run.timestamp)}
                                    </span>
                                  </button>
                                  {runOpen && run.operations?.length > 0 && (
                                    <div className="border-t border-white/[0.06] px-3.5 py-2.5 space-y-1.5">
                                      {run.operations.map((op, idx) => (
                                        <div key={idx} className="text-[11px] text-[#c4c7c5]">
                                          <div className="font-mono break-all">{op.label}</div>
                                          {op.detail && <div className="text-[#9aa0a6]">{op.detail}</div>}
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              );
                            })
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </section>
            </>
          )}

          {/* ==================== TAB 2: SCANNER (INTEGRATO FULL-VIEW) ==================== */}
          {activeNav === 'scanner' && (
            <section className="pb-4">
              <ScannerModal
                embedded
                creds={creds}
                onClose={() => setActiveNav('today')}
                onCompleted={(newState, msg) => {
                  setHubState(newState);
                  showToast(msg, 'ok');
                }}
              />
            </section>
          )}

          {/* ==================== TAB 3: ATTIVITÀ (DIARIO CRONOLOGICO) ==================== */}
          {activeNav === 'activity' && (
            <section className="space-y-4">
              {/* Filter Chips per Agente */}
              <div className="flex items-center gap-2 overflow-x-auto pb-1">
                <button
                  type="button"
                  onClick={() => setActivityAgentFilter('all')}
                  className={`rounded-full px-4 py-2 text-xs font-medium whitespace-nowrap transition cursor-pointer ${
                    activityAgentFilter === 'all'
                      ? 'bg-[#005144] text-[#8bf5df]'
                      : 'bg-[#1d2129] text-[#9aa0a6] hover:bg-[#262b35]'
                  }`}
                >
                  Tutte ({totalRunsRecorded})
                </button>
                {agents.map((ag) => (
                  <button
                    key={ag.id}
                    type="button"
                    onClick={() => setActivityAgentFilter(ag.id)}
                    className={`rounded-full px-4 py-2 text-xs font-medium whitespace-nowrap transition cursor-pointer ${
                      activityAgentFilter === ag.id
                        ? 'bg-[#005144] text-[#8bf5df]'
                        : 'bg-[#1d2129] text-[#9aa0a6] hover:bg-[#262b35]'
                    }`}
                  >
                    {ag.name}
                  </button>
                ))}
              </div>

              {timelineRuns.length === 0 ? (
                <div className="rounded-[28px] bg-[#1d2129] p-10 text-center space-y-2">
                  <Sparkles className="h-7 w-7 text-[#6dd5be] mx-auto" />
                  <div className="text-sm font-medium text-[#e3e6ec]">Nessuna attività registrata</div>
                  <p className="text-xs text-[#9aa0a6]">
                    Le scansioni e le sincronizzazioni compariranno qui in ordine cronologico.
                  </p>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {timelineRuns.map(({ agent, run }) => {
                    const runOpen = Boolean(expandedRuns[run.id]);
                    return (
                      <div key={`${agent.id}_${run.id}`} className="rounded-[22px] bg-[#1d2129] overflow-hidden">
                        <button
                          type="button"
                          onClick={() => toggleExpandRun(run.id)}
                          className="w-full px-5 py-4 text-left flex items-center justify-between gap-3 hover:bg-white/[0.02] transition cursor-pointer"
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span
                                className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                                  run.status === 'undone' || run.undone
                                    ? 'bg-[#4f3200] text-[#ffddb3]'
                                    : run.status === 'error'
                                    ? 'bg-[#690005] text-[#ffdad6]'
                                    : 'bg-[#005144] text-[#8bf5df]'
                                }`}
                              >
                                {run.undone ? 'Annullato' : run.status === 'error' ? 'Errore' : 'OK'}
                              </span>
                              <span className="text-xs font-medium text-[#a8c7fa]">{agent.name}</span>
                              <span className="text-[11px] text-[#9aa0a6]">
                                · {formatItalianDateTime(run.timestamp)}
                              </span>
                            </div>
                            <div className="text-sm text-[#e3e6ec] font-medium truncate">
                              {run.summary}
                            </div>
                          </div>
                          {runOpen ? (
                            <ChevronDown className="h-4 w-4 text-[#9aa0a6] shrink-0" />
                          ) : (
                            <ChevronRight className="h-4 w-4 text-[#9aa0a6] shrink-0" />
                          )}
                        </button>

                        {runOpen && (
                          <div className="border-t border-white/[0.06] bg-[#171a21] px-5 py-3.5 space-y-2">
                            {!run.operations || run.operations.length === 0 ? (
                              <p className="text-xs text-[#9aa0a6]">Nessun dettaglio aggiuntivo.</p>
                            ) : (
                              run.operations.map((op, idx) => (
                                <div key={idx} className="flex items-start gap-2.5 text-xs">
                                  <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-[#6dd5be] shrink-0" />
                                  <div className="min-w-0">
                                    <div className="text-[#e3e6ec] font-mono text-[11px] break-all">
                                      {op.label}
                                    </div>
                                    {op.detail && (
                                      <div className="text-[#9aa0a6] text-[11px] mt-0.5">{op.detail}</div>
                                    )}
                                  </div>
                                </div>
                              ))
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* ==================== TAB 4: SISTEMA (DISPOSITIVI, QR, IMPOSTAZIONI) ==================== */}
          {activeNav === 'system' && (
            <section className="max-w-2xl space-y-4">
              {/* Salute Sistema · CEO Zero-Knowledge */}
              <div className="rounded-[28px] bg-[#1d2129] p-5 space-y-4">
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="flex items-center gap-3.5 min-w-0">
                    <div
                      className={`h-11 w-11 rounded-2xl flex items-center justify-center shrink-0 ${
                        hubState?.ceoReport?.overallStatus === 'attention'
                          ? 'bg-[#4f3200] text-[#ffddb3]'
                          : 'bg-[#005144] text-[#8bf5df]'
                      }`}
                    >
                      <ShieldCheck className="h-5 w-5" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-[16px] font-semibold text-[#e3e6ec]">
                          Salute Sistema · CEO
                        </span>
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold tabular-nums ${
                            hubState?.ceoReport?.overallStatus === 'attention'
                              ? 'bg-[#4f3200] text-[#ffddb3]'
                              : 'bg-[#005144] text-[#8bf5df]'
                          }`}
                        >
                          {hubState?.ceoReport ? `${hubState.ceoReport.healthScore}%` : '100%'}
                        </span>
                      </div>
                      <div className="text-xs text-[#9aa0a6] mt-0.5">
                        Blind Protocol attivo · Zero dati personali o bancari esposti
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={Boolean(busyAction._ceo)}
                    onClick={handleRunCeoAudit}
                    className="rounded-full bg-[#6dd5be] hover:bg-[#82e2cc] disabled:opacity-55 px-4 py-2 text-xs font-semibold text-[#00382e] inline-flex items-center gap-1.5 transition cursor-pointer"
                  >
                    {busyAction._ceo ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" />
                    )}
                    Esegui Audit Ora
                  </button>
                </div>

                <div className="rounded-2xl bg-[#262b35] px-4 py-3 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-[11px] text-[#9aa0a6]">
                    <span>
                      {hubState?.ceoReport?.overallStatus === 'attention'
                        ? 'Richiesta attenzione'
                        : hubState?.ceoReport?.overallStatus === 'healed'
                        ? 'Auto-riparazione eseguita'
                        : 'Supervisione automatica attiva (ogni 6h + su errore)'}
                    </span>
                    <span>
                      {hubState?.ceoReport?.lastAuditAt
                        ? formatItalianDateTime(hubState.ceoReport.lastAuditAt)
                        : 'Pronto'}
                    </span>
                  </div>
                  <p className="text-[13px] text-[#e3e6ec] leading-snug">
                    {hubState?.ceoReport?.summary ||
                      `Tutti i ${activeCount} agenti attivi sono monitorati dal CEO · 0 token AI consumati a riposo.`}
                  </p>
                </div>

                {hubState?.ceoReport?.findings && hubState.ceoReport.findings.length > 0 && (
                  <div className="space-y-2">
                    {hubState.ceoReport.findings.map((f, idx) => (
                      <div
                        key={`${f.code}_${idx}`}
                        className="rounded-2xl bg-[#262b35]/80 px-3.5 py-2.5 flex items-start gap-2.5 text-xs"
                      >
                        <span
                          className={`mt-1 h-2 w-2 rounded-full shrink-0 ${
                            f.level === 'attention'
                              ? 'bg-[#ffb4ab]'
                              : f.level === 'healed'
                              ? 'bg-[#6dd5be]'
                              : 'bg-[#a8c7fa]'
                          }`}
                        />
                        <span className="text-[#c4c7c5] leading-relaxed">{f.message}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Stato Connessione */}
              <div className="rounded-[28px] bg-[#1d2129] p-5 space-y-4">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="h-11 w-11 rounded-2xl bg-[#004a77] flex items-center justify-center text-[#c2e7ff]">
                      <Activity className="h-5 w-5" />
                    </div>
                    <div>
                      <div className="text-[16px] font-semibold text-[#e3e6ec]">Stato Ecosistema</div>
                      <div className="text-xs text-[#9aa0a6]">
                        {macOnline ? 'Mac connesso e pronto' : 'Mac spento · Cloud attivo 24/7'}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => refreshState(creds, false)}
                    disabled={loading}
                    className="rounded-full bg-[#262b35] hover:bg-[#303642] px-4 py-2 text-xs font-medium text-[#e3e6ec] cursor-pointer"
                  >
                    Aggiorna
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="rounded-2xl bg-[#262b35] p-3.5">
                    <div className="text-[11px] text-[#9aa0a6]">Ultimo Heartbeat Mac</div>
                    <div className="text-sm font-semibold text-white mt-1">
                      {formatItalianDateTime(hubState?.macHeartbeatAt)}
                    </div>
                  </div>
                  <div className="rounded-2xl bg-[#262b35] p-3.5">
                    <div className="text-[11px] text-[#9aa0a6]">Coda Comandi Mac</div>
                    <div className="text-sm font-semibold text-white mt-1">
                      {pendingMacQueue.length === 0 ? 'Nessuno' : `${pendingMacQueue.length} in attesa`}
                    </div>
                  </div>
                </div>
              </div>

      {/* Azioni di Sistema */}
              <div className="rounded-[28px] bg-[#1d2129] overflow-hidden divide-y divide-white/[0.06]">
                <button
                  type="button"
                  onClick={handleToggleSystemNotifications}
                  className="w-full px-5 py-4 flex items-center justify-between gap-3 hover:bg-white/[0.03] transition cursor-pointer"
                >
                  <div className="flex items-center gap-3.5">
                    <div className="h-10 w-10 rounded-2xl bg-[#262b35] flex items-center justify-center text-[#6dd5be]">
                      <Bell className="h-5 w-5" />
                    </div>
                    <div className="text-left">
                      <div className="text-sm font-semibold text-[#e3e6ec]">Notifiche di sistema</div>
                      <div className="text-xs text-[#9aa0a6]">
                        {sysNotifEnabled
                          ? 'Attive: avvisi nativi su iPhone/Mac quando sei fuori dall’app'
                          : 'Spente: tocca per attivare le notifiche fuori dall’app'}
                      </div>
                    </div>
                  </div>
                  <span
                    className={`rounded-full px-3 py-1 text-[11px] font-semibold ${
                      sysNotifEnabled
                        ? 'bg-[#005144] text-[#8bf5df]'
                        : 'bg-[#262b35] text-[#9aa0a6]'
                    }`}
                  >
                    {sysNotifEnabled ? 'Attive' : 'Attiva'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowQrModal(true)}
                  className="w-full px-5 py-4 flex items-center justify-between gap-3 hover:bg-white/[0.03] transition cursor-pointer"
                >
                  <div className="flex items-center gap-3.5">
                    <div className="h-10 w-10 rounded-2xl bg-[#262b35] flex items-center justify-center text-[#a8c7fa]">
                      <QrCode className="h-5 w-5" />
                    </div>
                    <div className="text-left">
                      <div className="text-sm font-semibold text-[#e3e6ec]">QR Code di Accesso</div>
                      <div className="text-xs text-[#9aa0a6]">Collega un altro iPhone, iPad o Mac</div>
                    </div>
                  </div>
                  <ChevronRight className="h-4 w-4 text-[#9aa0a6]" />
                </button>

                <button
                  type="button"
                  onClick={() => setShowAddModal(true)}
                  className="w-full px-5 py-4 flex items-center justify-between gap-3 hover:bg-white/[0.03] transition cursor-pointer"
                >
                  <div className="flex items-center gap-3.5">
                    <div className="h-10 w-10 rounded-2xl bg-[#262b35] flex items-center justify-center text-[#6dd5be]">
                      <Plus className="h-5 w-5" />
                    </div>
                    <div className="text-left">
                      <div className="text-sm font-semibold text-[#e3e6ec]">Registra Nuovo Agente</div>
                      <div className="text-xs text-[#9aa0a6]">Aggiungi un nuovo agente Cloud o Mac</div>
                    </div>
                  </div>
                  <ChevronRight className="h-4 w-4 text-[#9aa0a6]" />
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (window.confirm('Vuoi scollegare questo dispositivo da AI Mission Control?')) {
                      clearStoredCredentials();
                      setCreds(null);
                    }
                  }}
                  className="w-full px-5 py-4 flex items-center justify-between gap-3 hover:bg-[#ffb4ab]/10 transition cursor-pointer"
                >
                  <div className="flex items-center gap-3.5">
                    <div className="h-10 w-10 rounded-2xl bg-[#690005]/50 flex items-center justify-center text-[#ffb4ab]">
                      <LogOut className="h-5 w-5" />
                    </div>
                    <div className="text-left">
                      <div className="text-sm font-semibold text-[#ffb4ab]">Disconnetti Dispositivo</div>
                      <div className="text-xs text-[#9aa0a6]">Rimuove le credenziali salvate su questo browser</div>
                    </div>
                  </div>
                  <ChevronRight className="h-4 w-4 text-[#9aa0a6]" />
                </button>
              </div>
            </section>
          )}
        </main>
      </div>

      {/* ==================== MOBILE BOTTOM NAVIGATION BAR (MATERIAL 3) ==================== */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 z-40 bg-[#171a21]/95 backdrop-blur-xl border-t border-white/[0.06] px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        <div className="grid grid-cols-4 gap-1 max-w-md mx-auto">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeNav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveNav(item.id)}
                className="flex flex-col items-center justify-center gap-1 py-1 cursor-pointer"
              >
                <span
                  className={`px-5 py-1 rounded-full transition-colors ${
                    isActive ? 'bg-[#005144] text-[#8bf5df]' : 'text-[#9aa0a6]'
                  }`}
                >
                  <Icon className="h-5 w-5" />
                </span>
                <span
                  className={`text-[11px] font-medium ${
                    isActive ? 'text-[#e3e6ec]' : 'text-[#9aa0a6]'
                  }`}
                >
                  {item.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* ==================== MODALE QR CODE ==================== */}
      {showQrModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-[28px] bg-[#1d2129] p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <Smartphone className="h-5 w-5 text-[#6dd5be]" />
                <h3 className="text-base font-semibold text-[#e3e6ec]">Il Tuo QR Code di Accesso</h3>
              </div>
              <button
                onClick={() => setShowQrModal(false)}
                className="h-8 w-8 rounded-full bg-[#262b35] flex items-center justify-center text-[#9aa0a6] hover:text-white cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="text-xs text-[#c4c7c5] leading-relaxed">
              Inquadralo dalla schermata iniziale dell&apos;app o salvalo come immagine privata: ti autentica all&apos;istante.
            </p>

            <div className="flex justify-center py-2">
              {qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt="QR Pairing AI Mission Control"
                  className="h-56 w-56 rounded-2xl border-4 border-white shadow-lg"
                />
              ) : (
                <div className="h-56 w-56 rounded-2xl bg-[#262b35] flex items-center justify-center">
                  <Loader2 className="h-6 w-6 animate-spin text-[#6dd5be]" />
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              {qrDataUrl && (
                <a
                  href={qrDataUrl}
                  download="QR_Accesso_Privato_Mission_Control.png"
                  className="rounded-full bg-[#6dd5be] hover:bg-[#82e2cc] py-2.5 px-3 text-xs font-semibold text-[#00382e] flex items-center justify-center gap-1.5 transition"
                >
                  <Download className="h-4 w-4" /> Scarica QR
                </a>
              )}
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(magicPairingUrl);
                  setCopiedLink(true);
                  setTimeout(() => setCopiedLink(false), 2500);
                }}
                className="rounded-full bg-[#262b35] hover:bg-[#303642] py-2.5 px-3 text-xs font-medium text-white flex items-center justify-center gap-1.5 transition cursor-pointer"
              >
                {copiedLink ? <Check className="h-4 w-4 text-[#6dd5be]" /> : <Copy className="h-4 w-4" />}
                {copiedLink ? 'Copiato!' : 'Copia Link'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MODALE NUOVO AGENTE PLUG-AND-PLAY ==================== */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-[28px] bg-[#1d2129] p-6 shadow-2xl space-y-4 max-h-[90dvh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <Terminal className="h-5 w-5 text-[#6dd5be]" />
                <div>
                  <h3 className="text-base font-semibold text-[#e3e6ec]">
                    Nuovo Agente Plug-and-Play
                  </h3>
                  <p className="text-[11px] text-[#9aa0a6]">
                    Entra subito sotto il controllo automatico del CEO Supervisor
                  </p>
                </div>
              </div>
              <button
                onClick={() => setShowAddModal(false)}
                className="h-8 w-8 rounded-full bg-[#262b35] flex items-center justify-center text-[#9aa0a6] hover:text-white cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleAddAgent} className="space-y-3.5">
              {/* Scelta rapida template */}
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    ['mac', 'Script Mac'],
                    ['cloud', 'Cloud / Webhook'],
                    ['passive', 'Solo Report'],
                  ] as ['mac' | 'cloud' | 'passive', string][]
                ).map(([tpl, lbl]) => (
                  <button
                    key={tpl}
                    type="button"
                    onClick={() => setNewAgentTemplate(tpl)}
                    className={`rounded-2xl py-2.5 px-3 text-xs font-semibold transition cursor-pointer ${
                      newAgentTemplate === tpl
                        ? 'bg-[#005144] text-[#8bf5df]'
                        : 'bg-[#262b35] text-[#9aa0a6] hover:text-white'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-[#9aa0a6] mb-1">ID Univoco</label>
                  <input
                    required
                    placeholder="es. backup_foto_mac"
                    value={newAgentId}
                    onChange={(e) => setNewAgentId(e.target.value)}
                    className="w-full rounded-2xl bg-[#262b35] px-3.5 py-2.5 text-xs text-white focus:outline-none focus:ring-2 focus:ring-[#6dd5be]"
                  />
                </div>
                <div>
                  <label className="block text-xs text-[#9aa0a6] mb-1">Nome Visualizzato</label>
                  <input
                    required
                    placeholder="es. Backup Foto"
                    value={newAgentName}
                    onChange={(e) => setNewAgentName(e.target.value)}
                    className="w-full rounded-2xl bg-[#262b35] px-3.5 py-2.5 text-xs text-white focus:outline-none focus:ring-2 focus:ring-[#6dd5be]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs text-[#9aa0a6] mb-1">Descrizione Breve</label>
                <input
                  placeholder="Cosa fa questo agente..."
                  value={newAgentSub}
                  onChange={(e) => setNewAgentSub(e.target.value)}
                  className="w-full rounded-2xl bg-[#262b35] px-3.5 py-2.5 text-xs text-white focus:outline-none focus:ring-2 focus:ring-[#6dd5be]"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-[#9aa0a6] mb-1">Etichetta Orario</label>
                  <input
                    value={newAgentSchedule}
                    onChange={(e) => setNewAgentSchedule(e.target.value)}
                    className="w-full rounded-2xl bg-[#262b35] px-3.5 py-2.5 text-xs text-white focus:outline-none focus:ring-2 focus:ring-[#6dd5be]"
                  />
                </div>
                <div>
                  <label className="block text-xs text-[#9aa0a6] mb-1">
                    Intervallo atteso CEO (ore)
                  </label>
                  <input
                    type="number"
                    min="1"
                    max="720"
                    placeholder="24"
                    value={newAgentIntervalHours}
                    onChange={(e) => setNewAgentIntervalHours(e.target.value)}
                    className="w-full rounded-2xl bg-[#262b35] px-3.5 py-2.5 text-xs text-white focus:outline-none focus:ring-2 focus:ring-[#6dd5be]"
                  />
                </div>
              </div>

              {newAgentTemplate === 'cloud' && (
                <div>
                  <label className="block text-xs text-[#9aa0a6] mb-1">
                    Webhook di avvio remoto (opzionale)
                  </label>
                  <input
                    type="url"
                    placeholder="https://..."
                    value={newAgentWebhookUrl}
                    onChange={(e) => setNewAgentWebhookUrl(e.target.value)}
                    className="w-full rounded-2xl bg-[#262b35] px-3.5 py-2.5 text-xs text-white focus:outline-none focus:ring-2 focus:ring-[#6dd5be]"
                  />
                </div>
              )}

              <label className="flex items-center gap-2.5 text-xs text-[#c4c7c5] cursor-pointer">
                <input
                  type="checkbox"
                  checked={newAgentAutoRetry}
                  onChange={(e) => setNewAgentAutoRetry(e.target.checked)}
                  className="rounded accent-[#6dd5be]"
                />
                Abilita auto-riparazione CEO (1 tentativo sicuro in caso di blocco o errore)
              </label>

              {/* Snippet SDK pronto da incollare */}
              <div className="rounded-2xl bg-[#171a21] p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-[#9aa0a6]">
                    Collegamento Python in 4 righe (`hub_sdk.py`)
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(sdkSnippetText);
                      setCopiedSdkSnippet(true);
                      setTimeout(() => setCopiedSdkSnippet(false), 2000);
                    }}
                    className="rounded-full bg-[#262b35] hover:bg-[#303642] px-2.5 py-1 text-[11px] text-[#8bf5df] inline-flex items-center gap-1 cursor-pointer"
                  >
                    {copiedSdkSnippet ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    {copiedSdkSnippet ? 'Copiato' : 'Copia'}
                  </button>
                </div>
                <pre className="text-[11px] text-[#c4c7c5] font-mono overflow-x-auto leading-relaxed">
                  {sdkSnippetText}
                </pre>
              </div>

              <button
                type="submit"
                disabled={Boolean(busyAction._new)}
                className="w-full rounded-full bg-[#6dd5be] hover:bg-[#82e2cc] py-3 text-sm font-semibold text-[#00382e] transition cursor-pointer"
              >
                {busyAction._new ? 'Registrazione...' : 'Aggiungi Agente al Sistema'}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
