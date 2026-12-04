export type AgentPlatform = 'github_actions' | 'apps_script' | 'macos_launchd' | 'custom';
export type AgentStatus = 'healthy' | 'paused' | 'running' | 'warning' | 'error';
export type RunStatus = 'success' | 'error' | 'warning' | 'undone' | 'running';

export interface AtomicOperation {
  type: 'rename' | 'sync' | 'audit' | 'drive' | 'duplicate' | 'review' | 'undo' | 'protect' | 'check' | 'error' | string;
  label: string;
  detail?: string;
}

export interface AgentRun {
  id: string;
  timestamp: string;
  trigger: string;
  status: RunStatus;
  durationSec: number;
  summary: string;
  canUndo: boolean;
  undone?: boolean;
  undoneAt?: string;
  operations: AtomicOperation[];
}

export interface AgentManifestConfig {
  expectedIntervalHours?: number | null;
  maxRunningMinutes?: number;
  autoRetry?: boolean;
  dispatchType?:
    | 'mac_queue'
    | 'webhook'
    | 'passive'
    | 'github_workflow'
    | 'apps_script_fn'
    | 'client_on_demand';
  webhookUrl?: string;
}

export interface AgentItem {
  id: string;
  name: string;
  subtitle: string;
  platform: AgentPlatform;
  platformBadge: string;
  runsWhenMacOff: boolean;
  scheduleLabel: string;
  enabled: boolean;
  status: AgentStatus;
  lastRunAt: string | null;
  lastSummary: string;
  canRunNow: boolean;
  canUndo: boolean;
  externalUrl?: string;
  targetUrl?: string;
  manifest?: AgentManifestConfig;
  runs: AgentRun[];
}

export interface CeoFinding {
  level: 'attention' | 'healed' | 'info';
  agentId: string;
  code: string;
  message: string;
}

export interface CeoReport {
  lastAuditAt: string;
  trigger: string;
  healthScore: number;
  overallStatus: 'healthy' | 'healed' | 'attention';
  checkedAgentsCount: number;
  healedCount: number;
  anomaliesCount: number;
  aiUsed?: boolean;
  aiModel?: string;
  blindProtocolVerified?: boolean;
  summary: string;
  findings: CeoFinding[];
}

export interface MacCommandItem {
  id: string;
  agentId: string;
  commandType: 'RUN_NOW' | 'UNDO_LAST';
  runId?: string | null;
  createdAt: string;
  status: 'pending' | 'dispatched';
}

export interface HubState {
  schemaVersion: number;
  updatedAt: string;
  macHeartbeatAt: string | null;
  macQueue: MacCommandItem[];
  agents: AgentItem[];
  ceoReport?: CeoReport;
}

export interface HubCredentials {
  hubUrl: string;
  masterKey: string;
  /** La chiave è di questo dispositivo: non serve più crearne una. */
  ownKey?: boolean;
}
