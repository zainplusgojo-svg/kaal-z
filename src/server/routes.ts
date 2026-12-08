import express, { type Router } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { type DbApiRow, rowToPublicApi, testApiConnection } from './apiRouter.ts';
import { type AuthenticatedRequest, rateLimitMiddleware, requireAuth } from './auth.ts';
import { decryptSecret, encryptSecret } from './crypto.ts';
import { newId } from './db.ts';
import { processChatMessage, retryProjectExecution } from './orchestrator.ts';
import {
  FIXED_API_ROLES,
  isValidApiRole,
  missingRoleApiMessage,
  ROLE_LABELS,
  sanitizeApiKey,
  validateKeyForProvider,
  validateProviderUrl,
} from './routerLogic.ts';
import { TEAM_ROLE_IDS } from './seed.ts';
import type {
  ActivityLogRecord,
  AgentRecord,
  ApiRole,
  ChatAttachment,
  ChatMessage,
  ConversationRecord,
  ManagerRecord,
  ProjectDetail,
  ProjectRecord,
  ProviderType,
  TaskRecord,
  UserSettings,
} from '../shared/types.ts';
import { sanitizeProjectSlug } from '../client/lib/projectBundler.ts';

function safeJson<T>(str: string | null | undefined, fallback: T): T {
  if (!str) return fallback;
  try {
    return JSON.parse(str) as T;
  } catch {
    return fallback;
  }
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

const ALLOWED_PROVIDERS: ProviderType[] = [
  'gemini',
  'openai',
  'anthropic',
  'ollama',
  'groq',
  'openrouter',
  'mistral',
  'together',
  'deepseek',
  'custom',
];

function agentIdToRole(agentId: string | null): ApiRole | null {
  if (!agentId) return null;
  for (const [role, id] of Object.entries(TEAM_ROLE_IDS) as Array<[ApiRole, string]>) {
    if (id === agentId) return role;
  }
  return null;
}

function buildProjectAttachments(db: DatabaseSync, projectId: string | null): ChatAttachment[] | undefined {
  if (!projectId) return undefined;
  const proj = db
    .prepare('SELECT id, name, updated_at FROM projects WHERE id = ?')
    .get(projectId) as { id: string; name: string; updated_at: string } | undefined;
  if (!proj) return undefined;
  const files = db
    .prepare('SELECT path, content FROM project_files WHERE project_id = ? ORDER BY path ASC')
    .all(projectId) as Array<{ path: string; content: string }>;
  if (files.length === 0) return undefined;

  const codeFiles = files.filter((f) => /\.(html|htm|css|js|mjs)$/i.test(f.path));
  const isSingleHtml = codeFiles.length === 1 && /\.html?$/i.test(codeFiles[0].path);
  const sizeBytes = files.reduce((sum, f) => sum + Buffer.byteLength(f.content, 'utf8'), 0);
  const slug = sanitizeProjectSlug(proj.name);

  return [
    {
      name: isSingleHtml ? codeFiles[0].path : `${slug}.zip`,
      kind: isSingleHtml ? 'single-html' : 'zip-project',
      projectId: proj.id,
      filePath: isSingleHtml ? codeFiles[0].path : 'index.html',
      fileCount: files.length,
      sizeBytes,
      createdAt: proj.updated_at,
    },
  ];
}

export function createApiRouter(db: DatabaseSync): Router {
  const router = express.Router();
  const authGuard = requireAuth(db);
  const activeConversationRuns = new Set<string>();

  // ========================
  // CONVERSATIONS & CHAT
  // ========================
  router.get('/conversations', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const rows = db
      .prepare(`
        SELECT c.*,
          (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
          (SELECT m.content FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_preview
        FROM conversations c
        WHERE c.user_id = ?
        ORDER BY c.updated_at DESC
      `)
      .all(userId) as Array<{
      id: string;
      title: string;
      project_id: string | null;
      message_count: number;
      last_preview: string | null;
      created_at: string;
      updated_at: string;
    }>;

    const list: ConversationRecord[] = rows.map((r) => ({
      id: r.id,
      title: r.title,
      projectId: r.project_id,
      messageCount: r.message_count ?? 0,
      lastMessagePreview: (r.last_preview ?? '').slice(0, 160),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
    res.json({ conversations: list });
  });

  router.post('/conversations', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const title =
      typeof body.title === 'string' && body.title.trim()
        ? body.title.trim().slice(0, 120)
        : 'New Conversation';
    const id = newId('cnv');
    const now = new Date().toISOString();

    db.prepare(
      'INSERT INTO conversations (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(id, userId, title, now, now);

    res.status(201).json({
      conversation: {
        id,
        title,
        projectId: null,
        messageCount: 0,
        lastMessagePreview: '',
        createdAt: now,
        updatedAt: now,
      } satisfies ConversationRecord,
    });
  });

  router.get('/conversations/:id/messages', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const conv = db
      .prepare('SELECT id FROM conversations WHERE id = ? AND user_id = ?')
      .get(req.params.id, userId);
    if (!conv) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }

    const rows = db
      .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC')
      .all(req.params.id) as Array<{
      id: string;
      conversation_id: string;
      role: 'user' | 'assistant';
      content: string;
      project_id: string | null;
      orchestration_summary_json: string | null;
      created_at: string;
    }>;

    const messages: ChatMessage[] = rows.map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      role: r.role,
      content: r.content,
      projectId: r.project_id,
      orchestrationSummary: safeJson(r.orchestration_summary_json, null),
      attachments: r.role === 'assistant' ? buildProjectAttachments(db, r.project_id) : undefined,
      createdAt: r.created_at,
    }));

    res.json({ messages });
  });

  router.delete('/conversations/:id', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const result = db
      .prepare('DELETE FROM conversations WHERE id = ? AND user_id = ?')
      .run(req.params.id, userId);
    if (result.changes === 0) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    db.prepare('DELETE FROM activity_logs WHERE conversation_id = ? AND user_id = ?').run(
      req.params.id,
      userId,
    );
    res.json({ ok: true });
  });

  router.post(
    '/chat/send',
    authGuard,
    rateLimitMiddleware(30),
    async (req: AuthenticatedRequest, res) => {
      const userId = req.user!.id;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const messageText = typeof body.message === 'string' ? body.message.trim() : '';
      const attachmentText =
        typeof body.attachmentText === 'string' ? body.attachmentText : undefined;
      const attachmentName =
        typeof body.attachmentName === 'string' ? body.attachmentName.slice(0, 120) : undefined;
      let conversationId =
        typeof body.conversationId === 'string' ? body.conversationId.trim() : '';

      if (!messageText && !attachmentText) {
        res.status(400).json({ error: 'Message cannot be empty.' });
        return;
      }
      if (messageText.length > 32000) {
        res.status(400).json({ error: 'Message exceeds maximum length (32,000 characters).' });
        return;
      }

      const now = new Date().toISOString();
      if (!conversationId) {
        conversationId = newId('cnv');
        const autoTitle = (messageText || attachmentName || 'New Conversation').slice(0, 70);
        db.prepare(
          'INSERT INTO conversations (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        ).run(conversationId, userId, autoTitle, now, now);
      } else {
        const owned = db
          .prepare('SELECT id, title FROM conversations WHERE id = ? AND user_id = ?')
          .get(conversationId, userId) as { id: string; title: string } | undefined;
        if (!owned) {
          res.status(404).json({ error: 'Conversation not found.' });
          return;
        }
        if (owned.title === 'New Conversation' && messageText) {
          db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(
            messageText.slice(0, 70),
            conversationId,
          );
        }
      }

      const userMsgId = newId('msg');
      db.prepare(`
        INSERT INTO messages (id, conversation_id, role, content, created_at)
        VALUES (?, ?, 'user', ?, ?)
      `).run(
        userMsgId,
        conversationId,
        attachmentName ? `${messageText}\n\n[Attached: ${attachmentName}]` : messageText,
        now,
      );

      if (activeConversationRuns.has(conversationId)) {
        res.status(409).json({
          error: 'A task or build is already running in this chat. Please wait for it to finish.',
          conversationId,
        });
        return;
      }

      const projectMode =
        body.projectMode === 'project' || body.projectMode === 'standard'
          ? body.projectMode
          : 'auto';

      activeConversationRuns.add(conversationId);
      try {
        const result = await processChatMessage(db, {
          userId,
          conversationId,
          userMessage: messageText || `Analyze attached file ${attachmentName ?? ''}`,
          projectMode,
          attachmentText,
          attachmentName,
        });

        res.json({
          conversationId,
          userMessageId: userMsgId,
          assistantMessageId: result.assistantMessageId,
          content: result.content,
          projectId: result.projectId,
          orchestrationSummary: result.orchestrationSummary,
          attachments: buildProjectAttachments(db, result.projectId),
        });
      } catch (err) {
        const errMessage = err instanceof Error ? err.message : 'Orchestration failed.';
        const errAt = new Date().toISOString();
        db.prepare(
          'INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(newId('msg'), conversationId, 'assistant', `Request could not complete: ${errMessage}`, errAt);
        db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(errAt, conversationId);
        res.status(500).json({
          error: errMessage,
          conversationId,
          userMessageId: userMsgId,
        });
      } finally {
        activeConversationRuns.delete(conversationId);
      }
    },
  );

  // ========================
  // FIXED-ROLE API MANAGEMENT (ceo, manager, worker_1, worker_2, worker_3)
  // ========================
  router.get('/apis', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const rows = db
      .prepare('SELECT * FROM api_connections WHERE user_id = ? ORDER BY created_at ASC')
      .all(userId) as unknown as DbApiRow[];
    const apis = rows.map(rowToPublicApi);

    const roleApis = FIXED_API_ROLES.map((role) => apis.find((a) => a.apiRole === role) ?? null);
    const connected = roleApis.filter((a) => a && a.enabled && a.status === 'connected').length;

    const summary = {
      total: 5,
      connected,
      disabled: roleApis.filter((a) => a && (!a.enabled || a.status === 'disabled')).length,
      unhealthy: roleApis.filter((a) => a && a.enabled && a.status === 'unhealthy').length,
      testing: roleApis.filter((a) => a && a.status === 'testing').length,
    };

    res.json({ apis, summary });
  });

  router.put('/apis/role/:role', authGuard, (req: AuthenticatedRequest, res) => {
    const rawRole = req.params.role?.trim().toLowerCase();
    if (!isValidApiRole(rawRole)) {
      res.status(400).json({ error: 'Invalid API role. Expected ceo, manager, worker_1, worker_2, or worker_3.' });
      return;
    }

    const userId = req.user!.id;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = upsertRoleConnection(db, userId, rawRole, body);
    if ('error' in result) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ api: result.api });
  });

  router.post('/apis/role/:role/test', authGuard, async (req: AuthenticatedRequest, res) => {
    const rawRole = req.params.role?.trim().toLowerCase();
    if (!isValidApiRole(rawRole)) {
      res.status(400).json({ error: 'Invalid API role.' });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const hasDraftPayload =
      typeof body.providerType === 'string' ||
      typeof body.modelName === 'string' ||
      typeof body.baseUrl === 'string' ||
      typeof body.apiKey === 'string';

    let targetId: string | undefined;
    if (hasDraftPayload) {
      const saved = upsertRoleConnection(db, req.user!.id, rawRole, body);
      if ('error' in saved) {
        res.status(400).json({ error: saved.error });
        return;
      }
      targetId = saved.api.id;
    } else {
      const existing = db
        .prepare('SELECT id FROM api_connections WHERE user_id = ? AND api_role = ?')
        .get(req.user!.id, rawRole) as { id: string } | undefined;
      if (!existing) {
        res.status(400).json({ error: missingRoleApiMessage(rawRole) });
        return;
      }
      targetId = existing.id;
    }

    try {
      const api = await testApiConnection(db, req.user!.id, targetId);
      res.json({ api });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Test failed.' });
    }
  });

  router.post('/apis/role/:role/clone-all', authGuard, async (req: AuthenticatedRequest, res) => {
    const rawRole = req.params.role?.trim().toLowerCase();
    if (!isValidApiRole(rawRole)) {
      res.status(400).json({ error: 'Invalid API role.' });
      return;
    }
    const userId = req.user!.id;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const hasDraftPayload =
      typeof body.providerType === 'string' ||
      typeof body.modelName === 'string' ||
      typeof body.baseUrl === 'string' ||
      typeof body.apiKey === 'string';

    let sourceId: string | undefined;
    if (hasDraftPayload) {
      const saved = upsertRoleConnection(db, userId, rawRole, body);
      if ('error' in saved) {
        res.status(400).json({ error: saved.error });
        return;
      }
      sourceId = saved.api.id;
    } else {
      const existing = db
        .prepare('SELECT id FROM api_connections WHERE user_id = ? AND api_role = ?')
        .get(userId, rawRole) as { id: string } | undefined;
      if (!existing) {
        res.status(400).json({ error: missingRoleApiMessage(rawRole) });
        return;
      }
      sourceId = existing.id;
    }

    try {
      const tested = await testApiConnection(db, userId, sourceId);
      if (tested.health !== 'healthy') {
        res.json({ api: tested, appliedCount: 1 });
        return;
      }

      const sourceRow = db
        .prepare('SELECT * FROM api_connections WHERE id = ? AND user_id = ?')
        .get(sourceId, userId) as unknown as DbApiRow;
      const plainKey = sourceRow.is_system_managed
        ? process.env.GEMINI_API_KEY ?? ''
        : sourceRow.api_key_enc
          ? decryptSecret(sourceRow.api_key_enc)
          : '';

      let appliedCount = 1;
      for (const targetRole of FIXED_API_ROLES) {
        if (targetRole === rawRole) continue;
        const cloned = upsertRoleConnection(db, userId, targetRole, {
          providerType: sourceRow.provider_type,
          modelName: sourceRow.model_name,
          baseUrl: sourceRow.base_url,
          ...(plainKey ? { apiKey: plainKey } : {}),
          enabled: true,
        });
        if (!('error' in cloned)) {
          db.prepare(`
            UPDATE api_connections
            SET health = 'healthy',
                status = 'connected',
                latency_ms = ?,
                available_models_json = ?,
                last_success_at = ?,
                last_error = NULL
            WHERE id = ? AND user_id = ?
          `).run(
            tested.latencyMs,
            sourceRow.available_models_json,
            tested.lastSuccessAt ?? new Date().toISOString(),
            cloned.api.id,
            userId,
          );
          appliedCount++;
        }
      }

      res.json({ api: tested, appliedCount });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to apply API across all roles.' });
    }
  });

  router.post('/apis', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawRole = typeof body.apiRole === 'string' ? body.apiRole.trim().toLowerCase() : '';
    if (!isValidApiRole(rawRole)) {
      res.status(400).json({ error: 'apiRole is required (ceo, manager, worker_1, worker_2, or worker_3).' });
      return;
    }
    const result = upsertRoleConnection(db, userId, rawRole, body);
    if ('error' in result) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.status(201).json({ api: result.api });
  });

  router.patch('/apis/:id', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const existing = db
      .prepare('SELECT * FROM api_connections WHERE id = ? AND user_id = ?')
      .get(req.params.id, userId) as unknown as DbApiRow | undefined;

    if (!existing) {
      res.status(404).json({ error: 'API connection not found.' });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const updates: string[] = [];
    const values: Array<string | number | null> = [];
    let nextProvider = existing.provider_type;
    let shouldResetHealth = false;

    if (
      typeof body.providerType === 'string' &&
      ALLOWED_PROVIDERS.includes(body.providerType.trim().toLowerCase() as ProviderType)
    ) {
      nextProvider = body.providerType.trim().toLowerCase() as ProviderType;
      updates.push('provider_type = ?');
      values.push(nextProvider);
      shouldResetHealth = true;
    }

    if (typeof body.name === 'string' && body.name.trim()) {
      updates.push('name = ?');
      values.push(body.name.trim().slice(0, 100));
    }
    if (typeof body.modelName === 'string' && body.modelName.trim()) {
      updates.push('model_name = ?');
      values.push(body.modelName.trim().slice(0, 120));
      shouldResetHealth = true;
    }
    if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) {
      const check = validateProviderUrl(body.baseUrl, nextProvider);
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
      updates.push('base_url = ?');
      values.push(check.normalizedUrl);
      shouldResetHealth = true;
    }
    if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
      const trimmedKey = sanitizeApiKey(body.apiKey);
      const keyCheck = validateKeyForProvider(trimmedKey, nextProvider);
      if (!keyCheck.ok) {
        res.status(400).json({ error: keyCheck.error });
        return;
      }
      updates.push('api_key_enc = ?', 'key_last4 = ?', 'is_system_managed = 0');
      values.push(encryptSecret(trimmedKey), trimmedKey.slice(-4));
      shouldResetHealth = true;
    } else if (nextProvider !== existing.provider_type && nextProvider !== 'ollama') {
      res.status(400).json({
        error: `Please paste a new API key for ${nextProvider} when switching providers.`,
      });
      return;
    }
    if (typeof body.enabled === 'boolean') {
      updates.push('enabled = ?', 'status = ?');
      values.push(body.enabled ? 1 : 0, body.enabled ? 'connected' : 'disabled');
    } else if (shouldResetHealth) {
      updates.push('status = ?');
      values.push(existing.enabled ? 'connected' : 'disabled');
    }

    if (shouldResetHealth) {
      updates.push(
        "health = 'unknown'",
        "rate_limit_state = 'ok'",
        'cooldown_until = NULL',
        'error_count = 0',
        'last_error = NULL',
      );
    }

    if (updates.length === 0) {
      res.status(400).json({ error: 'No valid update fields provided.' });
      return;
    }

    updates.push('updated_at = ?');
    values.push(new Date().toISOString(), req.params.id, userId);

    db.prepare(`UPDATE api_connections SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`).run(
      ...values,
    );

    const updated = db
      .prepare('SELECT * FROM api_connections WHERE id = ?')
      .get(req.params.id) as unknown as DbApiRow;
    res.json({ api: rowToPublicApi(updated) });
  });

  router.delete('/apis/:id', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const result = db
      .prepare('DELETE FROM api_connections WHERE id = ? AND user_id = ?')
      .run(req.params.id, userId);
    if (result.changes === 0) {
      res.status(404).json({ error: 'API connection not found.' });
      return;
    }
    res.json({ ok: true });
  });

  router.post('/apis/:id/test', authGuard, async (req: AuthenticatedRequest, res) => {
    try {
      const api = await testApiConnection(db, req.user!.id, req.params.id);
      res.json({ api });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Test failed.' });
    }
  });

  router.post('/apis/refresh-all', authGuard, async (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const rows = db
      .prepare(
        "SELECT id FROM api_connections WHERE user_id = ? AND enabled = 1 AND api_role IN ('ceo','manager','worker_1','worker_2','worker_3')",
      )
      .all(userId) as Array<{ id: string }>;

    const results = await Promise.all(
      rows.map((r) => testApiConnection(db, userId, r.id).catch(() => null)),
    );
    res.json({ testedCount: results.filter(Boolean).length });
  });

  // ========================
  // AI TEAM ROLES (1 CEO + 1 Manager + 3 Workers)
  // ========================
  router.get('/agents', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const managersRows = db.prepare('SELECT * FROM managers ORDER BY id ASC').all() as Array<{
      id: string;
      slug: ManagerRecord['slug'];
      name: string;
      role_description: string;
      capabilities_json: string;
      status: ManagerRecord['status'];
      active_tasks: number;
      completed_tasks: number;
    }>;

    const apiRows = db
      .prepare('SELECT api_role, model_name, name FROM api_connections WHERE user_id = ?')
      .all(userId) as Array<{ api_role: ApiRole | null; model_name: string; name: string }>;
    const apiByRole = new Map(
      apiRows.filter((a) => a.api_role).map((a) => [a.api_role!, a]),
    );

    const roleOrderSql = `
      CASE a.code
        WHEN 'ceo' THEN 1
        WHEN 'manager' THEN 2
        WHEN 'worker_1' THEN 3
        WHEN 'worker_2' THEN 4
        WHEN 'worker_3' THEN 5
        ELSE 6
      END
    `;

    const agentsRows = db
      .prepare(`
        SELECT a.*, ac.name AS api_name
        FROM agents a
        LEFT JOIN api_connections ac ON a.current_api_id = ac.id
        ORDER BY ${roleOrderSql} ASC
      `)
      .all() as Array<{
      id: string;
      code: ApiRole;
      name: string;
      manager_id: string;
      specialty: string;
      capabilities_json: string;
      status: AgentRecord['status'];
      current_task_id: string | null;
      current_task_title: string | null;
      current_api_id: string | null;
      api_name: string | null;
      current_model: string | null;
      progress: number;
      tasks_completed: number;
      error_count: number;
      last_error: string | null;
      last_activity_at: string | null;
      is_dynamic: number;
    }>;

    const managers: ManagerRecord[] = managersRows.map((m) => ({
      id: m.id,
      slug: m.slug,
      name: m.name,
      roleDescription: m.role_description,
      capabilities: safeJson<string[]>(m.capabilities_json, []),
      status: m.status,
      activeTasks: agentsRows.filter((a) => a.status === 'working' || a.status === 'verifying').length,
      completedTasks: agentsRows.reduce((sum, a) => sum + a.tasks_completed, 0),
    }));

    const agents: AgentRecord[] = agentsRows.map((a) => {
      const configuredApi = apiByRole.get(a.code);
      return {
        id: a.id,
        code: a.code,
        name: a.name,
        managerId: a.manager_id,
        managerName: 'Manager',
        specialty: a.specialty,
        capabilities: safeJson<string[]>(a.capabilities_json, []),
        status: a.status,
        currentTaskId: a.current_task_id,
        currentTaskTitle: a.current_task_title,
        currentApiId: a.current_api_id,
        currentApiName: configuredApi?.name ?? a.api_name,
        currentModel: configuredApi?.model_name ?? a.current_model,
        progress: a.progress,
        tasksCompleted: a.tasks_completed,
        errorCount: a.error_count,
        lastError: a.last_error,
        lastActivityAt: a.last_activity_at,
        isDynamic: false,
      };
    });

    res.json({ managers, agents });
  });

  // ========================
  // PROJECTS (NO ZIP EXPORT)
  // ========================
  router.get('/projects', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const rows = db
      .prepare('SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC')
      .all(userId) as Array<{
      id: string;
      conversation_id: string | null;
      name: string;
      description: string;
      status: ProjectRecord['status'];
      progress: number;
      requirements_json: string;
      architecture_summary: string;
      total_lines: number;
      total_files: number;
      verification_status: ProjectRecord['verificationStatus'];
      ceo_verdict: string | null;
      created_at: string;
      updated_at: string;
    }>;

    const projects: ProjectRecord[] = rows.map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      name: r.name,
      description: r.description,
      status: r.status,
      progress: r.progress,
      requirements: safeJson<string[]>(r.requirements_json, []),
      architectureSummary: r.architecture_summary,
      totalLines: r.total_lines,
      totalFiles: r.total_files,
      verificationStatus: r.verification_status,
      ceoVerdict: r.ceo_verdict,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));

    res.json({ projects });
  });

  router.get('/projects/:id', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const row = db
      .prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
      .get(req.params.id, userId) as
      | {
          id: string;
          conversation_id: string | null;
          name: string;
          description: string;
          status: ProjectRecord['status'];
          progress: number;
          requirements_json: string;
          architecture_summary: string;
          total_lines: number;
          total_files: number;
          verification_status: ProjectRecord['verificationStatus'];
          ceo_verdict: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }

    const fileRows = db
      .prepare('SELECT * FROM project_files WHERE project_id = ? ORDER BY path ASC')
      .all(row.id) as Array<{
      id: string;
      project_id: string;
      path: string;
      language: string;
      content: string;
      lines: number;
      owner_agent_id: string | null;
      version: number;
      checksum: string;
      updated_at: string;
    }>;

    const taskRows = db
      .prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY priority DESC, created_at ASC')
      .all(row.id) as Array<{
      id: string;
      project_id: string;
      parent_task_id: string | null;
      title: string;
      description: string;
      task_type: string;
      required_capability: string;
      priority: number;
      status: TaskRecord['status'];
      manager_id: string;
      agent_id: string | null;
      api_connection_id: string | null;
      model_used: string | null;
      target_file: string | null;
      error_message: string | null;
      retry_count: number;
      max_retries: number;
      verification_status: TaskRecord['verificationStatus'];
      duration_ms: number | null;
      created_at: string;
      started_at: string | null;
      completed_at: string | null;
    }>;

    const depRows = db
      .prepare(
        'SELECT td.task_id, td.depends_on_task_id FROM task_dependencies td INNER JOIN tasks t ON t.id = td.task_id WHERE t.project_id = ?',
      )
      .all(row.id) as Array<{ task_id: string; depends_on_task_id: string }>;

    const depsByTask = new Map<string, string[]>();
    for (const d of depRows) {
      const list = depsByTask.get(d.task_id) ?? [];
      list.push(d.depends_on_task_id);
      depsByTask.set(d.task_id, list);
    }

    const testRows = db
      .prepare('SELECT * FROM test_results WHERE project_id = ? ORDER BY created_at DESC')
      .all(row.id) as Array<{
      id: string;
      project_id: string;
      suite_name: string;
      target_file: string | null;
      passed: number;
      total_checks: number;
      passed_checks: number;
      failed_checks: number;
      output_log: string;
      created_at: string;
    }>;

    const verRows = db
      .prepare('SELECT * FROM verification_results WHERE project_id = ? ORDER BY created_at DESC')
      .all(row.id) as Array<{
      id: string;
      project_id: string;
      stage: string;
      reviewer: string;
      passed: number;
      score: number;
      findings_json: string;
      summary: string;
      created_at: string;
    }>;

    const detail: ProjectDetail = {
      id: row.id,
      conversationId: row.conversation_id,
      name: row.name,
      description: row.description,
      status: row.status,
      progress: row.progress,
      requirements: safeJson<string[]>(row.requirements_json, []),
      architectureSummary: row.architecture_summary,
      totalLines: row.total_lines,
      totalFiles: row.total_files,
      verificationStatus: row.verification_status,
      ceoVerdict: row.ceo_verdict,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      files: fileRows.map((f) => ({
        id: f.id,
        projectId: f.project_id,
        path: f.path,
        language: f.language,
        content: f.content,
        lines: f.lines,
        ownerAgentId: f.owner_agent_id,
        version: f.version,
        checksum: f.checksum,
        updatedAt: f.updated_at,
      })),
      tasks: taskRows.map((t) => ({
        id: t.id,
        projectId: t.project_id,
        parentTaskId: t.parent_task_id,
        title: t.title,
        description: t.description,
        taskType: t.task_type,
        requiredCapability: t.required_capability,
        priority: t.priority,
        status: t.status,
        managerId: t.manager_id,
        agentId: t.agent_id,
        assignedRole: agentIdToRole(t.agent_id),
        apiConnectionId: t.api_connection_id,
        modelUsed: t.model_used,
        dependencies: depsByTask.get(t.id) ?? [],
        targetFile: t.target_file,
        errorMessage: t.error_message,
        retryCount: t.retry_count,
        maxRetries: t.max_retries,
        verificationStatus: t.verification_status,
        durationMs: t.duration_ms,
        createdAt: t.created_at,
        startedAt: t.started_at,
        completedAt: t.completed_at,
      })),
      testResults: testRows.map((tr) => ({
        id: tr.id,
        projectId: tr.project_id,
        suiteName: tr.suite_name,
        targetFile: tr.target_file,
        passed: Boolean(tr.passed),
        totalChecks: tr.total_checks,
        passedChecks: tr.passed_checks,
        failedChecks: tr.failed_checks,
        outputLog: tr.output_log,
        createdAt: tr.created_at,
      })),
      verificationResults: verRows.map((vr) => ({
        id: vr.id,
        projectId: vr.project_id,
        stage: vr.stage,
        reviewer: vr.reviewer,
        passed: Boolean(vr.passed),
        score: vr.score,
        findings: safeJson<string[]>(vr.findings_json, []),
        summary: vr.summary,
        createdAt: vr.created_at,
      })),
    };

    res.json({ project: detail });
  });

  router.post('/projects', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'Untitled Workspace';
    const desc = typeof body.description === 'string' ? body.description : 'Custom project workspace';
    const now = new Date().toISOString();
    const id = newId('prj');
    db.prepare(`
      INSERT INTO projects (id, user_id, name, description, status, progress, requirements_json, architecture_summary, total_lines, total_files, verification_status, ceo_verdict, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'COMPLETED_VERIFIED', 100, '[]', 'Custom user workspace', 0, 2, 'passed', 'User workspace initialized', ?, ?)
    `).run(id, userId, name, desc, now, now);

    const htmlContent = `<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="UTF-8" />\n  <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n  <title>${name}</title>\n</head>\n<body>\n  <h1>${name}</h1>\n</body>\n</html>\n`;
    const readmeContent = `# ${name}\n\nCreated in Kaal Z Workspace.\n`;
    const insFile = db.prepare(`
      INSERT INTO project_files (id, project_id, path, language, content, lines, owner_agent_id, version, checksum, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, 1, ?, ?)
    `);
    insFile.run(newId('fil'), id, 'index.html', 'html', htmlContent, htmlContent.split('\n').length, String(htmlContent.length), now);
    insFile.run(newId('fil'), id, 'README.md', 'md', readmeContent, readmeContent.split('\n').length, String(readmeContent.length), now);
    db.prepare('UPDATE projects SET total_lines = ?, total_files = ? WHERE id = ?').run(
      htmlContent.split('\n').length + readmeContent.split('\n').length,
      2,
      id,
    );
    res.status(201).json({ project: { id, name } });
  });

  router.post('/projects/:id/duplicate', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const src = db.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?').get(req.params.id, userId) as
      | {
          name: string;
          description: string | null;
          status: string;
          progress: number;
          requirements_json: string | null;
          architecture_summary: string | null;
          total_lines: number;
          total_files: number;
          verification_status: string | null;
          ceo_verdict: string | null;
        }
      | undefined;
    if (!src) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    const copyId = newId('prj');
    const now = new Date().toISOString();
    const copyName = `${src.name} (Copy)`;
    db.prepare(`
      INSERT INTO projects (id, user_id, conversation_id, name, description, status, progress, requirements_json, architecture_summary, total_lines, total_files, verification_status, ceo_verdict, created_at, updated_at)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      copyId,
      userId,
      copyName,
      src.description ?? '',
      src.status,
      src.progress,
      src.requirements_json ?? '[]',
      src.architecture_summary ?? '',
      src.total_lines,
      src.total_files,
      src.verification_status ?? 'pending',
      src.ceo_verdict ?? '',
      now,
      now,
    );
    const files = db.prepare('SELECT * FROM project_files WHERE project_id = ?').all(req.params.id) as Array<{
      path: string;
      language: string;
      content: string;
      lines: number;
      owner_agent_id: string | null;
      version: number;
      checksum: string;
    }>;
    const ins = db.prepare(`
      INSERT INTO project_files (id, project_id, path, language, content, lines, owner_agent_id, version, checksum, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const f of files) {
      ins.run(
        newId('fil'),
        copyId,
        f.path,
        f.language,
        f.content,
        f.lines,
        f.owner_agent_id ?? null,
        f.version,
        f.checksum,
        now,
      );
    }
    res.status(201).json({ project: { id: copyId, name: copyName } });
  });

  router.post('/projects/:id/files', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const owned = db.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!owned) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawPath = typeof body.path === 'string' ? body.path.replace(/\\/g, '/').replace(/^\/+/, '').trim() : '';
    if (!rawPath) {
      res.status(400).json({ error: 'File path is required.' });
      return;
    }
    const content = typeof body.content === 'string' ? body.content : '';
    const lines = content.startsWith('data:') ? 1 : content.split('\n').length;
    const now = new Date().toISOString();
    const existing = db.prepare('SELECT * FROM project_files WHERE project_id = ? AND lower(path) = lower(?)').get(req.params.id, rawPath) as
      | { id: string; version: number }
      | undefined;
    if (existing) {
      db.prepare('UPDATE project_files SET content = ?, lines = ?, version = ?, checksum = ?, updated_at = ? WHERE id = ?').run(
        content,
        lines,
        existing.version + 1,
        String(content.length),
        now,
        existing.id,
      );
    } else {
      const lang = rawPath.split('.').pop()?.toLowerCase() || 'text';
      db.prepare(`
        INSERT INTO project_files (id, project_id, path, language, content, lines, owner_agent_id, version, checksum, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL, 1, ?, ?)
      `).run(newId('fil'), req.params.id, rawPath, lang, content, lines, String(content.length), now);
    }
    const stats = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(lines),0) AS ln FROM project_files WHERE project_id = ?').get(req.params.id) as { cnt: number; ln: number };
    db.prepare('UPDATE projects SET total_files = ?, total_lines = ?, updated_at = ? WHERE id = ?').run(stats.cnt, stats.ln, now, req.params.id);
    res.json({ ok: true });
  });

  router.patch('/projects/:id/files', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const owned = db.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!owned) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const action = typeof body.action === 'string' ? body.action : 'update';
    const targetPath = typeof body.path === 'string' ? body.path.replace(/\\/g, '/').replace(/^\/+/, '').trim() : '';
    const existing = db.prepare('SELECT * FROM project_files WHERE project_id = ? AND lower(path) = lower(?)').get(req.params.id, targetPath) as
      | { id: string; path: string; content: string; version: number }
      | undefined;
    if (!existing) {
      res.status(404).json({ error: 'File not found.' });
      return;
    }
    const now = new Date().toISOString();
    if (action === 'rename') {
      const nextPath = typeof body.newPath === 'string' ? body.newPath.replace(/\\/g, '/').replace(/^\/+/, '').trim() : '';
      if (!nextPath) {
        res.status(400).json({ error: 'newPath is required.' });
        return;
      }
      const lang = nextPath.split('.').pop()?.toLowerCase() || 'text';
      db.prepare('UPDATE project_files SET path = ?, language = ?, updated_at = ? WHERE id = ?').run(nextPath, lang, now, existing.id);
    } else if (action === 'duplicate') {
      const dotIdx = existing.path.lastIndexOf('.');
      const copyPath = dotIdx > 0 ? `${existing.path.slice(0, dotIdx)}.copy${existing.path.slice(dotIdx)}` : `${existing.path}.copy`;
      const lang = copyPath.split('.').pop()?.toLowerCase() || 'text';
      const lines = existing.content.startsWith('data:') ? 1 : existing.content.split('\n').length;
      db.prepare(`
        INSERT INTO project_files (id, project_id, path, language, content, lines, owner_agent_id, version, checksum, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL, 1, ?, ?)
      `).run(newId('fil'), req.params.id, copyPath, lang, existing.content, lines, String(existing.content.length), now);
    } else {
      const nextContent = typeof body.content === 'string' ? body.content : existing.content;
      const lines = nextContent.startsWith('data:') ? 1 : nextContent.split('\n').length;
      db.prepare('UPDATE project_files SET content = ?, lines = ?, version = ?, checksum = ?, updated_at = ? WHERE id = ?').run(
        nextContent,
        lines,
        existing.version + 1,
        String(nextContent.length),
        now,
        existing.id,
      );
    }
    const stats = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(lines),0) AS ln FROM project_files WHERE project_id = ?').get(req.params.id) as { cnt: number; ln: number };
    db.prepare('UPDATE projects SET total_files = ?, total_lines = ?, updated_at = ? WHERE id = ?').run(stats.cnt, stats.ln, now, req.params.id);
    res.json({ ok: true });
  });

  router.delete('/projects/:id/files', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const owned = db.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!owned) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const targetPath = typeof body.path === 'string' ? body.path.replace(/\\/g, '/').replace(/^\/+/, '').trim() : '';
    db.prepare('DELETE FROM project_files WHERE project_id = ? AND lower(path) = lower(?)').run(req.params.id, targetPath);
    const now = new Date().toISOString();
    const stats = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(lines),0) AS ln FROM project_files WHERE project_id = ?').get(req.params.id) as { cnt: number; ln: number };
    db.prepare('UPDATE projects SET total_files = ?, total_lines = ?, updated_at = ? WHERE id = ?').run(stats.cnt, stats.ln, now, req.params.id);
    res.json({ ok: true });
  });

  router.post('/projects/:id/folders', authGuard, (_req: AuthenticatedRequest, res) => {
    res.json({ ok: true });
  });

  router.delete('/projects/:id/folders', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const owned = db.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!owned) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const folderPath = typeof body.folderPath === 'string' ? body.folderPath.replace(/\\/g, '/').replace(/^\/+/, '').trim() : '';
    if (folderPath) {
      db.prepare('DELETE FROM project_files WHERE project_id = ? AND lower(path) LIKE lower(?)').run(req.params.id, `${folderPath}/%`);
    }
    const now = new Date().toISOString();
    const stats = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(lines),0) AS ln FROM project_files WHERE project_id = ?').get(req.params.id) as { cnt: number; ln: number };
    db.prepare('UPDATE projects SET total_files = ?, total_lines = ?, updated_at = ? WHERE id = ?').run(stats.cnt, stats.ln, now, req.params.id);
    res.json({ ok: true });
  });

  router.post('/projects/:id/retry', authGuard, async (req: AuthenticatedRequest, res) => {
    try {
      const outcome = await retryProjectExecution(db, {
        userId: req.user!.id,
        projectId: req.params.id,
      });
      res.json(outcome);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Retry failed.' });
    }
  });

  router.delete('/projects/:id', authGuard, (req: AuthenticatedRequest, res) => {
    const result = db
      .prepare('DELETE FROM projects WHERE id = ? AND user_id = ?')
      .run(req.params.id, req.user!.id);
    if (result.changes === 0) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }
    res.json({ ok: true });
  });

  // ========================
  // ACTIVITY LOGS
  // ========================
  router.get('/activity', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const limit = Math.min(250, Math.max(10, Number(req.query.limit) || 100));
    const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const conversationId =
      typeof req.query.conversationId === 'string' ? req.query.conversationId.trim() : '';

    const conditions = ['user_id = ?'];
    const params: Array<string | number> = [userId];
    if (conversationId) {
      conditions.push('conversation_id = ?');
      params.push(conversationId);
    }
    if (category) {
      conditions.push('category = ?');
      params.push(category);
    }
    params.push(limit);

    const rows = db
      .prepare(`SELECT * FROM activity_logs WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as Array<{
      id: string;
      project_id: string | null;
      conversation_id: string | null;
      level: ActivityLogRecord['level'];
      category: ActivityLogRecord['category'];
      actor: string;
      message: string;
      details_json: string | null;
      created_at: string;
    }>;

    const logs: ActivityLogRecord[] = rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      conversationId: r.conversation_id,
      level: r.level,
      category: r.category,
      actor: r.actor,
      message: r.message,
      details: safeJson(r.details_json, null),
      createdAt: r.created_at,
    }));

    res.json({ logs });
  });

  // ========================
  // SETTINGS
  // ========================
  router.get('/settings', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const row = db
      .prepare('SELECT * FROM user_settings WHERE user_id = ?')
      .get(userId) as
      | {
          user_id: string;
          theme: 'light' | 'dark';
          notifications_enabled: number;
          max_concurrency: number;
          preferred_tier: UserSettings['preferredTier'];
          auto_verify: number;
          auto_retry: number;
          ollama_default_url: string;
          default_timeout_ms: number;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      res.status(404).json({ error: 'Settings not found.' });
      return;
    }

    res.json({
      settings: {
        userId: row.user_id,
        theme: row.theme,
        notificationsEnabled: Boolean(row.notifications_enabled),
        maxConcurrency: Math.min(3, Math.max(1, row.max_concurrency)),
        preferredTier: row.preferred_tier,
        autoVerify: Boolean(row.auto_verify),
        autoRetry: Boolean(row.auto_retry),
        ollamaDefaultUrl: row.ollama_default_url,
        defaultTimeoutMs: row.default_timeout_ms,
        updatedAt: row.updated_at,
      } satisfies UserSettings,
    });
  });

  router.patch('/settings', authGuard, (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const updates: string[] = [];
    const values: Array<string | number> = [];

    if (body.theme === 'light' || body.theme === 'dark') {
      updates.push('theme = ?');
      values.push(body.theme);
    }
    if (typeof body.notificationsEnabled === 'boolean') {
      updates.push('notifications_enabled = ?');
      values.push(body.notificationsEnabled ? 1 : 0);
    }
    if (typeof body.maxConcurrency === 'number' && Number.isFinite(body.maxConcurrency)) {
      updates.push('max_concurrency = ?');
      values.push(Math.max(1, Math.min(3, Math.round(body.maxConcurrency))));
    }
    if (
      body.preferredTier === 'balanced' ||
      body.preferredTier === 'quality' ||
      body.preferredTier === 'speed' ||
      body.preferredTier === 'local-first'
    ) {
      updates.push('preferred_tier = ?');
      values.push(body.preferredTier);
    }
    if (typeof body.autoVerify === 'boolean') {
      updates.push('auto_verify = ?');
      values.push(body.autoVerify ? 1 : 0);
    }
    if (typeof body.autoRetry === 'boolean') {
      updates.push('auto_retry = ?');
      values.push(body.autoRetry ? 1 : 0);
    }
    if (typeof body.ollamaDefaultUrl === 'string' && body.ollamaDefaultUrl.trim()) {
      const check = validateProviderUrl(body.ollamaDefaultUrl, 'ollama');
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
      updates.push('ollama_default_url = ?');
      values.push(check.normalizedUrl);
    }
    if (typeof body.defaultTimeoutMs === 'number' && Number.isFinite(body.defaultTimeoutMs)) {
      updates.push('default_timeout_ms = ?');
      values.push(Math.max(5000, Math.min(300000, Math.round(body.defaultTimeoutMs))));
    }

    if (updates.length === 0) {
      res.status(400).json({ error: 'No valid settings fields provided.' });
      return;
    }

    updates.push('updated_at = ?');
    values.push(new Date().toISOString(), userId);

    db.prepare(`UPDATE user_settings SET ${updates.join(', ')} WHERE user_id = ?`).run(...values);

    const updated = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(userId) as {
      user_id: string;
      theme: 'light' | 'dark';
      notifications_enabled: number;
      max_concurrency: number;
      preferred_tier: UserSettings['preferredTier'];
      auto_verify: number;
      auto_retry: number;
      ollama_default_url: string;
      default_timeout_ms: number;
      updated_at: string;
    };

    res.json({
      settings: {
        userId: updated.user_id,
        theme: updated.theme,
        notificationsEnabled: Boolean(updated.notifications_enabled),
        maxConcurrency: Math.min(3, Math.max(1, updated.max_concurrency)),
        preferredTier: updated.preferred_tier,
        autoVerify: Boolean(updated.auto_verify),
        autoRetry: Boolean(updated.auto_retry),
        ollamaDefaultUrl: updated.ollama_default_url,
        defaultTimeoutMs: updated.default_timeout_ms,
        updatedAt: updated.updated_at,
      } satisfies UserSettings,
    });
  });

  return router;
}

function upsertRoleConnection(
  db: DatabaseSync,
  userId: string,
  role: ApiRole,
  body: Record<string, unknown>,
): { api: ReturnType<typeof rowToPublicApi> } | { error: string } {
  const providerType = (
    typeof body.providerType === 'string' ? body.providerType.trim().toLowerCase() : 'gemini'
  ) as ProviderType;
  if (!ALLOWED_PROVIDERS.includes(providerType)) {
    return { error: 'Unsupported provider type.' };
  }

  const modelName = typeof body.modelName === 'string' ? body.modelName.trim() : '';
  if (!modelName || modelName.length > 120) {
    return { error: 'Model name is required.' };
  }

  const rawBaseUrl =
    typeof body.baseUrl === 'string' && body.baseUrl.trim()
      ? body.baseUrl.trim()
      : DEFAULT_BASE_URLS[providerType] ?? '';
  const urlCheck = validateProviderUrl(rawBaseUrl, providerType);
  if (!urlCheck.ok) {
    return { error: urlCheck.error };
  }

  const rawApiKey = typeof body.apiKey === 'string' ? sanitizeApiKey(body.apiKey) : '';
  if (rawApiKey) {
    const keyCheck = validateKeyForProvider(rawApiKey, providerType);
    if (!keyCheck.ok) {
      return { error: keyCheck.error };
    }
  }

  const existing = db
    .prepare('SELECT * FROM api_connections WHERE user_id = ? AND api_role = ?')
    .get(userId, role) as unknown as DbApiRow | undefined;

  if (!existing && providerType !== 'ollama' && !rawApiKey) {
    return { error: `${ROLE_LABELS[role]} API key is required.` };
  }

  if (existing && providerType !== 'ollama' && !rawApiKey && !existing.api_key_enc) {
    return { error: `${ROLE_LABELS[role]} API key is required.` };
  }

  if (existing && providerType !== 'ollama' && existing.provider_type !== providerType && !rawApiKey) {
    return {
      error: `Please paste your ${providerType} API key when switching ${ROLE_LABELS[role]} from ${existing.provider_type}.`,
    };
  }

  const name =
    typeof body.name === 'string' && body.name.trim()
      ? body.name.trim().slice(0, 100)
      : `${ROLE_LABELS[role]} API (${modelName})`;
  const now = new Date().toISOString();
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : true;

  if (existing) {
    const encKey = rawApiKey ? encryptSecret(rawApiKey) : existing.api_key_enc;
    const keyLast4 = rawApiKey
      ? rawApiKey.slice(-4)
      : providerType === 'ollama'
        ? 'LOCL'
        : existing.key_last4;
    const existingModels =
      existing.provider_type === providerType
        ? safeJson<string[]>(existing.available_models_json, [])
        : [];
    const nextModels = Array.from(new Set([modelName, ...existingModels])).slice(0, 80);

    db.prepare(`
      UPDATE api_connections
      SET name = ?,
          provider_type = ?,
          base_url = ?,
          api_key_enc = ?,
          key_last4 = ?,
          model_name = ?,
          available_models_json = ?,
          enabled = ?,
          status = ?,
          health = 'unknown',
          rate_limit_state = 'ok',
          cooldown_until = NULL,
          error_count = 0,
          last_error = NULL,
          is_system_managed = 0,
          updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(
      name,
      providerType,
      urlCheck.normalizedUrl,
      encKey,
      keyLast4,
      modelName,
      JSON.stringify(nextModels),
      enabled ? 1 : 0,
      enabled ? 'connected' : 'disabled',
      now,
      existing.id,
      userId,
    );

    const updated = db
      .prepare('SELECT * FROM api_connections WHERE id = ?')
      .get(existing.id) as unknown as DbApiRow;
    return { api: rowToPublicApi(updated) };
  }

  const id = newId('api');
  const encKey = rawApiKey ? encryptSecret(rawApiKey) : '';
  const keyLast4 = rawApiKey ? rawApiKey.slice(-4) : providerType === 'ollama' ? 'LOCL' : '';

  db.prepare(`
    INSERT INTO api_connections (
      id, user_id, api_role, name, provider_type, base_url, api_key_enc, key_last4,
      model_name, available_models_json, capabilities_json,
      enabled, status, health, rate_limit_state, quota_used, quota_limit,
      priority, weight, latency_ms, error_count, request_count,
      cost_per_1k_tokens, is_system_managed, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', 'ok', 0, 0, 50, 50, 0, 0, 0, 0, 0, ?, ?)
  `).run(
    id,
    userId,
    role,
    name,
    providerType,
    urlCheck.normalizedUrl,
    encKey,
    keyLast4,
    modelName,
    JSON.stringify([modelName]),
    JSON.stringify([role]),
    enabled ? 1 : 0,
    enabled ? 'connected' : 'disabled',
    now,
    now,
  );

  const created = db
    .prepare('SELECT * FROM api_connections WHERE id = ?')
    .get(id) as unknown as DbApiRow;
  return { api: rowToPublicApi(created) };
}
