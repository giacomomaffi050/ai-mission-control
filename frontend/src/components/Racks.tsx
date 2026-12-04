import { hasProblem, shortAge } from '../lib/format';
import type { AgentItem, AgentRun } from '../types';
import { StatusDot } from './ui';

/** L'Hub conserva 35 sessioni per agente: ogni scaffale ha 35 posti, uno per sessione. */
const COLS = 5;
const ROWS = 7;
const SLOT_W = 21;
const SLOT_H = 23;
const BOX = { w: 16, h: 14, dx: 4, dy: 4 };
const LEFT = 5;
const WIDTH = LEFT * 2 + COLS * SLOT_W;
const HEIGHT = ROWS * SLOT_H + 14;

const COLORS = ['#2f5fd0', '#f4f1fa', '#1f8f6b', '#8b54c9', '#ef8fb0', '#3bb3d6'];
export const agentColor = (index: number) => COLORS[index % COLORS.length];

function Crate({ run, slot, color, working }: { run: AgentRun; slot: number; color: string; working: boolean }) {
  const { w, h, dx, dy } = BOX;
  const x = LEFT + (slot % COLS) * SLOT_W + 1.5;
  const y = (Math.floor(slot / COLS) + 1) * SLOT_H - h;
  if (run.undone || run.status === 'undone') {
    return <rect x={x + 0.5} y={y + 0.5} width={w} height={h - 1} rx={1} fill="none" stroke={color} strokeDasharray="2.5 2" />;
  }
  const problem = hasProblem(run);
  return (
    // La scatola più recente entra per ultima
    <g className={working ? 'crate crate-working' : 'crate'} style={{ animationDelay: `${(COLS * ROWS - slot) * 9}ms` }}>
      <path d={`M${x} ${y}h${w}v${h}h${-w}z`} fill={problem ? '#e23d28' : color} />
      <path d={`M${x} ${y}l${dx} ${-dy}h${w}l${-dx} ${dy}z`} fill={problem ? '#f47a68' : `color-mix(in srgb, ${color}, white 38%)`} />
      <path d={`M${x + w} ${y}l${dx} ${-dy}v${h}l${-dx} ${dy}z`} fill={problem ? '#a82615' : `color-mix(in srgb, ${color}, #101a3a 32%)`} />
      {problem ? (
        <path d={`M${x + w / 2} ${y + 3}v5M${x + w / 2} ${y + 10.5}v.5`} stroke="#fff" strokeWidth={2.2} strokeLinecap="round" />
      ) : (
        <path d={`M${x + 2.5} ${y + h - 4}h5`} stroke="#101a3a" strokeOpacity={0.35} strokeWidth={1.8} />
      )}
    </g>
  );
}

function Rack({ agent, color, onSelect }: { agent: AgentItem; color: string; onSelect: () => void }) {
  const runs = (agent.runs || []).slice(0, COLS * ROWS);
  return (
    <button type="button" onClick={onSelect} className="rack flex min-w-0 flex-col items-stretch text-left">
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} aria-hidden="true" className={`w-full ${agent.enabled ? '' : 'opacity-45'}`}>
        <path d={`M${LEFT} 2H${WIDTH - LEFT}V${ROWS * SLOT_H}H${LEFT}z`} fill="var(--rack-back)" />
        {runs.map((run, i) => (
          <Crate key={run.id} run={run} slot={i} color={color} working={i === 0 && agent.status === 'running'} />
        ))}
        {Array.from({ length: ROWS }, (_, i) => (
          <rect key={i} x={LEFT} y={(i + 1) * SLOT_H} width={WIDTH - LEFT * 2} height={2.5} fill="var(--rack)" />
        ))}
        <path d={`M${LEFT - 2} 0V${HEIGHT}M${WIDTH - LEFT + 2} 0V${HEIGHT}`} stroke="var(--rack)" strokeWidth={4} />
      </svg>
      <span className="rack-sign">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-[14px] font-bold">{agent.name}</span>
          <StatusDot agent={agent} />
        </span>
        <span className="block truncate text-[12px] text-muted">
          {!agent.enabled ? 'in pausa' : agent.status === 'running' ? 'al lavoro' : shortAge(agent.lastRunAt) || 'mai partito'}
        </span>
      </span>
    </button>
  );
}

export function Racks({ agents, onSelect }: { agents: AgentItem[]; onSelect: (id: string) => void }) {
  return (
    <div className="racks">
      {agents.map((agent, i) => (
        <Rack key={agent.id} agent={agent} color={agentColor(i)} onSelect={() => onSelect(agent.id)} />
      ))}
    </div>
  );
}
