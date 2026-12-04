import { useState } from 'react';
import { ArrowUpRight, Loader2, Play, RotateCcw } from 'lucide-react';
import { formatDateTime } from '../lib/format';
import type { AgentItem, MacCommandItem } from '../types';
import { RunRow, Sheet, Switch } from './ui';

export function AgentSheet({
  agent,
  busy,
  queued,
  macOnline,
  onClose,
  onToggle,
  onRun,
  onUndo,
}: {
  agent: AgentItem;
  busy?: string;
  queued?: MacCommandItem;
  macOnline: boolean;
  onClose: () => void;
  onToggle: () => void;
  onRun: () => void;
  onUndo: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const runs = agent.runs || [];
  const undoable =
    agent.platform === 'github_actions' ||
    agent.platform === 'macos_launchd' ||
    runs.some((r) => r.canUndo && !r.undone);

  return (
    <Sheet title={agent.name} onClose={onClose}>
      <p className="-mt-1 mb-5 text-[15px] leading-snug text-muted">{agent.subtitle}</p>

      <div className="card mb-3 p-4">
        <p className="text-[13px] text-muted">Ultima sessione: {formatDateTime(agent.lastRunAt)}</p>
        <p className="mt-1 break-words text-[17px] font-semibold leading-snug">{agent.lastSummary || 'Non ha ancora lavorato.'}</p>
        {queued && (
          <p className="mt-2 text-[14px] font-medium text-warn">
            {queued.commandType === 'UNDO_LAST' ? 'Annullamento' : 'Avvio'} in attesa
            {macOnline ? ': parte tra poco.' : ' che il Mac si accenda.'}
          </p>
        )}
      </div>

      {confirming ? (
        <div className="card mb-3 p-4">
          <p className="mb-3 text-[15px] font-semibold">Vuoi annullare l’ultima operazione di {agent.name}?</p>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" className="btn" onClick={() => setConfirming(false)}>No, lascia</button>
            <button
              type="button"
              className="btn btn-ink"
              onClick={() => {
                setConfirming(false);
                onUndo();
              }}
            >
              Sì, annulla
            </button>
          </div>
        </div>
      ) : (
        <div className="mb-3 flex flex-wrap gap-2">
          {agent.canRunNow && (
            <button type="button" disabled={Boolean(busy)} onClick={onRun} className="btn btn-ink flex-1">
              {busy === 'run' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4 fill-current" />}
              Avvia ora
            </button>
          )}
          {agent.canUndo && (
            <button type="button" disabled={Boolean(busy) || !undoable} onClick={() => setConfirming(true)} className="btn flex-1">
              {busy === 'undo' ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCcw className="h-4 w-4" />}
              Annulla ultima
            </button>
          )}
        </div>
      )}

      <div className="card mb-7 divide-y divide-line">
        <div className="flex min-h-14 items-center justify-between gap-3 px-4 py-2">
          <span className="text-[15px] font-semibold">{agent.enabled ? 'Attivo' : 'In pausa'}</span>
          <Switch checked={agent.enabled} disabled={Boolean(busy)} label={`${agent.name} attivo`} onChange={onToggle} />
        </div>
        <Row label="Quando">{agent.scheduleLabel}</Row>
        <Row label="Dove">{agent.runsWhenMacOff ? 'Nel cloud, anche a Mac spento' : 'Sul Mac, quando è acceso'}</Row>
        {agent.targetUrl && (
          <a
            href={agent.targetUrl}
            target="_blank"
            rel="noreferrer"
            className="flex min-h-12 items-center justify-between gap-3 px-4 text-[15px] font-semibold"
          >
            Apri i file <ArrowUpRight className="h-4 w-4 text-muted" />
          </a>
        )}
      </div>

      <h3 className="mb-2 text-[17px] font-bold">Sessioni</h3>
      {runs.length ? (
        <div className="card overflow-hidden">{runs.map((run) => <RunRow key={run.id} run={run} />)}</div>
      ) : (
        <p className="text-[15px] text-muted">La prima sessione comparirà qui.</p>
      )}
    </Sheet>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-12 items-center justify-between gap-5 px-4 py-2 text-[15px]">
      <span className="text-muted">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  );
}
