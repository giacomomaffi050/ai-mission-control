import type { AgentItem, AgentRun } from '../types';

const AGENT_DISPLAY_OVERRIDES: Record<string, { name: string; subtitle?: string }> = {
  intesa_xme_cloud: { name: 'Intesa' },
  drive_ocr_cloud: {
    name: 'Archibo',
    subtitle: 'Legge, rinomina e ordina automaticamente i file su Google Drive',
  },
  mac_desktop_sync: {
    name: 'Swipo',
    subtitle: 'Pulisce la Scrivania del Mac e porta i file su Google Drive',
  },
};

export function applyAgentDisplayOverrides(list: AgentItem[]): AgentItem[] {
  return list.map((a) => ({ ...a, ...AGENT_DISPLAY_OVERRIDES[a.id] }));
}

const dayKey = (d: Date) => d.toDateString();

/** "Oggi", "Ieri" oppure "mercoledì 2 dicembre" */
export function formatDay(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Senza data';
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (dayKey(d) === dayKey(new Date())) return 'Oggi';
  if (dayKey(d) === dayKey(yesterday)) return 'Ieri';
  const text = d.toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long' });
  return text[0].toUpperCase() + text.slice(1);
}

export function formatTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Mai';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.replace('T', ' ').slice(0, 16);
  const day = formatDay(iso);
  const short = day === 'Oggi' || day === 'Ieri' ? day : d.toLocaleDateString('it-IT', { day: 'numeric', month: 'short' });
  return `${short}, ${formatTime(iso)}`;
}

/** Età compatta per le targhe degli scaffali: "ora", "12 min", "5 h", "3 g" */
export function shortAge(iso: string | null): string {
  const min = iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 60000) : NaN;
  if (Number.isNaN(min)) return '';
  if (min < 1) return 'ora';
  if (min < 60) return `${min} min`;
  if (min < 1440) return `${Math.floor(min / 60)} h`;
  return `${Math.floor(min / 1440)} g`;
}

export function isMacOnline(macHeartbeatAt: string | null | undefined): boolean {
  if (!macHeartbeatAt) return false;
  return Date.now() - new Date(macHeartbeatAt).getTime() <= 4 * 60 * 1000;
}

export const hasProblem = (run: AgentRun) => !run.undone && (run.status === 'error' || run.status === 'warning');
