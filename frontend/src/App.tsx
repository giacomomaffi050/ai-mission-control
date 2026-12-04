import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Activity,
  AlertTriangle,
  Bell,
  ChevronRight,
  Contrast,
  Loader2,
  LogOut,
  Play,
  Plus,
  QrCode,
  RefreshCw,
  ScrollText,
  Settings2,
  Warehouse,
} from 'lucide-react';
import {
  adoptDeviceKey,
  clearStoredCredentials,
  consumeUrlSetupHash,
  fetchHubState,
  loadCachedHubState,
  loadPersistentCredentialsFallback,
  loadStoredCredentials,
  registerNewAgentRemote,
  runAgentNowRemote,
  runCeoAuditRemote,
  toggleAgentRemote,
  undoLastOperationRemote,
} from './api/hubClient';
import { AgentSheet } from './components/AgentSheet';
import { Login } from './components/Login';
import { NewAgentSheet } from './components/NewAgentSheet';
import { PairSheet } from './components/PairSheet';
import { Racks, agentColor } from './components/Racks';
import { RunRow, StatusDot, Switch } from './components/ui';
import { applyAgentDisplayOverrides, formatDateTime, formatDay, hasProblem, isMacOnline } from './lib/format';
import { useTheme, type ThemeChoice } from './lib/theme';
import type { AgentItem, AgentRun, HubCredentials, HubState } from './types';

type Section = 'map' | 'log' | 'system';
type Kind = 'ok' | 'warn' | 'err';
type SheetName = 'pair' | 'new' | null;

const NOTIF_KEY = 'ai_mission_control_sys_notif_v1';
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export default function App() {
  const { choice, choose } = useTheme();
  const [creds, setCreds] = useState<HubCredentials | null>(() => consumeUrlSetupHash() || loadStoredCredentials());
  const [hubState, setHubState] = useState<HubState | null>(() => loadCachedHubState());
  const [loading, setLoading] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; kind: Kind } | null>(null);
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [section, setSection] = useState<Section>('map');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sheet, setSheet] = useState<SheetName>(null);
  const [logFilter, setLogFilter] = useState('all');
  const [sysNotif, setSysNotif] = useState<boolean>(() => {
    try {
      return (
        typeof Notification !== 'undefined' &&
        Notification.permission === 'granted' &&
        localStorage.getItem(NOTIF_KEY) !== '0'
      );
    } catch {
      return false;
    }
  });
  const lastSeenRunIds = useRef<Record<string, string>>({});
  const lastCeoAlert = useRef('');
  const toastRef = useRef<HTMLDivElement>(null);

  const notifyUser = useCallback(
    (title: string, text: string, kind: Kind = 'ok') => {
      if (document.visibilityState !== 'visible' && sysNotif) {
        try {
          new Notification(title || 'AI Mission Control', { body: text, tag: `mc_${kind}_${Date.now()}` });
          return;
        } catch {
          // Alcuni browser vietano le notifiche create dalla pagina: resta l'avviso interno
        }
      }
      setToast({ text: title ? `${title}: ${text}` : text, kind });
    },
    [sysNotif]
  );

  useEffect(() => {
    if (!toast) return;
    // Il popover sta sopra anche ai pannelli aperti
    toastRef.current?.showPopover?.();
    const timer = setTimeout(() => setToast(null), toast.kind === 'ok' ? 4000 : 6000);
    return () => clearTimeout(timer);
  }, [toast]);

  const toggleNotifications = async () => {
    if (typeof Notification === 'undefined') {
      notifyUser('', 'Per ricevere le notifiche su iPhone, aggiungi prima l’app alla schermata Home.', 'warn');
      return;
    }
    const next = !sysNotif;
    if (next && (await Notification.requestPermission()) !== 'granted') {
      notifyUser('', 'Le notifiche sono bloccate nelle impostazioni del browser.', 'warn');
      return;
    }
    setSysNotif(next);
    try {
      localStorage.setItem(NOTIF_KEY, next ? '1' : '0');
    } catch {
      // Navigazione privata: la scelta vale fino alla chiusura
    }
  };

  useEffect(() => {
    if (creds) return;
    void loadPersistentCredentialsFallback().then((recovered) => recovered && setCreds(recovered));
  }, [creds]);

  const refreshState = useCallback(
    async (silent = false) => {
      if (!creds) return;
      if (!silent) setLoading(true);
      try {
        const fresh = await fetchHubState(creds);
        setSyncError(null);
        const seen = lastSeenRunIds.current;
        const isFirstLoad = Object.keys(seen).length === 0;
        for (const ag of applyAgentDisplayOverrides(fresh.agents || [])) {
          const latest = ag.runs?.[0];
          if (!latest) continue;
          if (!isFirstLoad && seen[ag.id] && seen[ag.id] !== latest.id) {
            const kind = latest.status === 'error' ? 'err' : latest.status === 'warning' || latest.status === 'undone' ? 'warn' : 'ok';
            notifyUser(ag.name, latest.summary || (kind === 'err' ? 'operazione non riuscita' : 'operazione completata'), kind);
          }
          seen[ag.id] = latest.id;
        }
        const report = fresh.ceoReport;
        if (report?.lastAuditAt) {
          const isNew = lastCeoAlert.current && lastCeoAlert.current !== report.lastAuditAt;
          if (report.overallStatus === 'attention' && isNew) notifyUser('CEO', report.summary, 'warn');
          if (report.overallStatus === 'attention' || !lastCeoAlert.current) lastCeoAlert.current = report.lastAuditAt;
        }
        setHubState(fresh);
      } catch (err) {
        setSyncError(errorText(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [creds, notifyUser]
  );

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  // Ogni dispositivo usa una chiave propria, che si può revocare senza scollegare gli altri
  useEffect(() => {
    if (!creds || creds.ownKey) return;
    void adoptDeviceKey(creds).then((next) => next && setCreds(next));
  }, [creds]);

  const working = Boolean(hubState?.macQueue?.length || hubState?.agents.some((a) => a.status === 'running'));
  useEffect(() => {
    if (!creds) return;
    const timer = setInterval(
      () => {
        if (document.visibilityState === 'visible') void refreshState(true);
      },
      working ? 4000 : 25000
    );
    return () => clearInterval(timer);
  }, [creds, working, refreshState]);

  const withBusy = async (key: string, action: string, failure: string, work: () => Promise<void>) => {
    if (busy[key]) return;
    setBusy((prev) => ({ ...prev, [key]: action }));
    try {
      await work();
    } catch (err) {
      notifyUser('', `${failure}: ${errorText(err)}`, 'err');
    } finally {
      setBusy(({ [key]: _done, ...rest }) => rest);
    }
  };

  const toggleAgent = (agent: AgentItem) =>
    withBusy(agent.id, 'toggle', 'Modifica non riuscita', async () => {
      const enabled = !agent.enabled;
      const previous = hubState;
      setHubState(
        (s) =>
          s && {
            ...s,
            agents: s.agents.map((a) => (a.id === agent.id ? { ...a, enabled, status: enabled ? 'healthy' : 'paused' } : a)),
          }
      );
      try {
        const res = await toggleAgentRemote(creds!, agent.id, enabled);
        setHubState(res.state);
        notifyUser('', res.message, enabled ? 'ok' : 'warn');
      } catch (err) {
        setHubState(previous);
        throw err;
      }
    });

  const runAgent = (agent: AgentItem) =>
    withBusy(agent.id, 'run', 'Avvio non riuscito', async () => {
      const res = await runAgentNowRemote(creds!, agent.id);
      setHubState(res.state);
      notifyUser('', res.message, res.queued ? 'warn' : 'ok');
    });

  const undoAgent = (agent: AgentItem) =>
    withBusy(agent.id, 'undo', 'Annullamento non riuscito', async () => {
      const res = await undoLastOperationRemote(creds!, agent.id);
      setHubState(res.state);
      notifyUser('', res.message, res.queued ? 'warn' : 'ok');
    });

  const runAudit = () =>
    withBusy('_ceo', 'audit', 'Controllo non riuscito', async () => {
      const res = await runCeoAuditRemote(creds!);
      setHubState(res.state);
      notifyUser('CEO', res.message, res.ceoReport.overallStatus === 'attention' ? 'warn' : 'ok');
    });

  const addAgent = (agent: Partial<AgentItem>) =>
    withBusy('_new', 'add', 'Agente non aggiunto', async () => {
      const res = await registerNewAgentRemote(creds!, agent);
      setHubState(res.state);
      setSheet(null);
      notifyUser('', `${agent.name} aggiunto`, 'ok');
    });

  const agents = useMemo(() => applyAgentDisplayOverrides(hubState?.agents || []), [hubState?.agents]);
  const timeline = useMemo(() => {
    const items = agents
      .flatMap((agent) => (agent.runs || []).map((run) => ({ agent, run })))
      .filter(({ agent, run }) => logFilter === 'all' || (logFilter === 'issues' ? hasProblem(run) : agent.id === logFilter))
      .sort((a, b) => new Date(b.run.timestamp).getTime() - new Date(a.run.timestamp).getTime());
    const days: { day: string; items: { agent: AgentItem; run: AgentRun }[] }[] = [];
    for (const item of items) {
      const day = formatDay(item.run.timestamp);
      if (days.at(-1)?.day !== day) days.push({ day, items: [] });
      days.at(-1)!.items.push(item);
    }
    return days;
  }, [agents, logFilter]);

  const toastView = toast && (
    <div ref={toastRef} popover="manual" role="status" key={toast.text} className="toast text-[15px] font-medium leading-snug">
      <span className="flex items-start gap-2.5">
        {toast.kind !== 'ok' && <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />}
        {toast.text}
      </span>
    </div>
  );

  if (!creds) {
    return (
      <>
        <Login
          onConnected={(next, state) => {
            setHubState(state);
            setCreds(next);
          }}
        />
        {toastView}
      </>
    );
  }

  const macOnline = isMacOnline(hubState?.macHeartbeatAt);
  const queue = hubState?.macQueue || [];
  const report = hubState?.ceoReport;
  const weekAgo = Date.now() - 7 * 86400000;
  const weekRuns = agents.flatMap((a) => a.runs || []).filter((r) => new Date(r.timestamp).getTime() > weekAgo).length;
  const failing = agents.filter((a) => a.enabled && a.status === 'error');
  const needsAttention = failing.length > 0 || report?.overallStatus === 'attention';
  const selected = agents.find((a) => a.id === selectedId);

  const headline = !hubState
    ? syncError ? 'Nessun collegamento' : 'Cerco i tuoi agenti…'
    : failing.length === 1
      ? `${failing[0].name} ha un problema`
      : needsAttention
        ? 'Qualcosa da controllare'
        : agents.some((a) => a.status === 'running')
          ? 'Agenti al lavoro'
          : 'Tutto in ordine';

  const go = (next: Section) => {
    setSection(next);
    window.scrollTo(0, 0);
  };

  return (
    <div className="min-h-dvh lg:pl-24">
      {section === 'map' && (
        <main className="lg:grid lg:min-h-dvh lg:grid-cols-[1fr_420px]">
          <section className="warehouse flex flex-col justify-between gap-6 px-4 pb-5 pt-[max(22px,env(safe-area-inset-top))] lg:sticky lg:top-0 lg:h-dvh lg:px-10 lg:pb-8 lg:pt-10">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h1 className="text-[34px] font-extrabold leading-[1.05] tracking-tight lg:text-[56px]">{headline}</h1>
                <p className="mt-2 text-[15px] font-medium lg:text-[18px]">
                  {weekRuns} sessioni in 7 giorni. Mac {macOnline ? 'acceso' : 'spento'}.
                </p>
              </div>
              <button
                type="button"
                aria-label="Aggiorna"
                disabled={loading}
                onClick={() => void refreshState()}
                className="grid h-11 w-11 shrink-0 place-items-center"
              >
                <RefreshCw className={`h-6 w-6 ${loading ? 'animate-spin' : ''}`} />
              </button>
            </div>
            <Racks agents={agents} onSelect={setSelectedId} />
          </section>

          <div className="mx-auto w-full max-w-xl px-4 pb-28 pt-4 lg:py-10">
            <div className="grid grid-cols-1 gap-3">
              {syncError && (
                <Notice onClick={() => void refreshState()} title="Dati non aggiornati">
                  Il centro di controllo non risponde ({syncError}). Tocca per riprovare.
                </Notice>
              )}
              {report?.overallStatus === 'attention' && (
                <Notice onClick={() => go('system')} title="Il CEO ha trovato qualcosa">{report.summary}</Notice>
              )}
              {queue.length > 0 && (
                <p className="px-2 text-[14px] text-muted">
                  {queue.length === 1 ? '1 comando aspetta' : `${queue.length} comandi aspettano`} il Mac.
                </p>
              )}
              <ul className="card divide-y divide-line">
                {agents.map((agent, i) => (
                  <li key={agent.id} className="flex items-center gap-1 pr-3">
                    <button type="button" onClick={() => setSelectedId(agent.id)} className="flex min-w-0 flex-1 items-center gap-3 py-3.5 pl-4 text-left">
                      <span className="h-9 w-2 shrink-0 rounded-sm border border-ink/15" style={{ background: agentColor(i) }} />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2 text-[16px] font-semibold">
                          <span className="truncate">{agent.name}</span>
                          <StatusDot agent={agent} />
                        </span>
                        <span className="block truncate text-[14px] text-muted">
                          {agent.enabled ? agent.lastSummary || 'Pronto' : 'In pausa'}
                        </span>
                      </span>
                    </button>
                    {agent.canRunNow && agent.enabled && (
                      <button
                        type="button"
                        aria-label={`Avvia ${agent.name}`}
                        disabled={Boolean(busy[agent.id])}
                        onClick={() => void runAgent(agent)}
                        className="btn btn-round"
                      >
                        {busy[agent.id] === 'run' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4 fill-current" />}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              <p className="px-2 text-[13px] leading-snug text-muted">
                Ogni scaffale è un agente, ogni scatola una sua sessione. Rosse quelle con problemi.
              </p>
            </div>
          </div>
        </main>
      )}

      {section === 'log' && (
        <Page title="Diario">
          <div className="-mx-4 mb-6 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none]">
            {[['all', 'Tutto'], ['issues', 'Problemi'], ...agents.map((a) => [a.id, a.name])].map(([id, label]) => (
              <button key={id} type="button" aria-pressed={logFilter === id} onClick={() => setLogFilter(id)} className="chip">
                {label}
              </button>
            ))}
          </div>
          {timeline.length === 0 && (
            <p className="text-[16px] text-muted">
              {logFilter === 'issues' ? 'Nessun problema registrato.' : 'Le sessioni degli agenti compariranno qui.'}
            </p>
          )}
          {timeline.map(({ day, items }) => (
            <section key={day} className="mb-6">
              <h2 className="mb-2 text-[17px] font-bold">{day}</h2>
              <div className="card overflow-hidden">
                {items.map(({ agent, run }) => (
                  <RunRow key={`${agent.id}_${run.id}`} run={run} agentName={agent.name} />
                ))}
              </div>
            </section>
          ))}
        </Page>
      )}

      {section === 'system' && (
        <Page title="Sistema">
          <section className="card mb-3 p-5">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-[15px] font-semibold text-muted">Salute degli agenti</h2>
                <p className={`text-[44px] font-bold leading-tight tracking-tight tabular-nums ${report?.overallStatus === 'attention' ? 'text-warn' : ''}`}>
                  {report ? `${report.healthScore}%` : '–'}
                </p>
              </div>
              <button type="button" disabled={Boolean(busy._ceo)} onClick={() => void runAudit()} className="btn btn-ink">
                {busy._ceo ? <Loader2 className="h-4 w-4 animate-spin" /> : <Activity className="h-4 w-4" />}
                Controlla ora
              </button>
            </div>
            <p className="mt-2 text-[15px] leading-snug">{report?.summary || 'Il CEO non ha ancora fatto il primo controllo.'}</p>
            {report && <p className="mt-1 text-[13px] text-muted">Ultimo controllo: {formatDateTime(report.lastAuditAt)}</p>}
            {Boolean(report?.findings?.length) && (
              <ul className="mt-4 space-y-3 border-t border-line pt-4">
                {report!.findings.map((f, i) => (
                  <li key={`${f.code}_${i}`} className="flex gap-2.5 text-[15px] leading-snug">
                    <span
                      className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${f.level === 'attention' ? 'bg-warn' : f.level === 'healed' ? 'bg-ok' : 'bg-muted'}`}
                    />
                    {f.message}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="card mb-6 divide-y divide-line text-[15px]">
            <div className="flex min-h-12 items-center justify-between gap-4 px-5 py-2">
              <span className="text-muted">Mac visto l’ultima volta</span>
              <span className="text-right">{macOnline ? 'Ora, è acceso' : formatDateTime(hubState?.macHeartbeatAt)}</span>
            </div>
            <div className="flex min-h-12 items-center justify-between gap-4 px-5 py-2">
              <span className="text-muted">Comandi in attesa</span>
              <span>{queue.length || 'Nessuno'}</span>
            </div>
          </section>

          <section className="card mb-6 divide-y divide-line">
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
              <span className="flex items-center gap-3.5 text-[16px] font-semibold"><Contrast className="h-5 w-5 text-muted" /> Aspetto</span>
              <span className="flex gap-1">
                {([['auto', 'Auto'], ['light', 'Chiaro'], ['dark', 'Scuro']] as [ThemeChoice, string][]).map(([value, label]) => (
                  <button key={value} type="button" aria-pressed={choice === value} onClick={() => choose(value)} className="chip">
                    {label}
                  </button>
                ))}
              </span>
            </div>
            <div className="flex min-h-16 items-center gap-3.5 px-5 py-3">
              <Bell className="h-5 w-5 shrink-0 text-muted" />
              <span className="flex-1">
                <span className="block text-[16px] font-semibold">Notifiche</span>
                <span className="block text-[14px] text-muted">Quando l’app è aperta ma non la stai guardando</span>
              </span>
              <Switch checked={sysNotif} label="Notifiche" onChange={() => void toggleNotifications()} />
            </div>
            <Action icon={<QrCode className="h-5 w-5" />} label="Collega un dispositivo" onClick={() => setSheet('pair')} />
            <Action icon={<Plus className="h-5 w-5" />} label="Nuovo agente" onClick={() => setSheet('new')} />
          </section>

          <button
            type="button"
            className="btn w-full text-err"
            onClick={() => {
              if (window.confirm('Scollegare questo dispositivo? Per rientrare servirà di nuovo il QR.')) {
                clearStoredCredentials();
                setCreds(null);
              }
            }}
          >
            <LogOut className="h-4 w-4" /> Scollega questo dispositivo
          </button>
        </Page>
      )}

      <nav aria-label="Sezioni" className="nav">
        {(
          [
            ['map', 'Magazzino', Warehouse],
            ['log', 'Diario', ScrollText],
            ['system', 'Sistema', Settings2],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            aria-current={section === id ? 'page' : undefined}
            onClick={() => go(id)}
          >
            <Icon className="h-5 w-5" />
            {label}
          </button>
        ))}
      </nav>

      {selected && (
        <AgentSheet
          agent={selected}
          busy={busy[selected.id]}
          queued={queue.find((q) => q.agentId === selected.id)}
          macOnline={macOnline}
          onClose={() => setSelectedId(null)}
          onToggle={() => void toggleAgent(selected)}
          onRun={() => void runAgent(selected)}
          onUndo={() => void undoAgent(selected)}
        />
      )}
      {sheet === 'pair' && <PairSheet creds={creds} onClose={() => setSheet(null)} />}
      {sheet === 'new' && <NewAgentSheet busy={Boolean(busy._new)} onClose={() => setSheet(null)} onSubmit={(a) => void addAgent(a)} />}
      {toastView}
    </div>
  );
}

function Page({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="min-h-dvh px-4 pb-32 pt-[max(28px,env(safe-area-inset-top))]">
      <div className="mx-auto max-w-2xl">
        <h1 className="mb-5 text-[34px] font-extrabold tracking-tight">{title}</h1>
        {children}
      </div>
    </main>
  );
}

function Notice({ title, onClick, children }: { title: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="card flex w-full items-start gap-3 p-4 text-left">
      <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warn" />
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] font-semibold">{title}</span>
        <span className="line-clamp-2 text-[14px] leading-snug text-muted">{children}</span>
      </span>
    </button>
  );
}

function Action({ icon, label, onClick }: { icon: ReactNode; label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex min-h-14 w-full items-center gap-3.5 px-5 text-left text-[16px] font-semibold">
      <span className="text-muted">{icon}</span>
      <span className="flex-1">{label}</span>
      <ChevronRight className="h-4 w-4 text-muted" />
    </button>
  );
}
