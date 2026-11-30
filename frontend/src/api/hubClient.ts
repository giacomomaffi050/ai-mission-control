import type { AgentItem, HubCredentials, HubState } from '../types';

const CREDS_STORAGE_KEY = 'ai_mission_control_creds_v1';
const CACHE_STORAGE_KEY = 'ai_mission_control_state_cache_v1';

/**
 * Controlla se l'URL corrente contiene `#setup=<encodedUrl>&key=<masterKey>`
 * (es. da scansione QR Code iPhone/iPad), salva le credenziali in locale e
 * ripulisce istantaneamente l'hash dalla barra indirizzi.
 */
export function consumeUrlSetupHash(): HubCredentials | null {
  if (typeof window === 'undefined') return null;
  const rawHash = window.location.hash || '';
  if (!rawHash.startsWith('#setup=')) return null;

  try {
    const params = new URLSearchParams(rawHash.slice(1));
    const hubUrl = (params.get('setup') || '').trim();
    const masterKey = (params.get('key') || '').trim();
    if (hubUrl && masterKey) {
      const creds: HubCredentials = { hubUrl, masterKey };
      saveStoredCredentials(creds);
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      return creds;
    }
  } catch {
    // Ignore malformed hash
  }
  return null;
}

export function loadStoredCredentials(): HubCredentials | null {
  try {
    const raw = localStorage.getItem(CREDS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as HubCredentials;
    if (parsed?.hubUrl && parsed?.masterKey) return parsed;
    return null;
  } catch {
    return null;
  }
}

export function saveStoredCredentials(creds: HubCredentials): void {
  localStorage.setItem(CREDS_STORAGE_KEY, JSON.stringify(creds));
}

export function clearStoredCredentials(): void {
  localStorage.removeItem(CREDS_STORAGE_KEY);
}

export function loadCachedHubState(): HubState | null {
  try {
    const raw = localStorage.getItem(CACHE_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as HubState) : null;
  } catch {
    return null;
  }
}

export function saveCachedHubState(state: HubState): void {
  try {
    localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore quota errors
  }
}

async function callHubApi<T>(creds: HubCredentials, payload: Record<string, unknown>): Promise<T> {
  // Content-Type: text/plain evita il preflight OPTIONS CORS verso Google Apps Script
  const response = await fetch(creds.hubUrl, {
    method: 'POST',
    redirect: 'follow',
    headers: {
      'Content-Type': 'text/plain;charset=utf-8',
    },
    body: JSON.stringify({
      ...payload,
      key: creds.masterKey,
    }),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const data = await response.json();
  if (!data.ok) {
    throw new Error(data.error || 'Errore risposta Hub');
  }
  return data as T;
}

export async function fetchHubState(creds: HubCredentials): Promise<HubState> {
  const res = await callHubApi<{ ok: true; state: HubState }>(creds, { action: 'get_state' });
  saveCachedHubState(res.state);
  return res.state;
}

export async function toggleAgentRemote(
  creds: HubCredentials,
  agentId: string,
  enabled: boolean
): Promise<{ message: string; state: HubState }> {
  const res = await callHubApi<{ ok: true; message: string; state: HubState }>(creds, {
    action: 'toggle_agent',
    agentId,
    enabled,
  });
  saveCachedHubState(res.state);
  return { message: res.message, state: res.state };
}

export async function runAgentNowRemote(
  creds: HubCredentials,
  agentId: string
): Promise<{ message: string; queued?: boolean; state: HubState }> {
  const res = await callHubApi<{ ok: true; message: string; queued?: boolean; state: HubState }>(creds, {
    action: 'run_now',
    agentId,
  });
  saveCachedHubState(res.state);
  return { message: res.message, queued: res.queued, state: res.state };
}

export async function undoLastOperationRemote(
  creds: HubCredentials,
  agentId: string,
  runId?: string
): Promise<{ message: string; queued?: boolean; state: HubState }> {
  const res = await callHubApi<{ ok: true; message: string; queued?: boolean; state: HubState }>(creds, {
    action: 'undo_last',
    agentId,
    runId: runId || null,
  });
  saveCachedHubState(res.state);
  return { message: res.message, queued: res.queued, state: res.state };
}

export async function registerNewAgentRemote(
  creds: HubCredentials,
  agent: Partial<AgentItem>
): Promise<{ state: HubState }> {
  const res = await callHubApi<{ ok: true; state: HubState }>(creds, {
    action: 'register_agent',
    agent,
  });
  saveCachedHubState(res.state);
  return { state: res.state };
}
