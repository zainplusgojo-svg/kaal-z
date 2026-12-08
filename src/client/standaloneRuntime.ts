import {
  computeProjectProgress,
  detectCycle,
  FileLockRegistry,
  getReadyTasks,
  type SchedulableTask,
} from '../server/dagScheduler';
import {
  DEFAULT_GEMINI_MODEL,
  extractReadableApiError,
  FIXED_API_ROLES,
  isDeprecatedOrMissingModelError,
  isJsonFormatUnsupportedError,
  isNonChatModelId,
  isTemperatureUnsupportedError,
  isValidApiRole,
  LEGACY_DEPRECATED_GEMINI_MODELS,
  missingRoleApiMessage,
  pickFallbackModelsForProvider,
  resolveAnthropicMessagesEndpoint,
  resolveGeminiGenerateEndpoint,
  resolveModelsEndpoint,
  resolveOllamaChatEndpoint,
  resolveOpenAiChatEndpoint,
  ROLE_LABELS,
  sanitizeApiKey,
  selectConnectionForRole,
  validateKeyForProvider,
  validateProviderUrl,
  type RoutableConnection,
} from '../server/routerLogic';
import type {
  ActivityLogRecord,
  AgentRecord,
  ApiConnectionPublic,
  ApiRole,
  CeoReviewJson,
  ChatAttachment,
  ChatMessage,
  ChecklistCheckSpec,
  ChecklistItem,
  ConversationRecord,
  FileHistoryEntry,
  LiveFileStatus,
  LiveOrchestrationState,
  ManagerFileReview,
  ManagerRecord,
  OrchestrationSummary,
  ProjectDetail,
  ProjectFileRecord,
  ProjectMode,
  ProviderType,
  RuntimeProbeReport,
  RuntimeTestAssertion,
  TaskRecord,
  TestResultRecord,
  UserProfile,
  UserSettings,
  VerificationResultRecord,
} from '../shared/types';
import { createInitialStandaloneAgents, STANDALONE_MANAGERS } from './standaloneCatalog';
import { buildWorkspaceSymbolMap } from './lib/codeMap';
import { detectTruncation, mergeContinuedChunk, stripLeadingTrailingFences } from './lib/codeTruncate';
import {
  decideExecutionPlan,
  detectSingleFileRequest,
  detectSplitStrategy,
  enforceHtmlFirstLayerDependencies,
  estimateRunBudget,
  executeChatComplexityRoute,
  isConfusionOrReactionPrompt,
  isTrivialPrompt,
  maybeRunCeoSelfCritique,
  pickFailoverWorker,
  selectRelevantFilesForFollowup,
  type SplitStrategy,
  type WorkerRole,
} from './lib/managerAllocator';
import { applySearchReplacePatches, PATCH_FORMAT_INSTRUCTIONS } from './lib/patchEngine';
import {
  extractHtmlDomSummary,
  mergeFeatureSectionsStandalone,
  normalizeRepoPath,
  sanitizeProjectSlug,
} from './lib/projectBundler';
import {
  formatLessonsPromptBlock,
  recordExecutionFailureLesson,
  recordVerificationLessons,
  selectRelevantLessons,
} from './lib/projectMemory';
import {
  checkCrossFileConsistency,
  classifyFinalProjectStatus,
  verifyWorkspaceFiles,
  type VerifierIssue,
} from './lib/projectVerifier';
import {
  convertRuntimeReportToIssues,
  runBrowserRuntimeVerification,
  synthesizeRuntimeTests,
} from './lib/runtimeVerifier';

const WORKER_ROLES: readonly WorkerRole[] = ['worker_1', 'worker_2', 'worker_3'] as const;

const ROLE_TO_AGENT_ID: Record<ApiRole, string> = {
  ceo: 'role_ceo',
  manager: 'role_manager',
  worker_1: 'role_worker_1',
  worker_2: 'role_worker_2',
  worker_3: 'role_worker_3',
};

interface StoredApiConnection extends ApiConnectionPublic {
  apiKey: string;
}

interface StandaloneStore {
  user: UserProfile;
  settings: UserSettings;
  apis: StoredApiConnection[];
  agents: AgentRecord[];
  conversations: ConversationRecord[];
  messages: ChatMessage[];
  projects: ProjectDetail[];
  logs: ActivityLogRecord[];
}

export type StandaloneEvent =
  | { type: 'orchestration:state'; payload: LiveOrchestrationState }
  | { type: 'activity:log'; payload: ActivityLogRecord }
  | { type: 'agent:update'; payload: unknown }
  | { type: 'api:update'; payload: unknown }
  | { type: 'project:update'; payload: unknown }
  | { type: 'conversation:update'; payload: { id?: string } }
  | { type: 'storage:error'; payload: { message: string } };

const STORAGE_KEY = 'kaalz_standalone_store_v1';
const eventListeners = new Set<(event: StandaloneEvent) => void>();

export function subscribeStandaloneEvents(cb: (event: StandaloneEvent) => void): () => void {
  eventListeners.add(cb);
  return () => {
    eventListeners.delete(cb);
  };
}

function emit(event: StandaloneEvent): void {
  for (const cb of eventListeners) {
    try {
      cb(event);
    } catch {
      // ignore listener errors
    }
  }
}

function uid(prefix: string): string {
  const rnd = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}${rnd}`;
}

const DEFAULT_BASE_URLS: Record<ProviderType, string> = {
  gemini: 'https://generativelanguage.googleapis.com',
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  ollama: 'http://127.0.0.1:11434',
  groq: 'https://api.groq.com/openai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  mistral: 'https://api.mistral.ai/v1',
  together: 'https://api.together.xyz/v1',
  deepseek: 'https://api.deepseek.com/v1',
  custom: '',
};

function defaultStore(): StandaloneStore {
  const now = new Date().toISOString();
  return {
    user: {
      id: 'usr_standalone',
      email: 'workspace@kaalz.local',
      name: 'Kaal Z Workspace (HTML)',
      role: 'admin',
      createdAt: now,
    },
    settings: {
      userId: 'usr_standalone',
      theme: 'light',
      notificationsEnabled: true,
      maxConcurrency: 3,
      preferredTier: 'balanced',
      autoVerify: true,
      autoRetry: true,
      ollamaDefaultUrl: 'http://127.0.0.1:11434',
      defaultTimeoutMs: 60000,
      updatedAt: now,
    },
    apis: [],
    agents: createInitialStandaloneAgents(),
    conversations: [],
    messages: [],
    projects: [],
    logs: [],
  };
}

function loadStore(): StandaloneStore {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      const fresh = defaultStore();
      saveStore(fresh);
      return fresh;
    }
    const parsed = JSON.parse(raw) as Partial<StandaloneStore>;
    const base = defaultStore();
    const initialRoles = createInitialStandaloneAgents();
    const existingById = new Map((parsed.agents ?? []).map((a) => [a.id, a]));
    const normalizedAgents = initialRoles.map((roleTemplate) => {
      const prev = existingById.get(roleTemplate.id);
      if (!prev) return roleTemplate;
      return {
        ...roleTemplate,
        status: prev.status ?? 'idle',
        currentTaskId: prev.currentTaskId ?? null,
        currentTaskTitle: prev.currentTaskTitle ?? null,
        currentApiId: prev.currentApiId ?? null,
        currentApiName: prev.currentApiName ?? null,
        currentModel: prev.currentModel ?? null,
        progress: prev.progress ?? 0,
        tasksCompleted: prev.tasksCompleted ?? 0,
        errorCount: prev.errorCount ?? 0,
        lastError: prev.lastError ?? null,
        lastActivityAt: prev.lastActivityAt ?? null,
      };
    });

    const rawSettings = parsed.settings as (UserSettings & { projectExportFormat?: unknown }) | undefined;
    const mergedSettings: UserSettings = {
      ...base.settings,
      ...(rawSettings ?? {}),
      maxConcurrency: Math.min(3, Math.max(1, Number(rawSettings?.maxConcurrency ?? 3))),
    };
    delete (mergedSettings as unknown as Record<string, unknown>).projectExportFormat;

    const validApis = Array.isArray(parsed.apis)
      ? parsed.apis
          .filter((a) => isValidApiRole(a.apiRole))
          .map((a) => {
            const cleanedKey = typeof a.apiKey === 'string' ? sanitizeApiKey(a.apiKey) : '';
            const cleanModel = (a.modelName || '').replace(/^models\//, '');
            const migratedModel =
              a.providerType === 'gemini' && LEGACY_DEPRECATED_GEMINI_MODELS.has(cleanModel)
                ? DEFAULT_GEMINI_MODEL
                : a.modelName;
            return {
              ...a,
              apiKey: cleanedKey,
              modelName: migratedModel,
            };
          })
      : [];

    return {
      user: parsed.user ?? base.user,
      settings: mergedSettings,
      apis: validApis,
      agents: normalizedAgents,
      conversations: Array.isArray(parsed.conversations) ? parsed.conversations : [],
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
      projects: Array.isArray(parsed.projects) ? parsed.projects : [],
      logs: Array.isArray(parsed.logs) ? parsed.logs : [],
    };
  } catch (err) {
    emit({
      type: 'storage:error',
      payload: {
        message: `Unable to read local workspace storage (${err instanceof Error ? err.message : String(err)}).`,
      },
    });
    return defaultStore();
  }
}

let pendingSaveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingDirtyStore: StandaloneStore | null = null;
let pageHideListenerAttached = false;

function writeStoreImmediate(store: StandaloneStore): boolean {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    return true;
  } catch (err) {
    // Attempt light trimming of old file histories first before alerting quota exceeded
    try {
      const trimmed: StandaloneStore = {
        ...store,
        logs: store.logs.slice(0, 100),
        projects: store.projects.map((p) => ({
          ...p,
          files: p.files.map((f) => ({
            ...f,
            history: f.history ? f.history.slice(-2) : undefined,
          })),
        })),
      };
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
      return true;
    } catch {
      const msg =
        err instanceof Error && /quota/i.test(err.name + err.message)
          ? 'Browser localStorage quota exceeded. Export your project as ZIP and delete unused projects to free space.'
          : `Failed to save changes to localStorage: ${err instanceof Error ? err.message : String(err)}`;
      emit({ type: 'storage:error', payload: { message: msg } });
      return false;
    }
  }
}

function flushPendingSaveStore(): void {
  if (pendingSaveTimer) {
    clearTimeout(pendingSaveTimer);
    pendingSaveTimer = null;
  }
  if (pendingDirtyStore) {
    const dirty = pendingDirtyStore;
    pendingDirtyStore = null;
    writeStoreImmediate(dirty);
  }
}

function saveStore(store: StandaloneStore): boolean {
  if (pendingSaveTimer) {
    clearTimeout(pendingSaveTimer);
    pendingSaveTimer = null;
  }
  pendingDirtyStore = null;
  return writeStoreImmediate(store);
}

function scheduleSaveStore(store: StandaloneStore): void {
  pendingDirtyStore = store;
  if (!pageHideListenerAttached && typeof window !== 'undefined') {
    pageHideListenerAttached = true;
    window.addEventListener('pagehide', flushPendingSaveStore);
  }
  if (pendingSaveTimer) return;
  pendingSaveTimer = setTimeout(() => {
    pendingSaveTimer = null;
    if (pendingDirtyStore) {
      const s = pendingDirtyStore;
      pendingDirtyStore = null;
      writeStoreImmediate(s);
    }
  }, 350);
}

function toPublicApi(c: StoredApiConnection): ApiConnectionPublic {
  const { apiKey: _removed, ...pub } = c;
  return pub;
}

function logEvent(
  store: StandaloneStore,
  entry: {
    projectId?: string | null;
    conversationId?: string | null;
    level: ActivityLogRecord['level'];
    category: ActivityLogRecord['category'];
    actor: string;
    message: string;
    details?: Record<string, unknown> | null;
  },
): void {
  const rec: ActivityLogRecord = {
    id: uid('act'),
    projectId: entry.projectId ?? null,
    conversationId: entry.conversationId ?? null,
    level: entry.level,
    category: entry.category,
    actor: entry.actor,
    message: entry.message,
    details: entry.details ?? null,
    createdAt: new Date().toISOString(),
  };
  store.logs = [rec, ...store.logs].slice(0, 300);
  scheduleSaveStore(store);
  emit({ type: 'activity:log', payload: rec });
}

function updateRoleStatus(
  store: StandaloneStore,
  role: ApiRole,
  fields: {
    status: AgentRecord['status'];
    currentTaskId?: string | null;
    currentTaskTitle?: string | null;
    currentApiId?: string | null;
    currentApiName?: string | null;
    currentModel?: string | null;
    progress?: number;
    incrementCompleted?: boolean;
    incrementError?: boolean;
    lastError?: string | null;
  },
): void {
  const target = store.agents.find((a) => a.code === role);
  if (!target) return;
  target.status = fields.status;
  target.currentTaskId = fields.currentTaskId ?? null;
  target.currentTaskTitle = fields.currentTaskTitle ?? null;
  if (fields.currentApiId) target.currentApiId = fields.currentApiId;
  if (fields.currentApiName) target.currentApiName = fields.currentApiName;
  if (fields.currentModel) target.currentModel = fields.currentModel;
  target.progress = fields.progress ?? 0;
  if (fields.incrementCompleted) target.tasksCompleted += 1;
  if (fields.incrementError) target.errorCount += 1;
  target.lastError = fields.lastError ?? null;
  target.lastActivityAt = new Date().toISOString();
  scheduleSaveStore(store);
  emit({ type: 'agent:update', payload: { id: target.id, role } });
}

function resetAllAgentsIdle(store: StandaloneStore): void {
  for (const agent of store.agents) {
    agent.status = 'idle';
    agent.currentTaskId = null;
    agent.currentTaskTitle = null;
    agent.progress = 0;
  }
  saveStore(store);
  emit({ type: 'agent:update', payload: { reset: true } });
}

function upsertStandaloneRoleApi(
  store: StandaloneStore,
  role: ApiRole,
  body: Record<string, unknown>,
): StoredApiConnection {
  const providerType = (
    typeof body.providerType === 'string' ? body.providerType.trim().toLowerCase() : 'gemini'
  ) as ProviderType;
  const modelName = typeof body.modelName === 'string' ? body.modelName.trim() : '';
  const rawBaseUrl =
    typeof body.baseUrl === 'string' && body.baseUrl.trim()
      ? body.baseUrl.trim()
      : DEFAULT_BASE_URLS[providerType] ?? '';
  const rawApiKey = typeof body.apiKey === 'string' ? sanitizeApiKey(body.apiKey) : '';

  if (!modelName) throw new Error('Model name is required.');
  const urlCheck = validateProviderUrl(rawBaseUrl, providerType);
  if (!urlCheck.ok) throw new Error(urlCheck.error);
  if (rawApiKey) {
    const keyCheck = validateKeyForProvider(rawApiKey, providerType);
    if (!keyCheck.ok) throw new Error(keyCheck.error);
  }

  const existing = store.apis.find((a) => a.apiRole === role);
  if (!existing && providerType !== 'ollama' && !rawApiKey) {
    throw new Error(`${ROLE_LABELS[role]} API key is required.`);
  }
  if (existing && providerType !== 'ollama' && !rawApiKey && !existing.apiKey) {
    throw new Error(`${ROLE_LABELS[role]} API key is required.`);
  }
  if (existing && providerType !== 'ollama' && existing.providerType !== providerType && !rawApiKey) {
    throw new Error(
      `Please paste your ${providerType} API key when switching ${ROLE_LABELS[role]} from ${existing.providerType}.`,
    );
  }

  const now = new Date().toISOString();
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : true;
  const name =
    typeof body.name === 'string' && body.name.trim()
      ? body.name.trim()
      : `${ROLE_LABELS[role]} API (${modelName})`;

  if (existing) {
    const prevModels = existing.providerType === providerType ? existing.availableModels : [];
    existing.name = name;
    existing.providerType = providerType;
    existing.baseUrl = urlCheck.normalizedUrl;
    if (rawApiKey) {
      existing.apiKey = rawApiKey;
      existing.keyLast4 = rawApiKey.slice(-4);
      existing.hasKey = true;
    } else if (providerType === 'ollama') {
      existing.apiKey = '';
      existing.keyLast4 = 'LOCL';
      existing.hasKey = true;
    }
    existing.modelName = modelName;
    existing.availableModels = Array.from(new Set([modelName, ...prevModels])).slice(0, 80);
    existing.capabilities = [role];
    existing.enabled = enabled;
    existing.status = enabled ? 'connected' : 'disabled';
    existing.health = 'unknown';
    existing.rateLimitState = 'ok';
    existing.cooldownUntil = null;
    existing.errorCount = 0;
    existing.lastError = null;
    existing.isSystemManaged = false;
    existing.updatedAt = now;
    saveStore(store);
    logEvent(store, {
      level: 'info',
      category: 'api',
      actor: ROLE_LABELS[role],
      message: `Saved ${ROLE_LABELS[role]} API (${providerType} · ${modelName}).`,
    });
    emit({ type: 'api:update', payload: { id: existing.id, role } });
    return existing;
  }

  const created: StoredApiConnection = {
    id: uid('api'),
    apiRole: role,
    name,
    providerType,
    baseUrl: urlCheck.normalizedUrl,
    keyLast4: rawApiKey ? rawApiKey.slice(-4) : 'LOCL',
    hasKey: Boolean(rawApiKey || providerType === 'ollama'),
    modelName,
    availableModels: [modelName],
    capabilities: [role],
    enabled,
    status: enabled ? 'connected' : 'disabled',
    health: 'unknown',
    rateLimitState: 'ok',
    cooldownUntil: null,
    quotaUsed: 0,
    quotaLimit: 0,
    priority: 50,
    weight: 50,
    latencyMs: 0,
    errorCount: 0,
    requestCount: 0,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastError: null,
    costPer1kTokens: 0,
    isSystemManaged: false,
    inFlight: 0,
    createdAt: now,
    updatedAt: now,
    apiKey: rawApiKey,
  };

  store.apis.push(created);
  saveStore(store);
  logEvent(store, {
    level: 'info',
    category: 'api',
    actor: ROLE_LABELS[role],
    message: `Connected ${ROLE_LABELS[role]} API (${providerType} · ${modelName}).`,
  });
  emit({ type: 'api:update', payload: { id: created.id, role } });
  return created;
}

async function fetchStandaloneModels(conn: StoredApiConnection, timeoutMs = 8000): Promise<string[]> {
  const endpoint = resolveModelsEndpoint(conn.baseUrl, conn.providerType);
  const apiKey = sanitizeApiKey(conn.apiKey);
  if (!endpoint) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    if (conn.providerType === 'gemini') {
      if (!apiKey) return [];
      const res = await fetch(`${endpoint}?key=${encodeURIComponent(apiKey)}&pageSize=100`, {
        signal: controller.signal,
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
      };
      return Array.from(
        new Set(
          (data.models ?? [])
            .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
            .map((m) => (m.name ?? '').replace(/^models\//, ''))
            .filter((n) => n && !LEGACY_DEPRECATED_GEMINI_MODELS.has(n)),
        ),
      ).slice(0, 60);
    }
    if (conn.providerType === 'ollama') {
      const res = await fetch(endpoint, { signal: controller.signal });
      if (!res.ok) return [];
      const data = (await res.json()) as { models?: Array<{ name?: string }> };
      return Array.from(new Set((data.models ?? []).map((m) => m.name ?? '').filter(Boolean))).slice(0, 60);
    }
    if (conn.providerType === 'anthropic') {
      if (!apiKey) return [];
      const res = await fetch(endpoint, {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        signal: controller.signal,
      });
      if (!res.ok) return [];
      const data = (await res.json()) as { data?: Array<{ id?: string }> };
      return Array.from(new Set((data.data ?? []).map((m) => m.id ?? '').filter(Boolean))).slice(0, 60);
    }
    if (!apiKey) return [];
    const res = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    return Array.from(
      new Set(
        (data.data ?? [])
          .map((m) => m.id ?? '')
          .filter((id) => id && !isNonChatModelId(id)),
      ),
    ).slice(0, 80);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function linkAbortSignals(outerSignal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(outerSignal?.reason ?? new Error('Aborted'));
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason ?? new Error('Aborted'));
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(new Error('Request timed out')), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      outerSignal?.removeEventListener('abort', onOuterAbort);
    },
  };
}

async function callProviderDirect(
  conn: StoredApiConnection,
  opts: {
    systemPrompt: string;
    userPrompt: string;
    jsonMode?: boolean;
    timeoutMs?: number;
    overrideModel?: string;
    isHealthCheck?: boolean;
    signal?: AbortSignal;
  },
): Promise<{ text: string; latencyMs: number; tokensEstimated: number; modelUsed: string }> {
  const start = Date.now();
  const { signal, cleanup } = linkAbortSignals(opts.signal, opts.timeoutMs ?? 60000);
  const apiKey = sanitizeApiKey(conn.apiKey);
  const targetModel =
    (opts.overrideModel ?? conn.modelName) || (conn.providerType === 'gemini' ? DEFAULT_GEMINI_MODEL : '');

  try {
    if (opts.signal?.aborted) {
      throw new Error('Cancelled by user');
    }

    let text = '';

    if (conn.providerType === 'gemini') {
      if (!apiKey) throw new Error('Gemini API key is missing.');
      const cleanModel = (targetModel || DEFAULT_GEMINI_MODEL).replace(/^models\//, '');
      const url = `${resolveGeminiGenerateEndpoint(conn.baseUrl, cleanModel)}?key=${encodeURIComponent(apiKey)}`;

      const sendGemini = async (useJson: boolean, useSys: boolean) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal,
          body: JSON.stringify({
            ...(useSys ? { systemInstruction: { parts: [{ text: opts.systemPrompt }] } } : {}),
            contents: [
              {
                role: 'user',
                parts: [{ text: useSys ? opts.userPrompt : `${opts.systemPrompt}\n\n${opts.userPrompt}` }],
              },
            ],
            ...(opts.isHealthCheck
              ? {}
              : {
                  generationConfig: useJson
                    ? { responseMimeType: 'application/json', temperature: 0.25, maxOutputTokens: 8192 }
                    : { temperature: 0.35, maxOutputTokens: 8192 },
                }),
          }),
        });
        const rawBody = await res.text();
        return { res, rawBody };
      };

      let { res, rawBody } = await sendGemini(
        Boolean(opts.jsonMode && !opts.isHealthCheck),
        Boolean(opts.systemPrompt && !opts.isHealthCheck),
      );
      if (!res.ok) {
        const msg = extractReadableApiError(rawBody);
        if (res.status === 400 && isJsonFormatUnsupportedError(msg)) {
          ({ res, rawBody } = await sendGemini(false, Boolean(opts.systemPrompt)));
          if (!res.ok && opts.systemPrompt) {
            ({ res, rawBody } = await sendGemini(false, false));
          }
        }
      }
      if (!res.ok) {
        throw new Error(extractReadableApiError(rawBody) || `Gemini HTTP ${res.status}`);
      }
      const json = JSON.parse(rawBody) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    } else if (conn.providerType === 'ollama') {
      const endpoint = resolveOllamaChatEndpoint(conn.baseUrl);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
          model: targetModel,
          stream: false,
          ...(opts.jsonMode && !opts.isHealthCheck ? { format: 'json' } : {}),
          messages: opts.isHealthCheck
            ? [{ role: 'user', content: opts.userPrompt }]
            : [
                { role: 'system', content: opts.systemPrompt },
                { role: 'user', content: opts.userPrompt },
              ],
        }),
      });
      const rawBody = await res.text();
      if (!res.ok) throw new Error(`Ollama HTTP ${res.status}: ${extractReadableApiError(rawBody)}`);
      const json = JSON.parse(rawBody) as { message?: { content?: string } };
      text = json.message?.content ?? '';
    } else if (conn.providerType === 'anthropic') {
      if (!apiKey) throw new Error('Anthropic API key is missing.');
      const endpoint = resolveAnthropicMessagesEndpoint(conn.baseUrl);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        signal,
        body: JSON.stringify({
          model: targetModel,
          max_tokens: opts.isHealthCheck ? 32 : 8192,
          ...(opts.systemPrompt && !opts.isHealthCheck ? { system: opts.systemPrompt } : {}),
          messages: [{ role: 'user', content: opts.userPrompt }],
        }),
      });
      const rawBody = await res.text();
      if (!res.ok) throw new Error(extractReadableApiError(rawBody) || `Anthropic HTTP ${res.status}`);
      const json = JSON.parse(rawBody) as { content?: Array<{ text?: string }> };
      text = json.content?.[0]?.text ?? '';
    } else {
      if (!apiKey) throw new Error(`${conn.providerType} API key is missing.`);
      const endpoint = resolveOpenAiChatEndpoint(conn.baseUrl, conn.providerType);
      if (!endpoint) throw new Error(`Base URL is missing for ${conn.providerType}.`);

      const sendChat = async (useJsonFormat: boolean, includeTemp: boolean, includeMaxTokens: boolean) => {
        const payload: Record<string, unknown> = {
          model: targetModel,
          messages: opts.isHealthCheck
            ? [{ role: 'user', content: opts.userPrompt }]
            : [
                { role: 'system', content: opts.systemPrompt },
                { role: 'user', content: opts.userPrompt },
              ],
        };
        if (includeTemp && !opts.isHealthCheck) {
          payload.temperature = opts.jsonMode ? 0.2 : 0.35;
        }
        if (includeMaxTokens && !opts.isHealthCheck) {
          payload.max_tokens = 8192;
        }
        if (useJsonFormat && !opts.isHealthCheck) {
          payload.response_format = { type: 'json_object' };
        }

        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          signal,
          body: JSON.stringify(payload),
        });
        const rawBody = await res.text();
        return { res, rawBody };
      };

      let useJson = Boolean(opts.jsonMode && !opts.isHealthCheck);
      let includeTemp = !opts.isHealthCheck;
      let includeMaxTokens = !opts.isHealthCheck;
      let { res, rawBody } = await sendChat(useJson, includeTemp, includeMaxTokens);

      if (!res.ok && res.status === 400) {
        const msg = extractReadableApiError(rawBody);
        if (includeMaxTokens && /max_tokens|max_completion_tokens/i.test(msg)) {
          includeMaxTokens = false;
          ({ res, rawBody } = await sendChat(useJson, includeTemp, includeMaxTokens));
        }
        if (!res.ok && useJson && isJsonFormatUnsupportedError(extractReadableApiError(rawBody))) {
          useJson = false;
          ({ res, rawBody } = await sendChat(useJson, includeTemp, includeMaxTokens));
        }
        if (!res.ok && res.status === 400 && includeTemp && isTemperatureUnsupportedError(extractReadableApiError(rawBody))) {
          includeTemp = false;
          ({ res, rawBody } = await sendChat(useJson, includeTemp, includeMaxTokens));
        }
      }
      if (!res.ok) {
        throw new Error(`${conn.providerType} HTTP ${res.status}: ${extractReadableApiError(rawBody).slice(0, 220)}`);
      }
      let json: { choices?: Array<{ message?: { content?: string | null } }> };
      try {
        json = JSON.parse(rawBody);
      } catch {
        throw new Error(`${conn.providerType} returned non-JSON response. Check Base URL.`);
      }
      text = json.choices?.[0]?.message?.content ?? '';
    }

    if (!text.trim()) throw new Error('Provider returned empty response.');
    return {
      text: text.trim(),
      latencyMs: Date.now() - start,
      tokensEstimated: Math.max(1, Math.round((opts.userPrompt.length + text.length) / 4)),
      modelUsed: targetModel,
    };
  } catch (err) {
    if (opts.signal?.aborted) {
      throw new Error('Cancelled by user');
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (/failed to fetch|networkerror|load failed|cors/i.test(msg)) {
      if (conn.providerType === 'ollama') {
        throw new Error(
          `Cannot reach local Ollama at ${conn.baseUrl}. Start Ollama with OLLAMA_ORIGINS="*" and verify the URL.`,
        );
      }
      const isFileProto = typeof window !== 'undefined' && window.location.protocol === 'file:';
      if (conn.providerType === 'openai' && isFileProto) {
        throw new Error(
          'OpenAI blocks direct file:// browser requests due to CORS. Use Kaal Z server mode (npm start) for OpenAI, or use Groq / Gemini / OpenRouter / Anthropic which work directly in kaal-z.html.',
        );
      }
      throw new Error(
        `Network/CORS error calling ${conn.providerType} (${conn.baseUrl}). Check internet connectivity, Base URL, or VPN/ad-blocker extensions.`,
      );
    }
    throw err;
  } finally {
    cleanup();
  }
}

async function testStandaloneConnection(
  store: StandaloneStore,
  conn: StoredApiConnection,
): Promise<ApiConnectionPublic> {
  let discovered = await fetchStandaloneModels(conn, 10000);
  if (discovered.length === 0) discovered = conn.availableModels ?? [];
  let effectiveModel = conn.modelName;

  try {
    let out: { latencyMs: number };
    try {
      out = await callProviderDirect(conn, {
        systemPrompt: '',
        userPrompt: 'Reply with OK.',
        timeoutMs: 20000,
        isHealthCheck: true,
      });
    } catch (firstErr) {
      const msg = extractReadableApiError(firstErr instanceof Error ? firstErr.message : String(firstErr));
      const candidates = pickFallbackModelsForProvider(conn.providerType, conn.modelName, discovered).slice(0, 3);
      if (isDeprecatedOrMissingModelError(msg) && candidates.length > 0) {
        let switchedOut: { latencyMs: number; modelUsed: string } | null = null;
        let lastFallbackErr: unknown = firstErr;
        for (const candidate of candidates) {
          try {
            switchedOut = await callProviderDirect(conn, {
              systemPrompt: '',
              userPrompt: 'Reply with OK.',
              timeoutMs: 20000,
              overrideModel: candidate,
              isHealthCheck: true,
            });
            break;
          } catch (candErr) {
            lastFallbackErr = candErr;
          }
        }
        if (!switchedOut) {
          throw lastFallbackErr;
        }
        out = switchedOut;
        effectiveModel = switchedOut.modelUsed;
      } else if (
        discovered.length > 0 &&
        isDeprecatedOrMissingModelError(msg) &&
        !discovered.includes(conn.modelName)
      ) {
        throw new Error(`${msg} Available models: ${discovered.slice(0, 6).join(', ')}`);
      } else {
        throw firstErr;
      }
    }

    conn.modelName = effectiveModel;
    if (conn.apiRole) {
      conn.name = `${ROLE_LABELS[conn.apiRole]} API (${effectiveModel})`;
    }
    conn.availableModels = Array.from(new Set([effectiveModel, ...discovered])).slice(0, 80);
    conn.health = 'healthy';
    conn.status = conn.enabled ? 'connected' : 'disabled';
    conn.latencyMs = out.latencyMs;
    conn.lastError = null;
    conn.lastSuccessAt = new Date().toISOString();
    logEvent(store, {
      level: 'success',
      category: 'api',
      actor: conn.apiRole ? ROLE_LABELS[conn.apiRole] : conn.name,
      message: `API check passed (${effectiveModel}, ${out.latencyMs}ms).`,
    });
  } catch (e) {
    conn.availableModels = Array.from(new Set([conn.modelName, ...discovered])).slice(0, 80);
    conn.health = 'unhealthy';
    conn.status = 'unhealthy';
    conn.lastError = extractReadableApiError(e instanceof Error ? e.message : String(e));
    conn.lastFailureAt = new Date().toISOString();
    logEvent(store, {
      level: 'error',
      category: 'api',
      actor: conn.apiRole ? ROLE_LABELS[conn.apiRole] : conn.name,
      message: `API check failed: ${conn.lastError}`,
    });
  }
  conn.updatedAt = new Date().toISOString();
  saveStore(store);
  emit({ type: 'api:update', payload: toPublicApi(conn) });
  return toPublicApi(conn);
}

function getHealthyWorkerRoles(store: StandaloneStore): WorkerRole[] {
  const routable = toRoutable(store.apis);
  return WORKER_ROLES.filter((role) => Boolean(selectConnectionForRole(routable, role)));
}

function toRoutable(apis: StoredApiConnection[]): RoutableConnection[] {
  return apis.map((c) => ({
    id: c.id,
    apiRole: c.apiRole,
    name: c.name,
    providerType: c.providerType,
    baseUrl: c.baseUrl,
    modelName: c.modelName,
    availableModels: c.availableModels,
    capabilities: c.capabilities,
    enabled: c.enabled,
    status: c.status,
    health: c.health,
    rateLimitState: c.rateLimitState,
    cooldownUntil: c.cooldownUntil,
    quotaUsed: c.quotaUsed,
    quotaLimit: c.quotaLimit,
    priority: c.priority,
    weight: c.weight,
    latencyMs: c.latencyMs,
    errorCount: c.errorCount,
    costPer1kTokens: c.costPer1kTokens,
    inFlight: c.inFlight,
  }));
}

/**
 * Strict role-based API routing: executes strictly on the specified role's configured API.
 */
async function executeStandaloneForRole(
  store: StandaloneStore,
  opts: {
    role: ApiRole;
    systemPrompt: string;
    userPrompt: string;
    jsonMode?: boolean;
    signal?: AbortSignal;
    markHealthy?: boolean;
  },
): Promise<{ text: string; connectionId: string; connectionName: string; modelName: string; latencyMs: number }> {
  if (opts.signal?.aborted) throw new Error('Cancelled by user');

  const routable = toRoutable(store.apis);
  const picked = selectConnectionForRole(routable, opts.role);
  if (!picked) {
    throw new Error(missingRoleApiMessage(opts.role));
  }

  const conn = store.apis.find((a) => a.id === picked.id)!;
  let lastErr: Error | null = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (opts.signal?.aborted) throw new Error('Cancelled by user');
    conn.inFlight += 1;
    try {
      let out: { text: string; latencyMs: number; tokensEstimated: number; modelUsed: string };
      try {
        out = await callProviderDirect(conn, {
          ...opts,
          timeoutMs: store.settings.defaultTimeoutMs,
          signal: opts.signal,
        });
      } catch (firstErr) {
        const msg = extractReadableApiError(firstErr instanceof Error ? firstErr.message : String(firstErr));
        const fallbacks = pickFallbackModelsForProvider(
          conn.providerType,
          conn.modelName,
          conn.availableModels,
        ).slice(0, 2);
        if (isDeprecatedOrMissingModelError(msg) && fallbacks.length > 0) {
          let recovered: { text: string; latencyMs: number; tokensEstimated: number; modelUsed: string } | null = null;
          for (const candidate of fallbacks) {
            try {
              recovered = await callProviderDirect(conn, {
                ...opts,
                timeoutMs: store.settings.defaultTimeoutMs,
                overrideModel: candidate,
                signal: opts.signal,
              });
              break;
            } catch {
              // try next fallback model
            }
          }
          if (!recovered) throw firstErr;
          out = recovered;
          conn.modelName = recovered.modelUsed;
        } else {
          throw firstErr;
        }
      }
      conn.health = 'healthy';
      conn.status = 'connected';
      conn.latencyMs = out.latencyMs;
      conn.requestCount += 1;
      conn.quotaUsed += out.tokensEstimated;
      conn.lastSuccessAt = new Date().toISOString();
      conn.lastError = null;
      saveStore(store);
      emit({ type: 'api:update', payload: { id: conn.id, role: opts.role } });
      return {
        text: out.text,
        connectionId: conn.id,
        connectionName: conn.name,
        modelName: out.modelUsed,
        latencyMs: out.latencyMs,
      };
    } catch (err) {
      if (opts.signal?.aborted) throw new Error('Cancelled by user');
      const msg = extractReadableApiError(err instanceof Error ? err.message : String(err));
      lastErr = new Error(msg);
      conn.errorCount += 1;
      conn.lastFailureAt = new Date().toISOString();
      conn.lastError = msg;
      conn.health = 'unhealthy';
      saveStore(store);
      emit({ type: 'api:update', payload: { id: conn.id, role: opts.role } });
      if (!/429|timeout|network/i.test(msg)) break;
    } finally {
      conn.inFlight = Math.max(0, conn.inFlight - 1);
    }
  }

  throw new Error(`${ROLE_LABELS[opts.role]} API error: ${lastErr?.message ?? 'Call failed.'}`);
}

function safeJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw.trim()) as T;
  } catch {
    const match = raw.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (match) {
      try {
        return JSON.parse(match[0]) as T;
      } catch {
        return fallback;
      }
    }
    return fallback;
  }
}

function calcByteSize(content: string): number {
  return new TextEncoder().encode(content).byteLength;
}

function upsertProjectFileRecord(
  project: ProjectDetail,
  pathRaw: string,
  content: string,
  opts: {
    ownerAgentId?: string | null;
    note?: string;
    actor?: string;
    status?: 'writing' | 'done' | 'error';
    isBinary?: boolean;
    mimeType?: string;
  } = {},
): ProjectFileRecord {
  const path = normalizeRepoPath(pathRaw);
  const now = new Date().toISOString();
  const lines = opts.isBinary ? 1 : content.split('\n').length;
  const sizeBytes = calcByteSize(content);
  const existing = project.files.find((f) => f.path.toLowerCase() === path.toLowerCase());

  if (existing) {
    if (existing.content && existing.content !== content && !existing.isBinary) {
      const history: FileHistoryEntry[] = existing.history ? [...existing.history] : [];
      history.push({
        version: existing.version,
        updatedAt: existing.updatedAt,
        content: existing.content,
        note: opts.note ?? 'Previous version',
        actor: opts.actor ?? 'Manager',
      });
      existing.history = history.slice(-8);
    }
    existing.content = content;
    existing.lines = lines;
    existing.sizeBytes = sizeBytes;
    existing.version += 1;
    existing.checksum = `${content.length}_${sizeBytes}`;
    existing.updatedAt = now;
    existing.status = opts.status ?? 'done';
    if (opts.ownerAgentId !== undefined) existing.ownerAgentId = opts.ownerAgentId;
    if (opts.isBinary !== undefined) existing.isBinary = opts.isBinary;
    if (opts.mimeType !== undefined) existing.mimeType = opts.mimeType;
    return existing;
  }

  const rec: ProjectFileRecord = {
    id: uid('fil'),
    projectId: project.id,
    path,
    language: path.split('.').pop()?.toLowerCase() || 'text',
    content,
    lines,
    ownerAgentId: opts.ownerAgentId ?? null,
    version: 1,
    checksum: `${content.length}_${sizeBytes}`,
    updatedAt: now,
    status: opts.status ?? 'done',
    isBinary: opts.isBinary ?? false,
    mimeType: opts.mimeType,
    sizeBytes,
    history: [],
  };
  project.files.push(rec);
  return rec;
}

function buildManifestJson(project: ProjectDetail): string {
  const manifest = {
    name: project.name,
    description: project.description,
    entryPoint:
      project.files.find((f) => f.path.toLowerCase() === 'index.html')?.path ??
      project.files.find((f) => f.path.endsWith('.html'))?.path ??
      project.files[0]?.path ??
      'index.html',
    generatedBy: 'Kaal Z',
    updatedAt: new Date().toISOString(),
    checklist: (project.checklist ?? []).map((c) => ({ id: c.id, requirement: c.text, passed: c.passed })),
    files: project.files
      .filter((f) => f.path !== 'manifest.json')
      .map((f) => ({
        path: f.path,
        language: f.language,
        role:
          f.path.endsWith('.html')
            ? 'markup-entry'
            : f.path.endsWith('.css')
              ? 'design-tokens-styles'
              : f.path.endsWith('.js')
                ? 'application-logic'
                : f.path.endsWith('.md')
                  ? 'documentation'
                  : f.isBinary
                    ? 'asset'
                    : 'resource',
        sizeBytes: f.sizeBytes ?? calcByteSize(f.content),
      })),
  };
  return JSON.stringify(manifest, null, 2);
}

function detectBuildIntent(messageText: string, projectMode: ProjectMode, ceoMode?: string): boolean {
  if (projectMode === 'always') return true;
  if (projectMode === 'never') return false;
  if (isConfusionOrReactionPrompt(messageText)) return false;
  if (
    /\b(build|create|develop|generate|scaffold|make|design)\b[\s\S]{0,60}\b(app|website|web\s?app|site|page|api|project|system|dashboard|game|portfolio|store|tracker|calculator|editor|tool)\b/i.test(
      messageText,
    )
  ) {
    return true;
  }
  return ceoMode === 'project';
}

function mergeSingleFileSections(shellRaw: string, scriptRaw: string, title: string): string {
  const shell = stripLeadingTrailingFences(shellRaw);
  const script = stripLeadingTrailingFences(scriptRaw);
  if (!shell.trim()) {
    return `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${title}</title></head>
<body><div id="app"></div><script>\n${script}\n</script></body>
</html>`;
  }
  const scriptTag = /<script[\s>]/i.test(script) ? script : `<script>\n${script.replace(/<\/script/gi, '<\\/script')}\n</script>`;
  if (/<\/body>/i.test(shell)) {
    return shell.replace(/<\/body>/i, `${scriptTag}\n</body>`);
  }
  return `${shell}\n${scriptTag}`;
}

type RawCeoChecklistEntry =
  | string
  | {
      text?: string;
      targetFile?: string;
      check?: Partial<ChecklistCheckSpec>;
    };

interface RawCeoPlan {
  mode?: 'standard' | 'project';
  complexity?: 'trivial' | 'standard';
  directReply?: string;
  singleFile?: boolean;
  projectName?: string;
  projectDescription?: string;
  checklist?: RawCeoChecklistEntry[];
  objectives?: RawCeoChecklistEntry[];
  runtimeTests?: Partial<RuntimeTestAssertion>[];
  planSummary?: string;
}

const VALID_CHECK_TYPES = new Set<ChecklistCheckSpec['type']>([
  'element_exists',
  'attribute_present',
  'text_contains',
  'js_identifier_exists',
  'none',
]);

function normalizeCeoChecklist(plan: RawCeoPlan, fallbackPrompt: string): ChecklistItem[] {
  const rawEntries =
    Array.isArray(plan.checklist) && plan.checklist.length > 0
      ? plan.checklist
      : Array.isArray(plan.objectives) && plan.objectives.length > 0
        ? plan.objectives
        : [fallbackPrompt.slice(0, 140)];

  return rawEntries
    .map((entry, idx): ChecklistItem | null => {
      if (typeof entry === 'string') {
        const txt = entry.trim();
        if (!txt) return null;
        return { id: `req_${idx + 1}`, text: txt, checked: false, passed: null };
      }
      if (entry && typeof entry === 'object') {
        const txt = typeof entry.text === 'string' ? entry.text.trim() : '';
        if (!txt) return null;
        const targetFile =
          typeof entry.targetFile === 'string' && entry.targetFile.trim()
            ? normalizeRepoPath(entry.targetFile.trim())
            : undefined;
        let check: ChecklistCheckSpec | undefined;
        if (entry.check && typeof entry.check === 'object') {
          const t = entry.check.type;
          if (typeof t === 'string' && VALID_CHECK_TYPES.has(t as ChecklistCheckSpec['type'])) {
            check = {
              type: t as ChecklistCheckSpec['type'],
              selector: typeof entry.check.selector === 'string' ? entry.check.selector : undefined,
              attribute: typeof entry.check.attribute === 'string' ? entry.check.attribute : undefined,
              identifier: typeof entry.check.identifier === 'string' ? entry.check.identifier : undefined,
              text: typeof entry.check.text === 'string' ? entry.check.text : undefined,
            };
          }
        }
        return {
          id: `req_${idx + 1}`,
          text: txt,
          targetFile,
          check,
          checked: false,
          passed: null,
        };
      }
      return null;
    })
    .filter((item): item is ChecklistItem => item !== null);
}

async function generateFileWithAutoContinue(
  store: StandaloneStore,
  opts: {
    role: ApiRole;
    targetFile: string;
    systemPrompt: string;
    userPrompt: string;
    signal?: AbortSignal;
    conversationId: string;
    projectId: string;
    originalContentForPatch?: string;
  },
): Promise<{ content: string; modelUsed: string; connectionId: string; connectionName: string; continuedCount: number; usedPatchMode: boolean }> {
  const first = await executeStandaloneForRole(store, {
    role: opts.role,
    systemPrompt: opts.systemPrompt,
    userPrompt: opts.userPrompt,
    signal: opts.signal,
  });

  let merged = stripLeadingTrailingFences(first.text);
  let continuedCount = 0;

  if (opts.originalContentForPatch !== undefined && /(?:^|\n)<<<+\s*SEARCH\b/.test(merged)) {
    const patched = applySearchReplacePatches(opts.originalContentForPatch, merged);
    if (patched.usedPatchMode && patched.appliedCount > 0 && patched.failedCount === 0) {
      logEvent(store, {
        projectId: opts.projectId,
        conversationId: opts.conversationId,
        level: 'info',
        category: 'worker',
        actor: ROLE_LABELS[opts.role],
        message: `Applied ${patched.appliedCount} surgical patch hunk(s) to ${opts.targetFile}.`,
      });
      return {
        content: patched.content,
        modelUsed: first.modelName,
        connectionId: first.connectionId,
        connectionName: first.connectionName,
        continuedCount: 0,
        usedPatchMode: true,
      };
    }
    // Never accept silent partial patch failures — surface error details & request clean full file
    logEvent(store, {
      projectId: opts.projectId,
      conversationId: opts.conversationId,
      level: 'warn',
      category: 'retry',
      actor: ROLE_LABELS[opts.role],
      message: `Patch incomplete on ${opts.targetFile} (${patched.appliedCount} applied, ${patched.failedCount} failed: ${patched.errors.join('; ')}). Requesting clean full file update.`,
    });
    const baseStateForRetry = patched.appliedCount > 0 ? patched.content : opts.originalContentForPatch;
    const retryFull = await executeStandaloneForRole(store, {
      role: opts.role,
      systemPrompt: `You are ${ROLE_LABELS[opts.role]}. Surgical patch failed (${patched.errors.join('; ')}). Output ONLY the complete, clean updated file content for "${opts.targetFile}" with zero markdown fences.`,
      userPrompt: `${opts.userPrompt}\n\nLatest file snapshot to base full output on:\n${baseStateForRetry.slice(0, 18000)}`,
      signal: opts.signal,
    });
    merged = stripLeadingTrailingFences(retryFull.text);
  }

  for (let round = 0; round < 2; round++) {
    const check = detectTruncation(merged, opts.targetFile);
    if (!check.truncated) break;

    continuedCount++;
    logEvent(store, {
      projectId: opts.projectId,
      conversationId: opts.conversationId,
      level: 'warn',
      category: 'retry',
      actor: ROLE_LABELS[opts.role],
      message: `${opts.targetFile} detected truncation (${check.reasons.join(', ')}). Auto-continuing part ${continuedCount + 1}.`,
    });

    const tailLines = merged.split('\n').slice(-45).join('\n');
    const cont = await executeStandaloneForRole(store, {
      role: opts.role,
      systemPrompt: `You are ${ROLE_LABELS[opts.role]}. Your previous generation of "${opts.targetFile}" was cut off. Output ONLY the remaining tail continuation starting smoothly from the end of the provided snippet with zero repetition and zero markdown fences.`,
      userPrompt: `Continue "${opts.targetFile}" seamlessly until every tag, brace, and function is completely closed.\n\nCurrent ending lines:\n${tailLines}`,
      signal: opts.signal,
    });
    merged = mergeContinuedChunk(merged, cont.text);
  }

  return {
    content: merged,
    modelUsed: first.modelName,
    connectionId: first.connectionId,
    connectionName: first.connectionName,
    continuedCount,
    usedPatchMode: false,
  };
}

function recordErrorAssistantMessage(
  store: StandaloneStore,
  conversationId: string,
  errMsg: string,
  projectId: string | null = null,
): void {
  const now = new Date().toISOString();
  store.messages.push({
    id: uid('msg'),
    conversationId,
    role: 'assistant',
    content: `Request could not complete: ${errMsg}`,
    projectId,
    orchestrationSummary: null,
    createdAt: now,
    isError: true,
  });
  const conv = store.conversations.find((c) => c.id === conversationId);
  if (conv) {
    conv.messageCount = store.messages.filter((m) => m.conversationId === conversationId).length;
    conv.lastMessagePreview = `Error: ${errMsg}`.slice(0, 160);
    conv.updatedAt = now;
  }
  saveStore(store);
}

async function handleStandaloneChatSend(
  store: StandaloneStore,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const runStartMs = Date.now();
  const messageText = typeof body.message === 'string' ? body.message.trim() : '';
  const attachmentText = typeof body.attachmentText === 'string' ? body.attachmentText : undefined;
  const attachmentName = typeof body.attachmentName === 'string' ? body.attachmentName : undefined;
  const projectMode: ProjectMode =
    body.projectMode === 'always' || body.projectMode === 'never' ? body.projectMode : 'auto';
  let conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';

  if (!messageText && !attachmentText) throw new Error('Message cannot be empty.');
  const now = new Date().toISOString();

  if (!conversationId) {
    conversationId = uid('cnv');
    store.conversations.unshift({
      id: conversationId,
      title: (messageText || attachmentName || 'New Conversation').slice(0, 70),
      projectId: null,
      messageCount: 0,
      lastMessagePreview: '',
      createdAt: now,
      updatedAt: now,
    });
  }

  const userMsgId = uid('msg');
  store.messages.push({
    id: userMsgId,
    conversationId,
    role: 'user',
    content: attachmentName ? `${messageText}\n\n[Attached: ${attachmentName}]` : messageText,
    projectId: null,
    orchestrationSummary: null,
    createdAt: now,
  });
  const convInit = store.conversations.find((c) => c.id === conversationId);
  if (convInit) {
    convInit.messageCount = store.messages.filter((m) => m.conversationId === conversationId).length;
    convInit.lastMessagePreview = messageText.slice(0, 160);
    convInit.updatedAt = now;
  }
  saveStore(store);
  emit({ type: 'conversation:update', payload: { id: conversationId } });

  const emitState = (partial: Partial<LiveOrchestrationState>) => {
    emit({
      type: 'orchestration:state',
      payload: {
        conversationId,
        projectId: partial.projectId ?? null,
        isRunning: partial.isRunning ?? true,
        phase: partial.phase ?? 'Working…',
        activeAgentsCount: partial.activeAgentsCount ?? 1,
        totalTasks: partial.totalTasks ?? 5,
        completedTasks: partial.completedTasks ?? 0,
        failedTasks: partial.failedTasks ?? 0,
        managersActive: partial.managersActive ?? ['Manager'],
        activeAgentNames: partial.activeAgentNames ?? ['CEO'],
        elapsedMs: Date.now() - runStartMs,
        ...partial,
      },
    });
  };

  emitState({
    phase: 'CEO analyzing request & creating Requirements Checklist',
    activeAgentNames: ['CEO'],
    activeAgentsCount: 1,
    liveFiles: [],
  });

  try {
    const fullPrompt = attachmentText
      ? `${messageText}\n\n[Attached: ${attachmentName ?? 'file'}]\n${attachmentText.slice(0, 12000)}`
      : messageText;

    // 1. CEO analyzes request & creates plan + strict checklist
    updateRoleStatus(store, 'ceo', {
      status: 'working',
      currentTaskTitle: 'Analyzing request & building checklist',
      progress: 30,
    });

    let ceoPlanRes;
    const ceoSystemPrompt =
      'You are the CEO of Kaal Z (1 CEO, 1 Manager, Worker 1, Worker 2, Worker 3). Analyze the EXACT user request (never substitute unrelated templates). ' +
      'For mode:"standard", set complexity:"trivial" ONLY for direct factual questions, greetings, or short clarifications that do not need multi-angle research/design, and put the final concise answer in "directReply" (never mention internal team roles or orchestration steps); otherwise set complexity:"standard". ' +
      'For mode:"project", produce a concise Requirements Checklist mapped 1:1 to every requested feature, adding a structured DOM/JS "check" when concrete ("element_exists"|"attribute_present"|"text_contains"|"js_identifier_exists"|"none"), PLUS 2-4 executable browser "runtimeTests" ("exists"|"text_contains"|"click_updates_dom"|"input_changes_output"|"dimensions_nonzero") to prove interactive UI behavior at runtime. ' +
      'Return strictly JSON: {"mode":"standard"|"project","complexity":"trivial"|"standard","directReply":"","singleFile":false,"projectName":"","projectDescription":"","checklist":[{"text":"...","targetFile":"index.html","check":{"type":"none","selector":"","attribute":"","identifier":"","text":""}}],"runtimeTests":[{"id":"t1","label":"...","type":"exists","selector":"#app","targetSelector":"","expectedText":"","inputValue":""}],"planSummary":""}';

    try {
      ceoPlanRes = await executeStandaloneForRole(store, {
        role: 'ceo',
        jsonMode: true,
        signal,
        systemPrompt: ceoSystemPrompt,
        userPrompt: fullPrompt,
      });
      updateRoleStatus(store, 'ceo', {
        status: 'idle',
        currentApiId: ceoPlanRes.connectionId,
        currentApiName: ceoPlanRes.connectionName,
        currentModel: ceoPlanRes.modelName,
        progress: 100,
        incrementCompleted: true,
      });
    } catch (err) {
      updateRoleStatus(store, 'ceo', {
        status: 'error',
        lastError: err instanceof Error ? err.message : String(err),
        incrementError: true,
      });
      throw err;
    }

    const convProjId = convInit?.projectId ?? null;
    const convProj = convProjId ? store.projects.find((p) => p.id === convProjId) : undefined;
    const standaloneDiagnosticCtx = convProj
      ? `Existing workspace project: "${convProj.name}" [status: ${convProj.status}] (${convProj.files.length} files).${
          convProj.tasks.length > 0
            ? ` Tasks: ${convProj.tasks
                .map((t) => `${t.targetFile ?? t.title}: ${t.status}${t.errorMessage ? ` (${t.errorMessage.slice(0, 100)})` : ''}`)
                .join('; ')}.`
            : ''
        }${convProj.ceoVerdict ? ` Last verdict: ${convProj.ceoVerdict.slice(0, 160)}` : ''}`
      : '';

    let ceoPlan = safeJson<RawCeoPlan>(ceoPlanRes.text, {});
    const isConfusionReaction = isConfusionOrReactionPrompt(messageText);
    const effectiveIsProject = detectBuildIntent(messageText, projectMode, ceoPlan.mode);
    if (!effectiveIsProject && (isTrivialPrompt(messageText) || isConfusionReaction)) {
      ceoPlan.complexity = 'trivial';
      if (isConfusionReaction && standaloneDiagnosticCtx) {
        ceoPlan.directReply = '';
      }
    }
    let checklistItems = normalizeCeoChecklist(ceoPlan, messageText);

    // Change 7: Conditional CEO self-critique pass ONLY when mode === 'project' && objectives.length > 3
    const critiqueOutcome = await maybeRunCeoSelfCritique({
      mode: effectiveIsProject ? 'project' : 'standard',
      objectivesCount: checklistItems.length,
      draftPlan: ceoPlan,
      runCritiqueCall: async () => {
        updateRoleStatus(store, 'ceo', {
          status: 'working',
          currentTaskTitle: 'Running CEO self-critique pass on draft plan',
          progress: 65,
        });
        const critiqueRes = await executeStandaloneForRole(store, {
          role: 'ceo',
          jsonMode: true,
          signal,
          systemPrompt: `${ceoSystemPrompt}\nReview your draft plan critically for missing requirements, edge cases, concrete structured checks, or file clarity. Return refined strictly valid JSON in the exact same schema.`,
          userPrompt: `User Request:\n${fullPrompt}\n\nDraft Plan JSON:\n${JSON.stringify(ceoPlan)}`,
        });
        updateRoleStatus(store, 'ceo', {
          status: 'idle',
          currentApiId: critiqueRes.connectionId,
          currentApiName: critiqueRes.connectionName,
          currentModel: critiqueRes.modelName,
          progress: 100,
          incrementCompleted: true,
        });
        return critiqueRes.text;
      },
      parsePlan: (raw) => {
        const parsed = safeJson<RawCeoPlan | null>(raw, null);
        if (!parsed || typeof parsed !== 'object') return null;
        return parsed;
      },
    });
    if (critiqueOutcome.critiqued) {
      ceoPlan = critiqueOutcome.plan;
      checklistItems = normalizeCeoChecklist(ceoPlan, messageText);
      logEvent(store, {
        conversationId,
        level: 'info',
        category: 'ceo',
        actor: 'CEO',
        message: 'CEO self-critique pass refined the plan before Manager handoff.',
      });
    }

    const rawChecklist = checklistItems.map((c) => c.text);
    const checklistDisplay = `I will build: ${checklistItems.map((c) => c.text).join(' · ')}`;
    emitState({
      phase: 'CEO approved requirements checklist',
      checklistSummary: checklistDisplay,
      activeAgentNames: ['CEO'],
    });
    logEvent(store, {
      conversationId,
      level: 'info',
      category: 'ceo',
      actor: 'CEO',
      message: `${checklistDisplay} (${effectiveIsProject ? 'PROJECT' : 'STANDARD'} mode via ${ceoPlanRes.modelName}).`,
    });

    if (!effectiveIsProject) {
      // Change 3: Skip Manager + 3-Worker fan-out for trivial Q&A in standard mode
      const chatRoute = await executeChatComplexityRoute({
        isProjectMode: false,
        complexity: ceoPlan.complexity,
        directReply: ceoPlan.directReply,
        runDirectAnswer: async () => {
          const directOut = await executeStandaloneForRole(store, {
            role: 'ceo',
            signal,
            systemPrompt:
              'You are Kaal Z, a helpful, clear AI assistant. Give one natural, direct, accurate answer. If the user is confused or frustrated about the workspace project below, explain honestly what succeeded and what failed/needs fixing. Never mention internal team roles or orchestration steps.',
            userPrompt: `${standaloneDiagnosticCtx ? `${standaloneDiagnosticCtx}\n\n` : ''}${fullPrompt}`,
          });
          return directOut.text;
        },
        runFullWorkerFanout: async () => {
          const healthyWorkers = getHealthyWorkerRoles(store);
          if (healthyWorkers.length === 0) {
            throw new Error(missingRoleApiMessage('worker_1'));
          }
          updateRoleStatus(store, 'manager', {
            status: 'working',
            currentTaskTitle: 'Planning worker assignments',
            progress: 40,
          });
          const mgrPlanRes = await executeStandaloneForRole(store, {
            role: 'manager',
            jsonMode: true,
            signal,
            systemPrompt:
              'You are the Manager in Kaal Z. Convert the CEO plan into distinct tasks for worker_1, worker_2, and worker_3. Return strictly JSON: {"worker_1":"...","worker_2":"...","worker_3":"..."}',
            userPrompt: `Checklist:\n${rawChecklist.join('\n')}\n\nRequest:\n${fullPrompt}`,
          });
          updateRoleStatus(store, 'manager', {
            status: 'idle',
            currentApiId: mgrPlanRes.connectionId,
            currentApiName: mgrPlanRes.connectionName,
            currentModel: mgrPlanRes.modelName,
            progress: 100,
            incrementCompleted: true,
          });

          const assignments = safeJson<Record<string, string>>(mgrPlanRes.text, {
            worker_1: 'Provide the direct, accurate core answer.',
            worker_2: 'Provide concrete examples and practical steps.',
            worker_3: 'Verify edge cases and accuracy.',
          });

          const conc = Math.min(3, Math.max(1, store.settings.maxConcurrency));
          const chosenWorkers = healthyWorkers.slice(0, conc);
          const planText = `Plan: ${WORKER_ROLES.map((w) =>
            chosenWorkers.includes(w)
              ? `${ROLE_LABELS[w]} -> active`
              : `${ROLE_LABELS[w]} -> ${healthyWorkers.includes(w) ? 'idle' : 'unavailable'}`,
          ).join(' | ')}`;

          logEvent(store, {
            conversationId,
            level: 'info',
            category: 'manager',
            actor: 'Manager',
            message: planText,
          });

          emitState({
            phase: 'Workers executing request in parallel',
            checklistSummary: checklistDisplay,
            allocationPlan: planText,
            activeAgentsCount: chosenWorkers.length,
            totalTasks: chosenWorkers.length + 3,
            completedTasks: 2,
            activeAgentNames: chosenWorkers.map((w) => ROLE_LABELS[w]),
          });

          const activeTaskCounts: Record<WorkerRole, number> = { worker_1: 0, worker_2: 0, worker_3: 0 };
          const workerOutputs = await Promise.all(
            chosenWorkers.map(async (role) => {
              activeTaskCounts[role]++;
              const taskText = assignments[role] || 'Answer your assigned part of the request cleanly.';
              updateRoleStatus(store, role, {
                status: 'working',
                currentTaskTitle: taskText.slice(0, 120),
                progress: 50,
              });
              try {
                const out = await executeStandaloneForRole(store, {
                  role,
                  signal,
                  systemPrompt: `You are ${ROLE_LABELS[role]} in Kaal Z. Complete your assigned task clearly and accurately.`,
                  userPrompt: `Assigned Task:\n${taskText}\n\nUser Request:\n${fullPrompt}`,
                });
                updateRoleStatus(store, role, {
                  status: 'idle',
                  currentApiId: out.connectionId,
                  currentApiName: out.connectionName,
                  currentModel: out.modelName,
                  progress: 100,
                  incrementCompleted: true,
                });
                return `### ${ROLE_LABELS[role]}\n${out.text}`;
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                updateRoleStatus(store, role, { status: 'error', lastError: reason, incrementError: true });
                const remainingHealthy = healthyWorkers.filter((w) => w !== role);
                const fallback = pickFailoverWorker(role, remainingHealthy, activeTaskCounts);
                if (fallback === 'manager') {
                  logEvent(store, {
                    conversationId,
                    level: 'warn',
                    category: 'retry',
                    actor: 'Manager',
                    message: `${ROLE_LABELS[role]} failed (${reason}) -> task reassigned to Manager.`,
                  });
                  const mgrExec = await executeStandaloneForRole(store, {
                    role: 'manager',
                    signal,
                    systemPrompt: 'You are the Manager stepping in for a failed worker. Answer the assigned task accurately.',
                    userPrompt: `Task:\n${taskText}\n\nRequest:\n${fullPrompt}`,
                  });
                  return `### Manager Fallback\n${mgrExec.text}`;
                }
                logEvent(store, {
                  conversationId,
                  level: 'warn',
                  category: 'retry',
                  actor: 'Manager',
                  message: `${ROLE_LABELS[role]} failed (${reason}) -> task reassigned to ${ROLE_LABELS[fallback]}.`,
                });
                const retryOut = await executeStandaloneForRole(store, {
                  role: fallback,
                  signal,
                  systemPrompt: `You are ${ROLE_LABELS[fallback]} handling reassigned task from ${ROLE_LABELS[role]}.`,
                  userPrompt: `Assigned Task:\n${taskText}\n\nUser Request:\n${fullPrompt}`,
                });
                updateRoleStatus(store, fallback, {
                  status: 'idle',
                  currentApiId: retryOut.connectionId,
                  currentApiName: retryOut.connectionName,
                  currentModel: retryOut.modelName,
                  progress: 100,
                  incrementCompleted: true,
                });
                return `### ${ROLE_LABELS[fallback]} (Reassigned)\n${retryOut.text}`;
              } finally {
                activeTaskCounts[role] = Math.max(0, activeTaskCounts[role] - 1);
              }
            }),
          );

          updateRoleStatus(store, 'manager', {
            status: 'verifying',
            currentTaskTitle: 'Reviewing worker outputs',
            progress: 80,
          });
          const mgrReview = await executeStandaloneForRole(store, {
            role: 'manager',
            signal,
            systemPrompt: 'You are the Manager in Kaal Z. Merge and review worker results accurately.',
            userPrompt: `Request:\n${fullPrompt}\n\nWorker Results:\n${workerOutputs.join('\n\n')}`,
          });
          updateRoleStatus(store, 'manager', { status: 'idle', progress: 100, incrementCompleted: true });

          updateRoleStatus(store, 'ceo', {
            status: 'verifying',
            currentTaskTitle: 'CEO final review',
            progress: 95,
          });
          const finalOut = await executeStandaloneForRole(store, {
            role: 'ceo',
            signal,
            systemPrompt:
              'You are Kaal Z, a helpful, clear AI assistant. Synthesize the reviewed draft into one natural, direct, well-structured response for the user. Never mention internal team roles, CEO/Manager/Worker handoffs, checklists, or routing steps.',
            userPrompt: `User Request:\n${fullPrompt}\n\nReviewed Draft:\n${mgrReview.text}`,
          });
          updateRoleStatus(store, 'ceo', { status: 'idle', progress: 100, incrementCompleted: true });
          return finalOut.text;
        },
      });

      if (chatRoute.skippedFanout) {
        logEvent(store, {
          conversationId,
          level: 'success',
          category: 'ceo',
          actor: 'CEO',
          message: 'Direct fast-path response sent (trivial request, Manager/Worker fan-out skipped).',
        });
      } else {
        logEvent(store, {
          conversationId,
          level: 'success',
          category: 'ceo',
          actor: 'CEO',
          message: 'Final review completed and response sent.',
        });
      }

      const activeAgentsCount = chatRoute.skippedFanout ? 1 : Math.min(3, Math.max(1, store.settings.maxConcurrency)) + 2;
      const tasksTotal = chatRoute.skippedFanout ? 1 : activeAgentsCount + 1;
      const summary: OrchestrationSummary = {
        mode: 'standard',
        projectId: null,
        activeAgentsCount,
        managersInvolved: chatRoute.skippedFanout ? [] : ['Manager'],
        tasksTotal,
        tasksCompleted: tasksTotal,
        tasksFailed: 0,
        verificationPassed: true,
        ceoApproved: true,
        phase: 'Completed',
      };
      const aId = uid('msg');
      const doneAt = new Date().toISOString();
      store.messages.push({
        id: aId,
        conversationId,
        role: 'assistant',
        content: chatRoute.text,
        projectId: null,
        orchestrationSummary: summary,
        createdAt: doneAt,
      });
      const conv = store.conversations.find((c) => c.id === conversationId);
      if (conv) {
        conv.messageCount = store.messages.filter((m) => m.conversationId === conversationId).length;
        conv.lastMessagePreview = chatRoute.text.slice(0, 160);
        conv.updatedAt = doneAt;
      }
      saveStore(store);
      emit({ type: 'conversation:update', payload: { id: conversationId } });
      emitState({ isRunning: false, phase: 'Completed', activeAgentsCount: 0, activeAgentNames: [] });
      return {
        conversationId,
        userMessageId: userMsgId,
        assistantMessageId: aId,
        content: chatRoute.text,
        projectId: null,
        orchestrationSummary: summary,
      };
    }

    // ==========================
    // PROJECT BUILDER WORKFLOW (New OR Scoped Update-Existing Follow-up)
    // ==========================
    const existingConvProject = convInit?.projectId
      ? store.projects.find((p) => p.id === convInit.projectId) ?? null
      : null;
    const isFreshFromScratch = /\b(from\s+scratch|brand\s+new\s+project|unrelated\s+new\s+project)\b/i.test(messageText);
    const isUpdatingExisting = Boolean(
      existingConvProject && existingConvProject.files.length > 0 && !isFreshFromScratch,
    );

    const projectId = isUpdatingExisting && existingConvProject ? existingConvProject.id : uid('prj');
    const pName =
      isUpdatingExisting && existingConvProject
        ? existingConvProject.name
        : (ceoPlan.projectName || messageText.slice(0, 48) || 'Kaal Z Project').trim();
    const pDesc =
      isUpdatingExisting && existingConvProject
        ? existingConvProject.description
        : (ceoPlan.projectDescription || messageText.slice(0, 220)).trim();
    const isSingleFile =
      isUpdatingExisting && existingConvProject
        ? existingConvProject.files.filter((f) => /\.(html|css|js)$/i.test(f.path)).length <= 1
        : Boolean(ceoPlan.singleFile) || detectSingleFileRequest(messageText);

    const project: ProjectDetail =
      isUpdatingExisting && existingConvProject
        ? existingConvProject
        : {
            id: projectId,
            conversationId,
            name: pName,
            description: pDesc,
            status: 'PLANNING',
            progress: 10,
            requirements: rawChecklist,
            architectureSummary: ceoPlan.planSummary || `Architecture for ${pName}`,
            totalLines: 0,
            totalFiles: 0,
            verificationStatus: 'pending',
            ceoVerdict: null,
            createdAt: now,
            updatedAt: now,
            folders: [],
            checklist: checklistItems,
            allocationPlan: null,
            managerReport: [],
            consistencySummary: null,
            ceoReviewJson: null,
            tokenEstimate: null,
            files: [],
            tasks: [],
            testResults: [],
            verificationResults: [],
          };

    if (isUpdatingExisting) {
      project.status = 'PLANNING';
      project.progress = 15;
      project.checklist = checklistItems;
      project.requirements = rawChecklist;
      project.updatedAt = now;
    } else {
      store.projects.unshift(project);
    }

    const convRef = store.conversations.find((c) => c.id === conversationId);
    if (convRef) convRef.projectId = projectId;
    saveStore(store);
    emit({ type: 'project:update', payload: { id: projectId } });

    const scopedSelection = isUpdatingExisting
      ? selectRelevantFilesForFollowup(messageText, project.files, 6)
      : null;

    logEvent(store, {
      projectId,
      conversationId,
      level: 'info',
      category: 'project',
      actor: 'Kaal Z',
      message: isUpdatingExisting
        ? `Updating existing workspace "${pName}" (scoped ${scopedSelection?.selectedFiles.length ?? 0}/${project.files.length} relevant files).`
        : `Initialized project workspace "${pName}".`,
    });

    // 2. Manager designs file breakdown & calls Allocation Engine
    updateRoleStatus(store, 'manager', {
      status: 'working',
      currentTaskTitle: `Planning "${pName}" architecture & worker allocation`,
      progress: 35,
    });

    const followupContextPrompt =
      isUpdatingExisting && scopedSelection
        ? `\nEXISTING WORKSPACE FILES (${project.files.length} total): ${project.files.map((f) => f.path).join(', ')}\nRELEVANT FILES PROVIDED (top matches + explicitly named):\n${scopedSelection.selectedFiles
            .map((f) => `--- ${f.path} ---\n${f.isBinary ? '[binary]' : f.content.slice(0, 2600)}`)
            .join('\n\n')}`
        : '';

    const mgrPlanRaw = await executeStandaloneForRole(store, {
      role: 'manager',
      jsonMode: true,
      signal,
      systemPrompt: `You are the Manager in Kaal Z. Create a clean modular plan matching EVERY item in the Requirements Checklist.
${
  isUpdatingExisting
    ? 'UPDATE_EXISTING RULE: This is a follow-up edit to an existing workspace. Touch ONLY the files that need changes or additions for this request — leave untouched files alone.'
    : isSingleFile
      ? 'SINGLE-FILE RULE: The user requested ONE single HTML file (index.html). Propose index.html as the main deliverable.'
      : 'MULTI-FILE RULE: Choose "splitStrategy":"layer" (index.html, css/app.css, js/app.js) for small/simple builds, OR "splitStrategy":"feature" for complex projects with 3+ distinct functional areas (e.g. auth + dashboard + settings) where each worker owns one complete vertical feature slice (targetFile="__feature_slice_1.slice", "featureSliceName":"..."). In "layer" mode, ALWAYS set dependsOnKeys:["html"] on css/app.css and js/app.js so index.html is generated FIRST and CSS/JS match its exact DOM IDs and semantic classes (do NOT emit unbacked Tailwind utility classes in index.html).'
}
Return strictly JSON:
{"splitStrategy":"layer"|"feature","architectureSummary":"...","designTokens":{"primary":"#...","background":"#...","font":"..."},"tasks":[{"key":"html","title":"...","description":"...","featureSliceName":"","requiredCapability":"design","priority":90,"workerRole":"worker_1","targetFile":"index.html","dependsOnKeys":[]}]}`,
      userPrompt: `Checklist:\n${checklistItems.map((c, i) => `${i + 1}. ${c.text}`).join('\n')}\n\nRequest:\n${fullPrompt}${followupContextPrompt}`,
    });
    updateRoleStatus(store, 'manager', {
      status: 'idle',
      currentApiId: mgrPlanRaw.connectionId,
      currentApiName: mgrPlanRaw.connectionName,
      currentModel: mgrPlanRaw.modelName,
      progress: 100,
      incrementCompleted: true,
    });

    const parsedPlan = safeJson<{
      splitStrategy?: SplitStrategy;
      architectureSummary?: string;
      designTokens?: Record<string, string>;
      tasks?: Array<{
        key: string;
        title: string;
        description: string;
        featureSliceName?: string;
        requiredCapability?: string;
        priority?: number;
        workerRole?: string;
        targetFile: string | null;
        dependsOnKeys?: string[];
      }>;
    }>(mgrPlanRaw.text, {});

    // Non-blocking audit notice if Manager proposes a zero-relevance existing file during follow-up
    if (isUpdatingExisting && scopedSelection && Array.isArray(parsedPlan.tasks)) {
      for (const proposed of parsedPlan.tasks) {
        if (!proposed.targetFile) continue;
        const norm = normalizeRepoPath(proposed.targetFile);
        const existsInRepo = project.files.some((f) => f.path.toLowerCase() === norm.toLowerCase());
        const exactMatch = scopedSelection.selectedFiles.find((f) => f.path.toLowerCase() === norm.toLowerCase());
        const score = exactMatch ? (scopedSelection.scoreByPath[exactMatch.path] ?? 0) : (scopedSelection.scoreByPath[norm] ?? 0);
        const isExplicit = scopedSelection.explicitlyNamedPaths.some((p) => p.toLowerCase() === norm.toLowerCase());
        if (existsInRepo && score === 0 && !isExplicit) {
          logEvent(store, {
            projectId,
            conversationId,
            level: 'warn',
            category: 'manager',
            actor: 'Manager',
            message: `Scoped follow-up notice: Manager proposed touching zero-relevance file "${proposed.targetFile}".`,
          });
        }
      }
    }

    const splitStrategy: SplitStrategy = isUpdatingExisting
      ? 'layer'
      : detectSplitStrategy({
          userPrompt: messageText,
          checklist: rawChecklist,
          proposedStrategy: parsedPlan.splitStrategy,
          isSingleFile,
        });

    const rawProposedTasks =
      Array.isArray(parsedPlan.tasks) && parsedPlan.tasks.length > 0
        ? parsedPlan.tasks
        : isSingleFile
          ? [
              {
                key: 'html',
                title: 'Build self-contained index.html',
                description: `Complete single-file HTML/CSS/JS application fulfilling: ${rawChecklist.join('; ')}`,
                requiredCapability: 'coding',
                priority: 95,
                workerRole: 'worker_1',
                targetFile: 'index.html',
                dependsOnKeys: [],
              },
            ]
          : [
              {
                key: 'html',
                title: 'Build index.html',
                description: `Semantic responsive markup linking ./css/app.css and ./js/app.js matching: ${rawChecklist.join('; ')}`,
                requiredCapability: 'design',
                priority: 95,
                workerRole: 'worker_1',
                targetFile: 'index.html',
                dependsOnKeys: [],
              },
              {
                key: 'css',
                title: 'Build css/app.css',
                description: 'Style every semantic class and ID in index.html with cohesive CSS tokens, responsive grid (375px-1440px), and accessible contrast.',
                requiredCapability: 'design',
                priority: 90,
                workerRole: 'worker_2',
                targetFile: 'css/app.css',
                dependsOnKeys: ['html'],
              },
              {
                key: 'js',
                title: 'Build js/app.js',
                description: 'Wire all interactive features, event listeners, and persistence using the exact element IDs in index.html.',
                requiredCapability: 'coding',
                priority: 85,
                workerRole: 'worker_3',
                targetFile: 'js/app.js',
                dependsOnKeys: ['html'],
              },
            ];

    const proposedTasks =
      splitStrategy === 'layer'
        ? enforceHtmlFirstLayerDependencies(rawProposedTasks, isSingleFile, isUpdatingExisting)
        : rawProposedTasks;

    let healthyWorkers = getHealthyWorkerRoles(store);
    const allocation = decideExecutionPlan({
      userPrompt: messageText,
      checklist: rawChecklist,
      isSingleFile,
      splitStrategy,
      healthyWorkers,
      maxConcurrency: store.settings.maxConcurrency,
      proposedTasks,
    });

    project.architectureSummary = parsedPlan.architectureSummary || project.architectureSummary;
    project.allocationPlan = allocation.displayPlan;
    project.tokenEstimate = estimateRunBudget({
      promptLength: fullPrompt.length,
      isProject: true,
      isSingleFile: allocation.isSingleFileMode,
      fileCountEstimate: allocation.tasks.length,
      checklistCount: checklistItems.length,
    });
    project.status = 'EXECUTING';
    project.progress = 20;
    saveStore(store);

    logEvent(store, {
      projectId,
      conversationId,
      level: 'info',
      category: 'manager',
      actor: 'Manager',
      message: `${allocation.displayPlan} (${allocation.shape}, strategy=${allocation.splitStrategy})`,
    });

    // Prepare Schedulable DAG tasks
    const idByKey = new Map<string, string>();
    const tasks: Array<
      SchedulableTask & {
        title: string;
        description: string;
        cap: string;
        assignedExecutor: WorkerRole | 'manager';
        mergeFeatureSlice?: boolean;
        featureSliceName?: string;
        modelUsed: string | null;
        apiId: string | null;
        errorMessage: string | null;
        durationMs: number | null;
        retryCount: number;
      }
    > = allocation.tasks.map((t) => {
      const id = uid('tsk');
      idByKey.set(t.key, id);
      return {
        id,
        status: 'PENDING',
        priority: t.priority,
        dependencies: [],
        targetFile: t.targetFile,
        title: t.title,
        description: t.description,
        cap: t.requiredCapability,
        assignedExecutor: t.workerRole,
        mergeFeatureSlice: t.mergeFeatureSlice,
        featureSliceName: t.featureSliceName,
        modelUsed: null,
        apiId: null,
        errorMessage: null,
        durationMs: null,
        retryCount: 0,
      };
    });

    allocation.tasks.forEach((t, idx) => {
      tasks[idx].dependencies = (t.dependsOnKeys ?? [])
        .map((k) => idByKey.get(k))
        .filter((x): x is string => Boolean(x && x !== tasks[idx].id));
    });
    if (detectCycle(tasks)) {
      tasks.forEach((t) => {
        t.dependencies = [];
      });
    }

    const syncProjectTasksAndStats = () => {
      project.tasks = tasks.map((t): TaskRecord => ({
        id: t.id,
        projectId,
        parentTaskId: null,
        title: t.title,
        description: t.description,
        taskType: 'code',
        requiredCapability: t.cap,
        priority: t.priority,
        status: t.status,
        managerId: 'mgr_main',
        agentId: ROLE_TO_AGENT_ID[t.assignedExecutor],
        assignedRole: t.assignedExecutor,
        apiConnectionId: t.apiId,
        modelUsed: t.modelUsed,
        dependencies: t.dependencies,
        targetFile: t.targetFile,
        errorMessage: t.errorMessage,
        retryCount: t.retryCount,
        maxRetries: 2,
        verificationStatus: project.verificationStatus,
        durationMs: t.durationMs,
        createdAt: now,
        startedAt: now,
        completedAt: t.status === 'COMPLETED' || t.status === 'FAILED' ? new Date().toISOString() : null,
      }));
      project.totalFiles = project.files.length;
      project.totalLines = project.files.reduce((s, f) => s + f.lines, 0);
      project.progress = Math.max(20, Math.min(85, 20 + Math.round(computeProjectProgress(tasks) * 0.65)));
      project.updatedAt = new Date().toISOString();
      scheduleSaveStore(store);
      emit({ type: 'project:update', payload: { id: projectId } });
    };

    const liveFilesMap = new Map<string, LiveFileStatus>();
    const emitLiveWorkspace = (phase: string, writingFile: string | null = null) => {
      const doneTasks = tasks.filter((t) => t.status === 'COMPLETED').length;
      const failedTasks = tasks.filter((t) => t.status === 'FAILED').length;
      const activeNames = Array.from(
        new Set(
          tasks
            .filter((t) => t.status === 'RUNNING')
            .map((t) => ROLE_LABELS[t.assignedExecutor]),
        ),
      );
      emitState({
        projectId,
        phase,
        checklistSummary: checklistDisplay,
        allocationPlan: allocation.displayPlan,
        totalTasks: tasks.length,
        completedTasks: doneTasks,
        failedTasks,
        activeAgentsCount: activeNames.length,
        activeAgentNames: activeNames.length > 0 ? activeNames : ['Manager'],
        currentFileWriting: writingFile,
        liveFiles: Array.from(liveFilesMap.values()),
      });
    };

    emitLiveWorkspace('Executing tasks per allocation plan');

    // Design context shared across all workers + past learned failure guardrails
    const learnedLessonsBlock = formatLessonsPromptBlock(
      selectRelevantLessons(`${fullPrompt}\n${allocation.tasks.map((t) => t.targetFile ?? '').join(' ')}`, 5),
    );
    const sharedDesignContext = [
      `PROJECT NAME: ${pName}`,
      `CHECKLIST (MUST IMPLEMENT 100%, ZERO STUBS):\n${checklistItems.map((c, i) => `${i + 1}. ${c.text}`).join('\n')}`,
      `PLANNED FILES:\n${allocation.tasks.map((t) => `- ${t.targetFile}: ${t.title}`).join('\n')}`,
      parsedPlan.designTokens ? `SHARED DESIGN TOKENS: ${JSON.stringify(parsedPlan.designTokens)}` : '',
      learnedLessonsBlock,
      'Use matching HTML element IDs, CSS classes, relative file paths (./css/app.css, ./js/app.js), and complete real code with zero placeholder comments.',
    ]
      .filter(Boolean)
      .join('\n\n');

    // Execute DAG with dynamic Failover
    const locks = new FileLockRegistry();
    const running = new Set<Promise<void>>();
    const busyRoles = new Set<ApiRole>();
    const activeTaskCounts: Record<WorkerRole, number> = { worker_1: 0, worker_2: 0, worker_3: 0 };
    const maxConc = Math.min(3, Math.max(1, store.settings.maxConcurrency));

    syncProjectTasksAndStats();

    while (true) {
      if (signal?.aborted) throw new Error('Cancelled by user');
      const ready = getReadyTasks(tasks, locks.getLockedPaths());
      for (const t of ready) {
        if (running.size >= maxConc) break;
        if (busyRoles.has(t.assignedExecutor)) continue;
        busyRoles.add(t.assignedExecutor);

        const p = (async () => {
          const execRole = t.assignedExecutor;
          if (execRole !== 'manager') activeTaskCounts[execRole]++;
          const execId = ROLE_TO_AGENT_ID[execRole];
          if (t.targetFile && !locks.acquire(t.targetFile, execId)) return;

          t.status = 'RUNNING';
          const startMs = Date.now();
          if (t.targetFile) {
            liveFilesMap.set(t.targetFile, { path: t.targetFile, status: 'writing', sizeBytes: 0, lines: 0 });
          }
          emitLiveWorkspace(`Building ${t.targetFile ?? t.title}`, t.targetFile);
          updateRoleStatus(store, execRole, {
            status: 'working',
            currentTaskId: t.id,
            currentTaskTitle: t.title,
            progress: 45,
          });

          const buildPromptForTask = (roleToUse: ApiRole, prevPartial?: string) => {
            if (t.mergeFeatureSlice) {
              const sliceLabel = t.featureSliceName || t.title;
              return {
                role: roleToUse,
                targetFile: t.targetFile || `${t.id}.slice`,
                signal,
                conversationId,
                projectId,
                systemPrompt: `You are ${ROLE_LABELS[roleToUse]} building one complete vertical feature slice ("${sliceLabel}") in Kaal Z. Return ONLY the three delimited blocks (HTML section, CSS rules, and JS logic) with zero markdown fences and zero placeholder stubs:\n<!-- KAALZ_FEATURE_HTML_START: ${sliceLabel} -->\n<section id="...">...</section>\n<!-- KAALZ_FEATURE_HTML_END -->\n\n/* KAALZ_FEATURE_CSS_START: ${sliceLabel} */\n...\n/* KAALZ_FEATURE_CSS_END */\n\n// KAALZ_FEATURE_JS_START: ${sliceLabel}\n...\n// KAALZ_FEATURE_JS_END`,
                userPrompt: `${sharedDesignContext}\n\nUSER PROMPT:\n${fullPrompt}\n\nYOUR FEATURE SLICE (${sliceLabel}):\n${t.title}\n${t.description}${
                  prevPartial ? `\n\nPartial output from previous attempt to complete/fix:\n${prevPartial.slice(0, 4000)}` : ''
                }`,
              };
            }
            const existingFileContent =
              isUpdatingExisting && t.targetFile
                ? project.files.find((f) => f.path.toLowerCase() === t.targetFile!.toLowerCase())?.content
                : undefined;

            const depContextParts: string[] = [];
            for (const depId of t.dependencies) {
              const depTask = tasks.find((dt) => dt.id === depId);
              if (depTask?.targetFile) {
                const depFile = project.files.find(
                  (f) => f.path.toLowerCase() === depTask.targetFile!.toLowerCase(),
                );
                if (depFile) {
                  depContextParts.push(`--- Dependency File: ${depFile.path} ---\n${depFile.content.slice(0, 18000)}`);
                }
              }
            }

            const htmlEntry = project.files.find((f) => normalizeRepoPath(f.path).toLowerCase() === 'index.html');
            const htmlSummary = htmlEntry ? extractHtmlDomSummary(htmlEntry.content) : null;
            const htmlDomGuide = htmlSummary
              ? `\nEXACT index.html DOM IDs (use these exact IDs in JS/CSS): ${htmlSummary.ids.join(', ') || '(none)'}\nEXACT index.html CSS Classes (style every class in CSS): ${htmlSummary.classes.join(', ') || '(none)'}\n`
              : '';
            const targetLower = (t.targetFile ?? '').toLowerCase();
            const htmlCtx =
              t.targetFile &&
              targetLower !== 'index.html' &&
              htmlEntry &&
              !depContextParts.some((d) => d.includes('Dependency File: index.html'))
                ? `\n--- Existing index.html ---\n${htmlEntry.content.slice(0, 18000)}`
                : '';

            const targetGuidance =
              targetLower === 'index.html'
                ? ' Use clean semantic class names (e.g. "site-header", "hero-section") and explicit width="24" height="24" on inline <svg> icons; do NOT emit unbacked Tailwind utility classes like "bg-slate-50" or "w-6 h-6" unless defined in <style>.'
                : targetLower.endsWith('.css')
                  ? ' Style EVERY semantic class name and element ID used in the provided index.html with responsive CSS3 rules.'
                  : targetLower.endsWith('.js')
                    ? ' Bind ONLY to exact element IDs and selectors present in the provided index.html (never invent non-existent IDs).'
                    : '';

            const usePatchModeForExisting = Boolean(existingFileContent && !prevPartial);
            const patchRule = usePatchModeForExisting ? `\n${PATCH_FORMAT_INSTRUCTIONS}` : '';

            return {
              role: roleToUse,
              targetFile: t.targetFile || `${t.id}.txt`,
              signal,
              conversationId,
              projectId,
              originalContentForPatch: usePatchModeForExisting ? existingFileContent : undefined,
              systemPrompt: `You are ${ROLE_LABELS[roleToUse]} in Kaal Z. Output ONLY runnable browser-ready changes for "${t.targetFile ?? t.title}" with zero markdown fences, zero conversational text, no external blocking CDNs, and zero TODO/placeholder stubs.${targetGuidance}${patchRule}`,
              userPrompt: `${sharedDesignContext}\n\nUSER PROMPT:\n${fullPrompt}\n\nYOUR TASK (${t.targetFile}):\n${t.title}\n${t.description}${htmlDomGuide}${
                existingFileContent ? `\n\nEXISTING FILE CONTENT (${t.targetFile}):\n${existingFileContent.slice(0, 18000)}` : ''
              }${htmlCtx}${
                depContextParts.length > 0 ? `\n\nUpstream Files:\n${depContextParts.join('\n\n')}` : ''
              }${
                prevPartial ? `\n\nPartial output from previous attempt to complete/fix:\n${prevPartial.slice(0, 4000)}` : ''
              }`,
            };
          };

          try {
            const gen = await generateFileWithAutoContinue(store, buildPromptForTask(execRole));
            if (t.targetFile) {
              const rec = upsertProjectFileRecord(project, t.targetFile, gen.content, {
                ownerAgentId: execId,
                actor: ROLE_LABELS[execRole],
                note: 'Initial worker generation',
                status: 'done',
              });
              liveFilesMap.set(t.targetFile, {
                path: t.targetFile,
                status: 'done',
                sizeBytes: rec.sizeBytes ?? calcByteSize(rec.content),
                lines: rec.lines,
              });
            }
            t.status = 'COMPLETED';
            t.modelUsed = gen.modelUsed;
            t.apiId = gen.connectionId;
            t.durationMs = Date.now() - startMs;
            updateRoleStatus(store, execRole, {
              status: 'idle',
              currentApiId: gen.connectionId,
              currentApiName: gen.connectionName,
              currentModel: gen.modelUsed,
              progress: 100,
              incrementCompleted: true,
            });
            logEvent(store, {
              projectId,
              conversationId,
              level: 'success',
              category: execRole === 'manager' ? 'manager' : 'worker',
              actor: ROLE_LABELS[execRole],
              message: `Completed ${t.targetFile ?? t.title} (${gen.content.split('\n').length} lines).`,
            });
          } catch (err) {
            if (signal?.aborted) throw err;
            const errMsg = err instanceof Error ? err.message : String(err);
            t.retryCount += 1;
            updateRoleStatus(store, execRole, {
              status: 'error',
              lastError: errMsg,
              incrementError: true,
            });

            // Failover to another healthy worker -> else Manager -> else mark FAILED/BLOCKED
            if (execRole !== 'manager') {
              healthyWorkers = healthyWorkers.filter((w) => w !== execRole);
              const backup = pickFailoverWorker(execRole, healthyWorkers, activeTaskCounts);
              logEvent(store, {
                projectId,
                conversationId,
                level: 'warn',
                category: 'retry',
                actor: 'Manager',
                message: `${ROLE_LABELS[execRole]} failed (${errMsg}) -> task reassigned to ${ROLE_LABELS[backup]}`,
              });
              t.assignedExecutor = backup;
              try {
                updateRoleStatus(store, backup, {
                  status: 'working',
                  currentTaskId: t.id,
                  currentTaskTitle: `[Failover] ${t.title}`,
                  progress: 50,
                });
                const genRetry = await generateFileWithAutoContinue(store, buildPromptForTask(backup));
                if (t.targetFile) {
                  const rec = upsertProjectFileRecord(project, t.targetFile, genRetry.content, {
                    ownerAgentId: ROLE_TO_AGENT_ID[backup],
                    actor: ROLE_LABELS[backup],
                    note: `Failover completion from ${ROLE_LABELS[execRole]}`,
                    status: 'done',
                  });
                  liveFilesMap.set(t.targetFile, {
                    path: t.targetFile,
                    status: 'done',
                    sizeBytes: rec.sizeBytes ?? calcByteSize(rec.content),
                    lines: rec.lines,
                  });
                }
                t.status = 'COMPLETED';
                t.errorMessage = null;
                t.modelUsed = genRetry.modelUsed;
                t.apiId = genRetry.connectionId;
                t.durationMs = Date.now() - startMs;
                updateRoleStatus(store, backup, {
                  status: 'idle',
                  currentApiId: genRetry.connectionId,
                  currentApiName: genRetry.connectionName,
                  currentModel: genRetry.modelUsed,
                  progress: 100,
                  incrementCompleted: true,
                });
                return;
              } catch (failoverErr) {
                const fMsg = failoverErr instanceof Error ? failoverErr.message : String(failoverErr);
                updateRoleStatus(store, backup, { status: 'error', lastError: fMsg, incrementError: true });
                // Try Manager as final fallback if backup was another worker
                if (backup !== 'manager') {
                  logEvent(store, {
                    projectId,
                    conversationId,
                    level: 'warn',
                    category: 'retry',
                    actor: 'Manager',
                    message: `${ROLE_LABELS[backup]} failed (${fMsg}) -> task reassigned to Manager`,
                  });
                  t.assignedExecutor = 'manager';
                  try {
                    const mgrGen = await generateFileWithAutoContinue(store, buildPromptForTask('manager'));
                    if (t.targetFile) {
                      const rec = upsertProjectFileRecord(project, t.targetFile, mgrGen.content, {
                        ownerAgentId: ROLE_TO_AGENT_ID.manager,
                        actor: 'Manager',
                        note: 'Manager fallback completion',
                        status: 'done',
                      });
                      liveFilesMap.set(t.targetFile, {
                        path: t.targetFile,
                        status: 'done',
                        sizeBytes: rec.sizeBytes ?? calcByteSize(rec.content),
                        lines: rec.lines,
                      });
                    }
                    t.status = 'COMPLETED';
                    t.errorMessage = null;
                    t.modelUsed = mgrGen.modelUsed;
                    t.apiId = mgrGen.connectionId;
                    t.durationMs = Date.now() - startMs;
                    updateRoleStatus(store, 'manager', { status: 'idle', progress: 100, incrementCompleted: true });
                    return;
                  } catch (mgrErr) {
                    t.status = 'FAILED';
                    t.errorMessage = mgrErr instanceof Error ? mgrErr.message : String(mgrErr);
                  }
                } else {
                  t.status = 'FAILED';
                  t.errorMessage = fMsg;
                }
              }
            } else {
              t.status = 'FAILED';
              t.errorMessage = errMsg;
            }

            if (t.targetFile) {
              liveFilesMap.set(t.targetFile, { path: t.targetFile, status: 'error', sizeBytes: 0, lines: 0 });
            }
          } finally {
            if (t.targetFile) locks.release(t.targetFile, execId);
            if (execRole !== 'manager') activeTaskCounts[execRole] = Math.max(0, activeTaskCounts[execRole] - 1);
            syncProjectTasksAndStats();
          }
        })().finally(() => {
          busyRoles.delete(t.assignedExecutor);
          running.delete(p);
        });
        running.add(p);
      }
      if (running.size === 0) break;
      await Promise.race(running);
    }

    if (signal?.aborted) throw new Error('Cancelled by user');

    // Merge single-file fragments cleanly if used
    const shellFrag = project.files.find((f) => f.path === '__part_html_shell.fragment');
    const scriptFrag = project.files.find((f) => f.path === '__part_script.fragment');
    if (shellFrag || scriptFrag) {
      const mergedHtml = mergeSingleFileSections(shellFrag?.content ?? '', scriptFrag?.content ?? '', pName);
      project.files = project.files.filter((f) => !f.path.startsWith('__part_'));
      upsertProjectFileRecord(project, 'index.html', mergedHtml, {
        ownerAgentId: ROLE_TO_AGENT_ID.manager,
        actor: 'Manager',
        note: 'Merged single-file sections into index.html',
        status: 'done',
      });
    }

    // Merge vertical feature slices if splitStrategy === 'feature' (Change 1)
    const featureSliceFiles = project.files.filter((f) => f.path.startsWith('__feature_slice_'));
    if (featureSliceFiles.length > 0) {
      const sliceInputs = featureSliceFiles.map((f) => {
        const matchedTask = tasks.find((t) => t.targetFile === f.path);
        return {
          name: matchedTask?.featureSliceName || matchedTask?.title || f.path,
          priority: matchedTask?.priority ?? 50,
          rawContent: f.content,
        };
      });
      const mergedFeatureBundle = mergeFeatureSectionsStandalone(sliceInputs, {
        title: pName,
        description: pDesc,
        designTokens: parsedPlan.designTokens,
      });
      project.files = project.files.filter((f) => !f.path.startsWith('__feature_slice_'));
      upsertProjectFileRecord(project, 'index.html', mergedFeatureBundle.html, {
        ownerAgentId: ROLE_TO_AGENT_ID.manager,
        actor: 'Manager',
        note: 'Merged vertical feature HTML sections',
        status: 'done',
      });
      upsertProjectFileRecord(project, 'css/app.css', mergedFeatureBundle.css, {
        ownerAgentId: ROLE_TO_AGENT_ID.manager,
        actor: 'Manager',
        note: 'Merged vertical feature CSS sections',
        status: 'done',
      });
      upsertProjectFileRecord(project, 'js/app.js', mergedFeatureBundle.js, {
        ownerAgentId: ROLE_TO_AGENT_ID.manager,
        actor: 'Manager',
        note: 'Merged vertical feature JS namespaces',
        status: 'done',
      });
    }

    const computeWorkspaceCrossCheckIssues = (): VerifierIssue[] => {
      return checkCrossFileConsistency(project.files);
    };

    // Ensure README.md and manifest.json always exist (§2.4)
    if (!project.files.some((f) => f.path.toLowerCase() === 'readme.md')) {
      const readmeBody = `# ${pName}\n\n${pDesc}\n\n## Requirements Implemented\n${checklistItems.map((c) => `- ${c.text}`).join('\n')}\n\n## Files\n${project.files.map((f) => `- \`${f.path}\``).join('\n')}\n`;
      upsertProjectFileRecord(project, 'README.md', readmeBody, {
        ownerAgentId: ROLE_TO_AGENT_ID.manager,
        actor: 'Manager',
        note: 'Generated documentation',
      });
    }
    upsertProjectFileRecord(project, 'manifest.json', buildManifestJson(project), {
      ownerAgentId: ROLE_TO_AGENT_ID.manager,
      actor: 'Manager',
      note: 'Generated project manifest',
    });
    syncProjectTasksAndStats();

    // If any required tasks completely failed including Manager fallback -> honest BLOCKED check
    const unrecoveredTasks = tasks.filter((t) => t.status === 'FAILED');
    if (unrecoveredTasks.length > 0 && project.files.length === 0) {
      const reason = unrecoveredTasks.map((t) => `${t.targetFile ?? t.title}: ${t.errorMessage}`).join('; ');
      project.status = 'BLOCKED';
      project.blockedReason = reason;
      project.verificationStatus = 'failed';
      project.ceoVerdict = `BLOCKED: All workers and Manager fallback failed (${reason}).`;
      recordExecutionFailureLesson(reason, tasks.map((t) => t.targetFile ?? t.title));
      saveStore(store);
      emit({ type: 'project:update', payload: { id: projectId } });
      throw new Error(project.ceoVerdict);
    }

    // 4. Manager Review of EVERY file + Real Browser Runtime Probe + Patch-First Repair Loop
    project.status = 'TESTING';
    project.progress = 85;
    syncProjectTasksAndStats();
    emitLiveWorkspace('Manager reviewing files & running real browser runtime tests');

    const plannedRuntimeTests = synthesizeRuntimeTests(project.files, checklistItems, ceoPlan.runtimeTests ?? []);
    project.runtimeTests = plannedRuntimeTests;

    const runCombinedQaPass = async (): Promise<{
      report: ReturnType<typeof verifyWorkspaceFiles>;
      runtimeProbe: RuntimeProbeReport;
    }> => {
      const runtimeProbe = await runBrowserRuntimeVerification(project.files, plannedRuntimeTests);
      const workspaceJsFiles = project.files
        .filter((f) => !f.isBinary && f.path.toLowerCase().endsWith('.js'))
        .map((f) => f.path);
      const runtimeIssues = convertRuntimeReportToIssues(runtimeProbe, 'index.html', workspaceJsFiles);
      const crossIssues = computeWorkspaceCrossCheckIssues();
      const combinedExtra = [...crossIssues, ...runtimeIssues];
      const reportRes = verifyWorkspaceFiles(project.files, checklistItems, combinedExtra);
      return { report: reportRes, runtimeProbe };
    };

    let { report, runtimeProbe } = await runCombinedQaPass();
    project.runtimeReport = runtimeProbe;
    if (report.issues.length > 0 || !runtimeProbe.passed) {
      recordVerificationLessons(report.issues, runtimeProbe);
    }
    if (runtimeProbe.executed || runtimeProbe.timedOut) {
      logEvent(store, {
        projectId,
        conversationId,
        level: runtimeProbe.passed ? 'success' : 'warn',
        category: 'test',
        actor: 'Runtime Probe',
        message: `${runtimeProbe.summary} (${runtimeProbe.durationMs}ms)`,
      });
    }

    const managerReport: ManagerFileReview[] = [];

    updateRoleStatus(store, 'manager', {
      status: 'verifying',
      currentTaskTitle: `Reviewing all ${project.files.length} files`,
      progress: 85,
    });

    for (const file of project.files) {
      if (file.isBinary || file.path === 'manifest.json') continue;
      const staticIssues = report.issues
        .filter((i) => i.file.toLowerCase() === file.path.toLowerCase())
        .map((i) => `L${i.line} (${i.category}): ${i.message}`);

      if (staticIssues.length > 0) {
        logEvent(store, {
          projectId,
          conversationId,
          level: 'warn',
          category: 'retry',
          actor: 'Manager',
          message: `Found ${staticIssues.length} issue(s) in ${file.path}. Requesting targeted fix.`,
        });
        let fixed = false;
        const fixRole: ApiRole = getHealthyWorkerRoles(store)[0] ?? 'manager';
        const htmlEntryForFix = project.files.find((f) => normalizeRepoPath(f.path).toLowerCase() === 'index.html');
        const htmlDomSummaryForFix = htmlEntryForFix ? extractHtmlDomSummary(htmlEntryForFix.content) : null;
        const fixDomHint =
          htmlDomSummaryForFix && normalizeRepoPath(file.path).toLowerCase() !== 'index.html'
            ? `\nExact index.html DOM IDs: ${htmlDomSummaryForFix.ids.join(', ')}\nExact index.html CSS classes: ${htmlDomSummaryForFix.classes.join(', ')}\n`
            : '';
        for (let r = 0; r < 2; r++) {
          if (signal?.aborted) throw new Error('Cancelled by user');
          try {
            const latestFile = project.files.find((x) => x.path.toLowerCase() === file.path.toLowerCase()) ?? file;
            const fixedRes = await generateFileWithAutoContinue(store, {
              role: fixRole,
              targetFile: latestFile.path,
              signal,
              conversationId,
              projectId,
              originalContentForPatch: latestFile.content,
              systemPrompt: `You are ${ROLE_LABELS[fixRole]} fixing static & runtime issues found by Manager QA in "${latestFile.path}". ${PATCH_FORMAT_INSTRUCTIONS}`,
              userPrompt: `Checklist:\n${rawChecklist.join('\n')}\n\nIssues to fix in ${latestFile.path}:\n${staticIssues.join('\n')}${fixDomHint}${learnedLessonsBlock ? `\n${learnedLessonsBlock}` : ''}\n\nWorkspace files available: ${project.files.map((x) => x.path).join(', ')}\n\nCurrent file:\n${latestFile.content}`,
            });
            upsertProjectFileRecord(project, latestFile.path, fixedRes.content, {
              ownerAgentId: ROLE_TO_AGENT_ID[fixRole],
              actor: ROLE_LABELS[fixRole],
              note: `Manager targeted fix attempt ${r + 1}`,
            });
            ({ report, runtimeProbe } = await runCombinedQaPass());
            project.runtimeReport = runtimeProbe;
            const remaining = report.issues.filter(
              (i) => i.file.toLowerCase() === latestFile.path.toLowerCase() && i.severity === 'error',
            );
            if (remaining.length === 0) {
              fixed = true;
              break;
            }
          } catch {
            // keep best attempt
          }
        }
        managerReport.push({
          path: file.path,
          passed: fixed,
          issues: fixed ? [] : staticIssues,
          fixedByRetry: fixed,
        });
      } else {
        managerReport.push({ path: file.path, passed: true, issues: [] });
      }
    }

    // Manager consistency LLM check using structured Symbol Map across full workspace
    let managerConsistencySummary = report.summary;
    try {
      const symbolMapOverview = buildWorkspaceSymbolMap(project.files, 12000);
      const mgrCheckRes = await executeStandaloneForRole(store, {
        role: 'manager',
        signal,
        systemPrompt:
          'You are the Manager verifying cross-file consistency (IDs, CSS classes, links, script calls, runtime readiness, checklist alignment). Summarize in 2 factual sentences.',
        userPrompt: `Project: ${pName}\nRuntime Probe: ${runtimeProbe.summary}\nWorkspace Symbol Map:\n${symbolMapOverview}`,
      });
      managerConsistencySummary = mgrCheckRes.text;
    } catch {
      // keep static summary if manager optional consistency call fails
    }
    updateRoleStatus(store, 'manager', { status: 'idle', progress: 100, incrementCompleted: true });

    // Refresh manifest.json after any file edits
    upsertProjectFileRecord(project, 'manifest.json', buildManifestJson(project), {
      ownerAgentId: ROLE_TO_AGENT_ID.manager,
      actor: 'Manager',
      note: 'Updated manifest after fixes',
    });

    // 5. Real QA + Browser Runtime Probe + CEO Final Gate Loop (up to 3 reject/fix loops)
    project.status = 'VERIFYING';
    project.managerReport = managerReport;
    project.consistencySummary = managerConsistencySummary;
    syncProjectTasksAndStats();

    let ceoReview: CeoReviewJson = {
      verdict: 'reject',
      issues: [],
      summary: 'Pending verification',
    };

    for (let gateRound = 0; gateRound < 3; gateRound++) {
      if (signal?.aborted) throw new Error('Cancelled by user');
      emitLiveWorkspace(`CEO Final Gate & Browser Runtime Probe (round ${gateRound + 1})`);
      ({ report, runtimeProbe } = await runCombinedQaPass());
      project.runtimeReport = runtimeProbe;

      updateRoleStatus(store, 'ceo', {
        status: 'verifying',
        currentTaskTitle: `CEO Final Gate round ${gateRound + 1}`,
        progress: 92,
      });

      const blockingStatic = report.issues.filter((i) => i.severity === 'error');
      const runtimeBlock =
        runtimeProbe.executed || runtimeProbe.timedOut
          ? `LIVE BROWSER RUNTIME PROBE (${runtimeProbe.passedChecks}/${runtimeProbe.totalChecks}): ${runtimeProbe.summary}${
              runtimeProbe.runtimeErrors.length > 0
                ? `\nRuntime Errors:\n${runtimeProbe.runtimeErrors.map((e) => `- ${e.source ? `${e.source}:` : ''}${e.line ? `L${e.line}: ` : ''}${e.message}`).join('\n')}`
                : ''
            }${
              runtimeProbe.assertionResults.some((a) => !a.passed)
                ? `\nFailed Assertions:\n${runtimeProbe.assertionResults.filter((a) => !a.passed).map((a) => `- ${a.label}: ${a.detail}`).join('\n')}`
                : ''
            }`
          : `LIVE BROWSER RUNTIME PROBE: ${runtimeProbe.summary}`;

      const workspaceMap = buildWorkspaceSymbolMap(project.files, 14000);
      const gatePrompt = `REQUIREMENTS CHECKLIST:\n${report.checklistResults
        .map((c) => `- [${c.passed ? 'PASS' : c.checked ? 'FAIL' : 'NOT CHECKED'}] ${c.text} (${c.evidence ?? ''})`)
        .join('\n')}

STATIC + RUNTIME VERIFIER (${report.passedChecks}/${report.totalChecks}):
${blockingStatic.length === 0 ? '0 blocking syntax/link/stub/runtime errors.' : blockingStatic.map((i) => `${i.file}:${i.line} - ${i.message}`).join('\n')}

${runtimeBlock}

MANAGER REVIEW:
${managerConsistencySummary}

WORKSPACE SYMBOL MAP & KEY EXCERPTS:
${workspaceMap}`;

      try {
        const ceoRes = await executeStandaloneForRole(store, {
          role: 'ceo',
          jsonMode: true,
          signal,
          systemPrompt: `You are the CEO Final Gate of Kaal Z. Approve ONLY if there are 0 blocking static or live runtime errors, no probe timeouts, all checklist items are implemented (no stubs), and browser runtime probe passed. Return strictly JSON:
{"verdict":"approve"|"reject","issues":[{"file":"index.html","severity":"blocking"|"minor","problem":"...","requiredFix":"..."}],"summary":"..."}`,
          userPrompt: gatePrompt,
        });
        const parsed = safeJson<Partial<CeoReviewJson>>(ceoRes.text, {});
        const runtimeAcceptable = (!runtimeProbe.executed && !runtimeProbe.timedOut) || runtimeProbe.passed;
        const normalizedVerdict: 'approve' | 'reject' =
          typeof parsed.verdict === 'string' && parsed.verdict.toLowerCase() === 'approve'
            ? 'approve'
            : typeof parsed.verdict === 'string' && parsed.verdict.toLowerCase() === 'reject'
              ? 'reject'
              : blockingStatic.length === 0 && runtimeAcceptable
                ? 'approve'
                : 'reject';
        ceoReview = {
          verdict: normalizedVerdict,
          issues: Array.isArray(parsed.issues)
            ? parsed.issues.filter((x) => x && typeof x.file === 'string')
            : blockingStatic.map((b) => ({
                file: b.file,
                severity: 'blocking',
                problem: b.message,
                requiredFix: 'Fix syntax, broken reference, or runtime error.',
              })),
          summary:
            typeof parsed.summary === 'string' && parsed.summary.trim()
              ? parsed.summary
              : ceoRes.text.slice(0, 300) || report.summary,
        };
      } catch (ceoErr) {
        const runtimeAcceptable = (!runtimeProbe.executed && !runtimeProbe.timedOut) || runtimeProbe.passed;
        ceoReview = {
          verdict:
            blockingStatic.length === 0 &&
            runtimeAcceptable &&
            unrecoveredTasks.length === 0
              ? 'approve'
              : 'reject',
          issues: blockingStatic.map((b) => ({
            file: b.file,
            severity: 'blocking',
            problem: b.message,
            requiredFix: 'Fix issue.',
          })),
          summary: ceoErr instanceof Error ? ceoErr.message : report.summary,
        };
      }

      // Enforce honesty: CEO CANNOT approve if real static verifier failed, runtime failed, or probe timed out
      const blockingFromCeo = (ceoReview.issues ?? []).filter((x) => x.severity === 'blocking');
      const hasRuntimeFailure = Boolean(runtimeProbe.timedOut || (runtimeProbe.executed && !runtimeProbe.passed));
      if ((blockingStatic.length > 0 || hasRuntimeFailure) && ceoReview.verdict === 'approve') {
        ceoReview.verdict = 'reject';
        for (const b of blockingStatic) {
          blockingFromCeo.push({
            file: b.file,
            severity: 'blocking',
            problem: b.message,
            requiredFix: `Fix ${b.category} error at line ${b.line}`,
          });
        }
        ceoReview.issues = blockingFromCeo;
      }

      updateRoleStatus(store, 'ceo', {
        status: 'idle',
        progress: 100,
        incrementCompleted: true,
      });

      logEvent(store, {
        projectId,
        conversationId,
        level: ceoReview.verdict === 'approve' ? 'success' : 'warn',
        category: 'verification',
        actor: 'CEO',
        message: `CEO Gate round ${gateRound + 1}: ${ceoReview.verdict.toUpperCase()} — ${ceoReview.summary}`,
      });

      if (ceoReview.verdict === 'approve' || gateRound === 2) {
        break;
      }

      // Fix blocking issues reported by CEO / runtime probe before next gate round using patch mode
      const targetsToFix = Array.from(new Set(blockingFromCeo.map((i) => i.file).filter(Boolean))).slice(0, 3);
      const fixExecutor: ApiRole = getHealthyWorkerRoles(store)[0] ?? 'manager';
      const gateHtmlEntry = project.files.find((f) => normalizeRepoPath(f.path).toLowerCase() === 'index.html');
      const gateDomSummary = gateHtmlEntry ? extractHtmlDomSummary(gateHtmlEntry.content) : null;
      const gateDomHint = gateDomSummary
        ? `\nExact index.html DOM IDs: ${gateDomSummary.ids.join(', ')}\nExact index.html CSS classes: ${gateDomSummary.classes.join(', ')}\n`
        : '';
      for (const targetFile of targetsToFix) {
        const currentFile = project.files.find((f) => f.path.toLowerCase() === targetFile.toLowerCase());
        const issuesForFile = blockingFromCeo.filter((i) => i.file.toLowerCase() === targetFile.toLowerCase());
        if (!currentFile) continue;
        try {
          const fixGen = await generateFileWithAutoContinue(store, {
            role: fixExecutor,
            targetFile: currentFile.path,
            signal,
            conversationId,
            projectId,
            originalContentForPatch: currentFile.content,
            systemPrompt: `You are ${ROLE_LABELS[fixExecutor]} fixing blocking issues identified by the CEO & runtime verifier in "${currentFile.path}". ${PATCH_FORMAT_INSTRUCTIONS}`,
            userPrompt: `Checklist:\n${rawChecklist.join('\n')}\n\nBlocking Issues:\n${issuesForFile.map((x) => `- ${x.problem} -> Required Fix: ${x.requiredFix}`).join('\n')}${normalizeRepoPath(currentFile.path).toLowerCase() !== 'index.html' ? gateDomHint : ''}${learnedLessonsBlock ? `\n${learnedLessonsBlock}` : ''}\n\nCurrent File:\n${currentFile.content}`,
          });
          upsertProjectFileRecord(project, currentFile.path, fixGen.content, {
            ownerAgentId: ROLE_TO_AGENT_ID[fixExecutor],
            actor: ROLE_LABELS[fixExecutor],
            note: `CEO gate round ${gateRound + 1} fix`,
          });
        } catch {
          // continue other files
        }
      }
      syncProjectTasksAndStats();
    }

    // Final honest verification + partial-success classification + lesson recording
    const finalQa = await runCombinedQaPass();
    const finalReport = finalQa.report;
    const finalRuntimeProbe = finalQa.runtimeProbe;
    project.runtimeReport = finalRuntimeProbe;

    // Record failure lessons into persistent memory so future runs avoid repeating mistakes
    recordVerificationLessons(finalReport.issues, finalRuntimeProbe);

    const failedTaskCount = tasks.filter((t) => t.status === 'FAILED').length;
    const hasIndexHtml = project.files.some((f) => normalizeRepoPath(f.path).toLowerCase() === 'index.html');
    const statusDecision = classifyFinalProjectStatus({
      report: finalReport,
      failedTaskCount,
      unrecoveredTaskCount: unrecoveredTasks.length,
      totalTaskCount: tasks.length,
      ceoVerdict: ceoReview.verdict,
      hasIndexHtml,
    });
    const isVerified = statusDecision.status === 'COMPLETED_VERIFIED';
    const isUsableWithWarnings = statusDecision.status === 'COMPLETED_WITH_WARNINGS';

    project.checklist = finalReport.checklistResults;
    project.ceoReviewJson = ceoReview;
    project.verificationStatus = statusDecision.verificationStatus;
    project.status = statusDecision.status;
    project.remainingWarnings = statusDecision.remainingWarnings;
    project.progress = isVerified ? 100 : isUsableWithWarnings ? 95 : computeProjectProgress(tasks);
    project.ceoVerdict = ceoReview.summary || finalReport.summary;
    const testSuites: TestResultRecord[] = [
      {
        id: uid('tst'),
        projectId,
        suiteName: 'Real Static, DOM & Security Verification',
        targetFile: null,
        passed: finalReport.passed,
        totalChecks: finalReport.totalChecks,
        passedChecks: finalReport.passedChecks,
        failedChecks: finalReport.failedChecks,
        outputLog:
          finalReport.issues.map((i) => `[${i.severity.toUpperCase()}] ${i.file}:${i.line} — ${i.message}`).join('\n') ||
          finalReport.summary,
        createdAt: new Date().toISOString(),
      },
    ];
    if (finalRuntimeProbe.executed || finalRuntimeProbe.timedOut) {
      const runtimeLines = [
        ...finalRuntimeProbe.runtimeErrors.map((e) => `[ERROR] ${e.source ? `${e.source}:` : ''}${e.line ? `L${e.line}: ` : ''}${e.message}`),
        ...finalRuntimeProbe.assertionResults.map((a) => `[${a.passed ? 'PASS' : 'FAIL'}] ${a.label} — ${a.detail}`),
      ];
      testSuites.push({
        id: uid('tst_rt'),
        projectId,
        suiteName: 'Live Browser Runtime & Behavioral Tests',
        targetFile: 'index.html',
        passed: finalRuntimeProbe.passed,
        totalChecks: finalRuntimeProbe.totalChecks,
        passedChecks: finalRuntimeProbe.passedChecks,
        failedChecks: finalRuntimeProbe.failedChecks,
        outputLog: runtimeLines.join('\n') || finalRuntimeProbe.summary,
        createdAt: new Date().toISOString(),
      });
    }
    project.testResults = testSuites;
    project.verificationResults = [
      {
        id: uid('ver'),
        projectId,
        stage: 'Manager Review, Runtime Probe & CEO Final Gate',
        reviewer: 'Manager, Runtime Probe & CEO',
        passed: isVerified,
        score: Math.round((finalReport.passedChecks / Math.max(1, finalReport.totalChecks)) * 100),
        findings: finalReport.issues.map((i) => `${i.file}:${i.line} — ${i.message}`),
        summary: `${managerConsistencySummary} ${finalRuntimeProbe.summary} CEO Verdict: ${ceoReview.verdict.toUpperCase()}.`,
        createdAt: new Date().toISOString(),
      } satisfies VerificationResultRecord,
    ];
    syncProjectTasksAndStats();

    logEvent(store, {
      projectId,
      conversationId,
      level: isVerified ? 'success' : 'warn',
      category: 'test',
      actor: 'QA Verifier',
      message: `${finalReport.summary} (${finalReport.passedChecks}/${finalReport.totalChecks} checks, runtime=${finalRuntimeProbe.passed ? 'PASS' : 'FAIL'}, status=${project.status}).`,
    });

    const totalSizeBytes = project.files.reduce((s, f) => s + (f.sizeBytes ?? calcByteSize(f.content)), 0);
    const slug = sanitizeProjectSlug(pName);
    const deliveryName = allocation.isSingleFileMode ? 'index.html' : `${slug}.zip`;
    const deliveryKind: ChatAttachment['kind'] = allocation.isSingleFileMode ? 'single-html' : 'zip-project';
    const doneAt = new Date().toISOString();

    const attachments: ChatAttachment[] = [
      {
        name: deliveryName,
        kind: deliveryKind,
        projectId,
        filePath: allocation.isSingleFileMode ? 'index.html' : undefined,
        fileCount: project.files.length,
        sizeBytes: totalSizeBytes,
        createdAt: doneAt,
      },
    ];

    const visibleFileList = project.files
      .filter((f) => !f.path.startsWith('__part_') && !f.path.startsWith('__feature_slice_'))
      .slice(0, 8)
      .map((f) => `- \`${f.path}\` (${f.lines} lines)`)
      .join('\n');

    const summaryText = isVerified
      ? `${isUpdatingExisting ? "I've updated" : "I've built"} **${pName}** (${project.files.length} files, ${project.totalLines.toLocaleString()} lines).

${pDesc}

${visibleFileList ? `**Included files:**\n${visibleFileList}` : ''}`.trim()
      : isUsableWithWarnings
        ? `${isUpdatingExisting ? "I've updated" : "I've built"} **${pName}** (${project.files.length} files, ${project.totalLines.toLocaleString()} lines) — **Completed with minor issues** (Preview and ZIP export are ready):

${statusDecision.remainingWarnings.slice(0, 4).map((w) => `- ${w}`).join('\n')}

${visibleFileList ? `**Included files:**\n${visibleFileList}` : ''}`.trim()
        : `I built **${pName}** (${project.files.length} files), though ${failedTaskCount > 0 ? `${failedTaskCount} task(s)` : 'verification'} flagged issues to review:

${ceoReview.summary}

${visibleFileList ? `**Files created:**\n${visibleFileList}` : ''}`.trim();

    const summary: OrchestrationSummary = {
      mode: 'project',
      projectId,
      activeAgentsCount: 5,
      managersInvolved: STANDALONE_MANAGERS.map((m) => m.name),
      tasksTotal: tasks.length,
      tasksCompleted: tasks.filter((t) => t.status === 'COMPLETED').length,
      tasksFailed: failedTaskCount,
      verificationPassed: isVerified || isUsableWithWarnings,
      ceoApproved: ceoReview.verdict === 'approve',
      phase: isVerified ? 'Verified' : isUsableWithWarnings ? 'Completed (minor issues)' : project.status,
      blocked: project.status === 'BLOCKED',
    };

    const aId = uid('msg');
    store.messages.push({
      id: aId,
      conversationId,
      role: 'assistant',
      content: summaryText,
      projectId,
      orchestrationSummary: summary,
      createdAt: doneAt,
      attachments,
    });
    const conv = store.conversations.find((c) => c.id === conversationId);
    if (conv) {
      conv.projectId = projectId;
      conv.messageCount = store.messages.filter((m) => m.conversationId === conversationId).length;
      conv.lastMessagePreview = summaryText.slice(0, 160);
      conv.updatedAt = doneAt;
    }
    saveStore(store);

    emit({ type: 'conversation:update', payload: { id: conversationId } });
    emit({ type: 'project:update', payload: { id: projectId } });
    emitState({
      projectId,
      isRunning: false,
      phase: isVerified ? 'Completed' : isUsableWithWarnings ? 'Completed (minor issues)' : 'Finished with Issues',
      activeAgentsCount: 0,
      totalTasks: tasks.length,
      completedTasks: tasks.length - failedTaskCount,
      failedTasks: failedTaskCount,
      managersActive: [],
      activeAgentNames: [],
      liveFiles: Array.from(liveFilesMap.values()),
    });

    return {
      conversationId,
      userMessageId: userMsgId,
      assistantMessageId: aId,
      content: summaryText,
      projectId,
      orchestrationSummary: summary,
      attachments,
    };
  } catch (err) {
    resetAllAgentsIdle(store);
    const errMsg = err instanceof Error ? err.message : String(err);
    const isCancelled = signal?.aborted || /cancelled by user/i.test(errMsg);
    const activeProjectId = store.conversations.find((c) => c.id === conversationId)?.projectId ?? null;
    const activeProject = activeProjectId ? store.projects.find((p) => p.id === activeProjectId) : undefined;
    if (activeProject && activeProject.files.length > 0) {
      const partialVerify = verifyWorkspaceFiles(activeProject.files, activeProject.checklist ?? []);
      recordVerificationLessons(partialVerify.issues, activeProject.runtimeReport);
    }
    recordExecutionFailureLesson(errMsg, [messageText]);
    logEvent(store, {
      conversationId,
      level: isCancelled ? 'warn' : 'error',
      category: 'system',
      actor: isCancelled ? 'User' : 'Orchestrator',
      message: isCancelled ? 'Execution stopped by user.' : errMsg,
    });
    recordErrorAssistantMessage(
      store,
      conversationId,
      isCancelled ? 'Stopped by user.' : errMsg,
      activeProjectId,
    );
    saveStore(store);
    emit({
      type: 'orchestration:state',
      payload: {
        conversationId,
        projectId: activeProjectId,
        isRunning: false,
        phase: isCancelled ? 'Stopped' : 'Failed',
        activeAgentsCount: 0,
        totalTasks: 0,
        completedTasks: 0,
        failedTasks: isCancelled ? 0 : 1,
        managersActive: [],
        activeAgentNames: [],
        elapsedMs: Date.now() - runStartMs,
      },
    });
    throw err;
  }
}

async function handleStandaloneProjectRetry(store: StandaloneStore, projectId: string) {
  const project = store.projects.find((p) => p.id === projectId);
  if (!project) throw new Error('Project not found.');

  const failedTasks = project.tasks.filter((t) => t.status === 'FAILED' || t.status === 'PENDING');
  for (const t of failedTasks) {
    const requested: WorkerRole =
      t.assignedRole && WORKER_ROLES.includes(t.assignedRole as WorkerRole)
        ? (t.assignedRole as WorkerRole)
        : 'worker_1';
    const healthy = getHealthyWorkerRoles(store);
    const execRole: ApiRole = healthy.includes(requested)
      ? requested
      : healthy[0] ?? 'manager';
    const startMs = Date.now();
    try {
      const res = await generateFileWithAutoContinue(store, {
        role: execRole,
        targetFile: t.targetFile ?? t.title,
        conversationId: project.conversationId ?? '',
        projectId,
        systemPrompt: `You are ${ROLE_LABELS[execRole]} in Kaal Z. Generate ONLY the complete file content for "${t.targetFile ?? t.title}" without markdown fences.`,
        userPrompt: `${project.description}\n\nTask: ${t.title}\n${t.description}`,
      });
      if (t.targetFile) {
        upsertProjectFileRecord(project, t.targetFile, res.content, {
          ownerAgentId: ROLE_TO_AGENT_ID[execRole],
          actor: ROLE_LABELS[execRole],
          note: 'Manual retry completion',
        });
      }
      t.status = 'COMPLETED';
      t.errorMessage = null;
      t.modelUsed = res.modelUsed;
      t.apiConnectionId = res.connectionId;
      t.durationMs = Date.now() - startMs;
    } catch (err) {
      t.status = 'FAILED';
      t.errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  const report = verifyWorkspaceFiles(project.files, project.checklist ?? []);
  const failedCount = project.tasks.filter((t) => t.status === 'FAILED').length;
  const hasIndexHtml = project.files.some((f) => normalizeRepoPath(f.path).toLowerCase() === 'index.html');
  const retryDecision = classifyFinalProjectStatus({
    report,
    failedTaskCount: failedCount,
    unrecoveredTaskCount: failedCount,
    totalTaskCount: project.tasks.length,
    ceoVerdict: report.passed && failedCount === 0 ? 'approve' : 'reject',
    hasIndexHtml,
  });
  const verified = retryDecision.status === 'COMPLETED_VERIFIED';
  project.checklist = report.checklistResults;
  project.totalFiles = project.files.length;
  project.totalLines = project.files.reduce((s, f) => s + f.lines, 0);
  project.progress = verified ? 100 : retryDecision.status === 'COMPLETED_WITH_WARNINGS' ? 95 : computeProjectProgress(project.tasks);
  project.status = retryDecision.status;
  project.verificationStatus = retryDecision.verificationStatus;
  project.remainingWarnings = retryDecision.remainingWarnings;
  project.ceoVerdict = verified
    ? `Verified after retry (${report.passedChecks}/${report.totalChecks} checks passed).`
    : retryDecision.status === 'COMPLETED_WITH_WARNINGS'
      ? `Completed with minor issues after retry (${retryDecision.remainingWarnings.length} non-critical item(s)).`
      : `Retry finished with ${failedCount} failed tasks and ${report.failedChecks} check issues.`;
  project.testResults = [
    {
      id: uid('tst'),
      projectId,
      suiteName: 'Retry Static, DOM & Security Verification',
      targetFile: null,
      passed: report.passed,
      totalChecks: report.totalChecks,
      passedChecks: report.passedChecks,
      failedChecks: report.failedChecks,
      outputLog:
        report.issues.map((i) => `[${i.severity.toUpperCase()}] ${i.file}:${i.line} — ${i.message}`).join('\n') ||
        report.summary,
      createdAt: new Date().toISOString(),
    } satisfies TestResultRecord,
    ...(project.testResults ?? []).slice(0, 4),
  ];
  project.updatedAt = new Date().toISOString();
  saveStore(store);
  emit({ type: 'project:update', payload: { id: projectId } });
  return { ok: verified || retryDecision.status === 'COMPLETED_WITH_WARNINGS', status: project.status, ceoVerdict: project.ceoVerdict };
}

export async function standaloneApiFetch<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const store = loadStore();
  const method = (options.method ?? 'GET').toUpperCase();
  const body =
    typeof options.body === 'string' && options.body
      ? (JSON.parse(options.body) as Record<string, unknown>)
      : {};
  const cleanPath = path.split('?')[0];

  if (cleanPath === '/api/auth/workspace-session' && method === 'POST') {
    return { token: 'standalone-local-session', user: store.user } as T;
  }
  if (cleanPath === '/api/settings' && method === 'GET') {
    return { settings: store.settings } as T;
  }
  if (cleanPath === '/api/settings' && method === 'PATCH') {
    const nextConc =
      typeof body.maxConcurrency === 'number'
        ? Math.min(3, Math.max(1, Math.round(body.maxConcurrency)))
        : store.settings.maxConcurrency;
    store.settings = {
      ...store.settings,
      ...body,
      maxConcurrency: nextConc,
      updatedAt: new Date().toISOString(),
    } as UserSettings;
    saveStore(store);
    return { settings: store.settings } as T;
  }
  if (cleanPath === '/api/conversations' && method === 'GET') {
    return { conversations: store.conversations } as T;
  }
  if (cleanPath.startsWith('/api/conversations/') && cleanPath.endsWith('/messages') && method === 'GET') {
    const id = cleanPath.split('/')[3];
    const msgs = store.messages
      .filter((m) => m.conversationId === id)
      .map((m) => {
        if (m.role !== 'assistant' || !m.projectId || (m.attachments && m.attachments.length > 0)) {
          return m;
        }
        const proj = store.projects.find((p) => p.id === m.projectId);
        if (!proj || proj.files.length === 0) return m;
        const htmlFiles = proj.files.filter((f) => /\.(html|htm|css|js)$/i.test(f.path));
        const isSingle = htmlFiles.length <= 1 && proj.files.some((f) => f.path.toLowerCase() === 'index.html');
        const totalSizeBytes = proj.files.reduce((s, f) => s + (f.sizeBytes ?? calcByteSize(f.content)), 0);
        const slug = sanitizeProjectSlug(proj.name);
        const attachments: ChatAttachment[] = [
          {
            name: isSingle ? 'index.html' : `${slug}.zip`,
            kind: isSingle ? 'single-html' : 'zip-project',
            projectId: proj.id,
            filePath: isSingle ? 'index.html' : undefined,
            fileCount: proj.files.length,
            sizeBytes: totalSizeBytes,
            createdAt: proj.updatedAt,
          },
        ];
        return { ...m, attachments };
      });
    return { messages: msgs } as T;
  }
  if (cleanPath.startsWith('/api/conversations/') && method === 'DELETE') {
    const id = cleanPath.split('/')[3];
    store.conversations = store.conversations.filter((c) => c.id !== id);
    store.messages = store.messages.filter((m) => m.conversationId !== id);
    store.logs = store.logs.filter((l) => l.conversationId !== id);
    saveStore(store);
    emit({ type: 'conversation:update', payload: { id } });
    return { ok: true } as T;
  }
  if (cleanPath === '/api/chat/send' && method === 'POST') {
    return (await handleStandaloneChatSend(store, body, options.signal ?? undefined)) as T;
  }
  if (cleanPath === '/api/apis' && method === 'GET') {
    const apis = store.apis.map(toPublicApi);
    const roleApis = FIXED_API_ROLES.map((role) => apis.find((a) => a.apiRole === role) ?? null);
    const summary = {
      total: 5,
      connected: roleApis.filter((a) => a && a.enabled && a.status === 'connected').length,
      disabled: roleApis.filter((a) => a && (!a.enabled || a.status === 'disabled')).length,
      unhealthy: roleApis.filter((a) => a && a.enabled && a.status === 'unhealthy').length,
      testing: 0,
    };
    return { apis, summary } as T;
  }
  if (cleanPath.startsWith('/api/apis/role/') && cleanPath.endsWith('/clone-all') && method === 'POST') {
    const rawRole = cleanPath.split('/')[4];
    if (!isValidApiRole(rawRole)) throw new Error('Invalid API role.');
    const hasDraftPayload =
      typeof body.providerType === 'string' ||
      typeof body.modelName === 'string' ||
      typeof body.baseUrl === 'string' ||
      typeof body.apiKey === 'string';
    const sourceConn = hasDraftPayload
      ? upsertStandaloneRoleApi(store, rawRole, body)
      : store.apis.find((a) => a.apiRole === rawRole);
    if (!sourceConn) throw new Error(missingRoleApiMessage(rawRole));

    const tested = await testStandaloneConnection(store, sourceConn);
    if (tested.health !== 'healthy') {
      return { api: tested, appliedCount: 1 } as T;
    }

    let appliedCount = 1;
    for (const targetRole of FIXED_API_ROLES) {
      if (targetRole === rawRole) continue;
      const cloned = upsertStandaloneRoleApi(store, targetRole, {
        providerType: sourceConn.providerType,
        modelName: sourceConn.modelName,
        baseUrl: sourceConn.baseUrl,
        ...(sourceConn.apiKey ? { apiKey: sourceConn.apiKey } : {}),
        enabled: true,
      });
      cloned.availableModels = [...sourceConn.availableModels];
      cloned.health = 'healthy';
      cloned.status = 'connected';
      cloned.latencyMs = sourceConn.latencyMs;
      cloned.lastError = null;
      cloned.lastSuccessAt = sourceConn.lastSuccessAt;
      appliedCount++;
    }
    saveStore(store);
    emit({ type: 'api:update', payload: { appliedAll: true } });
    return { api: tested, appliedCount } as T;
  }
  if (cleanPath.startsWith('/api/apis/role/') && cleanPath.endsWith('/test') && method === 'POST') {
    const rawRole = cleanPath.split('/')[4];
    if (!isValidApiRole(rawRole)) throw new Error('Invalid API role.');
    const hasDraftPayload =
      typeof body.providerType === 'string' ||
      typeof body.modelName === 'string' ||
      typeof body.baseUrl === 'string' ||
      typeof body.apiKey === 'string';
    const conn = hasDraftPayload
      ? upsertStandaloneRoleApi(store, rawRole, body)
      : store.apis.find((a) => a.apiRole === rawRole);
    if (!conn) throw new Error(missingRoleApiMessage(rawRole));
    const tested = await testStandaloneConnection(store, conn);
    return { api: tested } as T;
  }
  if (cleanPath.startsWith('/api/apis/role/') && method === 'PUT') {
    const rawRole = cleanPath.split('/')[4];
    if (!isValidApiRole(rawRole)) throw new Error('Invalid API role.');
    const saved = upsertStandaloneRoleApi(store, rawRole, body);
    return { api: toPublicApi(saved) } as T;
  }
  if (cleanPath === '/api/apis' && method === 'POST') {
    const rawRole = typeof body.apiRole === 'string' ? body.apiRole.trim().toLowerCase() : '';
    if (!isValidApiRole(rawRole)) throw new Error('apiRole is required.');
    const saved = upsertStandaloneRoleApi(store, rawRole, body);
    return { api: toPublicApi(saved) } as T;
  }
  if (cleanPath === '/api/apis/refresh-all' && method === 'POST') {
    let testedCount = 0;
    for (const c of store.apis.filter((x) => x.enabled)) {
      await testStandaloneConnection(store, c);
      testedCount++;
    }
    return { testedCount } as T;
  }
  if (cleanPath.startsWith('/api/apis/') && cleanPath.endsWith('/test') && method === 'POST') {
    const id = cleanPath.split('/')[3];
    const conn = store.apis.find((a) => a.id === id);
    if (!conn) throw new Error('API connection not found.');
    const tested = await testStandaloneConnection(store, conn);
    return { api: tested } as T;
  }
  if (cleanPath.startsWith('/api/apis/') && method === 'PATCH') {
    const id = cleanPath.split('/')[3];
    const conn = store.apis.find((a) => a.id === id);
    if (!conn) throw new Error('API connection not found.');
    let resetHealth = false;
    const prevProvider = conn.providerType;
    if (typeof body.providerType === 'string' && body.providerType.trim()) {
      conn.providerType = body.providerType.trim().toLowerCase() as ProviderType;
      resetHealth = true;
    }
    if (typeof body.name === 'string' && body.name.trim()) conn.name = body.name.trim();
    if (typeof body.modelName === 'string' && body.modelName.trim()) {
      conn.modelName = body.modelName.trim();
      resetHealth = true;
    }
    if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) {
      conn.baseUrl = body.baseUrl.trim();
      resetHealth = true;
    }
    if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
      const cleanedKey = sanitizeApiKey(body.apiKey);
      const keyCheck = validateKeyForProvider(cleanedKey, conn.providerType);
      if (!keyCheck.ok) throw new Error(keyCheck.error);
      conn.apiKey = cleanedKey;
      conn.keyLast4 = conn.apiKey.slice(-4);
      conn.hasKey = true;
      resetHealth = true;
    } else if (conn.providerType !== prevProvider && conn.providerType !== 'ollama') {
      throw new Error(`Please paste a new API key for ${conn.providerType} when switching providers.`);
    }
    if (typeof body.enabled === 'boolean') {
      conn.enabled = body.enabled;
      conn.status = body.enabled ? 'connected' : 'disabled';
    } else if (resetHealth) {
      conn.status = conn.enabled ? 'connected' : 'disabled';
    }
    if (resetHealth) {
      conn.health = 'unknown';
      conn.rateLimitState = 'ok';
      conn.cooldownUntil = null;
      conn.errorCount = 0;
      conn.lastError = null;
    }
    conn.updatedAt = new Date().toISOString();
    saveStore(store);
    return { api: toPublicApi(conn) } as T;
  }
  if (cleanPath.startsWith('/api/apis/') && method === 'DELETE') {
    const id = cleanPath.split('/')[3];
    store.apis = store.apis.filter((a) => a.id !== id);
    saveStore(store);
    return { ok: true } as T;
  }
  if (cleanPath === '/api/agents' && method === 'GET') {
    const managers: ManagerRecord[] = STANDALONE_MANAGERS.map((m) => ({
      ...m,
      activeTasks: store.agents.filter((a) => a.status === 'working' || a.status === 'verifying').length,
      completedTasks: store.agents.reduce((s, a) => s + a.tasksCompleted, 0),
    }));
    const apiByRole = new Map(store.apis.filter((a) => a.apiRole).map((a) => [a.apiRole!, a]));
    const enrichedAgents = store.agents.map((a) => {
      const api = apiByRole.get(a.code);
      return {
        ...a,
        currentModel: api?.modelName ?? a.currentModel,
        currentApiName: api?.name ?? a.currentApiName,
      };
    });
    return { managers, agents: enrichedAgents } as T;
  }

  // Projects list + creation + Workspace CRUD
  if (cleanPath === '/api/projects' && method === 'GET') {
    return { projects: store.projects } as T;
  }
  if (cleanPath === '/api/projects' && method === 'POST') {
    const now = new Date().toISOString();
    const id = uid('prj');
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'Untitled Workspace';
    const proj: ProjectDetail = {
      id,
      conversationId: null,
      name,
      description: typeof body.description === 'string' ? body.description : 'Custom project workspace',
      status: 'COMPLETED_VERIFIED',
      progress: 100,
      requirements: [],
      architectureSummary: 'Custom user workspace',
      totalLines: 0,
      totalFiles: 0,
      verificationStatus: 'passed',
      ceoVerdict: 'User workspace initialized',
      createdAt: now,
      updatedAt: now,
      folders: [],
      files: [],
      tasks: [],
      testResults: [],
      verificationResults: [],
    };
    upsertProjectFileRecord(
      proj,
      'index.html',
      '<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="UTF-8" />\n  <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n  <title>' +
        name +
        '</title>\n</head>\n<body>\n  <h1>' +
        name +
        '</h1>\n</body>\n</html>\n',
      { actor: 'User', note: 'Initial index.html' },
    );
    upsertProjectFileRecord(proj, 'README.md', `# ${name}\n\nCreated in Kaal Z Workspace.\n`, {
      actor: 'User',
    });
    upsertProjectFileRecord(proj, 'manifest.json', buildManifestJson(proj), { actor: 'User' });
    proj.totalFiles = proj.files.length;
    proj.totalLines = proj.files.reduce((s, f) => s + f.lines, 0);
    store.projects.unshift(proj);
    saveStore(store);
    logEvent(store, {
      projectId: id,
      level: 'info',
      category: 'project',
      actor: 'User',
      message: `Created project "${name}".`,
    });
    emit({ type: 'project:update', payload: { id } });
    return { project: proj } as T;
  }

  if (cleanPath.startsWith('/api/projects/') && cleanPath.endsWith('/duplicate') && method === 'POST') {
    const id = cleanPath.split('/')[3];
    const src = store.projects.find((p) => p.id === id);
    if (!src) throw new Error('Project not found.');
    const now = new Date().toISOString();
    const copyId = uid('prj');
    const copy: ProjectDetail = {
      ...JSON.parse(JSON.stringify(src)),
      id: copyId,
      name: `${src.name} (Copy)`,
      createdAt: now,
      updatedAt: now,
    };
    copy.files = copy.files.map((f) => ({ ...f, id: uid('fil'), projectId: copyId }));
    store.projects.unshift(copy);
    saveStore(store);
    logEvent(store, {
      projectId: copyId,
      level: 'info',
      category: 'project',
      actor: 'User',
      message: `Duplicated project "${src.name}" as "${copy.name}".`,
    });
    emit({ type: 'project:update', payload: { id: copyId } });
    return { project: copy } as T;
  }

  if (cleanPath.startsWith('/api/projects/') && cleanPath.endsWith('/files') && method === 'POST') {
    const id = cleanPath.split('/')[3];
    const project = store.projects.find((p) => p.id === id);
    if (!project) throw new Error('Project not found.');
    const filePath = typeof body.path === 'string' ? normalizeRepoPath(body.path) : '';
    if (!filePath) throw new Error('File path is required.');
    const content = typeof body.content === 'string' ? body.content : '';
    const isBinary = Boolean(body.isBinary);
    const mimeType = typeof body.mimeType === 'string' ? body.mimeType : undefined;
    const rec = upsertProjectFileRecord(project, filePath, content, {
      actor: 'User',
      note: 'Added/updated in Workspace',
      isBinary,
      mimeType,
    });
    project.totalFiles = project.files.length;
    project.totalLines = project.files.reduce((s, f) => s + f.lines, 0);
    project.updatedAt = new Date().toISOString();
    saveStore(store);
    logEvent(store, {
      projectId: id,
      level: 'info',
      category: 'project',
      actor: 'User',
      message: `Saved file "${filePath}" in ${project.name}.`,
    });
    emit({ type: 'project:update', payload: { id } });
    return { file: rec, project } as T;
  }

  if (cleanPath.startsWith('/api/projects/') && cleanPath.endsWith('/files') && method === 'PATCH') {
    const id = cleanPath.split('/')[3];
    const project = store.projects.find((p) => p.id === id);
    if (!project) throw new Error('Project not found.');
    const action = typeof body.action === 'string' ? body.action : 'update';
    const targetPath = typeof body.path === 'string' ? normalizeRepoPath(body.path) : '';
    const file = project.files.find((f) => f.path.toLowerCase() === targetPath.toLowerCase());
    if (!file) throw new Error('File not found.');

    if (action === 'rename') {
      const nextPath = typeof body.newPath === 'string' ? normalizeRepoPath(body.newPath) : '';
      if (!nextPath) throw new Error('New file path is required.');
      if (project.files.some((f) => f.path.toLowerCase() === nextPath.toLowerCase() && f.id !== file.id)) {
        throw new Error(`File "${nextPath}" already exists.`);
      }
      file.path = nextPath;
      file.language = nextPath.split('.').pop()?.toLowerCase() || 'text';
      file.updatedAt = new Date().toISOString();
    } else if (action === 'duplicate') {
      const dotIdx = file.path.lastIndexOf('.');
      let copyPath = dotIdx > 0 ? `${file.path.slice(0, dotIdx)}.copy${file.path.slice(dotIdx)}` : `${file.path}.copy`;
      let n = 2;
      while (project.files.some((f) => f.path.toLowerCase() === copyPath.toLowerCase())) {
        copyPath = dotIdx > 0 ? `${file.path.slice(0, dotIdx)}.copy${n}${file.path.slice(dotIdx)}` : `${file.path}.copy${n}`;
        n++;
      }
      upsertProjectFileRecord(project, copyPath, file.content, {
        actor: 'User',
        note: `Duplicated from ${file.path}`,
        isBinary: file.isBinary,
        mimeType: file.mimeType,
      });
    } else {
      const nextContent = typeof body.content === 'string' ? body.content : file.content;
      upsertProjectFileRecord(project, file.path, nextContent, {
        actor: 'User',
        note: typeof body.note === 'string' ? body.note : 'Manual edit in Workspace',
      });
    }
    project.totalFiles = project.files.length;
    project.totalLines = project.files.reduce((s, f) => s + f.lines, 0);
    project.updatedAt = new Date().toISOString();
    saveStore(store);
    emit({ type: 'project:update', payload: { id } });
    return { project } as T;
  }

  if (cleanPath.startsWith('/api/projects/') && cleanPath.endsWith('/files') && method === 'DELETE') {
    const id = cleanPath.split('/')[3];
    const project = store.projects.find((p) => p.id === id);
    if (!project) throw new Error('Project not found.');
    const targetPath = typeof body.path === 'string' ? normalizeRepoPath(body.path) : '';
    project.files = project.files.filter((f) => f.path.toLowerCase() !== targetPath.toLowerCase());
    project.totalFiles = project.files.length;
    project.totalLines = project.files.reduce((s, f) => s + f.lines, 0);
    project.updatedAt = new Date().toISOString();
    saveStore(store);
    logEvent(store, {
      projectId: id,
      level: 'info',
      category: 'project',
      actor: 'User',
      message: `Deleted file "${targetPath}" from ${project.name}.`,
    });
    emit({ type: 'project:update', payload: { id } });
    return { project } as T;
  }

  if (cleanPath.startsWith('/api/projects/') && cleanPath.endsWith('/folders') && method === 'POST') {
    const id = cleanPath.split('/')[3];
    const project = store.projects.find((p) => p.id === id);
    if (!project) throw new Error('Project not found.');
    const folderPath = typeof body.folderPath === 'string' ? normalizeRepoPath(body.folderPath) : '';
    if (!folderPath) throw new Error('Folder path is required.');
    project.folders = Array.from(new Set([...(project.folders ?? []), folderPath]));
    project.updatedAt = new Date().toISOString();
    saveStore(store);
    emit({ type: 'project:update', payload: { id } });
    return { project } as T;
  }

  if (cleanPath.startsWith('/api/projects/') && cleanPath.endsWith('/folders') && method === 'DELETE') {
    const id = cleanPath.split('/')[3];
    const project = store.projects.find((p) => p.id === id);
    if (!project) throw new Error('Project not found.');
    const folderPath = typeof body.folderPath === 'string' ? normalizeRepoPath(body.folderPath) : '';
    const prefix = `${folderPath.toLowerCase()}/`;
    project.files = project.files.filter((f) => !f.path.toLowerCase().startsWith(prefix) && f.path.toLowerCase() !== folderPath.toLowerCase());
    project.folders = (project.folders ?? []).filter((fd) => !fd.toLowerCase().startsWith(prefix) && fd.toLowerCase() !== folderPath.toLowerCase());
    project.totalFiles = project.files.length;
    project.totalLines = project.files.reduce((s, f) => s + f.lines, 0);
    project.updatedAt = new Date().toISOString();
    saveStore(store);
    emit({ type: 'project:update', payload: { id } });
    return { project } as T;
  }

  if (cleanPath.startsWith('/api/projects/') && cleanPath.endsWith('/retry') && method === 'POST') {
    const id = cleanPath.split('/')[3];
    return (await handleStandaloneProjectRetry(store, id)) as T;
  }
  if (cleanPath.startsWith('/api/projects/') && method === 'GET') {
    const id = cleanPath.split('/')[3];
    const project = store.projects.find((p) => p.id === id);
    if (!project) throw new Error('Project not found.');
    return { project } as T;
  }
  if (cleanPath.startsWith('/api/projects/') && method === 'DELETE') {
    const id = cleanPath.split('/')[3];
    store.projects = store.projects.filter((p) => p.id !== id);
    saveStore(store);
    logEvent(store, {
      projectId: id,
      level: 'info',
      category: 'project',
      actor: 'User',
      message: `Deleted project ${id}.`,
    });
    return { ok: true } as T;
  }
  if (cleanPath === '/api/activity' && method === 'GET') {
    const queryStr = path.includes('?') ? path.split('?')[1] : '';
    const sp = new URLSearchParams(queryStr);
    const conversationIdFilter = sp.get('conversationId')?.trim() || '';
    const categoryFilter = sp.get('category')?.trim() || '';
    const limit = Math.min(250, Math.max(10, Number(sp.get('limit')) || 150));

    let filteredLogs = store.logs;
    if (conversationIdFilter) {
      filteredLogs = filteredLogs.filter((l) => l.conversationId === conversationIdFilter);
    }
    if (categoryFilter && categoryFilter !== 'all') {
      filteredLogs = filteredLogs.filter((l) => l.category === categoryFilter);
    }
    return { logs: filteredLogs.slice(0, limit) } as T;
  }

  throw new Error(`Unsupported route in standalone HTML mode: ${method} ${cleanPath}`);
}
