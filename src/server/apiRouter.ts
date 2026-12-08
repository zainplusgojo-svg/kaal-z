import { GoogleGenAI } from '@google/genai';
import type { DatabaseSync } from 'node:sqlite';
import { decryptSecret, redactSecrets } from './crypto.ts';
import {
  DEFAULT_GEMINI_MODEL,
  extractReadableApiError,
  isDeprecatedOrMissingModelError,
  isJsonFormatUnsupportedError,
  isNonChatModelId,
  isTemperatureUnsupportedError,
  LEGACY_DEPRECATED_GEMINI_MODELS,
  missingRoleApiMessage,
  pickFallbackModelsForProvider,
  resolveAnthropicMessagesEndpoint,
  resolveModelsEndpoint,
  resolveOllamaChatEndpoint,
  resolveOpenAiChatEndpoint,
  ROLE_LABELS,
  sanitizeApiKey,
  selectConnectionForRole,
  type RoutableConnection,
} from './routerLogic.ts';
import type { ApiConnectionPublic, ApiRole, ProviderType } from '../shared/types.ts';
import { wsHub } from './wsHub.ts';

const inFlightByConnection = new Map<string, number>();

export interface DbApiRow {
  id: string;
  user_id: string;
  api_role: ApiRole | null;
  name: string;
  provider_type: ProviderType;
  base_url: string;
  api_key_enc: string;
  key_last4: string;
  model_name: string;
  available_models_json: string;
  capabilities_json: string;
  enabled: number;
  status: 'connected' | 'disabled' | 'unhealthy' | 'testing';
  health: 'healthy' | 'degraded' | 'unhealthy' | 'unknown';
  rate_limit_state: 'ok' | 'limited' | 'cooldown';
  cooldown_until: string | null;
  quota_used: number;
  quota_limit: number;
  priority: number;
  weight: number;
  latency_ms: number;
  error_count: number;
  request_count: number;
  last_success_at: string | null;
  last_failure_at: string | null;
  last_error: string | null;
  cost_per_1k_tokens: number;
  is_system_managed: number;
  created_at: string;
  updated_at: string;
}

export function rowToPublicApi(row: DbApiRow): ApiConnectionPublic {
  return {
    id: row.id,
    apiRole: row.api_role ?? null,
    name: row.name,
    providerType: row.provider_type,
    baseUrl: row.base_url,
    keyLast4: row.key_last4,
    hasKey: Boolean(row.api_key_enc || row.is_system_managed),
    modelName: row.model_name,
    availableModels: safeParseStringArray(row.available_models_json),
    capabilities: safeParseStringArray(row.capabilities_json),
    enabled: Boolean(row.enabled),
    status: row.status,
    health: row.health,
    rateLimitState: row.rate_limit_state,
    cooldownUntil: row.cooldown_until,
    quotaUsed: row.quota_used,
    quotaLimit: row.quota_limit,
    priority: row.priority,
    weight: row.weight,
    latencyMs: row.latency_ms,
    errorCount: row.error_count,
    requestCount: row.request_count,
    lastSuccessAt: row.last_success_at,
    lastFailureAt: row.last_failure_at,
    lastError: row.last_error,
    costPer1kTokens: row.cost_per_1k_tokens,
    isSystemManaged: Boolean(row.is_system_managed),
    inFlight: inFlightByConnection.get(row.id) ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function safeParseStringArray(json: string): string[] {
  try {
    const val = JSON.parse(json);
    return Array.isArray(val) ? val.map(String) : [];
  } catch {
    return [];
  }
}

export interface RoleExecutionRequest {
  userId: string;
  role: ApiRole;
  systemPrompt: string;
  userPrompt: string;
  jsonMode?: boolean;
  timeoutMs?: number;
}

export interface ExecutionResult {
  text: string;
  connectionId: string;
  connectionName: string;
  apiRole: ApiRole;
  providerType: ProviderType;
  modelName: string;
  latencyMs: number;
  tokensEstimated: number;
}

function getUserConnections(db: DatabaseSync, userId: string): DbApiRow[] {
  return db
    .prepare('SELECT * FROM api_connections WHERE user_id = ? ORDER BY updated_at DESC, created_at ASC')
    .all(userId) as unknown as DbApiRow[];
}

function toRoutable(row: DbApiRow): RoutableConnection {
  return {
    id: row.id,
    apiRole: row.api_role ?? null,
    name: row.name,
    providerType: row.provider_type,
    baseUrl: row.base_url,
    modelName: row.model_name,
    availableModels: safeParseStringArray(row.available_models_json),
    capabilities: safeParseStringArray(row.capabilities_json),
    enabled: Boolean(row.enabled),
    status: row.status,
    health: row.health,
    rateLimitState: row.rate_limit_state,
    cooldownUntil: row.cooldown_until,
    quotaUsed: row.quota_used,
    quotaLimit: row.quota_limit,
    priority: row.priority,
    weight: row.weight,
    latencyMs: row.latency_ms,
    errorCount: row.error_count,
    costPer1kTokens: row.cost_per_1k_tokens,
    inFlight: inFlightByConnection.get(row.id) ?? 0,
  };
}

function getRowApiKey(row: DbApiRow): string {
  const raw = row.is_system_managed
    ? process.env.GEMINI_API_KEY ?? ''
    : row.api_key_enc
      ? decryptSecret(row.api_key_enc)
      : '';
  return sanitizeApiKey(raw);
}

export async function fetchProviderModels(
  providerType: ProviderType,
  baseUrl: string,
  rawApiKey: string,
  timeoutMs = 10000,
): Promise<string[]> {
  const apiKey = sanitizeApiKey(rawApiKey);
  const endpoint = resolveModelsEndpoint(baseUrl, providerType);
  if (!endpoint) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (providerType === 'gemini') {
      if (!apiKey) return [];
      const res = await fetch(`${endpoint}?key=${encodeURIComponent(apiKey)}&pageSize=100`, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
      };
      const names = (data.models ?? [])
        .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => (m.name ?? '').replace(/^models\//, ''))
        .filter((n) => n && !LEGACY_DEPRECATED_GEMINI_MODELS.has(n));
      return Array.from(new Set(names)).slice(0, 60);
    }

    if (providerType === 'ollama') {
      const res = await fetch(endpoint, { signal: controller.signal });
      if (!res.ok) return [];
      const data = (await res.json()) as { models?: Array<{ name?: string }> };
      return Array.from(new Set((data.models ?? []).map((m) => m.name ?? '').filter(Boolean))).slice(0, 60);
    }

    if (providerType === 'anthropic') {
      if (!apiKey) return [];
      const res = await fetch(endpoint, {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      if (!res.ok) return [];
      const data = (await res.json()) as { data?: Array<{ id?: string }> };
      return Array.from(new Set((data.data ?? []).map((m) => m.id ?? '').filter(Boolean))).slice(0, 60);
    }

    if (!apiKey) return [];
    const res = await fetch(endpoint, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        ...(providerType === 'openrouter'
          ? { 'HTTP-Referer': 'http://localhost:3000', 'X-Title': 'Kaal Z' }
          : {}),
      },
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

async function invokeSingleProvider(
  row: DbApiRow,
  req: {
    systemPrompt: string;
    userPrompt: string;
    jsonMode?: boolean;
    timeoutMs: number;
    overrideModel?: string;
    isHealthCheck?: boolean;
  },
): Promise<{ text: string; tokensEstimated: number; modelUsed: string }> {
  const apiKey = getRowApiKey(row);
  const targetModel =
    (req.overrideModel ?? row.model_name) || (row.provider_type === 'gemini' ? DEFAULT_GEMINI_MODEL : '');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs);

  try {
    if (row.provider_type === 'gemini') {
      if (!apiKey) {
        throw new Error('Gemini API key is missing.');
      }
      const cleanModel = (targetModel || DEFAULT_GEMINI_MODEL).replace(/^models\//, '');
      const cleanBase = row.base_url.trim().replace(/\/+$/, '').replace(/\/v\d+(?:alpha|beta)?(?:\/models)?$/i, '');
      const useCustomBase =
        Boolean(cleanBase) && cleanBase !== 'https://generativelanguage.googleapis.com';

      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: {
          ...(useCustomBase ? { baseUrl: cleanBase } : {}),
          timeout: req.timeoutMs,
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });

      const callGemini = async (useJson: boolean, useSys: boolean) => {
        const contents = useSys ? req.userPrompt : `${req.systemPrompt}\n\n${req.userPrompt}`;
        const response = await ai.models.generateContent({
          model: cleanModel,
          contents,
          config: {
            abortSignal: controller.signal,
            ...(req.isHealthCheck ? {} : { maxOutputTokens: 8192 }),
            ...(useSys ? { systemInstruction: req.systemPrompt } : {}),
            ...(useJson ? { responseMimeType: 'application/json' } : {}),
          },
        });
        return (response.text ?? '').trim();
      };

      let text = '';
      try {
        text = await callGemini(Boolean(req.jsonMode && !req.isHealthCheck), Boolean(req.systemPrompt && !req.isHealthCheck));
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        const readable = extractReadableApiError(rawErr);
        if (isJsonFormatUnsupportedError(readable) && (req.jsonMode || req.systemPrompt)) {
          try {
            text = await callGemini(false, Boolean(req.systemPrompt));
          } catch (err2) {
            const readable2 = extractReadableApiError(err2 instanceof Error ? err2.message : String(err2));
            if (isJsonFormatUnsupportedError(readable2) && req.systemPrompt) {
              text = await callGemini(false, false);
            } else {
              throw new Error(readable2);
            }
          }
        } else {
          throw new Error(readable);
        }
      }

      if (!text) {
        throw new Error('Gemini returned an empty response.');
      }
      const tokensEstimated = Math.ceil((req.systemPrompt.length + req.userPrompt.length + text.length) / 4);
      return { text, tokensEstimated, modelUsed: cleanModel };
    }

    if (row.provider_type === 'ollama') {
      const endpoint = resolveOllamaChatEndpoint(row.base_url);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: targetModel,
          stream: false,
          ...(req.jsonMode ? { format: 'json' } : {}),
          messages: req.isHealthCheck
            ? [{ role: 'user', content: req.userPrompt }]
            : [
                { role: 'system', content: req.systemPrompt },
                { role: 'user', content: req.userPrompt },
              ],
        }),
      });
      const rawBody = await res.text();
      if (!res.ok) {
        throw new Error(`Ollama HTTP ${res.status}: ${extractReadableApiError(rawBody).slice(0, 220)}`);
      }
      const data = JSON.parse(rawBody) as {
        message?: { content?: string };
        response?: string;
        eval_count?: number;
        prompt_eval_count?: number;
      };
      const text = (data.message?.content ?? data.response ?? '').trim();
      if (!text) throw new Error('Ollama returned an empty response.');
      const tokensEstimated =
        (data.eval_count ?? 0) + (data.prompt_eval_count ?? 0) ||
        Math.ceil((req.systemPrompt.length + req.userPrompt.length + text.length) / 4);
      return { text, tokensEstimated, modelUsed: targetModel };
    }

    if (row.provider_type === 'anthropic') {
      if (!apiKey) throw new Error('Anthropic API key is missing.');
      const endpoint = resolveAnthropicMessagesEndpoint(row.base_url);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: targetModel,
          max_tokens: req.isHealthCheck ? 32 : 8192,
          ...(req.systemPrompt && !req.isHealthCheck ? { system: req.systemPrompt } : {}),
          messages: [{ role: 'user', content: req.userPrompt }],
        }),
      });
      const rawBody = await res.text();
      if (!res.ok) {
        throw new Error(`Anthropic HTTP ${res.status}: ${extractReadableApiError(rawBody).slice(0, 220)}`);
      }
      const data = JSON.parse(rawBody) as {
        content?: Array<{ type: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const text =
        data.content
          ?.filter((b) => b.type === 'text' && b.text)
          .map((b) => b.text)
          .join('\n')
          .trim() ?? '';
      if (!text) throw new Error('Anthropic returned an empty response.');
      const tokensEstimated =
        (data.usage?.input_tokens ?? 0) + (data.usage?.output_tokens ?? 0) ||
        Math.ceil(text.length / 4);
      return { text, tokensEstimated, modelUsed: targetModel };
    }

    // OpenAI and OpenAI-compatible providers (openai, groq, openrouter, mistral, together, deepseek, custom)
    if (!apiKey) throw new Error(`${row.provider_type} API key is missing.`);
    const endpoint = resolveOpenAiChatEndpoint(row.base_url, row.provider_type);
    if (!endpoint) throw new Error(`Base URL is missing for ${row.provider_type}.`);

    const sendChat = async (useJsonFormat: boolean, includeTemp: boolean, includeMaxTokens: boolean) => {
      const payload: Record<string, unknown> = {
        model: targetModel,
        messages: req.isHealthCheck
          ? [{ role: 'user', content: req.userPrompt }]
          : [
              { role: 'system', content: req.systemPrompt },
              { role: 'user', content: req.userPrompt },
            ],
      };
      if (includeTemp && !req.isHealthCheck) {
        payload.temperature = req.jsonMode ? 0.2 : 0.35;
      }
      if (includeMaxTokens && !req.isHealthCheck) {
        payload.max_tokens = 8192;
      }
      if (useJsonFormat && !req.isHealthCheck) {
        payload.response_format = { type: 'json_object' };
      }

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
          ...(row.provider_type === 'openrouter'
            ? { 'HTTP-Referer': 'http://localhost:3000', 'X-Title': 'Kaal Z' }
            : {}),
        },
        signal: controller.signal,
        body: JSON.stringify(payload),
      });
      const rawBody = await res.text();
      return { res, rawBody };
    };

    let useJson = Boolean(req.jsonMode && !req.isHealthCheck);
    let includeTemp = !req.isHealthCheck;
    let includeMaxTokens = !req.isHealthCheck;
    let { res, rawBody } = await sendChat(useJson, includeTemp, includeMaxTokens);

    if (!res.ok && res.status === 400) {
      const readableErr = extractReadableApiError(rawBody);
      if (includeMaxTokens && /max_tokens|max_completion_tokens/i.test(readableErr)) {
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
      throw new Error(
        `${row.provider_type} HTTP ${res.status}: ${extractReadableApiError(rawBody).slice(0, 220)}`,
      );
    }

    let data: {
      choices?: Array<{ message?: { content?: string | null } }>;
      usage?: { total_tokens?: number };
    };
    try {
      data = JSON.parse(rawBody);
    } catch {
      throw new Error(
        `${row.provider_type} returned non-JSON response (${rawBody.slice(0, 120)}). Check Base URL.`,
      );
    }

    const text = (data.choices?.[0]?.message?.content ?? '').trim();
    if (!text) throw new Error(`${row.name} returned an empty response.`);
    const tokensEstimated =
      data.usage?.total_tokens ??
      Math.ceil((req.systemPrompt.length + req.userPrompt.length + text.length) / 4);
    return { text, tokensEstimated, modelUsed: targetModel };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Strictly executes a prompt using ONLY the API connection assigned to `req.role`.
 * If that role's API is missing or disabled, throws a clear role-specific message
 * and never falls back to another role's API.
 */
export async function executeForRole(
  db: DatabaseSync,
  req: RoleExecutionRequest,
): Promise<ExecutionResult> {
  const timeoutMs = req.timeoutMs ?? 60000;
  const rows = getUserConnections(db, req.userId);
  const routable = rows.map(toRoutable);
  const chosen = selectConnectionForRole(routable, req.role);

  if (!chosen) {
    throw new Error(missingRoleApiMessage(req.role));
  }

  let row = rows.find((r) => r.id === chosen.id)!;
  let lastErr: Error | null = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      if (!lastErr || !/429|503|UNAVAILABLE|RESOURCE_EXHAUSTED|timeout|high demand/i.test(lastErr.message)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }

    inFlightByConnection.set(row.id, (inFlightByConnection.get(row.id) ?? 0) + 1);
    const started = Date.now();

    try {
      let result: { text: string; tokensEstimated: number; modelUsed: string };
      try {
        result = await invokeSingleProvider(row, {
          systemPrompt: req.systemPrompt,
          userPrompt: req.userPrompt,
          jsonMode: req.jsonMode,
          timeoutMs,
        });
      } catch (firstErr) {
        const msg = extractReadableApiError(firstErr instanceof Error ? firstErr.message : String(firstErr));
        const knownModels = safeParseStringArray(row.available_models_json);
        const fallbacks = pickFallbackModelsForProvider(row.provider_type, row.model_name, knownModels).slice(0, 2);
        if (isDeprecatedOrMissingModelError(msg) && fallbacks.length > 0) {
          let recovered: { text: string; tokensEstimated: number; modelUsed: string } | null = null;
          for (const candidate of fallbacks) {
            try {
              recovered = await invokeSingleProvider(row, {
                systemPrompt: req.systemPrompt,
                userPrompt: req.userPrompt,
                jsonMode: req.jsonMode,
                timeoutMs,
                overrideModel: candidate,
              });
              break;
            } catch {
              // try next fallback candidate
            }
          }
          if (!recovered) throw firstErr;
          result = recovered;
          db.prepare('UPDATE api_connections SET model_name = ?, updated_at = ? WHERE id = ?').run(
            recovered.modelUsed,
            new Date().toISOString(),
            row.id,
          );
          row = { ...row, model_name: recovered.modelUsed };
        } else {
          throw firstErr;
        }
      }

      const latencyMs = Date.now() - started;
      const now = new Date().toISOString();
      const prevLat = row.latency_ms > 0 ? row.latency_ms : latencyMs;
      const smoothedLatency = Math.round(prevLat * 0.6 + latencyMs * 0.4);

      db.prepare(`
        UPDATE api_connections
        SET health = 'healthy',
            status = 'connected',
            rate_limit_state = 'ok',
            cooldown_until = NULL,
            latency_ms = ?,
            request_count = request_count + 1,
            quota_used = quota_used + ?,
            last_success_at = ?,
            last_error = NULL,
            updated_at = ?
        WHERE id = ?
      `).run(smoothedLatency, result.tokensEstimated, now, now, row.id);

      const updatedRow = db
        .prepare('SELECT * FROM api_connections WHERE id = ?')
        .get(row.id) as unknown as DbApiRow | undefined;
      if (updatedRow) {
        wsHub.emitToUser(req.userId, 'api:update', rowToPublicApi(updatedRow));
      }

      return {
        text: result.text,
        connectionId: row.id,
        connectionName: row.name,
        apiRole: req.role,
        providerType: row.provider_type,
        modelName: result.modelUsed,
        latencyMs,
        tokensEstimated: result.tokensEstimated,
      };
    } catch (err) {
      const latencyMs = Date.now() - started;
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = redactSecrets(extractReadableApiError(rawMsg)).slice(0, 260);
      lastErr = new Error(`${ROLE_LABELS[req.role]} API failed: ${safeMsg}`);

      const now = new Date();
      const isRateLimit = /429|rate.?limit|resource_exhausted|quota/i.test(safeMsg);
      const isTransient = isRateLimit || /503|UNAVAILABLE|timeout|high demand/i.test(safeMsg);
      const nextErrors = row.error_count + 1;
      const nextHealth = isTransient
        ? nextErrors >= 6
          ? 'unhealthy'
          : 'degraded'
        : nextErrors >= 2
          ? 'unhealthy'
          : 'degraded';
      const nextStatus = nextHealth === 'unhealthy' ? 'unhealthy' : 'connected';
      const cooldownUntil = isRateLimit
        ? new Date(now.getTime() + 30_000).toISOString()
        : null;

      db.prepare(`
        UPDATE api_connections
        SET health = ?,
            status = ?,
            rate_limit_state = ?,
            cooldown_until = ?,
            latency_ms = ?,
            error_count = error_count + 1,
            request_count = request_count + 1,
            last_failure_at = ?,
            last_error = ?,
            updated_at = ?
        WHERE id = ?
      `).run(
        nextHealth,
        nextStatus,
        isRateLimit ? 'limited' : 'ok',
        cooldownUntil,
        latencyMs,
        now.toISOString(),
        safeMsg,
        now.toISOString(),
        row.id,
      );

      const updatedRow = db
        .prepare('SELECT * FROM api_connections WHERE id = ?')
        .get(row.id) as unknown as DbApiRow | undefined;
      if (updatedRow) {
        wsHub.emitToUser(req.userId, 'api:update', rowToPublicApi(updatedRow));
      }
    } finally {
      const current = inFlightByConnection.get(row.id) ?? 1;
      if (current <= 1) inFlightByConnection.delete(row.id);
      else inFlightByConnection.set(row.id, current - 1);
    }
  }

  throw lastErr ?? new Error(missingRoleApiMessage(req.role));
}

export async function testApiConnection(
  db: DatabaseSync,
  userId: string,
  connectionId: string,
): Promise<ApiConnectionPublic> {
  const row = db
    .prepare('SELECT * FROM api_connections WHERE id = ? AND user_id = ?')
    .get(connectionId, userId) as unknown as DbApiRow | undefined;

  if (!row) {
    throw new Error('API connection not found.');
  }

  const nowStart = new Date().toISOString();
  db.prepare(`UPDATE api_connections SET status = 'testing', updated_at = ? WHERE id = ?`).run(
    nowStart,
    connectionId,
  );

  const started = Date.now();
  const apiKey = getRowApiKey(row);
  let discoveredModels = await fetchProviderModels(row.provider_type, row.base_url, apiKey, 10000);
  if (discoveredModels.length === 0) {
    discoveredModels = safeParseStringArray(row.available_models_json);
  }

  let effectiveModel = row.model_name;

  try {
    try {
      await invokeSingleProvider(row, {
        systemPrompt: '',
        userPrompt: 'Reply with OK.',
        timeoutMs: 20000,
        isHealthCheck: true,
      });
    } catch (firstErr) {
      const msg = extractReadableApiError(firstErr instanceof Error ? firstErr.message : String(firstErr));
      const candidates = pickFallbackModelsForProvider(row.provider_type, row.model_name, discoveredModels).slice(0, 3);
      if (isDeprecatedOrMissingModelError(msg) && candidates.length > 0) {
        let switchedTo: string | null = null;
        let lastFallbackErr: unknown = firstErr;
        for (const candidate of candidates) {
          try {
            await invokeSingleProvider(row, {
              systemPrompt: '',
              userPrompt: 'Reply with OK.',
              timeoutMs: 20000,
              overrideModel: candidate,
              isHealthCheck: true,
            });
            switchedTo = candidate;
            break;
          } catch (candErr) {
            lastFallbackErr = candErr;
          }
        }
        if (switchedTo) {
          effectiveModel = switchedTo;
        } else {
          throw lastFallbackErr;
        }
      } else if (
        discoveredModels.length > 0 &&
        isDeprecatedOrMissingModelError(msg) &&
        !discoveredModels.includes(row.model_name)
      ) {
        const preview = discoveredModels.slice(0, 6).join(', ');
        throw new Error(`${msg} Try one of your available models: ${preview}`);
      } else {
        throw firstErr;
      }
    }

    const mergedModels = Array.from(new Set([effectiveModel, ...discoveredModels])).slice(0, 80);
    const latencyMs = Date.now() - started;
    const nowDone = new Date().toISOString();
    const updatedName =
      effectiveModel !== row.model_name && row.api_role
        ? `${ROLE_LABELS[row.api_role]} API (${effectiveModel})`
        : row.name;

    db.prepare(`
      UPDATE api_connections
      SET status = ?,
          health = 'healthy',
          rate_limit_state = 'ok',
          cooldown_until = NULL,
          latency_ms = ?,
          model_name = ?,
          name = ?,
          available_models_json = ?,
          last_success_at = ?,
          last_error = NULL,
          updated_at = ?
      WHERE id = ?
    `).run(
      row.enabled ? 'connected' : 'disabled',
      latencyMs,
      effectiveModel,
      updatedName,
      JSON.stringify(mergedModels),
      nowDone,
      nowDone,
      connectionId,
    );
  } catch (err) {
    const latencyMs = Date.now() - started;
    const rawMsg = extractReadableApiError(err instanceof Error ? err.message : String(err));
    const safeMsg = redactSecrets(rawMsg).slice(0, 260);
    const nowErr = new Date();
    const isTransient = /429|503|UNAVAILABLE|RESOURCE_EXHAUSTED|timeout|high demand/i.test(safeMsg);
    const nextErrors = row.error_count + 1;
    const nextHealth = isTransient && nextErrors < 4 ? 'degraded' : 'unhealthy';
    const nextStatus = nextHealth === 'unhealthy' ? 'unhealthy' : row.enabled ? 'connected' : 'disabled';
    const cooldownUntil = isTransient
      ? new Date(nowErr.getTime() + 15_000).toISOString()
      : null;

    db.prepare(`
      UPDATE api_connections
      SET status = ?,
          health = ?,
          rate_limit_state = ?,
          cooldown_until = ?,
          latency_ms = ?,
          available_models_json = ?,
          error_count = error_count + 1,
          last_failure_at = ?,
          last_error = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      nextStatus,
      nextHealth,
      isTransient ? 'cooldown' : 'ok',
      cooldownUntil,
      latencyMs,
      JSON.stringify(Array.from(new Set([row.model_name, ...discoveredModels])).slice(0, 80)),
      nowErr.toISOString(),
      safeMsg,
      nowErr.toISOString(),
      connectionId,
    );
  }

  const refreshed = db
    .prepare('SELECT * FROM api_connections WHERE id = ?')
    .get(connectionId) as unknown as DbApiRow;
  const pub = rowToPublicApi(refreshed);
  wsHub.emitToUser(userId, 'api:update', pub);
  return pub;
}
