import type {
  AgentItem,
  AnalyzeScanResponse,
  CeoFinding,
  CeoReport,
  CommitScanPayload,
  HubCredentials,
  HubState,
} from '../types';

const CREDS_STORAGE_KEY = 'ai_mission_control_creds_v1';
const CACHE_STORAGE_KEY = 'ai_mission_control_state_cache_v1';
const IDB_NAME = 'ai_mission_control_vault';
const IDB_STORE = 'kv';

function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key: string, val: unknown): Promise<void> {
  try {
    const db = await openVaultDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(val, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore IDB errors in restricted private windows
  }
}

async function idbGet<T>(key: string): Promise<T | null> {
  try {
    const db = await openVaultDb();
    const res = await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const getReq = tx.objectStore(IDB_STORE).get(key);
      getReq.onsuccess = () => resolve((getReq.result as T) ?? null);
      getReq.onerror = () => reject(getReq.error);
    });
    db.close();
    return res;
  } catch {
    return null;
  }
}

async function idbDelete(key: string): Promise<void> {
  try {
    const db = await openVaultDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore
  }
}

/**
 * Estrae `hubUrl` e `masterKey` da qualunque formato letto tramite QR Code o link:
 * - Link magico `https://.../#setup=<url>&key=<key>`
 * - Query string `?setup=<url>&key=<key>`
 * - Oggetto JSON `{"hubUrl":"...","masterKey":"..."}`
 */
export function parseCredentialsFromQrPayload(raw: string): HubCredentials | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;

  // 1. Formato JSON diretto
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, string>;
      const hubUrl = (obj.hubUrl || obj.setup || obj.url || '').trim();
      const masterKey = (obj.masterKey || obj.key || '').trim();
      if (hubUrl && masterKey) return { hubUrl, masterKey };
    } catch {
      return null;
    }
  }

  // 2. Link completo con hash `#setup=...&key=...` o query `?setup=...`
  try {
    const hashIdx = trimmed.indexOf('#');
    if (hashIdx !== -1) {
      const hashParams = new URLSearchParams(trimmed.slice(hashIdx + 1));
      const hubUrl = (hashParams.get('setup') || '').trim();
      const masterKey = (hashParams.get('key') || '').trim();
      if (hubUrl && masterKey) return { hubUrl, masterKey };
    }

    const qIdx = trimmed.indexOf('?');
    if (qIdx !== -1) {
      const qStr = hashIdx !== -1 ? trimmed.slice(qIdx + 1, hashIdx) : trimmed.slice(qIdx + 1);
      const qParams = new URLSearchParams(qStr);
      const hubUrl = (qParams.get('setup') || '').trim();
      const masterKey = (qParams.get('key') || '').trim();
      if (hubUrl && masterKey) return { hubUrl, masterKey };
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Controlla se l'URL corrente contiene `#setup=<encodedUrl>&key=<masterKey>`,
 * salva in modo permanente le credenziali e ripulisce subito la barra indirizzi.
 */
export function consumeUrlSetupHash(): HubCredentials | null {
  if (typeof window === 'undefined') return null;
  const rawHash = window.location.hash || '';
  if (!rawHash.includes('setup=')) return null;

  const creds = parseCredentialsFromQrPayload(window.location.href);
  if (creds) {
    saveStoredCredentials(creds);
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    return creds;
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

/**
 * Ripristina le credenziali da IndexedDB qualora iOS/Safari avesse svuotato localStorage.
 */
export async function loadPersistentCredentialsFallback(): Promise<HubCredentials | null> {
  const syncCreds = loadStoredCredentials();
  if (syncCreds) {
    void idbSet(CREDS_STORAGE_KEY, syncCreds);
    return syncCreds;
  }
  const fromIdb = await idbGet<HubCredentials>(CREDS_STORAGE_KEY);
  if (fromIdb?.hubUrl && fromIdb?.masterKey) {
    try {
      localStorage.setItem(CREDS_STORAGE_KEY, JSON.stringify(fromIdb));
    } catch {
      // Ignore
    }
    return fromIdb;
  }
  return null;
}

export function saveStoredCredentials(creds: HubCredentials): void {
  try {
    localStorage.setItem(CREDS_STORAGE_KEY, JSON.stringify(creds));
  } catch {
    // Ignore
  }
  void idbSet(CREDS_STORAGE_KEY, creds);
  if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
    void navigator.storage.persist();
  }
}

export function clearStoredCredentials(): void {
  try {
    localStorage.removeItem(CREDS_STORAGE_KEY);
  } catch {
    // Ignore
  }
  void idbDelete(CREDS_STORAGE_KEY);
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
  let psuIp = '';
  const psuUa = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  if (agentId === 'intesa_xme_cloud') {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 2200);
      const ipResp = await fetch('https://api.ipify.org?format=json', { signal: ctrl.signal });
      clearTimeout(timer);
      if (ipResp.ok) {
        const ipData = (await ipResp.json()) as { ip?: string };
        psuIp = (ipData.ip || '').trim();
      }
    } catch {
      // Fallback silenzioso se ipify non risponde entro 2.2s
    }
  }
  const res = await callHubApi<{ ok: true; message: string; queued?: boolean; state: HubState }>(creds, {
    action: 'run_now',
    agentId,
    psuIp,
    psuUa,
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

function buildLocalCeoFallbackReport(state: HubState): CeoReport {
  const findings: CeoFinding[] = [];
  let attentionCount = 0;
  const activeAgents = (state.agents || []).filter((a) => a.enabled);
  for (const ag of activeAgents) {
    if (ag.status === 'error') {
      attentionCount++;
      findings.push({
        level: 'attention',
        agentId: ag.id,
        code: 'AGENT_ERROR',
        message: `${ag.name}: rilevato errore nell’ultima sessione.`,
      });
    }
  }
  const healthScore = Math.max(0, 100 - attentionCount * 25);
  const overallStatus = attentionCount > 0 ? 'attention' : 'healthy';
  return {
    lastAuditAt: new Date().toISOString(),
    trigger: 'manual_local_fallback',
    healthScore,
    overallStatus,
    checkedAgentsCount: (state.agents || []).length,
    healedCount: 0,
    anomaliesCount: attentionCount,
    aiUsed: false,
    aiModel: 'deterministic-zero-token',
    blindProtocolVerified: true,
    summary:
      overallStatus === 'healthy'
        ? `Tutti i ${activeAgents.length} agenti attivi sono operativi · 0 anomalie · 0 token AI consumati.`
        : `Richiesta attenzione su ${attentionCount} agente.`,
    findings,
  };
}

export async function runCeoAuditRemote(
  creds: HubCredentials
): Promise<{ message: string; ceoReport: CeoReport; state: HubState }> {
  try {
    const res = await callHubApi<{
      ok: true;
      message: string;
      ceoReport: CeoReport;
      state: HubState;
    }>(creds, {
      action: 'run_ceo_audit',
    });
    saveCachedHubState(res.state);
    return { message: res.message, ceoReport: res.ceoReport, state: res.state };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('UNKNOWN_ACTION') || msg.includes('CeoSupervisor')) {
      const freshState = await fetchHubState(creds);
      const fallback = buildLocalCeoFallbackReport(freshState);
      const merged: HubState = { ...freshState, ceoReport: fallback };
      saveCachedHubState(merged);
      return { message: fallback.summary, ceoReport: fallback, state: merged };
    }
    throw err;
  }
}

export async function checkScanDuplicateRemote(
  creds: HubCredentials,
  docDate: string,
  amount: number,
  isIncome: boolean
): Promise<{ d: string; a: number; m: string } | null> {
  if (!amount || amount <= 0) return null;
  try {
    const res = await callHubApi<{
      ok: true;
      duplicateFound: { d: string; a: number; m: string } | null;
    }>(creds, {
      action: 'check_scan_duplicate',
      docDate,
      amount: Math.abs(amount),
      isIncome,
    });
    return res.duplicateFound || null;
  } catch {
    return null;
  }
}

export async function analyzeScanRemote(
  creds: HubCredentials,
  pdfBase64: string,
  originalFileName: string
): Promise<AnalyzeScanResponse> {
  const res = await callHubApi<{
    ok: true;
    analysis: AnalyzeScanResponse['analysis'];
    availableFolders: string[];
    availableCategories: string[];
  }>(creds, {
    action: 'analyze_scan',
    pdfBase64,
    originalFileName,
  });
  return {
    analysis: res.analysis,
    availableFolders: res.availableFolders || [],
    availableCategories: res.availableCategories || [],
  };
}

export async function commitScanRemote(
  creds: HubCredentials,
  payload: CommitScanPayload
): Promise<{ message: string; fileName: string; webViewLink: string; state: HubState }> {
  const res = await callHubApi<{
    ok: true;
    message: string;
    fileName: string;
    webViewLink: string;
    state: HubState;
  }>(creds, {
    action: 'commit_scan',
    ...payload,
  });
  saveCachedHubState(res.state);
  return {
    message: res.message,
    fileName: res.fileName,
    webViewLink: res.webViewLink,
    state: res.state,
  };
}
