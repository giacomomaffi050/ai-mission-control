import { useEffect, useRef, type ReactNode } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { formatDateTime, formatTime, hasProblem } from '../lib/format';
import type { AgentItem, AgentRun } from '../types';

export function StatusDot({ agent }: { agent: AgentItem }) {
  const [color, label] = !agent.enabled
    ? ['bg-muted/50', 'in pausa']
    : agent.status === 'error'
      ? ['bg-err', 'errore']
      : agent.status === 'warning'
        ? ['bg-warn', 'da controllare']
        : agent.status === 'running'
          ? ['bg-ok animate-pulse', 'al lavoro']
          : ['bg-ok', 'attivo'];
  return <span role="img" aria-label={label} className={`h-2 w-2 shrink-0 rounded-full ${color}`} />;
}

export function Switch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onChange}
      className={`h-8 w-13 shrink-0 rounded-full p-1 transition-colors disabled:opacity-50 ${checked ? 'bg-ok' : 'bg-muted/35'}`}
    >
      <span
        className={`block h-6 w-6 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-5' : ''}`}
      />
    </button>
  );
}

export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      className="sheet"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => e.target === ref.current && onClose()}
    >
      <div className="sticky top-0 z-10 -mx-[18px] flex items-center justify-between gap-3 bg-paper px-[18px] pb-3 pt-4">
        <h2 className="min-w-0 truncate text-[22px] font-bold tracking-tight">{title}</h2>
        <button type="button" onClick={onClose} aria-label="Chiudi" className="btn btn-round">
          <X className="h-5 w-5" />
        </button>
      </div>
      {children}
    </dialog>
  );
}

export function RunRow({ run, agentName }: { run: AgentRun; agentName?: string }) {
  const undone = run.undone || run.status === 'undone';
  const state = undone
    ? ['Annullata', 'text-muted']
    : run.status === 'error'
      ? ['Errore', 'text-err']
      : run.status === 'warning'
        ? ['Da controllare', 'text-warn']
        : run.status === 'running'
          ? ['In corso', 'text-ok']
          : null;
  return (
    <details className="group border-t border-line first:border-t-0">
      <summary className="flex list-none items-start gap-3 px-4 py-3 [&::-webkit-details-marker]:hidden">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap gap-x-2 text-[13px] text-muted">
            <span className="tabular-nums">{agentName ? formatTime(run.timestamp) : formatDateTime(run.timestamp)}</span>
            {agentName && <span>{agentName}</span>}
            {state && <span className={`font-semibold ${state[1]}`}>{state[0]}</span>}
          </div>
          <p className={`text-[15px] leading-snug group-open:line-clamp-none line-clamp-2 break-words ${hasProblem(run) ? 'font-semibold' : ''}`}>
            {run.summary}
          </p>
        </div>
        <ChevronDown className="mt-1 h-4 w-4 shrink-0 text-muted transition-transform group-open:rotate-180" />
      </summary>
      <ul className="space-y-2 px-4 pb-4">
        {run.operations?.length ? (
          run.operations.map((op, i) => (
            <li key={i} className="text-[13px]">
              <div className="break-words font-mono text-[12px]">{op.label}</div>
              {op.detail && <div className="break-words text-muted">{op.detail}</div>}
            </li>
          ))
        ) : (
          <li className="text-[13px] text-muted">Nessun altro dettaglio.</li>
        )}
      </ul>
    </details>
  );
}
