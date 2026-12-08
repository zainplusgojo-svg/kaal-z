import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Eye, EyeOff, RefreshCw, Trash2, XCircle } from 'lucide-react';
import { DEFAULT_GEMINI_MODEL, sanitizeApiKey } from '../../server/routerLogic';
import { apiFetch } from '../apiClient';
import type { ApiConnectionPublic, ApiRole, ProviderType } from '../../shared/types';
import { AgentsView } from './AgentsView';

interface ApiSummary {
  total: number;
  connected: number;
  disabled: number;
  unhealthy: number;
  testing: number;
}

const PROVIDER_DEFAULTS: Record<
  ProviderType,
  { label: string; baseUrl: string; model: string; suggestions: string[]; keyHint: string }
> = {
  gemini: {
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    model: DEFAULT_GEMINI_MODEL,
    suggestions: [
      'gemini-3.5-flash-lite',
      'gemini-4-hydrogen',
      'gemini-3.1-flash-lite',
      'gemini-4-neon',
      'gemini-4-carbon',
    ],
    keyHint: 'AIza...',
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    suggestions: ['gpt-4o-mini', 'gpt-4.1', 'gpt-4o'],
    keyHint: 'sk-...',
  },
  anthropic: {
    label: 'Anthropic (Claude)',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-sonnet-4-20250514',
    suggestions: ['claude-sonnet-4-20250514', 'claude-3-5-haiku-20241022'],
    keyHint: 'sk-ant-...',
  },
  groq: {
    label: 'Groq (Fast)',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
    suggestions: [
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
      'meta-llama/llama-4-scout-17b-16e-instruct',
      'qwen/qwen3-32b',
    ],
    keyHint: 'gsk_...',
  },
  openrouter: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'openai/gpt-4o-mini',
    suggestions: [
      'openai/gpt-4o-mini',
      'google/gemini-3.5-flash-lite',
      'anthropic/claude-sonnet-4',
      'meta-llama/llama-3.3-70b-instruct',
    ],
    keyHint: 'sk-or-...',
  },
  deepseek: {
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    suggestions: ['deepseek-chat', 'deepseek-reasoner'],
    keyHint: 'sk-...',
  },
  mistral: {
    label: 'Mistral AI',
    baseUrl: 'https://api.mistral.ai/v1',
    model: 'mistral-large-latest',
    suggestions: ['mistral-large-latest', 'mistral-small-latest'],
    keyHint: 'Enter Mistral key',
  },
  together: {
    label: 'Together AI',
    baseUrl: 'https://api.together.xyz/v1',
    model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    suggestions: ['meta-llama/Llama-3.3-70B-Instruct-Turbo'],
    keyHint: 'Enter Together key',
  },
  ollama: {
    label: 'Ollama (Local — No API Key)',
    baseUrl: 'http://127.0.0.1:11434',
    model: 'llama3.2',
    suggestions: ['llama3.2', 'qwen2.5-coder:7b', 'deepseek-r1:8b'],
    keyHint: '',
  },
  custom: {
    label: 'Custom OpenAI-Compatible',
    baseUrl: '',
    model: 'custom-model',
    suggestions: [],
    keyHint: 'Enter API key',
  },
};

const ROLE_CONFIGS: Array<{
  role: ApiRole;
  title: string;
  description: string;
  keyLabel: string;
}> = [
  {
    role: 'ceo',
    title: 'CEO API',
    description: 'Paste the API key for the CEO. The CEO plans projects and performs the final review.',
    keyLabel: 'Paste CEO API Key',
  },
  {
    role: 'manager',
    title: 'Manager API',
    description: 'Paste the API key for the Manager. The Manager divides work, assigns tasks, and reviews Workers.',
    keyLabel: 'Paste Manager API Key',
  },
  {
    role: 'worker_1',
    title: 'Worker 1 API',
    description: 'Paste the API key for Worker 1. Worker 1 performs assigned project tasks.',
    keyLabel: 'Paste Worker 1 API Key',
  },
  {
    role: 'worker_2',
    title: 'Worker 2 API',
    description: 'Paste the API key for Worker 2. Worker 2 performs assigned project tasks.',
    keyLabel: 'Paste Worker 2 API Key',
  },
  {
    role: 'worker_3',
    title: 'Worker 3 API',
    description: 'Paste the API key for Worker 3. Worker 3 performs assigned project tasks.',
    keyLabel: 'Paste Worker 3 API Key',
  },
];

interface RoleDraft {
  providerType: ProviderType;
  modelName: string;
  baseUrl: string;
  apiKey: string;
  showKey: boolean;
}

function detectProviderFromKey(key: string, currentProvider: ProviderType): ProviderType | null {
  if (currentProvider === 'custom') return null;
  const k = sanitizeApiKey(key);
  if (!k) return null;
  if (k.startsWith('AIza')) return 'gemini';
  if (k.startsWith('gsk_')) return 'groq';
  if (k.startsWith('sk-ant-')) return 'anthropic';
  if (k.startsWith('sk-or-')) return 'openrouter';
  if (k.startsWith('sk-proj-')) return 'openai';
  if (k.startsWith('tgp_v1_')) return 'together';
  if (k.startsWith('sk-') && currentProvider === 'gemini') return 'openai';
  return null;
}

function defaultDraft(): RoleDraft {
  return {
    providerType: 'gemini',
    modelName: PROVIDER_DEFAULTS.gemini.model,
    baseUrl: PROVIDER_DEFAULTS.gemini.baseUrl,
    apiKey: '',
    showKey: false,
  };
}

export function ApisView({
  liveSignal = 0,
  agentSignal = 0,
}: {
  liveSignal?: number;
  agentSignal?: number;
}) {
  const [subTab, setSubTab] = useState<'apis' | 'team'>('apis');
  const [apis, setApis] = useState<ApiConnectionPublic[]>([]);
  const [summary, setSummary] = useState<ApiSummary>({
    total: 5,
    connected: 0,
    disabled: 0,
    unhealthy: 0,
    testing: 0,
  });
  const [drafts, setDrafts] = useState<Record<ApiRole, RoleDraft>>({
    ceo: defaultDraft(),
    manager: defaultDraft(),
    worker_1: defaultDraft(),
    worker_2: defaultDraft(),
    worker_3: defaultDraft(),
  });
  const dirtyRolesRef = useRef<Partial<Record<ApiRole, boolean>>>({});
  const hasLoadedOnceRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [savingRole, setSavingRole] = useState<ApiRole | null>(null);
  const [testingRole, setTestingRole] = useState<ApiRole | null>(null);
  const [applyingAllRole, setApplyingAllRole] = useState<ApiRole | null>(null);
  const [customModelRoles, setCustomModelRoles] = useState<Partial<Record<ApiRole, boolean>>>({});
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [quickDraft, setQuickDraft] = useState<RoleDraft>(() => defaultDraft());
  const [quickCustomModel, setQuickCustomModel] = useState(false);
  const [quickConnecting, setQuickConnecting] = useState(false);
  const [quickFeedback, setQuickFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [roleFeedback, setRoleFeedback] = useState<
    Partial<Record<ApiRole, { type: 'success' | 'error'; message: string }>>
  >({});
  const [error, setError] = useState<string | null>(null);

  async function loadApis(opts: { forceSyncRoles?: ApiRole[] } = {}) {
    if (!hasLoadedOnceRef.current) {
      setLoading(true);
    }
    setError(null);
    try {
      const data = await apiFetch<{ apis: ApiConnectionPublic[]; summary: ApiSummary }>('/api/apis');
      setApis(data.apis);
      setSummary(data.summary);

      setDrafts((prev) => {
        const next = { ...prev };
        for (const cfg of ROLE_CONFIGS) {
          const existing = data.apis.find((a) => a.apiRole === cfg.role);
          const forceSync = opts.forceSyncRoles?.includes(cfg.role) ?? false;
          const isDirty = Boolean(dirtyRolesRef.current[cfg.role]) || Boolean(prev[cfg.role]?.apiKey.trim());
          if (existing && (forceSync || !isDirty)) {
            next[cfg.role] = {
              providerType: existing.providerType,
              modelName: existing.modelName,
              baseUrl: existing.baseUrl,
              apiKey: forceSync ? '' : prev[cfg.role]?.apiKey ?? '',
              showKey: prev[cfg.role]?.showKey ?? false,
            };
          }
        }
        return next;
      });
      if (opts.forceSyncRoles && opts.forceSyncRoles.length > 0) {
        setCustomModelRoles((prev) => {
          const next = { ...prev };
          for (const r of opts.forceSyncRoles ?? []) {
            const ex = data.apis.find((a) => a.apiRole === r);
            if (!ex) continue;
            const known = new Set([
              ...PROVIDER_DEFAULTS[ex.providerType].suggestions,
              ...ex.availableModels,
            ]);
            if (known.has(ex.modelName)) {
              next[r] = false;
            }
          }
          return next;
        });
      }
      hasLoadedOnceRef.current = true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load API connections.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadApis();
  }, [liveSignal]);

  function updateDraft(role: ApiRole, patch: Partial<RoleDraft>, markDirty = true) {
    if (markDirty) {
      dirtyRolesRef.current[role] = true;
    }
    setDrafts((prev) => ({
      ...prev,
      [role]: { ...prev[role], ...patch },
    }));
  }

  function handleProviderChange(role: ApiRole, nextProvider: ProviderType) {
    setRoleFeedback((prev) => ({ ...prev, [role]: undefined }));
    updateDraft(role, {
      providerType: nextProvider,
      baseUrl: PROVIDER_DEFAULTS[nextProvider].baseUrl,
      modelName: PROVIDER_DEFAULTS[nextProvider].model,
    });
  }

  function handleKeyInput(role: ApiRole, value: string) {
    const current = drafts[role];
    const detected = detectProviderFromKey(value, current.providerType);
    if (detected && detected !== current.providerType) {
      updateDraft(role, {
        apiKey: value,
        providerType: detected,
        baseUrl: PROVIDER_DEFAULTS[detected].baseUrl,
        modelName: PROVIDER_DEFAULTS[detected].model,
      });
    } else {
      updateDraft(role, { apiKey: value });
    }
  }

  async function handleSaveRole(role: ApiRole, title: string, e: React.FormEvent) {
    e.preventDefault();
    const draft = drafts[role];
    const existing = apis.find((a) => a.apiRole === role) ?? null;
    const cleanKey = sanitizeApiKey(draft.apiKey);

    if (
      existing &&
      existing.providerType !== draft.providerType &&
      draft.providerType !== 'ollama' &&
      !cleanKey
    ) {
      setRoleFeedback((prev) => ({
        ...prev,
        [role]: {
          type: 'error',
          message: `Please paste your ${PROVIDER_DEFAULTS[draft.providerType].label} API key when switching from ${PROVIDER_DEFAULTS[existing.providerType].label}.`,
        },
      }));
      return;
    }

    setSavingRole(role);
    setRoleFeedback((prev) => ({ ...prev, [role]: undefined }));

    try {
      await apiFetch<{ api: ApiConnectionPublic }>(`/api/apis/role/${role}`, {
        method: 'PUT',
        body: JSON.stringify({
          providerType: draft.providerType,
          modelName: draft.modelName.trim(),
          baseUrl: draft.baseUrl.trim(),
          ...(cleanKey ? { apiKey: cleanKey } : {}),
          enabled: true,
        }),
      });

      const tested = await apiFetch<{ api: ApiConnectionPublic }>(`/api/apis/role/${role}/test`, {
        method: 'POST',
      });

      if (tested.api.health === 'healthy') {
        setRoleFeedback((prev) => ({
          ...prev,
          [role]: {
            type: 'success',
            message: `${title} saved and verified with ${tested.api.modelName} (${tested.api.latencyMs}ms).`,
          },
        }));
      } else {
        setRoleFeedback((prev) => ({
          ...prev,
          [role]: {
            type: 'error',
            message: `${title} saved, but connection check failed: ${tested.api.lastError || 'Check key, model, or Base URL.'}`,
          },
        }));
      }

      dirtyRolesRef.current[role] = false;
      updateDraft(role, { apiKey: '' }, false);
      await loadApis({ forceSyncRoles: [role] });
    } catch (err) {
      setRoleFeedback((prev) => ({
        ...prev,
        [role]: {
          type: 'error',
          message: err instanceof Error ? err.message : `Failed to save ${title}.`,
        },
      }));
    } finally {
      setSavingRole(null);
    }
  }

  async function handleTestRole(role: ApiRole, title: string) {
    const draft = drafts[role];
    const existing = apis.find((a) => a.apiRole === role) ?? null;
    const cleanKey = sanitizeApiKey(draft.apiKey);
    const hasUnsavedChanges =
      !existing ||
      Boolean(dirtyRolesRef.current[role]) ||
      Boolean(cleanKey) ||
      existing.providerType !== draft.providerType ||
      existing.modelName !== draft.modelName.trim() ||
      existing.baseUrl !== draft.baseUrl.trim();

    if (
      hasUnsavedChanges &&
      existing &&
      existing.providerType !== draft.providerType &&
      draft.providerType !== 'ollama' &&
      !cleanKey
    ) {
      setRoleFeedback((prev) => ({
        ...prev,
        [role]: {
          type: 'error',
          message: `Please paste your ${PROVIDER_DEFAULTS[draft.providerType].label} API key before testing.`,
        },
      }));
      return;
    }

    setTestingRole(role);
    setRoleFeedback((prev) => ({ ...prev, [role]: undefined }));

    try {
      const res = await apiFetch<{ api: ApiConnectionPublic }>(`/api/apis/role/${role}/test`, {
        method: 'POST',
        ...(hasUnsavedChanges
          ? {
              body: JSON.stringify({
                providerType: draft.providerType,
                modelName: draft.modelName.trim() || PROVIDER_DEFAULTS[draft.providerType].model,
                baseUrl: draft.baseUrl.trim() || PROVIDER_DEFAULTS[draft.providerType].baseUrl,
                ...(cleanKey ? { apiKey: cleanKey } : {}),
                enabled: true,
              }),
            }
          : {}),
      });
      if (res.api.health === 'healthy') {
        setRoleFeedback((prev) => ({
          ...prev,
          [role]: {
            type: 'success',
            message: `${title} connected and healthy (${res.api.modelName}, ${res.api.latencyMs}ms).`,
          },
        }));
      } else {
        setRoleFeedback((prev) => ({
          ...prev,
          [role]: {
            type: 'error',
            message: `${title} test failed: ${res.api.lastError || 'Check API key and model.'}`,
          },
        }));
      }
      if (hasUnsavedChanges) {
        dirtyRolesRef.current[role] = false;
        updateDraft(role, { apiKey: '' }, false);
      }
      await loadApis({ forceSyncRoles: [role] });
    } catch (err) {
      setRoleFeedback((prev) => ({
        ...prev,
        [role]: {
          type: 'error',
          message: err instanceof Error ? err.message : `Failed to test ${title}.`,
        },
      }));
    } finally {
      setTestingRole(null);
    }
  }

  async function handleToggleEnable(api: ApiConnectionPublic, role: ApiRole) {
    try {
      await apiFetch(`/api/apis/${api.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !api.enabled }),
      });
      setRoleFeedback((prev) => ({ ...prev, [role]: undefined }));
      await loadApis();
    } catch (err) {
      setRoleFeedback((prev) => ({
        ...prev,
        [role]: {
          type: 'error',
          message: err instanceof Error ? err.message : 'Failed to toggle API state.',
        },
      }));
    }
  }

  async function handleRemoveRole(api: ApiConnectionPublic, role: ApiRole) {
    try {
      await apiFetch(`/api/apis/${api.id}`, { method: 'DELETE' });
      dirtyRolesRef.current[role] = false;
      setDrafts((prev) => ({ ...prev, [role]: defaultDraft() }));
      setRoleFeedback((prev) => ({ ...prev, [role]: undefined }));
      await loadApis();
    } catch (err) {
      setRoleFeedback((prev) => ({
        ...prev,
        [role]: {
          type: 'error',
          message: err instanceof Error ? err.message : 'Failed to disconnect API.',
        },
      }));
    }
  }

  async function handleApplyToAllRoles(role: ApiRole, title: string) {
    const draft = drafts[role];
    const existing = apis.find((a) => a.apiRole === role) ?? null;
    const cleanKey = sanitizeApiKey(draft.apiKey);
    const hasUnsavedChanges =
      !existing ||
      Boolean(dirtyRolesRef.current[role]) ||
      Boolean(cleanKey) ||
      existing.providerType !== draft.providerType ||
      existing.modelName !== draft.modelName.trim() ||
      existing.baseUrl !== draft.baseUrl.trim();

    if (
      hasUnsavedChanges &&
      existing &&
      existing.providerType !== draft.providerType &&
      draft.providerType !== 'ollama' &&
      !cleanKey
    ) {
      setRoleFeedback((prev) => ({
        ...prev,
        [role]: {
          type: 'error',
          message: `Please paste your ${PROVIDER_DEFAULTS[draft.providerType].label} API key before applying to all roles.`,
        },
      }));
      return;
    }

    setApplyingAllRole(role);
    setRoleFeedback({});
    try {
      const res = await apiFetch<{ api: ApiConnectionPublic; appliedCount: number }>(
        `/api/apis/role/${role}/clone-all`,
        {
          method: 'POST',
          ...(hasUnsavedChanges
            ? {
                body: JSON.stringify({
                  providerType: draft.providerType,
                  modelName: draft.modelName.trim() || PROVIDER_DEFAULTS[draft.providerType].model,
                  baseUrl: draft.baseUrl.trim() || PROVIDER_DEFAULTS[draft.providerType].baseUrl,
                  ...(cleanKey ? { apiKey: cleanKey } : {}),
                  enabled: true,
                }),
              }
            : {}),
        },
      );
      if (res.api.health === 'healthy') {
        setRoleFeedback({
          [role]: {
            type: 'success',
            message: `${title} verified (${res.api.modelName}, ${res.api.latencyMs}ms) and applied across all ${res.appliedCount} roles (CEO, Manager, Worker 1–3).`,
          },
        });
      } else {
        setRoleFeedback({
          [role]: {
            type: 'error',
            message: `${title} verification failed: ${res.api.lastError || 'Check API key, model, or Base URL.'}`,
          },
        });
      }
      for (const cfg of ROLE_CONFIGS) {
        dirtyRolesRef.current[cfg.role] = false;
      }
      updateDraft(role, { apiKey: '' }, false);
      await loadApis({ forceSyncRoles: ROLE_CONFIGS.map((c) => c.role) });
    } catch (err) {
      setRoleFeedback((prev) => ({
        ...prev,
        [role]: {
          type: 'error',
          message: err instanceof Error ? err.message : 'Failed to apply API across all roles.',
        },
      }));
    } finally {
      setApplyingAllRole(null);
    }
  }

  async function handleRefreshAll() {
    setRefreshingAll(true);
    setError(null);
    try {
      await apiFetch('/api/apis/refresh-all', { method: 'POST' });
      await loadApis();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to test connections.');
    } finally {
      setRefreshingAll(false);
    }
  }

  function handleQuickKeyChange(value: string) {
    const detected = detectProviderFromKey(value, quickDraft.providerType);
    if (detected && detected !== quickDraft.providerType) {
      setQuickDraft((prev) => ({
        ...prev,
        apiKey: value,
        providerType: detected,
        baseUrl: PROVIDER_DEFAULTS[detected].baseUrl,
        modelName: PROVIDER_DEFAULTS[detected].model,
      }));
    } else {
      setQuickDraft((prev) => ({ ...prev, apiKey: value }));
    }
  }

  async function handleQuickConnectAll(e: React.FormEvent) {
    e.preventDefault();
    const cleanKey = sanitizeApiKey(quickDraft.apiKey);
    if (quickDraft.providerType !== 'ollama' && !cleanKey) {
      setQuickFeedback({
        type: 'error',
        message: `Paste your ${PROVIDER_DEFAULTS[quickDraft.providerType].label} API key first.`,
      });
      return;
    }
    setQuickConnecting(true);
    setQuickFeedback(null);
    setRoleFeedback({});
    try {
      const res = await apiFetch<{ api: ApiConnectionPublic; appliedCount: number }>(
        '/api/apis/role/ceo/clone-all',
        {
          method: 'POST',
          body: JSON.stringify({
            providerType: quickDraft.providerType,
            modelName: quickDraft.modelName.trim() || PROVIDER_DEFAULTS[quickDraft.providerType].model,
            baseUrl: quickDraft.baseUrl.trim() || PROVIDER_DEFAULTS[quickDraft.providerType].baseUrl,
            ...(cleanKey ? { apiKey: cleanKey } : {}),
            enabled: true,
          }),
        },
      );
      if (res.api.health === 'healthy') {
        setQuickFeedback({
          type: 'success',
          message: `Verified (${res.api.modelName}, ${res.api.latencyMs}ms) and connected all ${res.appliedCount} roles (CEO, Manager, Worker 1–3).`,
        });
        setQuickDraft((prev) => ({ ...prev, apiKey: '' }));
      } else {
        setQuickFeedback({
          type: 'error',
          message: `Connection check failed: ${res.api.lastError || 'Check API key, model, or Base URL.'}`,
        });
      }
      for (const cfg of ROLE_CONFIGS) {
        dirtyRolesRef.current[cfg.role] = false;
      }
      await loadApis({ forceSyncRoles: ROLE_CONFIGS.map((c) => c.role) });
    } catch (err) {
      setQuickFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to connect all roles.',
      });
    } finally {
      setQuickConnecting(false);
    }
  }

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-zinc-900 dark:text-white">
            API Connections
          </h2>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-0.5">
            Configure the 5 role APIs below. Each role calls only its own configured key.
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          <div
            role="group"
            aria-label="API view mode"
            className="inline-flex items-center p-0.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-xs"
          >
            <button
              type="button"
              onClick={() => setSubTab('apis')}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors cursor-pointer ${
                subTab === 'apis'
                  ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-white shadow-xs'
                  : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
              }`}
            >
              API Setup
            </button>
            <button
              type="button"
              onClick={() => setSubTab('team')}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors cursor-pointer ${
                subTab === 'team'
                  ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-white shadow-xs'
                  : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
              }`}
            >
              Role Status
            </button>
          </div>

          {subTab === 'apis' && (
            <button
              type="button"
              onClick={handleRefreshAll}
              disabled={refreshingAll || summary.connected === 0}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-zinc-700 dark:text-zinc-200 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50 rounded-lg cursor-pointer whitespace-nowrap"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${refreshingAll ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              Test All
            </button>
          )}
        </div>
      </div>

      {subTab === 'team' ? (
        <AgentsView liveSignal={agentSignal} embedded />
      ) : (
        <>

      {/* Inline status summary */}
      <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600 dark:text-slate-400 tabular-nums">
        <span>
          <strong className="text-slate-900 dark:text-white">5</strong> Roles
        </span>
        <span aria-hidden="true">·</span>
        <span>
          <strong className="text-emerald-600 dark:text-emerald-400">{summary.connected}</strong>{' '}
          Connected
        </span>
        {summary.disabled > 0 && (
          <>
            <span aria-hidden="true">·</span>
            <span>{summary.disabled} Disabled</span>
          </>
        )}
        {summary.unhealthy > 0 && (
          <>
            <span aria-hidden="true">·</span>
            <span className="text-red-600 dark:text-red-400">{summary.unhealthy} Issues</span>
          </>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="text-sm text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-lg px-4 py-3"
        >
          {error}
        </div>
      )}

      {/* Quick Connect: 1 key for all 5 roles */}
      <section
        aria-labelledby="heading-quick-connect"
        className="bg-slate-50/80 dark:bg-slate-900/90 border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-6 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3
              id="heading-quick-connect"
              className="text-base font-semibold text-slate-900 dark:text-white"
            >
              Quick Connect · 1 Key for All 5 Roles
            </h3>
            <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 mt-0.5">
              Paste one API key (Gemini, OpenAI, Groq, Anthropic, etc.) to verify and connect CEO, Manager, and Workers 1–3 in one click.
            </p>
          </div>
          {summary.connected === 5 && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400 shrink-0">
              <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
              All 5 roles ready
            </span>
          )}
        </div>

        <form onSubmit={handleQuickConnectAll} className="grid grid-cols-1 md:grid-cols-2 gap-3.5 items-end">
          <div>
            <label
              htmlFor="quick-provider"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
            >
              Provider (auto-detects from key)
            </label>
            <select
              id="quick-provider"
              value={quickDraft.providerType}
              onChange={(e) => {
                const nextProvider = e.target.value as ProviderType;
                setQuickFeedback(null);
                setQuickDraft((prev) => ({
                  ...prev,
                  providerType: nextProvider,
                  baseUrl: PROVIDER_DEFAULTS[nextProvider].baseUrl,
                  modelName: PROVIDER_DEFAULTS[nextProvider].model,
                }));
              }}
              className="w-full px-3 py-2 text-xs sm:text-sm bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
            >
              {Object.entries(PROVIDER_DEFAULTS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label
                htmlFor="quick-model"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Model
              </label>
              {PROVIDER_DEFAULTS[quickDraft.providerType].suggestions.length > 0 && (
                <button
                  type="button"
                  onClick={() => setQuickCustomModel((v) => !v)}
                  className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                >
                  {quickCustomModel ||
                  !PROVIDER_DEFAULTS[quickDraft.providerType].suggestions.includes(quickDraft.modelName)
                    ? 'Preset list'
                    : 'Custom ID'}
                </button>
              )}
            </div>
            {PROVIDER_DEFAULTS[quickDraft.providerType].suggestions.length > 0 &&
            !quickCustomModel &&
            PROVIDER_DEFAULTS[quickDraft.providerType].suggestions.includes(quickDraft.modelName) ? (
              <select
                id="quick-model"
                value={quickDraft.modelName}
                onChange={(e) => {
                  if (e.target.value === '__custom__') {
                    setQuickCustomModel(true);
                  } else {
                    setQuickDraft((prev) => ({ ...prev, modelName: e.target.value }));
                  }
                }}
                className="w-full px-3 py-2 text-xs sm:text-sm font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
              >
                {PROVIDER_DEFAULTS[quickDraft.providerType].suggestions.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
                <option value="__custom__">Custom model ID...</option>
              </select>
            ) : (
              <input
                id="quick-model"
                required
                value={quickDraft.modelName}
                onChange={(e) => setQuickDraft((prev) => ({ ...prev, modelName: e.target.value }))}
                placeholder={PROVIDER_DEFAULTS[quickDraft.providerType].model || 'Enter model ID'}
                className="w-full px-3 py-2 text-xs sm:text-sm font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
              />
            )}
          </div>

          <div>
            <label
              htmlFor="quick-baseurl"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
            >
              Base URL
            </label>
            <input
              id="quick-baseurl"
              required
              value={quickDraft.baseUrl}
              onChange={(e) => setQuickDraft((prev) => ({ ...prev, baseUrl: e.target.value }))}
              placeholder="https://..."
              className="w-full px-3 py-2 text-xs sm:text-sm font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
            />
          </div>

          <div>
            <label
              htmlFor="quick-apikey"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
            >
              API Key
            </label>
            {quickDraft.providerType === 'ollama' ? (
              <input
                id="quick-apikey"
                type="text"
                disabled
                value="Local Ollama (no key needed)"
                className="w-full px-3 py-2 text-xs text-slate-500 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg"
              />
            ) : (
              <div className="relative">
                <input
                  id="quick-apikey"
                  type={quickDraft.showKey ? 'text' : 'password'}
                  value={quickDraft.apiKey}
                  onChange={(e) => handleQuickKeyChange(e.target.value)}
                  placeholder={PROVIDER_DEFAULTS[quickDraft.providerType].keyHint || 'Paste API key'}
                  className="w-full px-3 py-2 pr-9 text-xs sm:text-sm font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                />
                <button
                  type="button"
                  aria-label={quickDraft.showKey ? 'Hide Quick Connect key' : 'Show Quick Connect key'}
                  onClick={() => setQuickDraft((prev) => ({ ...prev, showKey: !prev.showKey }))}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                >
                  {quickDraft.showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            )}
          </div>

          <div className="md:col-span-2 flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-200/80 dark:border-slate-800">
            <span className="text-xs text-slate-500 dark:text-slate-400">
              Want different providers per role? Customize individual cards below anytime.
            </span>
            <button
              type="submit"
              disabled={quickConnecting || applyingAllRole !== null}
              className="px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-lg cursor-pointer whitespace-nowrap"
            >
              {quickConnecting ? 'Verifying & Connecting…' : 'Connect All 5 Roles'}
            </button>
          </div>
        </form>

        {quickFeedback && (
          <div
            role={quickFeedback.type === 'error' ? 'alert' : 'status'}
            className={`text-xs rounded-lg px-3.5 py-2.5 border ${
              quickFeedback.type === 'success'
                ? 'text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-900'
                : 'text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-900'
            }`}
          >
            {quickFeedback.message}
          </div>
        )}
      </section>

      {loading ? (
        <div className="space-y-4">
          {ROLE_CONFIGS.map((cfg) => (
            <div
              key={cfg.role}
              className="h-44 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl animate-pulse"
            />
          ))}
        </div>
      ) : (
        <div className="space-y-5">
          {ROLE_CONFIGS.map((cfg) => {
            const existing = apis.find((a) => a.apiRole === cfg.role) ?? null;
            const draft = drafts[cfg.role];
            const fb = roleFeedback[cfg.role];
            const isSaving = savingRole === cfg.role;
            const isTesting = testingRole === cfg.role;
            const liveModels =
              existing && existing.providerType === draft.providerType ? existing.availableModels : [];
            const suggestions = Array.from(
              new Set([...PROVIDER_DEFAULTS[draft.providerType].suggestions, ...liveModels]),
            );
            const switchingProvider = Boolean(existing && existing.providerType !== draft.providerType);
            const canTest =
              Boolean(existing) ||
              draft.providerType === 'ollama' ||
              Boolean(sanitizeApiKey(draft.apiKey));

            const healthLabel = !existing
              ? 'Not connected'
              : !existing.enabled || existing.status === 'disabled'
                ? 'Disabled'
                : existing.health === 'healthy'
                  ? `Healthy (${existing.latencyMs}ms)`
                  : existing.health === 'unhealthy'
                    ? 'Unhealthy'
                    : 'Saved (not tested)';

            return (
              <section
                key={cfg.role}
                aria-labelledby={`heading-${cfg.role}`}
                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-6 space-y-4"
              >
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div>
                    <h3
                      id={`heading-${cfg.role}`}
                      className="text-base font-semibold text-slate-900 dark:text-white"
                    >
                      {cfg.title}
                    </h3>
                    <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 mt-0.5">
                      {cfg.description}
                    </p>
                  </div>

                  {/* Connection Health Status */}
                  <div className="flex items-center gap-3 shrink-0">
                    <span
                      className={`inline-flex items-center gap-1.5 text-xs font-medium tabular-nums ${
                        !existing || !existing.enabled
                          ? 'text-slate-500 dark:text-slate-400'
                          : existing.health === 'healthy'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : existing.health === 'unhealthy'
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-blue-600 dark:text-blue-400'
                      }`}
                    >
                      {existing?.health === 'healthy' && existing.enabled && (
                        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      {existing?.health === 'unhealthy' && existing.enabled && (
                        <XCircle className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      {healthLabel}
                    </span>

                    {existing && (
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleToggleEnable(existing, cfg.role)}
                          className="px-2 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded cursor-pointer"
                        >
                          {existing.enabled ? 'Disable' : 'Enable'}
                        </button>
                        <button
                          type="button"
                          aria-label={`Disconnect ${cfg.title}`}
                          onClick={() => handleRemoveRole(existing, cfg.role)}
                          className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 rounded cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                <form
                  onSubmit={(e) => handleSaveRole(cfg.role, cfg.title, e)}
                  className="grid grid-cols-1 md:grid-cols-2 gap-3.5 items-end"
                >
                  {/* Provider selection */}
                  <div>
                    <label
                      htmlFor={`provider-${cfg.role}`}
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                    >
                      Provider
                    </label>
                    <select
                      id={`provider-${cfg.role}`}
                      value={draft.providerType}
                      onChange={(e) =>
                        handleProviderChange(cfg.role, e.target.value as ProviderType)
                      }
                      className="w-full px-3 py-2 text-xs sm:text-sm bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                    >
                      {Object.entries(PROVIDER_DEFAULTS).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Model selection */}
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label
                        htmlFor={`model-${cfg.role}`}
                        className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                      >
                        Model
                      </label>
                      {suggestions.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setCustomModelRoles((prev) => ({
                              ...prev,
                              [cfg.role]: !prev[cfg.role],
                            }))
                          }
                          className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                        >
                          {customModelRoles[cfg.role] || !suggestions.includes(draft.modelName)
                            ? 'Preset list'
                            : 'Custom ID'}
                        </button>
                      )}
                    </div>
                    {suggestions.length > 0 &&
                    !customModelRoles[cfg.role] &&
                    suggestions.includes(draft.modelName) ? (
                      <select
                        id={`model-${cfg.role}`}
                        value={draft.modelName}
                        onChange={(e) => {
                          if (e.target.value === '__custom__') {
                            setCustomModelRoles((prev) => ({ ...prev, [cfg.role]: true }));
                          } else {
                            updateDraft(cfg.role, { modelName: e.target.value });
                          }
                        }}
                        className="w-full px-3 py-2 text-xs sm:text-sm font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                      >
                        {suggestions.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                        <option value="__custom__">Custom model ID...</option>
                      </select>
                    ) : (
                      <input
                        id={`model-${cfg.role}`}
                        required
                        value={draft.modelName}
                        onChange={(e) => updateDraft(cfg.role, { modelName: e.target.value })}
                        placeholder={PROVIDER_DEFAULTS[draft.providerType].model || 'Enter model ID'}
                        className="w-full px-3 py-2 text-xs sm:text-sm font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                      />
                    )}
                  </div>

                  {/* Base URL */}
                  <div>
                    <label
                      htmlFor={`baseurl-${cfg.role}`}
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                    >
                      Base URL
                    </label>
                    <input
                      id={`baseurl-${cfg.role}`}
                      required
                      value={draft.baseUrl}
                      onChange={(e) => updateDraft(cfg.role, { baseUrl: e.target.value })}
                      placeholder="https://..."
                      className="w-full px-3 py-2 text-xs sm:text-sm font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                    />
                  </div>

                  {/* API key field with clear role-specific label */}
                  <div>
                    <label
                      htmlFor={`key-${cfg.role}`}
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                    >
                      {cfg.keyLabel}
                    </label>
                    {draft.providerType === 'ollama' ? (
                      <input
                        id={`key-${cfg.role}`}
                        type="text"
                        disabled
                        value="Local Ollama (no key needed)"
                        className="w-full px-3 py-2 text-xs text-slate-500 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg"
                      />
                    ) : (
                      <div className="relative">
                        <input
                          id={`key-${cfg.role}`}
                          type={draft.showKey ? 'text' : 'password'}
                          required={!existing || switchingProvider}
                          value={draft.apiKey}
                          onChange={(e) => handleKeyInput(cfg.role, e.target.value)}
                          placeholder={
                            existing?.keyLast4 && !switchingProvider
                              ? `Saved (••••${existing.keyLast4}) — paste to replace`
                              : PROVIDER_DEFAULTS[draft.providerType].keyHint || 'Paste API key'
                          }
                          className="w-full px-3 py-2 pr-9 text-xs sm:text-sm font-mono bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100"
                        />
                        <button
                          type="button"
                          aria-label={draft.showKey ? `Hide ${cfg.title} key` : `Show ${cfg.title} key`}
                          onClick={() => updateDraft(cfg.role, { showKey: !draft.showKey }, false)}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                        >
                          {draft.showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Role metadata + Test, Apply All & Save buttons */}
                  <div className="md:col-span-2 flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
                    <div className="text-xs text-slate-500 dark:text-slate-400 font-mono truncate">
                      {existing ? (
                        <>
                          Active: {existing.providerType} · {existing.modelName}
                          {existing.keyLast4 ? ` · ••••${existing.keyLast4}` : ''} · {existing.requestCount} requests
                          {existing.availableModels.length > 1
                            ? ` · ${existing.availableModels.length} models`
                            : ''}
                        </>
                      ) : (
                        <>No API saved for this role yet.</>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={!canTest || isTesting || isSaving || applyingAllRole !== null}
                        onClick={() => handleApplyToAllRoles(cfg.role, cfg.title)}
                        className="px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 rounded-lg cursor-pointer whitespace-nowrap"
                      >
                        {applyingAllRole === cfg.role ? 'Applying...' : 'Apply to All 5 Roles'}
                      </button>
                      <button
                        type="button"
                        disabled={!canTest || isTesting || isSaving || applyingAllRole !== null}
                        onClick={() => handleTestRole(cfg.role, cfg.title)}
                        className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 rounded-lg cursor-pointer whitespace-nowrap"
                      >
                        {isTesting ? 'Testing...' : 'Test Connection'}
                      </button>
                      <button
                        type="submit"
                        disabled={isSaving || isTesting || applyingAllRole !== null}
                        className="px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-lg cursor-pointer whitespace-nowrap"
                      >
                        {isSaving
                          ? 'Saving...'
                          : existing
                            ? 'Save / Reconnect'
                            : 'Save & Connect'}
                      </button>
                    </div>
                  </div>
                </form>

                {(fb || existing?.lastError) && (
                  <div
                    role={fb?.type === 'error' || (!fb && existing?.lastError) ? 'alert' : 'status'}
                    className={`text-xs rounded-lg px-3.5 py-2.5 border ${
                      fb?.type === 'success'
                        ? 'text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-900'
                        : 'text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-900'
                    }`}
                  >
                    {fb?.message ?? existing?.lastError}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
        </>
      )}
    </div>
  );
}
