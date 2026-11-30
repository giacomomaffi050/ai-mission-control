import React, { useCallback, useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cloud,
  Copy,
  FileSpreadsheet,
  KeyRound,
  Laptop,
  Loader2,
  LogOut,
  Play,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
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
  loadStoredCredentials,
  registerNewAgentRemote,
  runAgentNowRemote,
  saveStoredCredentials,
  toggleAgentRemote,
  undoLastOperationRemote,
} from './api/hubClient';
import type { AgentItem, AgentRun, HubCredentials, HubState } from './types';

type FilterTab = 'all' | 'cloud' | 'mac' | 'active';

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

export default function App() {
  const [creds, setCreds] = useState<HubCredentials | null>(() => {
    return consumeUrlSetupHash() || loadStoredCredentials();
  });

  const [hubState, setHubState] = useState<HubState | null>(() => loadCachedHubState());
  const [loading, setLoading] = useState<boolean>(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; kind: 'ok' | 'warn' | 'err' } | null>(null);

  const [filterTab, setFilterTab] = useState<FilterTab>('all');
  const [expandedAgents, setExpandedAgents] = useState<Record<string, boolean>>({});
  const [expandedRuns, setExpandedRuns] = useState<Record<string, boolean>>({});
  const [busyAction, setBusyAction] = useState<Record<string, string>>({});
  const [confirmUndoAgentId, setConfirmUndoAgentId] = useState<string | null>(null);

  // Modals
  const [showQrModal, setShowQrModal] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [copiedLink, setCopiedLink] = useState(false);
  const [showAddModal, setShowAddModal] = useState(false);

  // Setup login inputs
  const [inputUrl, setInputUrl] = useState('');
  const [inputKey, setInputKey] = useState('');
  const [loginTesting, setLoginTesting] = useState(false);

  // New agent form
  const [newAgentId, setNewAgentId] = useState('');
  const [newAgentName, setNewAgentName] = useState('');
  const [newAgentSub, setNewAgentSub] = useState('');
  const [newAgentSchedule, setNewAgentSchedule] = useState('Ogni giorno · 09:00');
  const [newAgentCloud, setNewAgentCloud] = useState(true);

  const showToast = useCallback((text: string, kind: 'ok' | 'warn' | 'err' = 'ok') => {
    setToast({ text, kind });
    setTimeout(() => {
      setToast(prev => (prev?.text === text ? null : prev));
    }, 4500);
  }, []);

  const refreshState = useCallback(
    async (activeCreds?: HubCredentials, silent = false) => {
      const target = activeCreds || creds;
      if (!target) return;
      if (!silent) setLoading(true);
      setSyncError(null);
      try {
        const fresh = await fetchHubState(target);
        setHubState(fresh);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setSyncError(msg);
        if (!silent) showToast(`Errore sincronizzazione: ${msg}`, 'err');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [creds, showToast]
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
      width: 280,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' },
    })
      .then(setQrDataUrl)
      .catch(() => setQrDataUrl(''));
  }, [showQrModal, magicPairingUrl]);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUrl = inputUrl.trim();
    const cleanKey = inputKey.trim();
    if (!cleanUrl || !cleanKey) return;

    setLoginTesting(true);
    setSyncError(null);
    try {
      const candidate: HubCredentials = { hubUrl: cleanUrl, masterKey: cleanKey };
      const fresh = await fetchHubState(candidate);
      saveStoredCredentials(candidate);
      setCreds(candidate);
      setHubState(fresh);
      showToast('Connesso ad AI Mission Control!', 'ok');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSyncError(
        msg === 'UNAUTHORIZED'
          ? 'Chiave di accesso non valida.'
          : `Impossibile contattare l'Hub Cloud (${msg}).`
      );
    } finally {
      setLoginTesting(false);
    }
  };

  const handleToggleAgent = async (agent: AgentItem) => {
    if (!creds || busyAction[agent.id]) return;
    const nextEnabled = !agent.enabled;

    // Aggiornamento ottimistico immediato (0ms)
    const prevState = hubState;
    if (hubState) {
      setHubState({
        ...hubState,
        agents: hubState.agents.map(a =>
          a.id === agent.id ? { ...a, enabled: nextEnabled, status: nextEnabled ? 'healthy' : 'paused' } : a
        ),
      });
    }

    setBusyAction(prev => ({ ...prev, [agent.id]: 'toggle' }));
    try {
      const res = await toggleAgentRemote(creds, agent.id, nextEnabled);
      setHubState(res.state);
      showToast(res.message, nextEnabled ? 'ok' : 'warn');
    } catch (err) {
      if (prevState) setHubState(prevState);
      showToast(`Errore toggle: ${err instanceof Error ? err.message : String(err)}`, 'err');
    } finally {
      setBusyAction(prev => {
        const copy = { ...prev };
        delete copy[agent.id];
        return copy;
      });
    }
  };

  const handleRunNow = async (agent: AgentItem) => {
    if (!creds || busyAction[agent.id]) return;
    setBusyAction(prev => ({ ...prev, [agent.id]: 'run' }));
    try {
      const res = await runAgentNowRemote(creds, agent.id);
      setHubState(res.state);
      showToast(res.message, res.queued ? 'warn' : 'ok');
    } catch (err) {
      showToast(`Errore avvio: ${err instanceof Error ? err.message : String(err)}`, 'err');
    } finally {
      setBusyAction(prev => {
        const copy = { ...prev };
        delete copy[agent.id];
        return copy;
      });
    }
  };

  const handleConfirmUndo = async (agent: AgentItem) => {
    if (!creds || busyAction[agent.id]) return;
    setConfirmUndoAgentId(null);
    setBusyAction(prev => ({ ...prev, [agent.id]: 'undo' }));
    try {
      const res = await undoLastOperationRemote(creds, agent.id);
      setHubState(res.state);
      setExpandedAgents(prev => ({ ...prev, [agent.id]: true }));
      showToast(res.message, res.queued ? 'warn' : 'ok');
    } catch (err) {
      showToast(`Annullamento non eseguito: ${err instanceof Error ? err.message : String(err)}`, 'err');
    } finally {
      setBusyAction(prev => {
        const copy = { ...prev };
        delete copy[agent.id];
        return copy;
      });
    }
  };

  const handleAddAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!creds || !newAgentId.trim() || !newAgentName.trim()) return;
    setBusyAction(prev => ({ ...prev, _new: 'add' }));
    try {
      const res = await registerNewAgentRemote(creds, {
        id: newAgentId.trim(),
        name: newAgentName.trim(),
        subtitle: newAgentSub.trim() || 'Agente personalizzato',
        platform: newAgentCloud ? 'custom' : 'macos_launchd',
        platformBadge: newAgentCloud ? 'Cloud Agent' : 'Agente Mac',
        runsWhenMacOff: newAgentCloud,
        scheduleLabel: newAgentSchedule.trim(),
        canRunNow: !newAgentCloud,
        canUndo: false,
      });
      setHubState(res.state);
      setShowAddModal(false);
      setNewAgentId('');
      setNewAgentName('');
      setNewAgentSub('');
      showToast('Nuovo agente registrato nella dashboard!', 'ok');
    } catch (err) {
      showToast(`Errore registrazione: ${err instanceof Error ? err.message : String(err)}`, 'err');
    } finally {
      setBusyAction(prev => {
        const copy = { ...prev };
        delete copy._new;
        return copy;
      });
    }
  };

  const toggleExpandAgent = (agent: AgentItem) => {
    const willOpen = !expandedAgents[agent.id];
    setExpandedAgents(prev => ({ ...prev, [agent.id]: willOpen }));
    if (willOpen && agent.runs?.[0]) {
      setExpandedRuns(prev => ({ ...prev, [agent.runs[0].id]: true }));
    }
  };

  const toggleExpandRun = (runId: string) => {
    setExpandedRuns(prev => ({ ...prev, [runId]: !prev[runId] }));
  };

  // === SCHERMATA DI ACCESSO PRIVATO ===
  if (!creds) {
    return (
      <div className="min-h-dvh flex items-center justify-center px-4 py-10">
        <div className="w-full max-w-md rounded-3xl border border-white/10 bg-slate-900/80 backdrop-blur-xl p-7 shadow-2xl">
          <div className="flex items-center gap-3.5 mb-6">
            <div className="h-12 w-12 rounded-2xl bg-gradient-to-br from-indigo-500 to-emerald-500 flex items-center justify-center shadow-lg shadow-indigo-500/25">
              <Bot className="h-6 w-6 text-white" />
            </div>
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-white">AI Mission Control</h1>
              <p className="text-xs text-slate-400">Centro di comando privato · Cloud 24/7</p>
            </div>
          </div>

          <p className="text-sm text-slate-300 leading-relaxed mb-6">
            Inserisci l&apos;endpoint del tuo Hub Cloud e la tua chiave segreta personale (oppure apri direttamente il{' '}
            <span className="text-indigo-300 font-medium">Link Magico / QR Code</span> dal Mac per collegare iPhone e iPad in un istante).
          </p>

          <form onSubmit={handleLoginSubmit} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1.5">URL Hub Cloud (Apps Script Web App)</label>
              <input
                type="url"
                required
                placeholder="https://script.google.com/macros/s/.../exec"
                value={inputUrl}
                onChange={e => setInputUrl(e.target.value)}
                className="w-full rounded-xl border border-white/10 bg-slate-950/80 px-3.5 py-2.5 text-sm text-white placeholder-slate-600 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1.5">Chiave Segreta Master (256-bit)</label>
              <div className="relative">
                <KeyRound className="h-4 w-4 text-slate-500 absolute left-3.5 top-3" />
                <input
                  type="password"
                  required
                  placeholder="••••••••••••••••••••••••••••••••"
                  value={inputKey}
                  onChange={e => setInputKey(e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-950/80 pl-10 pr-3.5 py-2.5 text-sm text-white placeholder-slate-600 focus:border-indigo-500 focus:outline-none"
                />
              </div>
            </div>

            {syncError && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
                {syncError}
              </div>
            )}

            <button
              type="submit"
              disabled={loginTesting}
              className="w-full rounded-xl bg-indigo-500 hover:bg-indigo-400 disabled:opacity-60 text-white font-medium py-2.5 text-sm transition flex items-center justify-center gap-2 cursor-pointer"
            >
              {loginTesting ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
              {loginTesting ? 'Verifica crittografica...' : 'Sblocca Mission Control'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  const agents = hubState?.agents || [];
  const macOnline = isMacOnline(hubState?.macHeartbeatAt || null);
  const pendingMacQueue = hubState?.macQueue || [];

  const filteredAgents = agents.filter(a => {
    if (filterTab === 'cloud') return a.runsWhenMacOff;
    if (filterTab === 'mac') return !a.runsWhenMacOff;
    if (filterTab === 'active') return a.enabled;
    return true;
  });

  const activeCount = agents.filter(a => a.enabled).length;
  const cloudCount = agents.filter(a => a.runsWhenMacOff).length;
  const totalRunsRecorded = agents.reduce((acc, a) => acc + (a.runs?.length || 0), 0);

  return (
    <div className="min-h-dvh pb-16">
      {/* Toast Flottante */}
      {toast && (
        <div className="fixed bottom-5 right-4 left-4 sm:left-auto sm:w-96 z-50 pointer-events-none">
          <div
            className={`pointer-events-auto rounded-2xl border px-4 py-3 shadow-2xl backdrop-blur-xl text-sm flex items-center gap-2.5 ${
              toast.kind === 'err'
                ? 'bg-rose-950/90 border-rose-500/40 text-rose-200'
                : toast.kind === 'warn'
                ? 'bg-amber-950/90 border-amber-500/40 text-amber-200'
                : 'bg-emerald-950/90 border-emerald-500/40 text-emerald-200'
            }`}
          >
            {toast.kind === 'err' ? (
              <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            )}
            <span className="leading-snug">{toast.text}</span>
          </div>
        </div>
      )}

      {/* Navbar Superiore */}
      <header className="sticky top-0 z-30 border-b border-white/[0.07] bg-[#090b10]/80 backdrop-blur-xl">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-3.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="h-10 w-10 rounded-2xl bg-gradient-to-br from-indigo-500 via-indigo-600 to-emerald-500 flex items-center justify-center shadow-lg shadow-indigo-500/20 shrink-0">
              <Bot className="h-5 w-5 text-white" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-base sm:text-lg font-semibold tracking-tight text-white truncate">
                  AI Mission Control
                </h1>
                <span className="hidden sm:inline-flex items-center gap-1 rounded-full bg-emerald-500/10 border border-emerald-500/25 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
                  <Cloud className="h-3 w-3" /> Cloud 24/7
                </span>
              </div>
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <span className="inline-flex items-center gap-1">
                  <span className={`h-1.5 w-1.5 rounded-full ${macOnline ? 'bg-emerald-400' : 'bg-slate-500'}`} />
                  {macOnline ? 'Mac Online' : 'Mac Spento · Cloud Attivo'}
                </span>
                {hubState?.updatedAt && (
                  <span className="hidden md:inline text-slate-500">
                    · Sync {formatItalianDateTime(hubState.updatedAt)}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <button
              onClick={() => refreshState(creds, false)}
              disabled={loading}
              title="Aggiorna stato"
              className="rounded-xl border border-white/10 bg-white/[0.04] hover:bg-white/[0.08] p-2.5 text-slate-300 transition cursor-pointer"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin text-indigo-400' : ''}`} />
            </button>

            <button
              onClick={() => setShowQrModal(true)}
              title="Collega iPhone / iPad con QR Code"
              className="rounded-xl border border-white/10 bg-white/[0.04] hover:bg-white/[0.08] px-3 py-2 text-xs font-medium text-slate-200 flex items-center gap-1.5 transition cursor-pointer"
            >
              <QrCode className="h-4 w-4 text-indigo-400" />
              <span className="hidden sm:inline">iPhone / iPad</span>
            </button>

            <button
              onClick={() => setShowAddModal(true)}
              className="rounded-xl bg-indigo-500 hover:bg-indigo-400 px-3 py-2 text-xs font-medium text-white flex items-center gap-1.5 shadow-lg shadow-indigo-500/20 transition cursor-pointer"
            >
              <Plus className="h-4 w-4" />
              <span className="hidden sm:inline">Nuovo Agente</span>
            </button>

            <button
              onClick={() => {
                if (window.confirm('Vuoi scollegare questo dispositivo da AI Mission Control?')) {
                  clearStoredCredentials();
                  setCreds(null);
                }
              }}
              title="Disconnetti dispositivo"
              className="rounded-xl border border-white/10 bg-white/[0.03] hover:bg-rose-500/15 hover:border-rose-500/30 p-2.5 text-slate-400 hover:text-rose-300 transition cursor-pointer"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-4 sm:px-6 pt-6 space-y-6">
        {/* KPI Riepilogativi */}
        <section className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="rounded-2xl border border-white/[0.08] bg-slate-900/60 p-4">
            <div className="text-xs text-slate-400 flex items-center justify-between">
              <span>Agenti Attivi</span>
              <Activity className="h-3.5 w-3.5 text-emerald-400" />
            </div>
            <div className="mt-1.5 text-2xl font-semibold text-white">
              {activeCount} <span className="text-sm font-normal text-slate-500">/ {agents.length}</span>
            </div>
          </div>

          <div className="rounded-2xl border border-white/[0.08] bg-slate-900/60 p-4">
            <div className="text-xs text-slate-400 flex items-center justify-between">
              <span>Autonomi a Mac Spento</span>
              <Cloud className="h-3.5 w-3.5 text-indigo-400" />
            </div>
            <div className="mt-1.5 text-2xl font-semibold text-white">
              {cloudCount} <span className="text-xs font-normal text-indigo-300">Cloud 24/7</span>
            </div>
          </div>

          <div className="rounded-2xl border border-white/[0.08] bg-slate-900/60 p-4">
            <div className="text-xs text-slate-400 flex items-center justify-between">
              <span>Sessioni Registrate</span>
              <Sparkles className="h-3.5 w-3.5 text-amber-400" />
            </div>
            <div className="mt-1.5 text-2xl font-semibold text-white">{totalRunsRecorded}</div>
          </div>

          <div className="rounded-2xl border border-white/[0.08] bg-slate-900/60 p-4">
            <div className="text-xs text-slate-400 flex items-center justify-between">
              <span>Ponte Mac</span>
              <Laptop className="h-3.5 w-3.5 text-sky-400" />
            </div>
            <div className="mt-1.5 text-sm font-medium text-white pt-1">
              {pendingMacQueue.length > 0 ? (
                <span className="text-amber-300">{pendingMacQueue.length} comando in coda</span>
              ) : macOnline ? (
                <span className="text-emerald-300">Connesso e pronto</span>
              ) : (
                <span className="text-slate-400">Standby (Mac spento)</span>
              )}
            </div>
          </div>
        </section>

        {/* Barra Filtri */}
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="inline-flex rounded-xl border border-white/[0.08] bg-slate-900/70 p-1">
            {(
              [
                ['all', `Tutti (${agents.length})`],
                ['cloud', `Cloud 24/7 (${cloudCount})`],
                ['mac', `Mac (${agents.length - cloudCount})`],
                ['active', `Attivi (${activeCount})`],
              ] as [FilterTab, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setFilterTab(key)}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                  filterTab === key ? 'bg-indigo-500 text-white shadow' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {syncError && (
            <span className="text-xs text-rose-400 flex items-center gap-1">
              <AlertTriangle className="h-3.5 w-3.5" /> {syncError}
            </span>
          )}
        </div>

        {/* Lista Card Agenti */}
        <section className="space-y-4">
          {filteredAgents.map(agent => {
            const isExpanded = Boolean(expandedAgents[agent.id]);
            const actionInFlight = busyAction[agent.id];
            const queuedForThisAgent = pendingMacQueue.filter(q => q.agentId === agent.id);
            const hasUndoableRun =
              agent.canUndo &&
              (agent.platform === 'github_actions' ||
                agent.platform === 'macos_launchd' ||
                (agent.runs || []).some(r => r.canUndo && !r.undone));

            return (
              <div
                key={agent.id}
                className={`rounded-3xl border transition-all duration-200 ${
                  agent.enabled
                    ? 'border-white/[0.1] bg-slate-900/75 shadow-xl shadow-black/20'
                    : 'border-white/[0.05] bg-slate-900/35 opacity-80'
                }`}
              >
                {/* Parte principale Card */}
                <div className="p-5 sm:p-6">
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex items-center gap-2.5 flex-wrap">
                        {/* Pallino Stato */}
                        <span
                          className={`h-2.5 w-2.5 rounded-full shrink-0 ${
                            !agent.enabled
                              ? 'bg-slate-500'
                              : agent.status === 'error'
                              ? 'bg-rose-500 shadow-[0_0_10px_rgba(244,63,94,0.7)]'
                              : agent.status === 'running'
                              ? 'bg-sky-400 animate-pulse'
                              : 'bg-emerald-400 shadow-[0_0_10px_rgba(52,211,153,0.6)]'
                          }`}
                        />
                        <h2 className="text-base sm:text-lg font-semibold text-white tracking-tight">
                          {agent.name}
                        </h2>

                        <span className="rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-0.5 text-[11px] font-medium text-slate-300">
                          {agent.platformBadge}
                        </span>

                        {agent.runsWhenMacOff ? (
                          <span className="rounded-full bg-indigo-500/15 border border-indigo-500/30 px-2.5 py-0.5 text-[11px] font-medium text-indigo-300 inline-flex items-center gap-1">
                            <Cloud className="h-3 w-3" /> Gira a Mac spento
                          </span>
                        ) : (
                          <span className="rounded-full bg-sky-500/10 border border-sky-500/25 px-2.5 py-0.5 text-[11px] font-medium text-sky-300 inline-flex items-center gap-1">
                            <Laptop className="h-3 w-3" /> Locale Mac
                          </span>
                        )}
                      </div>

                      <p className="text-xs sm:text-sm text-slate-400 leading-relaxed">{agent.subtitle}</p>

                      <div className="flex items-center gap-3 flex-wrap pt-1 text-xs text-slate-400">
                        <span className="inline-flex items-center gap-1 text-slate-300">
                          <Clock className="h-3.5 w-3.5 text-slate-500" />
                          {agent.scheduleLabel}
                        </span>
                        <span>·</span>
                        <span>Ultimo giro: {formatItalianDateTime(agent.lastRunAt)}</span>
                      </div>
                    </div>

                    {/* TOGGLE SWITCH ON / OFF */}
                    <div className="flex flex-col items-end gap-1 shrink-0">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={agent.enabled}
                        disabled={Boolean(actionInFlight)}
                        onClick={() => handleToggleAgent(agent)}
                        className={`relative inline-flex h-8 w-14 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                          agent.enabled ? 'bg-emerald-500' : 'bg-slate-700'
                        } ${actionInFlight === 'toggle' ? 'opacity-60' : ''}`}
                      >
                        <span
                          className={`pointer-events-none inline-block h-7 w-7 transform rounded-full bg-white shadow-md ring-0 transition duration-200 ease-in-out ${
                            agent.enabled ? 'translate-x-6' : 'translate-x-0'
                          }`}
                        />
                      </button>
                      <span
                        className={`text-[10px] font-semibold uppercase tracking-wider ${
                          agent.enabled ? 'text-emerald-400' : 'text-slate-500'
                        }`}
                      >
                        {agent.enabled ? 'Attivo' : 'Spento'}
                      </span>
                    </div>
                  </div>

                  {/* Ultimo Esito Sintetico */}
                  <div className="mt-4 rounded-2xl bg-slate-950/60 border border-white/[0.05] px-3.5 py-2.5 flex items-center justify-between gap-3 flex-wrap">
                    <p className="text-xs sm:text-sm text-slate-200 truncate">
                      {agent.lastSummary || 'Nessuna operazione ancora registrata'}
                    </p>
                    {queuedForThisAgent.length > 0 && (
                      <span className="rounded-lg bg-amber-500/15 border border-amber-500/30 px-2.5 py-1 text-[11px] font-medium text-amber-300">
                        ⏳ In coda ({queuedForThisAgent[0].commandType === 'UNDO_LAST' ? 'Annullamento' : 'Esecuzione'})
                      </span>
                    )}
                  </div>

                  {/* Pulsanti Azione: Esegui Ora + Annulla Ultima Operazione + Link */}
                  <div className="mt-4 flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 flex-wrap">
                      {agent.canRunNow && (
                        <button
                          type="button"
                          disabled={Boolean(actionInFlight)}
                          onClick={() => handleRunNow(agent)}
                          className="rounded-xl bg-white/[0.07] hover:bg-white/[0.13] disabled:opacity-50 border border-white/10 px-3.5 py-2 text-xs font-medium text-white inline-flex items-center gap-1.5 transition cursor-pointer"
                        >
                          {actionInFlight === 'run' ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
                          ) : (
                            <Play className="h-3.5 w-3.5 text-emerald-400 fill-emerald-400" />
                          )}
                          Esegui Ora
                        </button>
                      )}

                      {agent.canUndo && (
                        <button
                          type="button"
                          disabled={Boolean(actionInFlight) || !hasUndoableRun}
                          onClick={() =>
                            setConfirmUndoAgentId(prev => (prev === agent.id ? null : agent.id))
                          }
                          className="rounded-xl bg-amber-500/10 hover:bg-amber-500/20 disabled:opacity-35 border border-amber-500/25 px-3.5 py-2 text-xs font-medium text-amber-200 inline-flex items-center gap-1.5 transition cursor-pointer"
                        >
                          {actionInFlight === 'undo' ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <RotateCcw className="h-3.5 w-3.5 text-amber-400" />
                          )}
                          Annulla ultima operazione
                        </button>
                      )}

                      {agent.targetUrl && (
                        <a
                          href={agent.targetUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="rounded-xl border border-white/10 bg-white/[0.03] hover:bg-white/[0.08] px-3 py-2 text-xs text-emerald-300 inline-flex items-center gap-1.5 transition"
                        >
                          <FileSpreadsheet className="h-3.5 w-3.5" />
                          Excel Drive
                          <ArrowUpRight className="h-3 w-3 opacity-70" />
                        </a>
                      )}

                      {agent.externalUrl && (
                        <a
                          href={agent.externalUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="rounded-xl border border-white/10 bg-white/[0.03] hover:bg-white/[0.08] px-3 py-2 text-xs text-slate-300 inline-flex items-center gap-1 transition"
                        >
                          Console
                          <ArrowUpRight className="h-3 w-3 opacity-70" />
                        </a>
                      )}
                    </div>

                    {/* PULSANTE FRECCETTA A TENDINA PER MOSTRARE / NASCONDERE TUTTE LE OPERAZIONI */}
                    <button
                      type="button"
                      onClick={() => toggleExpandAgent(agent)}
                      className="rounded-xl border border-white/10 bg-white/[0.04] hover:bg-white/[0.09] px-3.5 py-2 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 transition cursor-pointer ml-auto"
                    >
                      {isExpanded ? (
                        <>
                          <ChevronDown className="h-4 w-4 text-indigo-400" />
                          Nascondi operazioni
                        </>
                      ) : (
                        <>
                          <ChevronRight className="h-4 w-4 text-slate-400" />
                          Operazioni ({agent.runs?.length || 0})
                        </>
                      )}
                    </button>
                  </div>

                  {/* Barra di Conferma Sicura per Annulla Ultima Operazione */}
                  {confirmUndoAgentId === agent.id && (
                    <div className="mt-3 rounded-2xl border border-amber-500/35 bg-amber-950/40 p-3.5 flex items-center justify-between gap-3 flex-wrap">
                      <div className="text-xs text-amber-200">
                        <strong>Confermi l&apos;annullamento dell&apos;ultima operazione?</strong>{' '}
                        {agent.platform === 'apps_script' &&
                          'I file smistati torneranno nella cartella e col nome originale.'}
                        {agent.platform === 'github_actions' &&
                          'Verrà ripristinata la versione precedente del file su cloud.'}
                        {agent.platform === 'macos_launchd' &&
                          'I file dell’ultimo lotto verranno riportati nella posizione originale sul Mac.'}
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleConfirmUndo(agent)}
                          className="rounded-lg bg-amber-500 hover:bg-amber-400 px-3 py-1.5 text-xs font-semibold text-slate-950 transition cursor-pointer"
                        >
                          Sì, annulla ora
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmUndoAgentId(null)}
                          className="rounded-lg border border-white/15 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-white/5 transition cursor-pointer"
                        >
                          Chiudi
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* SEZIONE A TENDINA ESPANDIBILE: CRONOLOGIA E SINGOLE OPERAZIONI */}
                {isExpanded && (
                  <div className="border-t border-white/[0.07] bg-slate-950/55 px-5 sm:px-6 py-4 rounded-b-3xl space-y-2.5">
                    {(!agent.runs || agent.runs.length === 0) ? (
                      <p className="text-xs text-slate-500 py-2">
                        Nessuna esecuzione ancora registrata per questo agente.
                      </p>
                    ) : (
                      agent.runs.map((run: AgentRun) => {
                        const runOpen = Boolean(expandedRuns[run.id]);
                        return (
                          <div
                            key={run.id}
                            className="rounded-2xl border border-white/[0.06] bg-slate-900/70 overflow-hidden"
                          >
                            <button
                              type="button"
                              onClick={() => toggleExpandRun(run.id)}
                              className="w-full px-4 py-3 text-left flex items-center justify-between gap-3 hover:bg-white/[0.03] transition cursor-pointer"
                            >
                              <div className="flex items-center gap-2.5 min-w-0">
                                {runOpen ? (
                                  <ChevronDown className="h-4 w-4 text-indigo-400 shrink-0" />
                                ) : (
                                  <ChevronRight className="h-4 w-4 text-slate-500 shrink-0" />
                                )}
                                <span
                                  className={`rounded-md px-2 py-0.5 text-[10px] font-semibold uppercase shrink-0 ${
                                    run.status === 'undone' || run.undone
                                      ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                                      : run.status === 'error'
                                      ? 'bg-rose-500/15 text-rose-300 border border-rose-500/30'
                                      : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/25'
                                  }`}
                                >
                                  {run.undone ? 'Già Annullato' : run.status === 'undone' ? 'Rollback' : run.status === 'error' ? 'Errore' : 'OK'}
                                </span>
                                <span className="text-xs sm:text-sm text-slate-200 font-medium truncate">
                                  {run.summary}
                                </span>
                              </div>

                              <div className="flex items-center gap-2 text-[11px] text-slate-400 shrink-0">
                                <span>{formatItalianDateTime(run.timestamp)}</span>
                                {run.durationSec > 0 && (
                                  <span className="hidden sm:inline text-slate-500">({run.durationSec}s)</span>
                                )}
                              </div>
                            </button>

                            {runOpen && (
                              <div className="border-t border-white/[0.05] bg-slate-950/60 px-4 py-3 space-y-2">
                                {(!run.operations || run.operations.length === 0) ? (
                                  <p className="text-xs text-slate-500">Nessun dettaglio aggiuntivo.</p>
                                ) : (
                                  run.operations.map((op, idx) => (
                                    <div
                                      key={idx}
                                      className="flex items-start gap-2.5 text-xs py-1 border-b border-white/[0.03] last:border-none"
                                    >
                                      <span className="mt-1 h-1.5 w-1.5 rounded-full bg-indigo-400 shrink-0" />
                                      <div className="min-w-0">
                                        <div className="text-slate-200 font-mono text-[11px] sm:text-xs break-all">
                                          {op.label}
                                        </div>
                                        {op.detail && (
                                          <div className="text-slate-400 text-[11px] mt-0.5">{op.detail}</div>
                                        )}
                                      </div>
                                    </div>
                                  ))
                                )}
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
      </main>

      {/* MODALE QR CODE PER COLLEGARE IPHONE E IPAD IN 2 SECONDI */}
      {showQrModal && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-3xl border border-white/10 bg-slate-900 p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <Smartphone className="h-5 w-5 text-indigo-400" />
                <h3 className="text-base font-semibold text-white">Installa su iPhone e iPad</h3>
              </div>
              <button
                onClick={() => setShowQrModal(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="text-xs text-slate-300 leading-relaxed">
              1. Inquadra questo QR Code con la fotocamera del tuo <strong>iPhone</strong> o <strong>iPad</strong> (effettua l&apos;accesso automatico senza digitare chiavi).
              <br />
              2. Su Safari tocca <strong>Condividi</strong> → <strong>Aggiungi alla schermata Home</strong> per averla come vera App a schermo intero funzionante anche a Mac spento!
            </p>

            <div className="flex justify-center py-2">
              {qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt="QR Pairing AI Mission Control"
                  className="h-56 w-56 rounded-2xl border-4 border-white shadow-lg"
                />
              ) : (
                <div className="h-56 w-56 rounded-2xl bg-slate-800 flex items-center justify-center">
                  <Loader2 className="h-6 w-6 animate-spin text-indigo-400" />
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => {
                navigator.clipboard.writeText(magicPairingUrl);
                setCopiedLink(true);
                setTimeout(() => setCopiedLink(false), 2500);
              }}
              className="w-full rounded-xl border border-white/10 bg-white/[0.06] hover:bg-white/[0.12] py-2.5 text-xs font-medium text-white flex items-center justify-center gap-2 transition cursor-pointer"
            >
              {copiedLink ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />}
              {copiedLink ? 'Link di accesso copiato!' : 'Copia Link di Accesso Diretto'}
            </button>
          </div>
        </div>
      )}

      {/* MODALE REGISTRA NUOVO AGENTE + SNIPPET PLUG & PLAY */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-3xl border border-white/10 bg-slate-900 p-6 shadow-2xl space-y-4 max-h-[90dvh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <Terminal className="h-5 w-5 text-emerald-400" />
                <h3 className="text-base font-semibold text-white">Aggiungi Nuovo Agente AI</h3>
              </div>
              <button
                onClick={() => setShowAddModal(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleAddAgent} className="space-y-3.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">ID Univoco</label>
                  <input
                    required
                    placeholder="es. agente_universita"
                    value={newAgentId}
                    onChange={e => setNewAgentId(e.target.value)}
                    className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Nome Visualizzato</label>
                  <input
                    required
                    placeholder="es. Assistente Documenti"
                    value={newAgentName}
                    onChange={e => setNewAgentName(e.target.value)}
                    className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">Descrizione Breve</label>
                <input
                  placeholder="Cosa fa questo agente..."
                  value={newAgentSub}
                  onChange={e => setNewAgentSub(e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Pianificazione</label>
                  <input
                    value={newAgentSchedule}
                    onChange={e => setNewAgentSchedule(e.target.value)}
                    className="w-full rounded-xl border border-white/10 bg-slate-950 px-3 py-2 text-xs text-white"
                  />
                </div>
                <label className="flex items-center gap-2 text-xs text-slate-300 pt-4 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newAgentCloud}
                    onChange={e => setNewAgentCloud(e.target.checked)}
                    className="rounded border-white/20"
                  />
                  Gira nel Cloud (a Mac spento)
                </label>
              </div>

              <div className="rounded-2xl bg-slate-950 border border-white/[0.06] p-3 text-[11px] text-slate-400 font-mono overflow-x-auto">
                <div className="text-slate-500 mb-1"># Collegamento automatico in Python (connectors/hub_sdk.py):</div>
                <div className="text-emerald-300">from hub_sdk import MissionControlClient</div>
                <div>hub = MissionControlClient()</div>
                <div>if hub.is_enabled(&quot;{newAgentId || 'mio_agente'}&quot;):</div>
                <div>&nbsp;&nbsp;&nbsp;&nbsp;# ... esegui lavoro agente ...</div>
                <div>&nbsp;&nbsp;&nbsp;&nbsp;hub.report_run(&quot;{newAgentId || 'mio_agente'}&quot;, summary=&quot;Completato&quot;, operations=[...])</div>
              </div>

              <button
                type="submit"
                disabled={Boolean(busyAction._new)}
                className="w-full rounded-xl bg-indigo-500 hover:bg-indigo-400 py-2.5 text-xs font-semibold text-white transition cursor-pointer"
              >
                {busyAction._new ? 'Registrazione...' : 'Aggiungi alla Dashboard'}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
