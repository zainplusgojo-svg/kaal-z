export type NavSection =
  | 'chat'
  | 'projects'
  | 'apis'
  | 'activity'
  | 'settings';

export type ApiRole = 'ceo' | 'manager' | 'worker_1' | 'worker_2' | 'worker_3';

export type TaskStatus =
  | 'PENDING'
  | 'QUEUED'
  | 'RUNNING'
  | 'WAITING'
  | 'COMPLETED'
  | 'FAILED'
  | 'RETRYING'
  | 'VERIFIED'
  | 'REJECTED';

export type ApiHealth = 'healthy' | 'degraded' | 'unhealthy' | 'unknown';
export type ApiStatus = 'connected' | 'disabled' | 'unhealthy' | 'testing';
export type ProviderType =
  | 'gemini'
  | 'openai'
  | 'anthropic'
  | 'ollama'
  | 'groq'
  | 'openrouter'
  | 'mistral'
  | 'together'
  | 'deepseek'
  | 'custom';

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
  createdAt: string;
}

export interface UserSettings {
  userId: string;
  theme: 'light' | 'dark';
  notificationsEnabled: boolean;
  maxConcurrency: number;
  preferredTier: 'balanced' | 'quality' | 'speed' | 'local-first';
  autoVerify: boolean;
  autoRetry: boolean;
  ollamaDefaultUrl: string;
  defaultTimeoutMs: number;
  updatedAt: string;
}

export interface ApiConnectionPublic {
  id: string;
  apiRole: ApiRole | null;
  name: string;
  providerType: ProviderType;
  baseUrl: string;
  keyLast4: string;
  hasKey: boolean;
  modelName: string;
  availableModels: string[];
  capabilities: string[];
  enabled: boolean;
  status: ApiStatus;
  health: ApiHealth;
  rateLimitState: 'ok' | 'limited' | 'cooldown';
  cooldownUntil: string | null;
  quotaUsed: number;
  quotaLimit: number;
  priority: number;
  weight: number;
  latencyMs: number;
  errorCount: number;
  requestCount: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  costPer1kTokens: number;
  isSystemManaged: boolean;
  inFlight: number;
  createdAt: string;
  updatedAt: string;
}

export interface ManagerRecord {
  id: string;
  slug: 'manager';
  name: string;
  roleDescription: string;
  capabilities: string[];
  status: 'idle' | 'coordinating' | 'reviewing';
  activeTasks: number;
  completedTasks: number;
}

export interface AgentRecord {
  id: string;
  code: ApiRole;
  name: string;
  managerId: string;
  managerName: string;
  specialty: string;
  capabilities: string[];
  status: 'idle' | 'working' | 'verifying' | 'error';
  currentTaskId: string | null;
  currentTaskTitle: string | null;
  currentApiId: string | null;
  currentApiName: string | null;
  currentModel: string | null;
  progress: number;
  tasksCompleted: number;
  errorCount: number;
  lastError: string | null;
  lastActivityAt: string | null;
  isDynamic: boolean;
}

export interface TaskRecord {
  id: string;
  projectId: string;
  parentTaskId: string | null;
  title: string;
  description: string;
  taskType: string;
  requiredCapability: string;
  priority: number;
  status: TaskStatus;
  managerId: string;
  agentId: string | null;
  assignedRole?: ApiRole | null;
  apiConnectionId: string | null;
  modelUsed: string | null;
  dependencies: string[];
  targetFile: string | null;
  errorMessage: string | null;
  retryCount: number;
  maxRetries: number;
  verificationStatus: 'pending' | 'passed' | 'failed';
  durationMs: number | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export type ProjectMode = 'auto' | 'always' | 'never';

export interface FileHistoryEntry {
  version: number;
  updatedAt: string;
  content: string;
  note?: string;
  actor?: string;
}

export interface ProjectFileRecord {
  id: string;
  projectId: string;
  path: string;
  language: string;
  content: string;
  lines: number;
  ownerAgentId: string | null;
  version: number;
  checksum: string;
  updatedAt: string;
  status?: 'writing' | 'done' | 'error';
  isBinary?: boolean;
  mimeType?: string;
  sizeBytes?: number;
  history?: FileHistoryEntry[];
}

export interface TestResultRecord {
  id: string;
  projectId: string;
  suiteName: string;
  targetFile: string | null;
  passed: boolean;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  outputLog: string;
  createdAt: string;
}

export interface VerificationResultRecord {
  id: string;
  projectId: string;
  stage: string;
  reviewer: string;
  passed: boolean;
  score: number;
  findings: string[];
  summary: string;
  createdAt: string;
}

export interface ChecklistCheckSpec {
  type: 'element_exists' | 'attribute_present' | 'text_contains' | 'js_identifier_exists' | 'none';
  selector?: string;
  attribute?: string;
  identifier?: string;
  text?: string;
}

export interface ChecklistItem {
  id: string;
  text: string;
  checked: boolean;
  passed: boolean | null;
  evidence?: string;
  targetFile?: string | null;
  check?: ChecklistCheckSpec;
}

export interface ManagerFileReview {
  path: string;
  passed: boolean;
  issues: string[];
  fixedByRetry?: boolean;
}

export interface CeoReviewIssue {
  file: string;
  severity: 'blocking' | 'minor';
  problem: string;
  requiredFix: string;
}

export interface CeoReviewJson {
  verdict: 'approve' | 'reject';
  issues: CeoReviewIssue[];
  summary: string;
}

export interface TokenEstimate {
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedCostUsd: number;
  fileCountEstimate: number;
  warning?: string | null;
}

export type RuntimeTestAssertionType =
  | 'exists'
  | 'text_contains'
  | 'click_updates_dom'
  | 'input_changes_output'
  | 'dimensions_nonzero'
  | 'no_console_errors';

export interface RuntimeTestAssertion {
  id: string;
  label: string;
  type: RuntimeTestAssertionType;
  selector?: string;
  targetSelector?: string;
  expectedText?: string;
  inputValue?: string;
  strictDomChange?: boolean;
}

export interface RuntimeAssertionOutcome {
  id: string;
  label: string;
  type: RuntimeTestAssertionType;
  passed: boolean;
  detail: string;
}

export interface RuntimeProbeError {
  message: string;
  source: string;
  line: number | null;
}

export interface RuntimeProbeReport {
  executed: boolean;
  timedOut?: boolean;
  skippedReason?: string;
  passed: boolean;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  runtimeErrors: RuntimeProbeError[];
  blankScreen: boolean;
  horizontalOverflow: boolean;
  zeroSizedCanvases: number;
  assertionResults: RuntimeAssertionOutcome[];
  summary: string;
  durationMs: number;
}

export interface ProjectRecord {
  id: string;
  conversationId: string | null;
  name: string;
  description: string;
  status:
    | 'PLANNING'
    | 'EXECUTING'
    | 'TESTING'
    | 'VERIFYING'
    | 'COMPLETED_VERIFIED'
    | 'COMPLETED_WITH_WARNINGS'
    | 'FAILED'
    | 'BLOCKED';
  progress: number;
  requirements: string[];
  architectureSummary: string;
  totalLines: number;
  totalFiles: number;
  verificationStatus: 'pending' | 'passed' | 'failed';
  ceoVerdict: string | null;
  createdAt: string;
  updatedAt: string;
  folders?: string[];
  checklist?: ChecklistItem[];
  runtimeTests?: RuntimeTestAssertion[];
  runtimeReport?: RuntimeProbeReport | null;
  allocationPlan?: string | null;
  managerReport?: ManagerFileReview[];
  consistencySummary?: string | null;
  ceoReviewJson?: CeoReviewJson | null;
  tokenEstimate?: TokenEstimate | null;
  blockedReason?: string | null;
  remainingWarnings?: string[];
}

export interface ProjectDetail extends ProjectRecord {
  files: ProjectFileRecord[];
  tasks: TaskRecord[];
  testResults: TestResultRecord[];
  verificationResults: VerificationResultRecord[];
}

export interface OrchestrationSummary {
  mode: 'standard' | 'project';
  projectId: string | null;
  activeAgentsCount: number;
  managersInvolved: string[];
  tasksTotal: number;
  tasksCompleted: number;
  tasksFailed: number;
  verificationPassed: boolean;
  ceoApproved: boolean;
  phase: string;
  blocked?: boolean;
}

export interface ChatAttachment {
  name: string;
  kind: 'single-html' | 'zip-project';
  projectId: string;
  filePath?: string;
  fileCount: number;
  sizeBytes: number;
  createdAt: string;
}

export interface ChatMessage {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  projectId: string | null;
  orchestrationSummary: OrchestrationSummary | null;
  createdAt: string;
  attachments?: ChatAttachment[];
  isError?: boolean;
}

export interface ConversationRecord {
  id: string;
  title: string;
  projectId: string | null;
  messageCount: number;
  lastMessagePreview: string;
  createdAt: string;
  updatedAt: string;
}

export interface ActivityLogRecord {
  id: string;
  projectId: string | null;
  conversationId: string | null;
  level: 'info' | 'warn' | 'error' | 'success';
  category:
    | 'ceo'
    | 'manager'
    | 'worker'
    | 'agent'
    | 'api'
    | 'retry'
    | 'test'
    | 'verification'
    | 'project'
    | 'system';
  actor: string;
  message: string;
  details: Record<string, unknown> | null;
  createdAt: string;
}

export interface LiveFileStatus {
  path: string;
  status: 'writing' | 'done' | 'error';
  sizeBytes: number;
  lines: number;
}

export interface LiveOrchestrationState {
  conversationId: string;
  projectId: string | null;
  isRunning: boolean;
  phase: string;
  activeAgentsCount: number;
  totalTasks: number;
  completedTasks: number;
  failedTasks: number;
  managersActive: string[];
  activeAgentNames: string[];
  elapsedMs?: number;
  currentFileWriting?: string | null;
  checklistSummary?: string | null;
  allocationPlan?: string | null;
  liveFiles?: LiveFileStatus[];
  workerStatuses?: Partial<
    Record<ApiRole, { status: string; task: string; model?: string | null }>
  >;
}
