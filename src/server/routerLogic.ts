import type { ApiHealth, ApiRole, ApiStatus, ProviderType } from '../shared/types.ts';

export const FIXED_API_ROLES: readonly ApiRole[] = [
  'ceo',
  'manager',
  'worker_1',
  'worker_2',
  'worker_3',
] as const;

export const ROLE_LABELS: Record<ApiRole, string> = {
  ceo: 'CEO',
  manager: 'Manager',
  worker_1: 'Worker 1',
  worker_2: 'Worker 2',
  worker_3: 'Worker 3',
};

export function isValidApiRole(value: unknown): value is ApiRole {
  return (
    typeof value === 'string' &&
    (FIXED_API_ROLES as readonly string[]).includes(value.trim().toLowerCase())
  );
}

export function missingRoleApiMessage(role: ApiRole): string {
  return `${ROLE_LABELS[role]} API is not connected. Add its API key in APIs.`;
}

export interface RoutableConnection {
  id: string;
  apiRole?: ApiRole | null;
  name: string;
  providerType: ProviderType;
  baseUrl: string;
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
  costPer1kTokens: number;
  inFlight: number;
}

export interface RoutingCriteria {
  requiredCapability?: string;
  preferredTier?: 'balanced' | 'quality' | 'speed' | 'local-first';
  excludeConnectionIds?: string[];
  nowMs?: number;
}

export function isConnectionEligible(
  conn: RoutableConnection,
  criteria: RoutingCriteria = {},
): boolean {
  if (!conn.enabled) return false;
  if (conn.status === 'disabled' || conn.status === 'unhealthy') return false;
  if (conn.health === 'unhealthy') return false;
  if (criteria.excludeConnectionIds?.includes(conn.id)) return false;

  const now = criteria.nowMs ?? Date.now();
  if (conn.rateLimitState === 'cooldown' && conn.cooldownUntil) {
    const untilMs = Date.parse(conn.cooldownUntil);
    if (!Number.isNaN(untilMs) && untilMs > now) {
      return false;
    }
  }
  if (conn.rateLimitState === 'limited' && conn.cooldownUntil) {
    const untilMs = Date.parse(conn.cooldownUntil);
    if (!Number.isNaN(untilMs) && untilMs > now) {
      return false;
    }
  }

  if (conn.quotaLimit > 0 && conn.quotaUsed >= conn.quotaLimit) {
    return false;
  }

  return true;
}

/**
 * Strict fixed-role selector: only returns a connection explicitly registered
 * for the requested role (`ceo`, `manager`, `worker_1`, `worker_2`, `worker_3`).
 * Never falls back to another role's API.
 */
export function selectConnectionForRole(
  connections: RoutableConnection[],
  role: ApiRole,
): RoutableConnection | null {
  const match = connections.find((c) => c.apiRole === role);
  if (!match || !match.enabled || match.status === 'disabled') {
    return null;
  }
  return match;
}

export function computeConnectionScore(
  conn: RoutableConnection,
  criteria: RoutingCriteria = {},
): number {
  let score = 0;

  score += Math.min(100, Math.max(0, conn.priority)) * 2.5;
  score += Math.min(100, Math.max(0, conn.weight)) * 1.2;

  if (conn.health === 'healthy') score += 80;
  else if (conn.health === 'unknown') score += 45;
  else if (conn.health === 'degraded') score -= 40;

  if (criteria.requiredCapability) {
    const req = criteria.requiredCapability.toLowerCase();
    const caps = conn.capabilities.map((c) => c.toLowerCase());
    if (caps.includes(req)) {
      score += 90;
    } else if (caps.includes('general') || caps.includes('text')) {
      score += 20;
    } else {
      score -= 35;
    }
  }

  const tier = criteria.preferredTier ?? 'balanced';
  if (tier === 'local-first' && conn.providerType === 'ollama') {
    score += 140;
  } else if (tier === 'speed') {
    score -= Math.min(80, conn.latencyMs / 40);
  } else if (tier === 'quality') {
    if (
      conn.capabilities.includes('reasoning') ||
      conn.capabilities.includes('architecture') ||
      conn.capabilities.includes('coding')
    ) {
      score += 45;
    }
  }

  score -= conn.inFlight * 55;
  score -= Math.min(60, conn.latencyMs / 80);
  score -= Math.min(120, conn.errorCount * 15);
  score -= Math.min(25, conn.costPer1kTokens * 200);

  return score;
}

export function selectBestConnection(
  connections: RoutableConnection[],
  criteria: RoutingCriteria = {},
): RoutableConnection | null {
  const eligible = connections.filter((c) => isConnectionEligible(c, criteria));
  if (eligible.length === 0) return null;

  let best = eligible[0];
  let bestScore = computeConnectionScore(best, criteria);

  for (let i = 1; i < eligible.length; i++) {
    const candidate = eligible[i];
    const candidateScore = computeConnectionScore(candidate, criteria);
    if (candidateScore > bestScore) {
      best = candidate;
      bestScore = candidateScore;
    }
  }

  return best;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }

  return false;
}

export function validateProviderUrl(
  rawUrl: string,
  providerType: ProviderType,
): { ok: true; normalizedUrl: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'Base URL is required.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid URL format.' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'Only http and https URLs are allowed.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '169.254.169.254' || host === 'metadata.google.internal') {
    return { ok: false, error: 'Metadata addresses are blocked.' };
  }

  if (providerType === 'ollama') {
    return { ok: true, normalizedUrl: parsed.toString().replace(/\/+$/, '') };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'External cloud API endpoints must use https://.' };
  }

  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    return {
      ok: false,
      error: 'Private or loopback addresses are only permitted for local Ollama connections.',
    };
  }

  return { ok: true, normalizedUrl: parsed.toString().replace(/\/+$/, '') };
}

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export const LEGACY_DEPRECATED_GEMINI_MODELS = new Set([
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite',
  'gemini-1.5-flash',
  'gemini-1.5-flash-8b',
  'gemini-1.5-pro',
  'gemini-pro',
]);

export function sanitizeApiKey(raw: string): string {
  let s = raw
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00A0]/g, '')
    .trim()
    .replace(/[\r\n\t]+/g, '');

  // Strip env assignment prefixes like `GROQ_API_KEY=...` or `export GEMINI_API_KEY="..."`
  s = s.replace(/^(?:export\s+)?[A-Z][A-Z0-9_]{1,40}\s*=\s*/, '').trim();

  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'")) ||
    (s.startsWith('`') && s.endsWith('`'))
  ) {
    s = s.slice(1, -1).trim();
  }
  if (/^bearer\s+/i.test(s)) {
    s = s.replace(/^bearer\s+/i, '').trim();
  }
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'")) ||
    (s.startsWith('`') && s.endsWith('`'))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s.replace(/\s+/g, '');
}

export function validateKeyForProvider(
  rawKey: string,
  providerType: ProviderType,
): { ok: true } | { ok: false; error: string } {
  const k = sanitizeApiKey(rawKey);
  if (!k || providerType === 'ollama' || providerType === 'custom') {
    return { ok: true };
  }

  const guessProvider = (): string | null => {
    if (k.startsWith('AIza')) return 'Google Gemini';
    if (k.startsWith('gsk_')) return 'Groq';
    if (k.startsWith('sk-ant-')) return 'Anthropic';
    if (k.startsWith('sk-or-')) return 'OpenRouter';
    if (k.startsWith('tgp_v1_')) return 'Together AI';
    if (k.startsWith('sk-proj-')) return 'OpenAI';
    if (k.startsWith('sk-')) return 'OpenAI / DeepSeek';
    return null;
  };

  const detected = guessProvider();
  if (!detected) return { ok: true };

  if (providerType === 'gemini' && !k.startsWith('AIza')) {
    return {
      ok: false,
      error: `This looks like a ${detected} key, not a Google Gemini key (AIza...). Change Provider or paste your Gemini key.`,
    };
  }
  if (providerType === 'groq' && !k.startsWith('gsk_')) {
    return {
      ok: false,
      error: `This looks like a ${detected} key, not a Groq key (gsk_...). Change Provider or paste your Groq key.`,
    };
  }
  if (providerType === 'anthropic' && !k.startsWith('sk-ant-')) {
    return {
      ok: false,
      error: `This looks like a ${detected} key, not an Anthropic key (sk-ant-...). Change Provider or paste your Anthropic key.`,
    };
  }
  if (providerType === 'openrouter' && (k.startsWith('AIza') || k.startsWith('gsk_') || k.startsWith('sk-ant-'))) {
    return {
      ok: false,
      error: `This looks like a ${detected} key, not an OpenRouter key (sk-or-...).`,
    };
  }
  if (
    (providerType === 'openai' || providerType === 'deepseek' || providerType === 'mistral' || providerType === 'together') &&
    (k.startsWith('AIza') || k.startsWith('gsk_') || k.startsWith('sk-ant-') || k.startsWith('sk-or-'))
  ) {
    return {
      ok: false,
      error: `This looks like a ${detected} key, which does not match ${providerType}. Change Provider or paste the right key.`,
    };
  }

  return { ok: true };
}

export function resolveOpenAiChatEndpoint(baseUrl: string, providerType: ProviderType): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (clean.endsWith('/chat/completions')) return clean;

  if (providerType === 'groq' || /api\.groq\.com/i.test(clean)) {
    if (clean.endsWith('/openai/v1')) return `${clean}/chat/completions`;
    if (clean.endsWith('/openai')) return `${clean}/v1/chat/completions`;
    if (clean.endsWith('/v1')) return `${clean.slice(0, -3)}/openai/v1/chat/completions`;
    return `${clean}/openai/v1/chat/completions`;
  }

  if (providerType === 'openrouter' || /openrouter\.ai/i.test(clean)) {
    if (clean.endsWith('/api/v1') || clean.endsWith('/v1')) return `${clean}/chat/completions`;
    if (clean.endsWith('/api')) return `${clean}/v1/chat/completions`;
    return `${clean}/api/v1/chat/completions`;
  }

  if (/\/v\d+(?:alpha|beta)?(?:\/openai)?$/i.test(clean) || clean.endsWith('/openai')) {
    return `${clean}/chat/completions`;
  }

  return `${clean}/v1/chat/completions`;
}

export function resolveGeminiGenerateEndpoint(baseUrl: string, model: string): string {
  const raw = (baseUrl.trim() || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  const root = raw.replace(/\/v\d+(?:alpha|beta)?(?:\/models)?$/i, '');
  const cleanModel = (model || DEFAULT_GEMINI_MODEL).replace(/^models\//, '');
  return `${root}/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;
}

export function resolveAnthropicMessagesEndpoint(baseUrl: string): string {
  const raw = (baseUrl.trim() || 'https://api.anthropic.com').replace(/\/+$/, '');
  const root = raw.replace(/\/v1(?:\/messages)?$/i, '');
  return `${root}/v1/messages`;
}

export function resolveOllamaChatEndpoint(baseUrl: string): string {
  const raw = (baseUrl.trim() || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const root = raw.replace(/\/(?:api(?:\/chat|\/tags)?|v1)$/i, '');
  return `${root}/api/chat`;
}

export function resolveModelsEndpoint(baseUrl: string, providerType: ProviderType): string | null {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (!clean) return null;

  if (providerType === 'gemini') {
    return `${clean.replace(/\/v\d+(?:alpha|beta)?(?:\/models)?$/i, '')}/v1beta/models`;
  }
  if (providerType === 'ollama') {
    return `${clean.replace(/\/(?:api(?:\/chat|\/tags)?|v1)$/i, '')}/api/tags`;
  }
  if (providerType === 'anthropic') {
    return `${clean.replace(/\/v1(?:\/messages)?$/i, '')}/v1/models`;
  }

  const chatUrl = resolveOpenAiChatEndpoint(clean, providerType);
  if (!chatUrl) return null;
  if (chatUrl.endsWith('/chat/completions')) {
    return `${chatUrl.slice(0, -'/chat/completions'.length)}/models`;
  }
  return `${clean}/v1/models`;
}

export function extractReadableApiError(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'Unknown provider error.';

  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: string } | string;
      message?: string;
    };
    if (typeof parsed?.error === 'object' && parsed.error?.message) {
      return parsed.error.message;
    }
    if (typeof parsed?.error === 'string' && parsed.error) {
      return parsed.error;
    }
    if (typeof parsed?.message === 'string' && parsed.message) {
      return parsed.message;
    }
  } catch {
    const jsonStart = trimmed.indexOf('{');
    if (jsonStart > 0) {
      try {
        const inner = JSON.parse(trimmed.slice(jsonStart)) as {
          error?: { message?: string };
          message?: string;
        };
        if (inner?.error?.message) return inner.error.message;
        if (inner?.message) return inner.message;
      } catch {
        // fall back to trimmed string
      }
    }
  }

  return trimmed;
}

export function isDeprecatedOrMissingModelError(message: string): boolean {
  return /no longer available|decommissioned|deprecated|not found|not supported for generateContent|does not exist|model_not_found|invalid model|unknown model|do not have access|not permitted|404/i.test(
    message,
  );
}

export function isJsonFormatUnsupportedError(message: string): boolean {
  return /response_format|json_object|json_schema|response_mime_type|responseMimeType|must contain the word ['"]?json['"]?|developer instruction|system instruction/i.test(
    message,
  );
}

export function isTemperatureUnsupportedError(message: string): boolean {
  return /temperature|unsupported_value|unsupported_parameter/i.test(message);
}

export function isNonChatModelId(id: string): boolean {
  return /whisper|tts|embedding|guard|moderation|prompt-guard|safeguard|playai|orpheus|veo|imagen|sora|audio|speech|realtime|transcribe/i.test(
    id,
  );
}

export const PROVIDER_FALLBACK_MODELS: Record<ProviderType, string[]> = {
  gemini: [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'gemini-2.5-flash',
  ],
  groq: [
    'llama-3.3-70b-versatile',
    'llama-3.1-8b-instant',
    'openai/gpt-oss-120b',
    'openai/gpt-oss-20b',
    'meta-llama/llama-4-scout-17b-16e-instruct',
    'qwen/qwen3-32b',
  ],
  openrouter: [
    'openai/gpt-4o-mini',
    'google/gemini-2.5-flash',
    'meta-llama/llama-3.3-70b-instruct',
    'anthropic/claude-sonnet-4',
  ],
  openai: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4.1', 'gpt-4o'],
  anthropic: ['claude-sonnet-4-20250514', 'claude-3-5-haiku-20241022'],
  deepseek: ['deepseek-chat', 'deepseek-reasoner'],
  mistral: ['mistral-small-latest', 'mistral-large-latest'],
  together: ['meta-llama/Llama-3.3-70B-Instruct-Turbo', 'Qwen/Qwen2.5-72B-Instruct-Turbo'],
  ollama: ['llama3.2', 'qwen2.5-coder:7b'],
  custom: [],
};

export function pickFallbackModelsForProvider(
  providerType: ProviderType,
  currentModel: string,
  discoveredModels: string[] = [],
): string[] {
  const cleanCurrent = currentModel.replace(/^models\//, '').trim();
  const cleanDiscovered = discoveredModels
    .map((m) => m.replace(/^models\//, '').trim())
    .filter((m) => {
      if (!m || m === cleanCurrent) return false;
      if (isNonChatModelId(m)) return false;
      if (providerType === 'gemini' && LEGACY_DEPRECATED_GEMINI_MODELS.has(m)) return false;
      return true;
    });

  const preferred = PROVIDER_FALLBACK_MODELS[providerType] ?? [];
  const discoveredPreferred = preferred.filter((p) => cleanDiscovered.includes(p));
  const remainingDiscovered = cleanDiscovered.filter((d) => !discoveredPreferred.includes(d));
  const staticFallbacks = preferred.filter((p) => p !== cleanCurrent);

  // If the provider returned live `/models` for this exact key, prioritize verified working account models first.
  const combined =
    cleanDiscovered.length > 0
      ? [...discoveredPreferred, ...remainingDiscovered]
      : staticFallbacks;

  return Array.from(new Set(combined)).filter((m) => m && m !== cleanCurrent);
}
