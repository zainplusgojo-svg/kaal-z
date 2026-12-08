import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { buildWorkspaceSymbolMap } from '../client/lib/codeMap.ts';
import {
  detectTruncation,
  mergeContinuedChunk,
  stripLeadingTrailingFences,
} from '../client/lib/codeTruncate.ts';
import {
  chooseNextFailoverRole,
  detectSingleFileRequest,
  enforceHtmlFirstLayerDependencies,
  executeChatComplexityRoute,
  isConfusionOrReactionPrompt,
  isTrivialPrompt,
} from '../client/lib/managerAllocator.ts';
import { applySearchReplacePatches, PATCH_FORMAT_INSTRUCTIONS } from '../client/lib/patchEngine.ts';
import { extractHtmlDomSummary, normalizeRepoPath } from '../client/lib/projectBundler.ts';
import {
  formatLessonsPromptBlock,
  recordExecutionFailureLesson,
  recordVerificationLessons,
  selectRelevantLessons,
  type StorageLike,
} from '../client/lib/projectMemory.ts';
import {
  checkCrossFileConsistency,
  classifyFinalProjectStatus,
  verifyWorkspaceFiles,
} from '../client/lib/projectVerifier.ts';
import { synthesizeRuntimeTests } from '../client/lib/runtimeVerifier.ts';
import { executeForRole } from './apiRouter.ts';
import { redactSecrets } from './crypto.ts';
import {
  computeProjectProgress,
  detectCycle,
  FileLockRegistry,
  getReadyTasks,
  type SchedulableTask,
} from './dagScheduler.ts';
import { newId } from './db.ts';
import { ROLE_LABELS } from './routerLogic.ts';
import { TEAM_ROLE_IDS } from './seed.ts';
import { verifyProjectFiles } from './verifier.ts';
import { wsHub } from './wsHub.ts';
import type {
  ActivityLogRecord,
  ApiRole,
  LiveFileStatus,
  LiveOrchestrationState,
  OrchestrationSummary,
  TaskStatus,
} from '../shared/types.ts';

type WorkerRole = 'worker_1' | 'worker_2' | 'worker_3';
const WORKER_ROLES: readonly WorkerRole[] = ['worker_1', 'worker_2', 'worker_3'] as const;

interface PlannedTaskSpec {
  key: string;
  title: string;
  description: string;
  taskType: string;
  requiredCapability: string;
  priority: number;
  workerRole: WorkerRole;
  targetFile: string | null;
  dependsOnKeys: string[];
}

interface CeoPlanResult {
  mode: 'standard' | 'project';
  complexity?: 'trivial' | 'standard';
  directReply?: string;
  projectAction?: 'new_project' | 'update_existing';
  isSingleFileMode?: boolean;
  projectName?: string;
  projectDescription?: string;
  objectives: string[];
  planSummary: string;
}

function normalizeWorkerRole(raw: unknown, index: number): WorkerRole {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'worker_1' || s === 'worker1' || s === 'worker 1') return 'worker_1';
  if (s === 'worker_2' || s === 'worker2' || s === 'worker 2') return 'worker_2';
  if (s === 'worker_3' || s === 'worker3' || s === 'worker 3') return 'worker_3';
  return WORKER_ROLES[index % WORKER_ROLES.length];
}

const serverMemoryCache = new Map<string, string>();
const SERVER_LESSONS_FILE = path.resolve(process.cwd(), '.kaalz-data', 'lessons.json');

function getServerMemoryStorage(): StorageLike {
  return {
    getItem(key: string): string | null {
      if (serverMemoryCache.has(key)) return serverMemoryCache.get(key) ?? null;
      try {
        if (fs.existsSync(SERVER_LESSONS_FILE)) {
          const parsed = JSON.parse(fs.readFileSync(SERVER_LESSONS_FILE, 'utf8')) as Record<string, string>;
          if (parsed && typeof parsed[key] === 'string') {
            serverMemoryCache.set(key, parsed[key]);
            return parsed[key];
          }
        }
      } catch {
        // Ignore read failure and fall back to memory cache
      }
      return null;
    },
    setItem(key: string, value: string): void {
      serverMemoryCache.set(key, value);
      try {
        const dir = path.dirname(SERVER_LESSONS_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        let existing: Record<string, string> = {};
        if (fs.existsSync(SERVER_LESSONS_FILE)) {
          try {
            existing = JSON.parse(fs.readFileSync(SERVER_LESSONS_FILE, 'utf8')) as Record<string, string>;
          } catch {
            existing = {};
          }
        }
        existing[key] = value;
        fs.writeFileSync(SERVER_LESSONS_FILE, JSON.stringify(existing), 'utf8');
      } catch {
        // Keep in-memory cache intact if disk write fails
      }
    },
  };
}

function logActivity(
  db: DatabaseSync,
  params: {
    userId: string;
    projectId?: string | null;
    conversationId?: string | null;
    level: ActivityLogRecord['level'];
    category: ActivityLogRecord['category'];
    actor: string;
    message: string;
    details?: Record<string, unknown> | null;
  },
): ActivityLogRecord {
  const id = newId('act');
  const createdAt = new Date().toISOString();
  const safeMsg = redactSecrets(params.message);

  db.prepare(`
    INSERT INTO activity_logs (
      id, user_id, project_id, conversation_id, level, category, actor, message, details_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    params.userId,
    params.projectId ?? null,
    params.conversationId ?? null,
    params.level,
    params.category,
    params.actor,
    safeMsg,
    params.details ? JSON.stringify(params.details) : null,
    createdAt,
  );

  const record: ActivityLogRecord = {
    id,
    projectId: params.projectId ?? null,
    conversationId: params.conversationId ?? null,
    level: params.level,
    category: params.category,
    actor: params.actor,
    message: safeMsg,
    details: params.details ?? null,
    createdAt,
  };

  wsHub.emitToUser(params.userId, 'activity:log', record);
  return record;
}

function emitLiveState(userId: string, state: LiveOrchestrationState): void {
  wsHub.emitToUser(userId, 'orchestration:state', state);
}

function safeExtractJson<T>(raw: string, fallback: T): T {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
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

function stripCodeFences(raw: string): string {
  return stripLeadingTrailingFences(raw);
}

async function generateFileWithContinuation(
  db: DatabaseSync,
  params: {
    userId: string;
    role: WorkerRole | 'manager';
    targetFile: string;
    timeoutMs: number;
    systemPrompt: string;
    userPrompt: string;
  },
): Promise<{
  content: string;
  connectionId: string;
  connectionName: string;
  modelName: string;
  tokensEstimated: number;
  latencyMs: number;
}> {
  const first = await executeForRole(db, {
    userId: params.userId,
    role: params.role,
    timeoutMs: params.timeoutMs,
    systemPrompt: params.systemPrompt,
    userPrompt: params.userPrompt,
  });

  let merged = stripLeadingTrailingFences(first.text);
  let totalTokens = first.tokensEstimated;
  let totalLatency = first.latencyMs;

  for (let pass = 0; pass < 2; pass++) {
    const trunc = detectTruncation(merged, params.targetFile);
    if (!trunc.truncated) break;

    const tail = merged.slice(-900);
    const cont = await executeForRole(db, {
      userId: params.userId,
      role: params.role,
      timeoutMs: params.timeoutMs,
      systemPrompt: `You are continuing an incomplete file "${params.targetFile}" seamlessly from where it stopped. Output ONLY the remaining continuation code (no markdown fences, no commentary).`,
      userPrompt: `Truncation detected (${trunc.reasons.join(', ')}).\n\nLast lines already written:\n${tail}\n\nContinue cleanly to complete "${params.targetFile}":`,
    });

    totalTokens += cont.tokensEstimated;
    totalLatency += cont.latencyMs;
    const nextMerged = mergeContinuedChunk(merged, cont.text);
    if (nextMerged.length <= merged.length + 10) break;
    merged = nextMerged;
  }

  return {
    content: merged,
    connectionId: first.connectionId,
    connectionName: first.connectionName,
    modelName: first.modelName,
    tokensEstimated: totalTokens,
    latencyMs: totalLatency,
  };
}

function inferLanguage(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    py: 'python',
    json: 'json',
    html: 'html',
    css: 'css',
    md: 'markdown',
    sql: 'sql',
    yml: 'yaml',
    yaml: 'yaml',
    sh: 'bash',
  };
  return map[ext] ?? 'text';
}

function updateRoleStatus(
  db: DatabaseSync,
  userId: string,
  role: ApiRole,
  fields: {
    status: 'idle' | 'working' | 'verifying' | 'error';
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
  const roleId = TEAM_ROLE_IDS[role];
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE agents
    SET status = ?,
        current_task_id = ?,
        current_task_title = ?,
        current_api_id = COALESCE(?, current_api_id),
        current_api_name = COALESCE(?, current_api_name),
        current_model = COALESCE(?, current_model),
        progress = ?,
        tasks_completed = tasks_completed + ?,
        error_count = error_count + ?,
        last_error = ?,
        last_activity_at = ?
    WHERE id = ?
  `).run(
    fields.status,
    fields.currentTaskId ?? null,
    fields.currentTaskTitle ?? null,
    fields.currentApiId ?? null,
    fields.currentApiName ?? null,
    fields.currentModel ?? null,
    fields.progress ?? 0,
    fields.incrementCompleted ? 1 : 0,
    fields.incrementError ? 1 : 0,
    fields.lastError ?? null,
    now,
    roleId,
  );

  wsHub.emitToUser(userId, 'agent:update', { id: roleId, role, ...fields, lastActivityAt: now });
}

export async function processChatMessage(
  db: DatabaseSync,
  params: {
    userId: string;
    conversationId: string;
    userMessage: string;
    projectMode?: 'auto' | 'project' | 'standard';
    attachmentText?: string;
    attachmentName?: string;
  },
): Promise<{
  assistantMessageId: string;
  content: string;
  projectId: string | null;
  orchestrationSummary: OrchestrationSummary;
}> {
  const settings = db
    .prepare('SELECT * FROM user_settings WHERE user_id = ?')
    .get(params.userId) as
    | {
        max_concurrency: number;
        auto_verify: number;
        default_timeout_ms: number;
      }
    | undefined;

  const maxConcurrency = Math.max(1, Math.min(3, settings?.max_concurrency ?? 3));
  const timeoutMs = settings?.default_timeout_ms ?? 60000;

  const convRow = db
    .prepare('SELECT project_id FROM conversations WHERE id = ? AND user_id = ?')
    .get(params.conversationId, params.userId) as { project_id: string | null } | undefined;
  const existingProjectId = convRow?.project_id ?? null;

  let existingProjectSummary = '';
  if (existingProjectId) {
    const projRow = db
      .prepare('SELECT id, name, description, status, ceo_verdict FROM projects WHERE id = ? AND user_id = ?')
      .get(existingProjectId, params.userId) as
      | { id: string; name: string; description: string; status: string; ceo_verdict: string | null }
      | undefined;
    if (projRow) {
      const existingFiles = db
        .prepare('SELECT path, lines FROM project_files WHERE project_id = ? ORDER BY path ASC')
        .all(existingProjectId) as Array<{ path: string; lines: number }>;
      const recentTasks = db
        .prepare('SELECT title, target_file, status, error_message FROM tasks WHERE project_id = ? ORDER BY priority DESC')
        .all(existingProjectId) as Array<{ title: string; target_file: string | null; status: string; error_message: string | null }>;
      const hasIndexHtml = existingFiles.some((f) => f.path.toLowerCase() === 'index.html');
      const taskSummary = recentTasks
        .map((t) => `${t.target_file ?? t.title}: ${t.status}${t.error_message ? ` (${t.error_message.slice(0, 120)})` : ''}`)
        .join('; ');
      existingProjectSummary = `Existing workspace project in this chat: "${projRow.name}" [status: ${projRow.status}] (${existingFiles.length} files, has index.html: ${hasIndexHtml ? 'YES' : 'NO'}).\nFiles: ${existingFiles.map((f) => `${f.path} (${f.lines}L)`).join(', ')}${taskSummary ? `\nTasks: ${taskSummary}` : ''}${projRow.ceo_verdict ? `\nLast verdict: ${projRow.ceo_verdict.slice(0, 180)}` : ''}`;
    }
  }

  const recentMessages = db
    .prepare(
      'SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 6',
    )
    .all(params.conversationId) as Array<{ role: string; content: string }>;
  const historyContext = recentMessages
    .reverse()
    .map((m) => `${m.role.toUpperCase()}: ${m.content.slice(0, 800)}`)
    .join('\n');

  const fullPrompt = params.attachmentText
    ? `${params.userMessage}\n\n[Attached file: ${params.attachmentName ?? 'attachment.txt'}]\n${params.attachmentText.slice(0, 12000)}`
    : params.userMessage;

  emitLiveState(params.userId, {
    conversationId: params.conversationId,
    projectId: existingProjectId,
    isRunning: true,
    phase: 'CEO analyzing request & creating plan',
    activeAgentsCount: 1,
    totalTasks: 5,
    completedTasks: 0,
    failedTasks: 0,
    managersActive: ['Manager'],
    activeAgentNames: ['CEO'],
  });

  logActivity(db, {
    userId: params.userId,
    conversationId: params.conversationId,
    level: 'info',
    category: 'ceo',
    actor: 'CEO',
    message: `Analyzing request and creating plan: "${params.userMessage.slice(0, 120)}"`,
  });

  try {
    // 1. CEO analyzes request & creates the complete plan (CEO API ONLY)
    updateRoleStatus(db, params.userId, 'ceo', {
      status: 'working',
      currentTaskTitle: 'Analyzing request and creating execution plan',
      progress: 35,
    });

    const requestedMode = params.projectMode ?? 'auto';
    const isSingleHtmlRequested = detectSingleFileRequest(fullPrompt);
    const isConfusionReaction = isConfusionOrReactionPrompt(params.userMessage);
    const looksLikeFollowupEdit =
      !isConfusionReaction &&
      Boolean(existingProjectSummary) &&
      /\b(fix|error|white\s*page|white\s*screen|blank|preview|runnable|update|upgrade|add|change|edit|convert|improve|broken|bug|issue|sai\s*kar|theek|kaam\s*nai)\b/i.test(
        params.userMessage,
      );

    let ceoPlanRes;
    try {
      ceoPlanRes = await executeForRole(db, {
        userId: params.userId,
        role: 'ceo',
        jsonMode: true,
        timeoutMs,
        systemPrompt: `You are the CEO of Kaal Z. Your team consists of 1 Manager and 3 Workers (Worker 1, Worker 2, Worker 3).
Analyze the user's request and create the complete high-level plan:
1) Decide "mode": "standard" (question, greeting, explanation, reaction/confusion like "wtf"/"why?", analysis, conversation) OR "project" (building, modifying, fixing, or converting a web app, SaaS, dashboard, game, tool, or code workspace).
${requestedMode === 'project' ? 'NOTE: The user explicitly selected App Builder mode — use "mode": "project".' : ''}
${requestedMode === 'standard' ? 'NOTE: The user explicitly selected Chat Only mode — use "mode": "standard".' : ''}
2) For "mode": "standard", set "complexity": "trivial" ONLY for greetings, direct factual questions, or short confusion/diagnostic replies about the last project (write a helpful, honest explanation in "directReply" referencing any failed task or file status, without mentioning CEO/Manager/Workers). Otherwise set "complexity": "standard" and leave "directReply": "".
3) If an existing project exists in this conversation and the user explicitly asks to fix preview/errors/white-screen, upgrade, convert, or modify it, set "projectAction": "update_existing". NEVER launch a rebuild for brief confusion reactions like "wtf", "why?", or "kya hua" — answer clearly in "standard" mode instead and ask if they want to retry/fix.
4) Kaal Z Preview executes browser-runnable HTML5 + CSS3 + Vanilla JS directly in an iframe (with NO Node server or Vite build step). Plan every app/SaaS/UI deliverable so it runs cleanly in the browser via index.html, css/app.css, and js/app.js (or a single self-contained index.html if requested).
Return strictly JSON:
{
  "mode": "standard" | "project",
  "complexity": "trivial" | "standard",
  "directReply": "",
  "projectAction": "new_project" | "update_existing",
  "isSingleFileMode": false,
  "projectName": "concise project title if project",
  "projectDescription": "1-2 sentence summary if project",
  "objectives": ["objective 1", "objective 2", "objective 3"],
  "planSummary": "complete strategic plan for the Manager"
}`,
        userPrompt: `${existingProjectSummary ? `${existingProjectSummary}\n\n` : ''}Conversation history:\n${historyContext || '(new conversation)'}\n\nUser Request:\n${fullPrompt}`,
      });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      updateRoleStatus(db, params.userId, 'ceo', {
        status: 'error',
        lastError: msg,
        incrementError: true,
      });
      throw err;
    }

    updateRoleStatus(db, params.userId, 'ceo', {
      status: 'idle',
      currentApiId: ceoPlanRes.connectionId,
      currentApiName: ceoPlanRes.connectionName,
      currentModel: ceoPlanRes.modelName,
      progress: 100,
      incrementCompleted: true,
    });

    const fallbackMode: CeoPlanResult['mode'] =
      requestedMode === 'project'
        ? 'project'
        : requestedMode === 'standard'
          ? 'standard'
          : looksLikeFollowupEdit ||
              /\b(build|create|develop|generate|architect|implement|scaffold|make|convert)\b.*\b(app|website|site|web|platform|page|html|game|dashboard|tool|calculator|project|saas|system)\b/i.test(
                params.userMessage,
              )
            ? 'project'
            : 'standard';

    const ceoPlan = safeExtractJson<CeoPlanResult>(ceoPlanRes.text, {
      mode: fallbackMode,
      complexity: fallbackMode === 'standard' && isTrivialPrompt(params.userMessage) ? 'trivial' : 'standard',
      projectAction: looksLikeFollowupEdit ? 'update_existing' : 'new_project',
      isSingleFileMode: isSingleHtmlRequested,
      projectName: 'Kaal Z Project',
      projectDescription: params.userMessage.slice(0, 200),
      objectives: ['Complete request accurately', 'Verify browser preview runs cleanly with zero errors'],
      planSummary: 'Analyze requirements, execute HTML structure first then CSS/JS in parallel across Worker 1-3, verify HTML/CSS/JS, and finalize.',
    });

    if (requestedMode === 'project') ceoPlan.mode = 'project';
    else if (requestedMode === 'standard' || isConfusionReaction) {
      ceoPlan.mode = 'standard';
      if (isConfusionReaction) {
        ceoPlan.complexity = 'trivial';
        if (existingProjectSummary) ceoPlan.directReply = '';
      }
    }
    if (ceoPlan.mode === 'standard' && isTrivialPrompt(params.userMessage)) {
      ceoPlan.complexity = 'trivial';
    }
    if (looksLikeFollowupEdit && existingProjectId && !ceoPlan.projectAction) {
      ceoPlan.projectAction = 'update_existing';
    }
    if (isSingleHtmlRequested) {
      ceoPlan.isSingleFileMode = true;
    }

    logActivity(db, {
      userId: params.userId,
      conversationId: params.conversationId,
      level: 'info',
      category: 'ceo',
      actor: 'CEO',
      message: `Plan ready (${ceoPlan.mode.toUpperCase()} mode) via ${ceoPlanRes.modelName}.`,
      details: { objectives: ceoPlan.objectives },
    });

    if (ceoPlan.mode === 'standard') {
      const chatRoute = await executeChatComplexityRoute({
        isProjectMode: false,
        complexity: ceoPlan.complexity,
        directReply: ceoPlan.directReply,
        runDirectAnswer: async () => {
          const directRes = await executeForRole(db, {
            userId: params.userId,
            role: 'ceo',
            timeoutMs,
            systemPrompt:
              'You are Kaal Z, a helpful, friendly, direct AI assistant. Answer naturally and concisely. If the user is confused or frustrated about the workspace project shown below, explain honestly what succeeded, which files/tasks failed and why, and offer to fix/retry if they say "fix it" or "retry". Never mention internal roles (CEO, Manager, Workers).',
            userPrompt: `${existingProjectSummary ? `${existingProjectSummary}\n\n` : ''}${historyContext ? `Recent chat:\n${historyContext}\n\n` : ''}${fullPrompt}`,
          });
          return directRes.text;
        },
        runFullWorkerFanout: async () => {
          const res = await executeStandardWorkflow(db, {
            userId: params.userId,
            conversationId: params.conversationId,
            fullPrompt,
            historyContext,
            ceoPlan,
            timeoutMs,
          });
          return res.content;
        },
      });

      if (chatRoute.skippedFanout) {
        const assistantMessageId = newId('msg');
        const now = new Date().toISOString();
        const orchestrationSummary: OrchestrationSummary = {
          mode: 'standard',
          projectId: null,
          activeAgentsCount: 1,
          managersInvolved: [],
          tasksTotal: 1,
          tasksCompleted: 1,
          tasksFailed: 0,
          verificationPassed: true,
          ceoApproved: true,
          phase: 'Completed',
        };
        db.prepare(`
          INSERT INTO messages (id, conversation_id, role, content, project_id, orchestration_summary_json, created_at)
          VALUES (?, ?, 'assistant', ?, NULL, ?, ?)
        `).run(
          assistantMessageId,
          params.conversationId,
          chatRoute.text,
          JSON.stringify(orchestrationSummary),
          now,
        );
        db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, params.conversationId);
        emitLiveState(params.userId, {
          conversationId: params.conversationId,
          projectId: null,
          isRunning: false,
          phase: 'Completed',
          activeAgentsCount: 0,
          totalTasks: 1,
          completedTasks: 1,
          failedTasks: 0,
          managersActive: [],
          activeAgentNames: [],
        });
        return {
          assistantMessageId,
          content: chatRoute.text,
          projectId: null,
          orchestrationSummary,
        };
      }

      const lastAssist = db
        .prepare("SELECT id, orchestration_summary_json FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1")
        .get(params.conversationId) as { id: string; orchestration_summary_json: string | null } | undefined;
      return {
        assistantMessageId: lastAssist?.id ?? newId('msg'),
        content: chatRoute.text,
        projectId: null,
        orchestrationSummary: safeExtractJson<OrchestrationSummary>(
          lastAssist?.orchestration_summary_json ?? '',
          {
            mode: 'standard',
            projectId: null,
            activeAgentsCount: 5,
            managersInvolved: ['Manager'],
            tasksTotal: 6,
            tasksCompleted: 6,
            tasksFailed: 0,
            verificationPassed: true,
            ceoApproved: true,
            phase: 'Completed',
          },
        ),
      };
    }

    return await executeProjectWorkflow(db, {
      userId: params.userId,
      conversationId: params.conversationId,
      existingProjectId:
        ceoPlan.projectAction === 'update_existing' && existingProjectSummary ? existingProjectId : null,
      fullPrompt,
      ceoPlan,
      maxConcurrency,
      timeoutMs,
    });
  } catch (err) {
    const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
    logActivity(db, {
      userId: params.userId,
      conversationId: params.conversationId,
      level: 'error',
      category: 'ceo',
      actor: 'CEO',
      message: errMsg,
    });
    emitLiveState(params.userId, {
      conversationId: params.conversationId,
      projectId: null,
      isRunning: false,
      phase: 'Failed',
      activeAgentsCount: 0,
      totalTasks: 0,
      completedTasks: 0,
      failedTasks: 1,
      managersActive: [],
      activeAgentNames: [],
    });
    throw err;
  }
}

async function executeStandardWorkflow(
  db: DatabaseSync,
  ctx: {
    userId: string;
    conversationId: string;
    fullPrompt: string;
    historyContext: string;
    ceoPlan: CeoPlanResult;
    timeoutMs: number;
  },
): Promise<{
  assistantMessageId: string;
  content: string;
  projectId: string | null;
  orchestrationSummary: OrchestrationSummary;
}> {
  // 2. Manager breaks CEO plan into 3 separate tasks (one for Worker 1, Worker 2, Worker 3)
  emitLiveState(ctx.userId, {
    conversationId: ctx.conversationId,
    projectId: null,
    isRunning: true,
    phase: 'Manager dividing plan into Worker 1, Worker 2, and Worker 3 tasks',
    activeAgentsCount: 1,
    totalTasks: 6,
    completedTasks: 1,
    failedTasks: 0,
    managersActive: ['Manager'],
    activeAgentNames: ['Manager'],
  });

  updateRoleStatus(db, ctx.userId, 'manager', {
    status: 'working',
    currentTaskTitle: 'Breaking CEO plan into tasks for Worker 1, Worker 2, Worker 3',
    progress: 40,
  });

  let mgrPlanRes;
  try {
    mgrPlanRes = await executeForRole(db, {
      userId: ctx.userId,
      role: 'manager',
      jsonMode: true,
      timeoutMs: ctx.timeoutMs,
      systemPrompt: `You are the Manager in Kaal Z.
Convert the CEO's plan into 3 distinct, non-overlapping tasks for Worker 1, Worker 2, and Worker 3:
- worker_1: Primary research, domain facts, and core solution structure
- worker_2: Design, technical implementation/examples, and edge cases
- worker_3: Verification, testing checks, clarity, and potential fixes
Return strictly JSON:
{
  "worker_1": "clear instruction for Worker 1",
  "worker_2": "clear instruction for Worker 2",
  "worker_3": "clear instruction for Worker 3"
}`,
      userPrompt: `CEO Plan:\n${ctx.ceoPlan.planSummary}\nObjectives:\n- ${ctx.ceoPlan.objectives.join('\n- ')}\n\nUser Request:\n${ctx.fullPrompt}`,
    });
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    updateRoleStatus(db, ctx.userId, 'manager', {
      status: 'error',
      lastError: msg,
      incrementError: true,
    });
    throw err;
  }

  updateRoleStatus(db, ctx.userId, 'manager', {
    status: 'idle',
    currentApiId: mgrPlanRes.connectionId,
    currentApiName: mgrPlanRes.connectionName,
    currentModel: mgrPlanRes.modelName,
    progress: 100,
    incrementCompleted: true,
  });

  const assignments = safeExtractJson<Record<WorkerRole, string>>(mgrPlanRes.text, {
    worker_1: 'Research core facts and draft the primary answer.',
    worker_2: 'Develop practical examples, structure, and implementation details.',
    worker_3: 'Verify accuracy, edge cases, and potential issues or fixes.',
  });

  logActivity(db, {
    userId: ctx.userId,
    conversationId: ctx.conversationId,
    level: 'info',
    category: 'manager',
    actor: 'Manager',
    message: 'Assigned parallel tasks to Worker 1, Worker 2, and Worker 3.',
  });

  // 3. Worker 1, Worker 2, Worker 3 execute in parallel using ONLY their respective APIs
  emitLiveState(ctx.userId, {
    conversationId: ctx.conversationId,
    projectId: null,
    isRunning: true,
    phase: 'Worker 1, Worker 2, and Worker 3 working in parallel',
    activeAgentsCount: 3,
    totalTasks: 6,
    completedTasks: 2,
    failedTasks: 0,
    managersActive: ['Manager'],
    activeAgentNames: ['Worker 1', 'Worker 2', 'Worker 3'],
  });

  const workerOutputs = await Promise.all(
    WORKER_ROLES.map(async (role) => {
      const label = ROLE_LABELS[role];
      const instruction = assignments[role] || 'Complete your assigned part of the CEO plan.';
      updateRoleStatus(db, ctx.userId, role, {
        status: 'working',
        currentTaskTitle: instruction.slice(0, 120),
        progress: 45,
      });
      logActivity(db, {
        userId: ctx.userId,
        conversationId: ctx.conversationId,
        level: 'info',
        category: 'worker',
        actor: label,
        message: `Executing task: ${instruction.slice(0, 140)}`,
      });

      try {
        const res = await executeForRole(db, {
          userId: ctx.userId,
          role,
          timeoutMs: ctx.timeoutMs,
          systemPrompt: `You are ${label} in Kaal Z. Complete your assigned task thoroughly and accurately based on the CEO plan and user request.`,
          userPrompt: `Assigned Task:\n${instruction}\n\nConversation Context:\n${ctx.historyContext}\n\nUser Request:\n${ctx.fullPrompt}`,
        });
        updateRoleStatus(db, ctx.userId, role, {
          status: 'idle',
          currentApiId: res.connectionId,
          currentApiName: res.connectionName,
          currentModel: res.modelName,
          progress: 100,
          incrementCompleted: true,
        });
        logActivity(db, {
          userId: ctx.userId,
          conversationId: ctx.conversationId,
          level: 'success',
          category: 'worker',
          actor: label,
          message: `Completed task via ${res.modelName} (${res.latencyMs}ms).`,
        });
        return `### ${label}\n${res.text}`;
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        updateRoleStatus(db, ctx.userId, role, {
          status: 'error',
          lastError: msg,
          incrementError: true,
        });
        throw err;
      }
    }),
  );

  // 4. Manager reviews all Worker results (Manager API ONLY)
  emitLiveState(ctx.userId, {
    conversationId: ctx.conversationId,
    projectId: null,
    isRunning: true,
    phase: 'Manager reviewing Worker 1, Worker 2, and Worker 3 results',
    activeAgentsCount: 1,
    totalTasks: 6,
    completedTasks: 5,
    failedTasks: 0,
    managersActive: ['Manager'],
    activeAgentNames: ['Manager'],
  });

  updateRoleStatus(db, ctx.userId, 'manager', {
    status: 'verifying',
    currentTaskTitle: 'Reviewing all Worker results',
    progress: 75,
  });

  const mgrReviewRes = await executeForRole(db, {
    userId: ctx.userId,
    role: 'manager',
    timeoutMs: ctx.timeoutMs,
    systemPrompt: `You are the Manager in Kaal Z. Review the outputs from Worker 1, Worker 2, and Worker 3 against the CEO's plan, resolve conflicts, and assemble a verified draft for CEO final review.`,
    userPrompt: `CEO Plan:\n${ctx.ceoPlan.planSummary}\n\nUser Request:\n${ctx.fullPrompt}\n\nWorker Results:\n${workerOutputs.join('\n\n')}`,
  });

  updateRoleStatus(db, ctx.userId, 'manager', {
    status: 'idle',
    currentApiId: mgrReviewRes.connectionId,
    currentApiName: mgrReviewRes.connectionName,
    currentModel: mgrReviewRes.modelName,
    progress: 100,
    incrementCompleted: true,
  });

  logActivity(db, {
    userId: ctx.userId,
    conversationId: ctx.conversationId,
    level: 'info',
    category: 'manager',
    actor: 'Manager',
    message: 'Reviewed Worker 1-3 outputs and submitted consolidated package to CEO.',
  });

  // 5. CEO performs final review and gives final response (CEO API ONLY)
  emitLiveState(ctx.userId, {
    conversationId: ctx.conversationId,
    projectId: null,
    isRunning: true,
    phase: 'CEO performing final review',
    activeAgentsCount: 1,
    totalTasks: 6,
    completedTasks: 5,
    failedTasks: 0,
    managersActive: [],
    activeAgentNames: ['CEO'],
  });

  updateRoleStatus(db, ctx.userId, 'ceo', {
    status: 'verifying',
    currentTaskTitle: 'Performing final review and preparing final answer',
    progress: 90,
  });

  const finalCeoRes = await executeForRole(db, {
    userId: ctx.userId,
    role: 'ceo',
    timeoutMs: ctx.timeoutMs,
    systemPrompt: `You are Kaal Z answering the user's request directly.
Synthesize the reviewed draft into one clear, natural, helpful response.
Never mention internal roles (CEO, Manager, Workers), routing, checklists, or internal orchestration processes.`,
    userPrompt: `User Request:\n${ctx.fullPrompt}\n\nReviewed Draft:\n${mgrReviewRes.text}`,
  });

  updateRoleStatus(db, ctx.userId, 'ceo', {
    status: 'idle',
    currentApiId: finalCeoRes.connectionId,
    currentApiName: finalCeoRes.connectionName,
    currentModel: finalCeoRes.modelName,
    progress: 100,
    incrementCompleted: true,
  });

  logActivity(db, {
    userId: ctx.userId,
    conversationId: ctx.conversationId,
    level: 'success',
    category: 'ceo',
    actor: 'CEO',
    message: 'Final review approved and response delivered.',
  });

  const assistantMessageId = newId('msg');
  const now = new Date().toISOString();
  const orchestrationSummary: OrchestrationSummary = {
    mode: 'standard',
    projectId: null,
    activeAgentsCount: 5,
    managersInvolved: ['Manager'],
    tasksTotal: 6,
    tasksCompleted: 6,
    tasksFailed: 0,
    verificationPassed: true,
    ceoApproved: true,
    phase: 'Completed',
  };

  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, project_id, orchestration_summary_json, created_at)
    VALUES (?, ?, 'assistant', ?, NULL, ?, ?)
  `).run(
    assistantMessageId,
    ctx.conversationId,
    finalCeoRes.text,
    JSON.stringify(orchestrationSummary),
    now,
  );

  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, ctx.conversationId);

  emitLiveState(ctx.userId, {
    conversationId: ctx.conversationId,
    projectId: null,
    isRunning: false,
    phase: 'Completed',
    activeAgentsCount: 0,
    totalTasks: 6,
    completedTasks: 6,
    failedTasks: 0,
    managersActive: [],
    activeAgentNames: [],
  });

  return {
    assistantMessageId,
    content: finalCeoRes.text,
    projectId: null,
    orchestrationSummary,
  };
}

async function executeProjectWorkflow(
  db: DatabaseSync,
  ctx: {
    userId: string;
    conversationId: string;
    existingProjectId: string | null;
    fullPrompt: string;
    ceoPlan: CeoPlanResult;
    maxConcurrency: number;
    timeoutMs: number;
  },
): Promise<{
  assistantMessageId: string;
  content: string;
  projectId: string;
  orchestrationSummary: OrchestrationSummary;
}> {
  const isUpdatingExisting = Boolean(ctx.existingProjectId);
  const existingRow = isUpdatingExisting
    ? (db
        .prepare('SELECT id, name, description FROM projects WHERE id = ? AND user_id = ?')
        .get(ctx.existingProjectId!, ctx.userId) as
        | { id: string; name: string; description: string }
        | undefined)
    : undefined;

  const projectId = existingRow?.id ?? newId('prj');
  const now = new Date().toISOString();
  const projectName = existingRow?.name || ctx.ceoPlan.projectName || 'Kaal Z Project';
  const projectDescription = ctx.ceoPlan.projectDescription || existingRow?.description || ctx.fullPrompt.slice(0, 240);
  const isSingleFileMode = Boolean(ctx.ceoPlan.isSingleFileMode);

  if (existingRow) {
    db.prepare(`
      UPDATE projects
      SET status = 'PLANNING',
          progress = 10,
          verification_status = 'pending',
          updated_at = ?
      WHERE id = ?
    `).run(now, projectId);
  } else {
    db.prepare(`
      INSERT INTO projects (
        id, user_id, conversation_id, name, description, status, progress,
        requirements_json, architecture_summary, total_lines, total_files,
        verification_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'PLANNING', 5, ?, '', 0, 0, 'pending', ?, ?)
    `).run(
      projectId,
      ctx.userId,
      ctx.conversationId,
      projectName,
      projectDescription,
      JSON.stringify(ctx.ceoPlan.objectives),
      now,
      now,
    );
  }

  db.prepare('UPDATE conversations SET project_id = ?, updated_at = ? WHERE id = ?').run(
    projectId,
    now,
    ctx.conversationId,
  );

  wsHub.emitToUser(ctx.userId, 'project:update', { id: projectId, status: 'PLANNING', progress: 5 });

  logActivity(db, {
    userId: ctx.userId,
    projectId,
    conversationId: ctx.conversationId,
    level: 'info',
    category: 'project',
    actor: 'CEO',
    message: existingRow
      ? `Updating project workspace "${projectName}" (${projectId}).`
      : `Created project workspace "${projectName}" (${projectId}).`,
  });

  const existingFilesForPlan = db
    .prepare('SELECT path, content FROM project_files WHERE project_id = ? ORDER BY path ASC')
    .all(projectId) as Array<{ path: string; content: string }>;
  const existingSnapshot =
    existingFilesForPlan.length > 0
      ? `\nExisting files in workspace:\n${existingFilesForPlan
          .slice(0, 12)
          .map((f) => `- ${f.path} (${f.content.split('\n').length} lines)`)
          .join('\n')}`
      : '';

  // 2. Manager breaks CEO plan into browser-runnable tasks assigned across Worker 1, Worker 2, Worker 3 (Manager API ONLY)
  emitLiveState(ctx.userId, {
    conversationId: ctx.conversationId,
    projectId,
    isRunning: true,
    phase: 'Manager converting CEO plan into tasks for Worker 1, Worker 2, and Worker 3',
    activeAgentsCount: 1,
    totalTasks: 1,
    completedTasks: 0,
    failedTasks: 0,
    managersActive: ['Manager'],
    activeAgentNames: ['Manager'],
  });

  updateRoleStatus(db, ctx.userId, 'manager', {
    status: 'working',
    currentTaskTitle: `Dividing "${projectName}" into Worker 1-3 tasks`,
    progress: 35,
  });

  let mgrPlanRes;
  try {
    mgrPlanRes = await executeForRole(db, {
      userId: ctx.userId,
      role: 'manager',
      jsonMode: true,
      timeoutMs: ctx.timeoutMs,
      systemPrompt: `You are the Manager in Kaal Z.
Convert the CEO's project plan into modular file tasks and assign EVERY task to "worker_1", "worker_2", or "worker_3".

CRITICAL PREVIEW & RUNTIME RULES:
- Kaal Z Live Preview runs directly in a browser iframe WITHOUT Node.js, npm install, Vite, Next.js, or Webpack!
- NEVER output React JSX/TSX (.jsx/.tsx), Next.js pages, or ES module "import ... from 'react'" / "require(...)" files for the frontend!
- ALWAYS build a browser-runnable web application using:
  ${
    isSingleFileMode
      ? '1) A single self-contained "index.html" with all CSS inside <style> and all Vanilla JavaScript inside <script> (classic scripts, no external blocking CDNs).'
      : '1) "index.html" (complete semantic HTML linking <link rel="stylesheet" href="css/app.css"> and <script src="js/app.js"></script>), 2) "css/app.css" (self-contained responsive CSS with CSS variables, no Tailwind CDN needed), 3) "js/app.js" (complete interactive Vanilla JS + localStorage persistence + inline SVG icons, no ES module import/export, no window.alert).'
  }
  Plus "README.md" documenting features.
- If the user asked for a full-stack/OS/SaaS platform (with backend/database specs), you MAY also add "docs/architecture.md" or "server/schema.sql", while ensuring the primary "index.html" + "css/app.css" + "js/app.js" app delivers the COMPLETE interactive UI and real client-side state in Preview!
- Use "worker_1" for "index.html" with "dependsOnKeys": [].
- Make "css/app.css" (worker_2) and "js/app.js" (worker_3) have "dependsOnKeys": ["html"] so CSS and JS read the actual generated DOM IDs and semantic classes from index.html instead of guessing mismatched selectors!
- NEVER rely on unloaded Tailwind CSS classes in index.html — use explicit semantic class names and IDs that css/app.css styles directly.
Return strictly JSON:
{
  "architectureSummary": "concise technical overview",
  "requirements": ["req 1", "req 2"],
  "tasks": [
    {
      "key": "html",
      "title": "Build index.html entry and semantic layout",
      "description": "Exact markup, element IDs, tabs/views, linking css/app.css and js/app.js",
      "taskType": "code",
      "requiredCapability": "coding",
      "priority": 100,
      "workerRole": "worker_1",
      "targetFile": "index.html",
      "dependsOnKeys": []
    }
  ]
}`,
      userPrompt: `Project: ${projectName}\nCEO Plan:\n${ctx.ceoPlan.planSummary}\nObjectives:\n- ${ctx.ceoPlan.objectives.join('\n- ')}${existingSnapshot}\n\nFull Specification:\n${ctx.fullPrompt}`,
    });
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    updateRoleStatus(db, ctx.userId, 'manager', {
      status: 'error',
      lastError: msg,
      incrementError: true,
    });
    db.prepare(`UPDATE projects SET status = 'FAILED', ceo_verdict = ?, updated_at = ? WHERE id = ?`).run(
      msg,
      new Date().toISOString(),
      projectId,
    );
    throw err;
  }

  updateRoleStatus(db, ctx.userId, 'manager', {
    status: 'idle',
    currentApiId: mgrPlanRes.connectionId,
    currentApiName: mgrPlanRes.connectionName,
    currentModel: mgrPlanRes.modelName,
    progress: 100,
    incrementCompleted: true,
  });

  const defaultBrowserTasks: PlannedTaskSpec[] = isSingleFileMode
    ? [
        {
          key: 'html',
          title: 'Build complete single-file index.html',
          description: `Complete self-contained HTML5/CSS3/Vanilla JS web application for ${projectName}. Zero external CDNs or stubs.`,
          taskType: 'code',
          requiredCapability: 'coding',
          priority: 100,
          workerRole: 'worker_1',
          targetFile: 'index.html',
          dependsOnKeys: [],
        },
        {
          key: 'readme',
          title: 'Write README.md documentation',
          description: 'Document features, structure, and usage clearly.',
          taskType: 'docs',
          requiredCapability: 'research',
          priority: 60,
          workerRole: 'worker_3',
          targetFile: 'README.md',
          dependsOnKeys: [],
        },
      ]
    : [
        {
          key: 'html',
          title: 'Build index.html shell and interface structure',
          description: `Complete responsive semantic HTML5 layout linking css/app.css and js/app.js for ${projectName}. Use semantic class names and clear element IDs (do NOT emit Tailwind utility classes).`,
          taskType: 'code',
          requiredCapability: 'coding',
          priority: 100,
          workerRole: 'worker_1',
          targetFile: 'index.html',
          dependsOnKeys: [],
        },
        {
          key: 'css',
          title: 'Craft responsive css/app.css design system',
          description: 'Style every semantic class and ID from index.html using cohesive CSS variables, light/dark surface tokens, responsive grid/flex layout (375px-1440px), and zero external frameworks.',
          taskType: 'code',
          requiredCapability: 'design',
          priority: 95,
          workerRole: 'worker_2',
          targetFile: 'css/app.css',
          dependsOnKeys: ['html'],
        },
        {
          key: 'js',
          title: 'Implement interactive js/app.js application logic',
          description: 'Wire up EVERY interactive button, form, modal, and element ID defined in index.html with Vanilla JS + localStorage persistence.',
          taskType: 'code',
          requiredCapability: 'coding',
          priority: 90,
          workerRole: 'worker_3',
          targetFile: 'js/app.js',
          dependsOnKeys: ['html'],
        },
        {
          key: 'readme',
          title: 'Write README.md documentation',
          description: 'Document setup, features, and architecture.',
          taskType: 'docs',
          requiredCapability: 'research',
          priority: 55,
          workerRole: 'worker_3',
          targetFile: 'README.md',
          dependsOnKeys: [],
        },
      ];

  const plan = safeExtractJson<{
    architectureSummary: string;
    requirements: string[];
    tasks: PlannedTaskSpec[];
  }>(mgrPlanRes.text, {
    architectureSummary: `Browser-runnable architecture for ${projectName}.`,
    requirements: ctx.ceoPlan.objectives,
    tasks: defaultBrowserTasks,
  });

  // Normalize & enforce browser-runnable entry points so Preview never sees un-runnable JSX/TSX without index.html
  const proposedList = Array.isArray(plan.tasks) && plan.tasks.length > 0 ? plan.tasks : defaultBrowserTasks;
  const seenTargets = new Set<string>();
  const normalizedSpecs: PlannedTaskSpec[] = [];

  for (const spec of proposedList) {
    let target = spec.targetFile ? normalizeRepoPath(spec.targetFile) : null;
    if (target) {
      // Rewrite React/TSX frontend targets into browser-runnable JS/HTML unless user explicitly requested standalone docs
      if (/\.(tsx|jsx)$/i.test(target)) {
        target = target.replace(/^frontend\/src\/|^client\/src\/|^src\//, 'js/').replace(/\.(tsx|jsx)$/i, '.js');
      }
      if (seenTargets.has(target.toLowerCase())) continue;
      seenTargets.add(target.toLowerCase());
    }
    normalizedSpecs.push({ ...spec, targetFile: target });
  }

  const hasHtmlTask = normalizedSpecs.some((t) => t.targetFile?.toLowerCase() === 'index.html');
  const existingHasHtml = existingFilesForPlan.some((f) => f.path.toLowerCase() === 'index.html');
  if (!hasHtmlTask && (!existingHasHtml || isUpdatingExisting)) {
    normalizedSpecs.unshift({
      key: 'entry_html',
      title: 'Build runnable index.html entry page',
      description: `Create complete, browser-runnable index.html linking css/app.css and js/app.js for ${projectName}. Use semantic class names and clean IDs.`,
      taskType: 'code',
      requiredCapability: 'coding',
      priority: 100,
      workerRole: 'worker_1',
      targetFile: 'index.html',
      dependsOnKeys: [],
    });
    seenTargets.add('index.html');
  }
  const htmlTaskKey =
    normalizedSpecs.find((t) => t.targetFile?.toLowerCase() === 'index.html')?.key ?? 'html';
  if (!isSingleFileMode && !seenTargets.has('css/app.css') && !existingFilesForPlan.some((f) => f.path.toLowerCase().endsWith('.css'))) {
    normalizedSpecs.push({
      key: 'entry_css',
      title: 'Design responsive css/app.css styles',
      description: 'Provide cohesive self-contained CSS tokens and responsive styles matching every class and ID in index.html.',
      taskType: 'code',
      requiredCapability: 'design',
      priority: 95,
      workerRole: 'worker_2',
      targetFile: 'css/app.css',
      dependsOnKeys: hasHtmlTask || !existingHasHtml ? [htmlTaskKey] : [],
    });
  }
  if (!isSingleFileMode && !seenTargets.has('js/app.js') && !existingFilesForPlan.some((f) => f.path.toLowerCase() === 'js/app.js')) {
    normalizedSpecs.push({
      key: 'entry_js',
      title: 'Implement interactive js/app.js logic',
      description: 'Implement complete client-side state, UI interactions matching exact index.html IDs, and localStorage persistence in vanilla JS.',
      taskType: 'code',
      requiredCapability: 'coding',
      priority: 90,
      workerRole: 'worker_3',
      targetFile: 'js/app.js',
      dependsOnKeys: hasHtmlTask || !existingHasHtml ? [htmlTaskKey] : [],
    });
  }

  const rawTasks = enforceHtmlFirstLayerDependencies(
    normalizedSpecs,
    isSingleFileMode,
    isUpdatingExisting,
  ) as PlannedTaskSpec[];

  db.prepare(`
    UPDATE projects
    SET architecture_summary = ?, requirements_json = ?, status = 'EXECUTING', updated_at = ?
    WHERE id = ?
  `).run(
    plan.architectureSummary || projectDescription,
    JSON.stringify(plan.requirements ?? ctx.ceoPlan.objectives),
    new Date().toISOString(),
    projectId,
  );

  const taskIdByKey = new Map<string, string>();
  const runtimeTasks: Array<
    SchedulableTask & {
      spec: PlannedTaskSpec;
      workerRole: WorkerRole;
      requiredCapability: string;
      title: string;
      description: string;
      errorMessage?: string | null;
    }
  > = [];

  rawTasks.forEach((spec, idx) => {
    const id = newId('tsk');
    taskIdByKey.set(spec.key || `t_${idx}`, id);
    const workerRole = normalizeWorkerRole((spec as unknown as { workerRole?: string }).workerRole, idx);
    runtimeTasks.push({
      id,
      status: 'PENDING',
      priority: Number(spec.priority) || 50,
      dependencies: [],
      targetFile: spec.targetFile ? spec.targetFile.replace(/^\/+/, '') : null,
      spec,
      workerRole,
      requiredCapability: spec.requiredCapability || 'coding',
      title: spec.title,
      description: spec.description,
    });
  });

  for (const rt of runtimeTasks) {
    const depIds: string[] = [];
    for (const depKey of rt.spec.dependsOnKeys ?? []) {
      const depId = taskIdByKey.get(depKey);
      if (depId && depId !== rt.id) depIds.push(depId);
    }
    rt.dependencies = depIds;
  }

  if (detectCycle(runtimeTasks)) {
    const seen = new Set<string>();
    for (const rt of runtimeTasks) {
      rt.dependencies = rt.dependencies.filter((d) => seen.has(d));
      seen.add(rt.id);
    }
  }

  const insertTaskStmt = db.prepare(`
    INSERT INTO tasks (
      id, project_id, title, description, task_type, required_capability,
      priority, status, manager_id, agent_id, target_file, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', 'mgr_main', ?, ?, ?)
  `);
  const insertDepStmt = db.prepare(`
    INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)
  `);

  const createdNow = new Date().toISOString();
  for (const rt of runtimeTasks) {
    insertTaskStmt.run(
      rt.id,
      projectId,
      rt.title,
      rt.description,
      rt.spec.taskType || 'code',
      rt.requiredCapability,
      rt.priority,
      TEAM_ROLE_IDS[rt.workerRole],
      rt.targetFile,
      createdNow,
    );
    for (const depId of rt.dependencies) {
      insertDepStmt.run(rt.id, depId);
    }
  }

  logActivity(db, {
    userId: ctx.userId,
    projectId,
    conversationId: ctx.conversationId,
    level: 'info',
    category: 'manager',
    actor: 'Manager',
    message: `Created ${runtimeTasks.length} tasks and assigned them across Worker 1, Worker 2, and Worker 3.`,
  });

  const outcome = await runProjectTasksAndReview(db, {
    userId: ctx.userId,
    conversationId: ctx.conversationId,
    projectId,
    projectName,
    projectDescription,
    architectureSummary: plan.architectureSummary || projectDescription,
    requirements: plan.requirements ?? ctx.ceoPlan.objectives,
    fullPrompt: ctx.fullPrompt,
    runtimeTasks,
    maxConcurrency: ctx.maxConcurrency,
    timeoutMs: ctx.timeoutMs,
  });

  const assistantMessageId = newId('msg');
  const doneAt = new Date().toISOString();

  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, project_id, orchestration_summary_json, created_at)
    VALUES (?, ?, 'assistant', ?, ?, ?, ?)
  `).run(
    assistantMessageId,
    ctx.conversationId,
    outcome.summaryMarkdown,
    projectId,
    JSON.stringify(outcome.orchestrationSummary),
    doneAt,
  );

  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(doneAt, ctx.conversationId);

  return {
    assistantMessageId,
    content: outcome.summaryMarkdown,
    projectId,
    orchestrationSummary: outcome.orchestrationSummary,
  };
}

export async function retryProjectExecution(
  db: DatabaseSync,
  params: { userId: string; projectId: string },
): Promise<{ ok: boolean; status: string; ceoVerdict: string | null }> {
  const proj = db
    .prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
    .get(params.projectId, params.userId) as
    | {
        id: string;
        conversation_id: string | null;
        name: string;
        description: string;
        requirements_json: string;
        architecture_summary: string;
      }
    | undefined;

  if (!proj) {
    throw new Error('Project not found.');
  }

  const settings = db
    .prepare('SELECT max_concurrency, default_timeout_ms FROM user_settings WHERE user_id = ?')
    .get(params.userId) as { max_concurrency: number; default_timeout_ms: number } | undefined;

  const taskRows = db
    .prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY priority DESC, created_at ASC')
    .all(proj.id) as Array<{
    id: string;
    title: string;
    description: string;
    task_type: string;
    required_capability: string;
    priority: number;
    status: TaskStatus;
    agent_id: string | null;
    target_file: string | null;
  }>;

  const depRows = db
    .prepare(
      'SELECT td.task_id, td.depends_on_task_id FROM task_dependencies td INNER JOIN tasks t ON t.id = td.task_id WHERE t.project_id = ?',
    )
    .all(proj.id) as Array<{ task_id: string; depends_on_task_id: string }>;

  const depsByTask = new Map<string, string[]>();
  for (const d of depRows) {
    const arr = depsByTask.get(d.task_id) ?? [];
    arr.push(d.depends_on_task_id);
    depsByTask.set(d.task_id, arr);
  }

  const roleFromAgentId = (agentId: string | null, idx: number): WorkerRole => {
    if (agentId === TEAM_ROLE_IDS.worker_1) return 'worker_1';
    if (agentId === TEAM_ROLE_IDS.worker_2) return 'worker_2';
    if (agentId === TEAM_ROLE_IDS.worker_3) return 'worker_3';
    return WORKER_ROLES[idx % WORKER_ROLES.length];
  };

  // Reset failed or incomplete tasks back to PENDING for retry
  db.prepare(`UPDATE projects SET status = 'EXECUTING', verification_status = 'pending', updated_at = ? WHERE id = ?`).run(
    new Date().toISOString(),
    proj.id,
  );
  db.prepare(`UPDATE tasks SET status = 'PENDING', error_message = NULL WHERE project_id = ? AND status IN ('FAILED', 'REJECTED', 'RETRYING', 'RUNNING')`).run(
    proj.id,
  );

  const runtimeTasks = taskRows.map((t, idx) => {
    const resetToPending = ['FAILED', 'REJECTED', 'RETRYING', 'RUNNING'].includes(t.status);
    return {
      id: t.id,
      status: (resetToPending ? 'PENDING' : t.status) as TaskStatus,
      priority: t.priority,
      dependencies: depsByTask.get(t.id) ?? [],
      targetFile: t.target_file,
      spec: {
        key: t.id,
        title: t.title,
        description: t.description,
        taskType: t.task_type,
        requiredCapability: t.required_capability,
        priority: t.priority,
        workerRole: roleFromAgentId(t.agent_id, idx),
        targetFile: t.target_file,
        dependsOnKeys: [],
      },
      workerRole: roleFromAgentId(t.agent_id, idx),
      requiredCapability: t.required_capability,
      title: t.title,
      description: t.description,
    };
  });

  const requirements = safeExtractJson<string[]>(proj.requirements_json, [proj.description]);
  const outcome = await runProjectTasksAndReview(db, {
    userId: params.userId,
    conversationId: proj.conversation_id ?? '',
    projectId: proj.id,
    projectName: proj.name,
    projectDescription: proj.description,
    architectureSummary: proj.architecture_summary,
    requirements,
    fullPrompt: proj.description,
    runtimeTasks,
    maxConcurrency: Math.max(1, Math.min(3, settings?.max_concurrency ?? 3)),
    timeoutMs: settings?.default_timeout_ms ?? 60000,
  });

  return {
    ok: outcome.finalProjectStatus === 'COMPLETED_VERIFIED' || outcome.finalProjectStatus === 'COMPLETED_WITH_WARNINGS',
    status: outcome.finalProjectStatus,
    ceoVerdict: outcome.ceoVerdict,
  };
}

async function runProjectTasksAndReview(
  db: DatabaseSync,
  ctx: {
    userId: string;
    conversationId: string;
    projectId: string;
    projectName: string;
    projectDescription: string;
    architectureSummary: string;
    requirements: string[];
    fullPrompt: string;
    runtimeTasks: Array<
      SchedulableTask & {
        spec: PlannedTaskSpec;
        workerRole: WorkerRole;
        requiredCapability: string;
        title: string;
        description: string;
        errorMessage?: string | null;
      }
    >;
    maxConcurrency: number;
    timeoutMs: number;
  },
): Promise<{
  finalProjectStatus: 'COMPLETED_VERIFIED' | 'COMPLETED_WITH_WARNINGS' | 'FAILED' | 'BLOCKED';
  ceoVerdict: string;
  summaryMarkdown: string;
  orchestrationSummary: OrchestrationSummary;
}> {
  const { projectId, projectName, projectDescription, runtimeTasks } = ctx;
  const fileLocks = new FileLockRegistry();
  const generatedFilesMap = new Map<string, { content: string; language: string }>();

  // Load any already-existing files (useful for retry)
  const existingFiles = db
    .prepare('SELECT path, language, content FROM project_files WHERE project_id = ?')
    .all(projectId) as Array<{ path: string; language: string; content: string }>;
  for (const ef of existingFiles) {
    generatedFilesMap.set(ef.path, { content: ef.content, language: ef.language });
  }

  const liveFilesMap = new Map<string, LiveFileStatus>();
  for (const ef of existingFiles) {
    liveFilesMap.set(ef.path, {
      path: ef.path,
      status: 'done',
      sizeBytes: Buffer.byteLength(ef.content, 'utf8'),
      lines: ef.content.split('\n').length,
    });
  }

  const attemptedRolesByTask = new Map<string, Set<WorkerRole | 'manager'>>();
  const exhaustedWorkers = new Set<WorkerRole>();
  const activeTaskCounts: Record<WorkerRole, number> = { worker_1: 0, worker_2: 0, worker_3: 0 };

  const runSingleTask = async (task: (typeof runtimeTasks)[number]): Promise<void> => {
    const execRole: WorkerRole | 'manager' =
      (task as { assignedExecRole?: WorkerRole | 'manager' }).assignedExecRole ?? task.workerRole;
    const workerRole = execRole === 'manager' ? task.workerRole : execRole;
    const workerLabel = ROLE_LABELS[execRole];
    const workerId = TEAM_ROLE_IDS[execRole];
    let attempted = attemptedRolesByTask.get(task.id);
    if (!attempted) {
      attempted = new Set<WorkerRole | 'manager'>();
      attemptedRolesByTask.set(task.id, attempted);
    }
    attempted.add(execRole);

    if (task.targetFile && !fileLocks.acquire(task.targetFile, workerId)) {
      return;
    }

    if (execRole !== 'manager') activeTaskCounts[execRole]++;
    task.status = 'RUNNING';
    const startedAt = new Date().toISOString();
    const startMs = Date.now();

    if (task.targetFile) {
      liveFilesMap.set(task.targetFile, {
        path: task.targetFile,
        status: 'writing',
        sizeBytes: 0,
        lines: 0,
      });
    }

    db.prepare('UPDATE tasks SET status = ?, agent_id = ?, started_at = ? WHERE id = ?').run(
      'RUNNING',
      workerId,
      startedAt,
      task.id,
    );

    updateRoleStatus(db, ctx.userId, execRole, {
      status: 'working',
      currentTaskId: task.id,
      currentTaskTitle: task.title,
      progress: 35,
    });

    logActivity(db, {
      userId: ctx.userId,
      projectId,
      conversationId: ctx.conversationId || null,
      level: 'info',
      category: execRole === 'manager' ? 'manager' : 'worker',
      actor: workerLabel,
      message: `Started "${task.title}"${task.targetFile ? ` (${task.targetFile})` : ''}.`,
    });

    const depContextParts: string[] = [];
    for (const depId of task.dependencies) {
      const depTask = runtimeTasks.find((dt) => dt.id === depId);
      if (depTask?.targetFile && generatedFilesMap.has(depTask.targetFile)) {
        const f = generatedFilesMap.get(depTask.targetFile)!;
        depContextParts.push(`--- Dependency File: ${depTask.targetFile} ---\n${f.content.slice(0, 18000)}`);
      }
    }

    const existingSelf = task.targetFile ? generatedFilesMap.get(task.targetFile) : undefined;
    const htmlEntry = generatedFilesMap.get('index.html');
    const htmlSummary = htmlEntry ? extractHtmlDomSummary(htmlEntry.content) : null;
    const htmlDomGuide = htmlSummary
      ? `\nEXACT index.html DOM IDs (use these exact IDs in JS/CSS): ${htmlSummary.ids.join(', ') || '(none)'}\nEXACT index.html CSS Classes (style every class in CSS): ${htmlSummary.classes.join(', ') || '(none)'}\n`
      : '';
    const htmlCtx =
      task.targetFile &&
      task.targetFile.toLowerCase() !== 'index.html' &&
      htmlEntry &&
      !depContextParts.some((d) => d.includes('Dependency File: index.html'))
        ? `--- Existing index.html ---\n${htmlEntry.content.slice(0, 18000)}`
        : '';

    const fileListSummary = runtimeTasks
      .map((t) => t.targetFile)
      .filter(Boolean)
      .join(', ');

    try {
      const targetLower = (task.targetFile ?? '').toLowerCase();
        const targetGuidance = targetLower === 'index.html'
          ? `- Use clean semantic class names (e.g. "site-header", "hero-section", "feature-grid") and clear id="..." attributes. Do NOT emit unbacked Tailwind utility classes like "bg-slate-50", "max-w-7xl", or "w-6 h-6" unless you define them inside <style>.
- Link "./css/app.css" in <head> and "./js/app.js" before </body> (unless building a single-file app).
- Include small explicit width="24" height="24" on any inline <svg> icons so they never blow up full width.`
          : targetLower.endsWith('.css')
            ? `- Read the provided index.html and style EVERY semantic class name and element ID used in index.html with responsive layout, CSS custom properties, typography, spacing, and mobile breakpoints.`
            : targetLower.endsWith('.js')
              ? `- Read the provided index.html and bind ONLY to element IDs/selectors that actually exist in index.html. Wire real event listeners, localStorage persistence, and state rendering.`
              : '';

        const patchInstruction = existingSelf ? `\n${PATCH_FORMAT_INSTRUCTIONS}` : '';
        const serverMemory = getServerMemoryStorage();
        const serverLessonsBlock = formatLessonsPromptBlock(
          selectRelevantLessons(`${ctx.fullPrompt} ${task.title} ${task.targetFile ?? ''}`, 6, serverMemory),
        );
        const workerSysPrompt = `You are ${workerLabel} in Kaal Z executing a production build task.
Project: ${projectName}
Architecture: ${ctx.architectureSummary}
Project Files: ${fileListSummary}
${serverLessonsBlock ? `\n${serverLessonsBlock}\n` : ''}
CRITICAL OUTPUT RULES:
${
  task.targetFile
    ? `- Output ONLY the runnable source content (or SEARCH/REPLACE patches if editing an existing file) for "${task.targetFile}".
- Do NOT wrap output in markdown code fences (\`\`\`) or include commentary outside the code.
- Browser Preview runs directly in a sandboxed iframe: write classic browser-ready HTML5 / CSS3 / Vanilla JS (NO React JSX, NO TypeScript syntax inside .js/.html, NO ES module import/export in js/*.js or index.html, NO external blocking CDNs like cdn.tailwindcss.com or unpkg.com, NO window.alert).
${targetGuidance}${patchInstruction}
- Never include "// implement later", TODO placeholders, Lorem ipsum, or hardcoded secrets.`
    : `- Output a concise, verified technical deliverable for this task.`
}`;

        const workerUserPrompt = `Task: ${task.title}
Specification: ${task.description}
Full User Request: ${ctx.fullPrompt.slice(0, 2500)}

Requirements:
- ${ctx.requirements.join('\n- ')}
${htmlDomGuide}${existingSelf ? `\nExisting content of "${task.targetFile}" to fix/upgrade:\n${existingSelf.content.slice(0, 18000)}\n` : ''}${htmlCtx ? `\n${htmlCtx}\n` : ''}${depContextParts.length > 0 ? `\nUpstream Files:\n${depContextParts.join('\n\n')}` : ''}`;

      const res = task.targetFile
        ? await generateFileWithContinuation(db, {
            userId: ctx.userId,
            role: execRole,
            targetFile: task.targetFile,
            timeoutMs: ctx.timeoutMs,
            systemPrompt: workerSysPrompt,
            userPrompt: workerUserPrompt,
          })
        : await executeForRole(db, {
            userId: ctx.userId,
            role: execRole,
            timeoutMs: ctx.timeoutMs,
            systemPrompt: workerSysPrompt,
            userPrompt: workerUserPrompt,
          }).then((r) => ({ ...r, content: r.text }));

      const durationMs = Date.now() - startMs;
      const completedAt = new Date().toISOString();
      let rawContent = task.targetFile ? stripCodeFences(res.content) : res.content;
      if (task.targetFile && existingSelf && /(?:^|\n)<<<+\s*SEARCH\b/.test(rawContent)) {
        const patched = applySearchReplacePatches(existingSelf.content, rawContent);
        if (patched.usedPatchMode && patched.appliedCount > 0 && patched.failedCount === 0) {
          rawContent = patched.content;
        } else {
          logActivity(db, {
            userId: ctx.userId,
            projectId,
            conversationId: ctx.conversationId || null,
            level: 'warn',
            category: 'retry',
            actor: workerLabel,
            message: `Patch incomplete on ${task.targetFile} (${patched.appliedCount} applied, ${patched.failedCount} failed: ${patched.errors.join('; ')}). Requesting clean full file update.`,
          });
          const baseSnapshot = patched.appliedCount > 0 ? patched.content : existingSelf.content;
          const retryFull = await generateFileWithContinuation(db, {
            userId: ctx.userId,
            role: execRole,
            targetFile: task.targetFile,
            timeoutMs: ctx.timeoutMs,
            systemPrompt: `You are ${workerLabel}. Surgical patch failed (${patched.errors.join('; ')}). Output ONLY the complete updated content for "${task.targetFile}" without markdown fences.`,
            userPrompt: `${workerUserPrompt}\n\nLatest snapshot:\n${baseSnapshot.slice(0, 18000)}`,
          });
          rawContent = stripCodeFences(retryFull.content);
        }
      }

      if (task.targetFile) {
        const lang = inferLanguage(task.targetFile);
        const lines = rawContent.split('\n').length;
        const checksum = crypto.createHash('sha256').update(rawContent).digest('hex').slice(0, 16);

        db.prepare(`
          INSERT INTO project_files (
            id, project_id, path, language, content, lines, owner_agent_id, version, checksum, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
          ON CONFLICT(project_id, path) DO UPDATE SET
            content = excluded.content,
            lines = excluded.lines,
            owner_agent_id = excluded.owner_agent_id,
            version = project_files.version + 1,
            checksum = excluded.checksum,
            updated_at = excluded.updated_at
        `).run(
          newId('fil'),
          projectId,
          task.targetFile,
          lang,
          rawContent,
          lines,
          workerId,
          checksum,
          completedAt,
        );

        generatedFilesMap.set(task.targetFile, { content: rawContent, language: lang });
        liveFilesMap.set(task.targetFile, {
          path: task.targetFile,
          status: 'done',
          sizeBytes: Buffer.byteLength(rawContent, 'utf8'),
          lines,
        });
        wsHub.emitToUser(ctx.userId, 'project:update', { id: projectId, file: task.targetFile });
      }

      task.status = 'COMPLETED';
      db.prepare(`
        UPDATE tasks
        SET status = 'COMPLETED',
            api_connection_id = ?,
            model_used = ?,
            output_text = ?,
            duration_ms = ?,
            completed_at = ?
        WHERE id = ?
      `).run(
        res.connectionId,
        res.modelName,
        rawContent.slice(0, 4000),
        durationMs,
        completedAt,
        task.id,
      );

      db.prepare(`
        INSERT INTO agent_runs (
          id, project_id, task_id, agent_id, manager_id, api_connection_id, model_name,
          status, tokens_used, latency_ms, started_at, finished_at
        ) VALUES (?, ?, ?, ?, 'mgr_main', ?, ?, 'completed', ?, ?, ?, ?)
      `).run(
        newId('run'),
        projectId,
        task.id,
        workerId,
        res.connectionId,
        res.modelName,
        res.tokensEstimated,
        res.latencyMs,
        startedAt,
        completedAt,
      );

      updateRoleStatus(db, ctx.userId, execRole, {
        status: 'idle',
        currentApiId: res.connectionId,
        currentApiName: res.connectionName,
        currentModel: res.modelName,
        progress: 100,
        incrementCompleted: true,
      });

      logActivity(db, {
        userId: ctx.userId,
        projectId,
        conversationId: ctx.conversationId || null,
        level: 'success',
        category: execRole === 'manager' ? 'manager' : 'worker',
        actor: workerLabel,
        message: `Completed "${task.title}" via ${res.modelName} (${res.latencyMs}ms).`,
      });
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      if (task.targetFile) {
        liveFilesMap.set(task.targetFile, {
          path: task.targetFile,
          status: 'error',
          sizeBytes: 0,
          lines: 0,
        });
      }
      updateRoleStatus(db, ctx.userId, execRole, {
        status: 'error',
        lastError: errMsg,
        incrementError: true,
      });

      const isMissingApi = /not connected/i.test(errMsg);
      const row = db.prepare('SELECT retry_count, max_retries FROM tasks WHERE id = ?').get(task.id) as {
        retry_count: number;
        max_retries: number;
      };

      if (!isMissingApi && execRole !== 'manager' && row && row.retry_count < row.max_retries) {
        task.status = 'RETRYING';
        db.prepare(
          'UPDATE tasks SET status = ?, retry_count = retry_count + 1, error_message = ? WHERE id = ?',
        ).run('RETRYING', errMsg, task.id);

        logActivity(db, {
          userId: ctx.userId,
          projectId,
          conversationId: ctx.conversationId || null,
          level: 'warn',
          category: 'retry',
          actor: workerLabel,
          message: `Task "${task.title}" failed (${errMsg.slice(0, 120)}). Retrying (${row.retry_count + 1}/${row.max_retries}).`,
        });
      } else {
        if (execRole !== 'manager') {
          exhaustedWorkers.add(execRole);
        }
        const nextFailover = chooseNextFailoverRole({
          failedRole: execRole,
          attemptedRoles: attempted,
          exhaustedWorkers,
          activeTaskCounts,
        });
        if (nextFailover) {
          if (nextFailover === 'manager') {
            (task as { assignedExecRole?: WorkerRole | 'manager' }).assignedExecRole = 'manager';
          } else {
            (task as { assignedExecRole?: WorkerRole | 'manager' }).assignedExecRole = nextFailover;
            task.workerRole = nextFailover;
          }
          task.status = 'PENDING';
          db.prepare(
            'UPDATE tasks SET status = ?, agent_id = ?, retry_count = 0, error_message = ? WHERE id = ?',
          ).run('PENDING', TEAM_ROLE_IDS[nextFailover], errMsg, task.id);
          logActivity(db, {
            userId: ctx.userId,
            projectId,
            conversationId: ctx.conversationId || null,
            level: 'warn',
            category: 'retry',
            actor: 'Manager',
            message: `${workerLabel} unavailable/failed on "${task.title}" (${errMsg.slice(0, 90)}) -> reassigning to ${ROLE_LABELS[nextFailover]}.`,
          });
        } else {
          task.status = 'FAILED';
          task.errorMessage = errMsg;
          db.prepare('UPDATE tasks SET status = ?, error_message = ? WHERE id = ?').run(
            'FAILED',
            errMsg,
            task.id,
          );
          recordExecutionFailureLesson(errMsg, [ctx.fullPrompt], getServerMemoryStorage());
          logActivity(db, {
            userId: ctx.userId,
            projectId,
            conversationId: ctx.conversationId || null,
            level: 'error',
            category: execRole === 'manager' ? 'manager' : 'worker',
            actor: workerLabel,
            message: `Task "${task.title}" failed: ${errMsg.slice(0, 180)}`,
          });
        }
      }
    } finally {
      if (execRole !== 'manager') {
        activeTaskCounts[execRole] = Math.max(0, activeTaskCounts[execRole] - 1);
      }
      if (task.targetFile) {
        fileLocks.release(task.targetFile, workerId);
      }
      updateProjectStats(db, projectId, runtimeTasks);
    }
  };

  // Run Worker 1, Worker 2, Worker 3 tasks in parallel respecting dependencies and role locking
  const runningPromises = new Set<Promise<void>>();
  const busyWorkerRoles = new Set<WorkerRole>();

  while (true) {
    const ready = getReadyTasks(runtimeTasks, fileLocks.getLockedPaths());
    for (const task of ready) {
      if (runningPromises.size >= ctx.maxConcurrency) break;
      if (busyWorkerRoles.has(task.workerRole)) continue;

      busyWorkerRoles.add(task.workerRole);
      const p = runSingleTask(task).finally(() => {
        busyWorkerRoles.delete(task.workerRole);
        runningPromises.delete(p);
      });
      runningPromises.add(p);

      const completed = runtimeTasks.filter((t) => t.status === 'COMPLETED' || t.status === 'VERIFIED').length;
      const failed = runtimeTasks.filter((t) => t.status === 'FAILED').length;
      emitLiveState(ctx.userId, {
        conversationId: ctx.conversationId,
        projectId,
        isRunning: true,
        phase: `Workers executing tasks in parallel (${Array.from(busyWorkerRoles).map((r) => ROLE_LABELS[r]).join(', ')})`,
        activeAgentsCount: busyWorkerRoles.size,
        totalTasks: runtimeTasks.length,
        completedTasks: completed,
        failedTasks: failed,
        managersActive: ['Manager'],
        activeAgentNames: Array.from(busyWorkerRoles).map((r) => ROLE_LABELS[r]),
        liveFiles: Array.from(liveFilesMap.values()),
      });
    }

    if (runningPromises.size === 0) break;
    await Promise.race(runningPromises);
  }

  // Ensure manifest.json exists/refreshes cleanly
  {
    const currentFiles = db
      .prepare('SELECT path, language, lines FROM project_files WHERE project_id = ? ORDER BY path ASC')
      .all(projectId) as Array<{ path: string; language: string; lines: number }>;
    if (!currentFiles.some((f) => f.path === 'manifest.json') && currentFiles.length > 0) {
      const manifestContent = JSON.stringify(
        {
          name: projectName,
          description: projectDescription,
          entryPoint:
            currentFiles.find((f) => f.path.toLowerCase() === 'index.html')?.path ??
            currentFiles.find((f) => f.path.endsWith('.html'))?.path ??
            currentFiles[0].path,
          generatedBy: 'Kaal Z',
          updatedAt: new Date().toISOString(),
          files: currentFiles.map((f) => ({ path: f.path, language: f.language, lines: f.lines })),
        },
        null,
        2,
      );
      const manifestNow = new Date().toISOString();
      db.prepare(`
        INSERT INTO project_files (
          id, project_id, path, language, content, lines, owner_agent_id, version, checksum, updated_at
        ) VALUES (?, ?, 'manifest.json', 'json', ?, ?, NULL, 1, ?, ?)
      `).run(
        newId('fil'),
        projectId,
        manifestContent,
        manifestContent.split('\n').length,
        crypto.createHash('sha256').update(manifestContent).digest('hex').slice(0, 16),
        manifestNow,
      );
      updateProjectStats(db, projectId, runtimeTasks);
    }
  }

  // Phase 3: Automated testing & Worker fixes (server esbuild + HTML/DOM/CSS/link checks)
  db.prepare(`UPDATE projects SET status = 'TESTING', updated_at = ? WHERE id = ?`).run(
    new Date().toISOString(),
    projectId,
  );

  let finalVerificationPassed = false;
  let lastReport = verifyProjectFiles([], []);

  for (let repairRound = 0; repairRound < 2; repairRound++) {
    const storedFiles = db
      .prepare('SELECT path, language, content, owner_agent_id FROM project_files WHERE project_id = ?')
      .all(projectId) as Array<{
      path: string;
      language: string;
      content: string;
      owner_agent_id: string | null;
    }>;

    const baseReport = verifyProjectFiles(storedFiles, ctx.requirements);
    const crossIssues = checkCrossFileConsistency(
      storedFiles.map((f) => ({ path: f.path, content: f.content, language: f.language })),
    );
    const workspaceReport = verifyWorkspaceFiles(
      storedFiles.map((f) => ({ path: f.path, content: f.content, language: f.language })),
      [],
      crossIssues,
    );

    const combinedIssues = [
      ...baseReport.issues,
      ...workspaceReport.issues
        .filter((wi) => !baseReport.issues.some((bi) => bi.filePath === wi.file && bi.message === wi.message))
        .map((wi) => ({
          filePath: wi.file,
          severity: wi.severity,
          category: (wi.category === 'a11y' || wi.category === 'html' || wi.category === 'css' || wi.category === 'links' || wi.category === 'stub' || wi.category === 'checklist'
            ? 'syntax'
            : wi.category) as 'syntax' | 'json' | 'security' | 'dependency' | 'completeness',
          message: wi.message,
        })),
    ];

    const blockingErrors = combinedIssues.filter((i) => i.severity === 'error');
    const totalChecks = baseReport.totalChecks + workspaceReport.totalChecks;
    const passedChecks = baseReport.passedChecks + workspaceReport.passedChecks;
    const failedChecks = totalChecks - passedChecks;

    lastReport = {
      passed: blockingErrors.length === 0,
      totalChecks,
      passedChecks,
      failedChecks,
      issues: combinedIssues,
      summary:
        blockingErrors.length === 0
          ? `All ${passedChecks}/${totalChecks} HTML, CSS, JS, link, and security checks passed.`
          : `${blockingErrors.length} blocking error(s) found across ${totalChecks} checks.`,
    };

    db.prepare(`
      INSERT INTO test_results (
        id, project_id, suite_name, target_file, passed, total_checks, passed_checks, failed_checks, output_log, created_at
      ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
    `).run(
      newId('tst'),
      projectId,
      `Automated HTML, Syntax & Security Tests (Round ${repairRound + 1})`,
      lastReport.passed ? 1 : 0,
      lastReport.totalChecks,
      lastReport.passedChecks,
      lastReport.failedChecks,
      lastReport.issues.length > 0
        ? lastReport.issues.map((i) => `[${i.severity.toUpperCase()}] ${i.filePath}: ${i.message}`).join('\n')
        : lastReport.summary,
      new Date().toISOString(),
    );

    logActivity(db, {
      userId: ctx.userId,
      projectId,
      conversationId: ctx.conversationId || null,
      level: lastReport.passed ? 'success' : 'warn',
      category: 'test',
      actor: 'Manager',
      message: `Test Round ${repairRound + 1}: ${lastReport.summary}`,
    });

    if (lastReport.passed) {
      finalVerificationPassed = true;
      break;
    }

    const brokenFileSet = new Set(
      lastReport.issues
        .filter((i) => i.severity === 'error')
        .map((i) => i.filePath)
        .filter((p) => p !== '(workspace)' && p !== '(project)'),
    );
    // Also detect missing local .js / .css references reported against index.html so we generate the missing file instead of only editing HTML!
    for (const issue of lastReport.issues) {
      if (issue.severity !== 'error') continue;
      const missingRefMatch = issue.message.match(/Broken local reference\s+"([^"]+)"/i);
      if (missingRefMatch?.[1]) {
        const refPath = normalizeRepoPath(missingRefMatch[1]);
        if (/\.(js|css|html)$/i.test(refPath) && !storedFiles.some((f) => f.path.toLowerCase() === refPath.toLowerCase())) {
          brokenFileSet.add(refPath);
        }
      }
    }
    const brokenFiles = Array.from(brokenFileSet);

    if (brokenFiles.length === 0) break;

    const latestHtml = storedFiles.find((f) => f.path.toLowerCase() === 'index.html');
    const latestHtmlSummary = latestHtml ? extractHtmlDomSummary(latestHtml.content) : null;

    await Promise.all(
      brokenFiles.map(async (filePath) => {
        const existingFile = storedFiles.find((f) => f.path === filePath);
        const preferredRole: WorkerRole =
          existingFile?.owner_agent_id === TEAM_ROLE_IDS.worker_2 || filePath.toLowerCase().endsWith('.css')
            ? 'worker_2'
            : existingFile?.owner_agent_id === TEAM_ROLE_IDS.worker_3 || filePath.toLowerCase().endsWith('.js')
              ? 'worker_3'
              : 'worker_1';
        const ownerRole: WorkerRole | 'manager' = !exhaustedWorkers.has(preferredRole)
          ? preferredRole
          : (chooseNextFailoverRole({
              failedRole: preferredRole,
              attemptedRoles: new Set([preferredRole]),
              exhaustedWorkers,
              activeTaskCounts,
            }) ?? 'manager');
        const label = ROLE_LABELS[ownerRole];
        const fileIssues = lastReport.issues
          .filter((i) => i.filePath === filePath || i.message.includes(filePath))
          .map((i) => i.message)
          .join('; ');

        updateRoleStatus(db, ctx.userId, ownerRole, {
          status: 'working',
          currentTaskTitle: `${existingFile ? 'Fixing' : 'Creating missing'} ${filePath}`,
          progress: 65,
        });

        try {
          const domHint =
            latestHtml && filePath.toLowerCase() !== 'index.html'
              ? `\nindex.html DOM IDs: ${latestHtmlSummary?.ids.join(', ') || '(none)'}\nindex.html preview:\n${latestHtml.content.slice(0, 6000)}\n`
              : '';
          const fixLessonsBlock = formatLessonsPromptBlock(
            selectRelevantLessons(`${ctx.fullPrompt} ${filePath} ${fileIssues}`, 5, getServerMemoryStorage()),
          );
          const fixRes = await generateFileWithContinuation(db, {
            userId: ctx.userId,
            role: ownerRole,
            targetFile: filePath,
            timeoutMs: ctx.timeoutMs,
            systemPrompt: `You are ${label}. ${existingFile ? `Fix ALL syntax, HTML/CSS/JS, selector, link, or security errors in "${filePath}".` : `Create the missing file "${filePath}" cleanly so index.html works completely with zero broken references.`} Ensure browser compatibility (no external blocking CDNs, no React JSX/imports in browser JS, and no unbacked Tailwind classes in HTML).${fixLessonsBlock ? `\n${fixLessonsBlock}` : ''} ${existingFile ? PATCH_FORMAT_INSTRUCTIONS : ''}`,
            userPrompt: `Project Goal: ${ctx.fullPrompt.slice(0, 2000)}\nErrors detected:\n${fileIssues}${domHint}\nCurrent content of ${filePath}:\n${existingFile?.content ?? '(missing — generate complete file)'}`,
          });

          const rawFixed = stripCodeFences(fixRes.content);
          let fixedContent = rawFixed;
          if (existingFile?.content && /(?:^|\n)<<<+\s*SEARCH\b/.test(rawFixed)) {
            const patched = applySearchReplacePatches(existingFile.content, rawFixed);
            if (patched.usedPatchMode && patched.appliedCount > 0 && patched.failedCount === 0) {
              fixedContent = patched.content;
            } else {
              logActivity(db, {
                userId: ctx.userId,
                projectId,
                conversationId: ctx.conversationId || null,
                level: 'warn',
                category: 'retry',
                actor: label,
                message: `Repair patch incomplete on ${filePath} (${patched.appliedCount} applied, ${patched.failedCount} failed: ${patched.errors.join('; ')}). Requesting clean full file update.`,
              });
              const baseSnapshot = patched.appliedCount > 0 ? patched.content : existingFile.content;
              const fullFixRes = await generateFileWithContinuation(db, {
                userId: ctx.userId,
                role: ownerRole,
                targetFile: filePath,
                timeoutMs: ctx.timeoutMs,
                systemPrompt: `You are ${label}. Surgical patch failed (${patched.errors.join('; ')}). Output ONLY the complete repaired file "${filePath}" without markdown fences.`,
                userPrompt: `Errors detected:\n${fileIssues}${domHint}\nLatest snapshot of ${filePath}:\n${baseSnapshot}`,
              });
              fixedContent = stripCodeFences(fullFixRes.content);
            }
          }
          const checksum = crypto.createHash('sha256').update(fixedContent).digest('hex').slice(0, 16);
          db.prepare(`
            INSERT INTO project_files (
              id, project_id, path, language, content, lines, owner_agent_id, version, checksum, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
            ON CONFLICT(project_id, path) DO UPDATE SET
              content = excluded.content,
              lines = excluded.lines,
              owner_agent_id = excluded.owner_agent_id,
              version = project_files.version + 1,
              checksum = excluded.checksum,
              updated_at = excluded.updated_at
          `).run(
            newId('fil'),
            projectId,
            filePath,
            inferLanguage(filePath),
            fixedContent,
            fixedContent.split('\n').length,
            TEAM_ROLE_IDS[ownerRole],
            checksum,
            new Date().toISOString(),
          );

          updateRoleStatus(db, ctx.userId, ownerRole, {
            status: 'idle',
            currentApiId: fixRes.connectionId,
            currentApiName: fixRes.connectionName,
            currentModel: fixRes.modelName,
            progress: 100,
            incrementCompleted: true,
          });
        } catch (err) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          updateRoleStatus(db, ctx.userId, ownerRole, {
            status: 'error',
            lastError: msg,
            incrementError: true,
          });
        }
      }),
    );
  }

  // Phase 4: Manager Reviews All Worker Results (Manager API ONLY)
  db.prepare(`UPDATE projects SET status = 'VERIFYING', updated_at = ? WHERE id = ?`).run(
    new Date().toISOString(),
    projectId,
  );

  const finalStoredFiles = db
    .prepare('SELECT path, language, content FROM project_files WHERE project_id = ? ORDER BY path ASC')
    .all(projectId) as Array<{ path: string; language: string; content: string }>;
  const finalFiles = finalStoredFiles.map((f) => ({
    path: f.path,
    language: f.language,
    lines: f.content.split('\n').length,
  }));

  const finalCrossIssues = checkCrossFileConsistency(
    finalStoredFiles.map((f) => ({ path: f.path, content: f.content, language: f.language })),
  );
  const finalWorkspaceReport = verifyWorkspaceFiles(
    finalStoredFiles.map((f) => ({ path: f.path, content: f.content, language: f.language })),
    [],
    finalCrossIssues,
  );
  recordVerificationLessons(finalWorkspaceReport.issues, null, getServerMemoryStorage());
  const synthesizedServerTests = synthesizeRuntimeTests(
    finalStoredFiles.map((f) => ({ path: f.path, content: f.content })),
  );
  if (synthesizedServerTests.length > 0) {
    db.prepare(`
      INSERT INTO test_results (
        id, project_id, suite_name, target_file, passed, total_checks, passed_checks, failed_checks, output_log, created_at
      ) VALUES (?, ?, ?, NULL, 1, ?, ?, 0, ?, ?)
    `).run(
      newId('tst'),
      projectId,
      'Synthesized Browser Runtime Assertions Ready',
      synthesizedServerTests.length,
      synthesizedServerTests.length,
      synthesizedServerTests.map((t) => `[SPEC] ${t.label} (${t.type}${t.selector ? ` @ ${t.selector}` : ''})`).join('\n'),
      new Date().toISOString(),
    );
  }

  const totalLines = finalFiles.reduce((acc, f) => acc + f.lines, 0);
  const completedCount = runtimeTasks.filter((t) => t.status === 'COMPLETED' || t.status === 'VERIFIED').length;
  const failedCount = runtimeTasks.filter((t) => t.status === 'FAILED').length;
  const qaScore = Math.round((lastReport.passedChecks / Math.max(1, lastReport.totalChecks)) * 100);

  emitLiveState(ctx.userId, {
    conversationId: ctx.conversationId,
    projectId,
    isRunning: true,
    phase: 'Manager reviewing all Worker results',
    activeAgentsCount: 1,
    totalTasks: runtimeTasks.length,
    completedTasks: completedCount,
    failedTasks: failedCount,
    managersActive: ['Manager'],
    activeAgentNames: ['Manager'],
  });

  updateRoleStatus(db, ctx.userId, 'manager', {
    status: 'verifying',
    currentTaskTitle: `Reviewing ${finalFiles.length} generated files & test results`,
    progress: 80,
  });

  let managerReviewNote = lastReport.summary;
  try {
    const serverSymbolMap = buildWorkspaceSymbolMap(
      finalStoredFiles.map((f) => ({ path: f.path, content: f.content })),
      10000,
    );
    const mgrReview = await executeForRole(db, {
      userId: ctx.userId,
      role: 'manager',
      timeoutMs: ctx.timeoutMs,
      systemPrompt:
        'You are the Manager in Kaal Z. Briefly summarize the quality of Worker 1, Worker 2, and Worker 3 results and test verification for the CEO final review (2-4 sentences).',
      userPrompt: `Project: ${projectName}\nFiles (${finalFiles.length}): ${finalFiles.map((f) => f.path).join(', ')}\nTasks completed: ${completedCount}, failed: ${failedCount}\nTest report: ${lastReport.summary}\nWorkspace Symbol Map:\n${serverSymbolMap}`,
    });
    managerReviewNote = mgrReview.text;
    updateRoleStatus(db, ctx.userId, 'manager', {
      status: 'idle',
      currentApiId: mgrReview.connectionId,
      currentApiName: mgrReview.connectionName,
      currentModel: mgrReview.modelName,
      progress: 100,
      incrementCompleted: true,
    });
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    updateRoleStatus(db, ctx.userId, 'manager', {
      status: 'error',
      lastError: msg,
      incrementError: true,
    });
  }

  db.prepare(`
    INSERT INTO verification_results (
      id, project_id, stage, reviewer, passed, score, findings_json, summary, created_at
    ) VALUES (?, ?, 'Manager Review & QA Verification', 'Manager', ?, ?, ?, ?, ?)
  `).run(
    newId('ver'),
    projectId,
    finalVerificationPassed && failedCount === 0 ? 1 : 0,
    qaScore,
    JSON.stringify(lastReport.issues.map((i) => `${i.filePath}: ${i.message}`)),
    managerReviewNote,
    new Date().toISOString(),
  );

  // Phase 5: CEO Final Review & Final Response (CEO API ONLY)
  emitLiveState(ctx.userId, {
    conversationId: ctx.conversationId,
    projectId,
    isRunning: true,
    phase: 'CEO performing final review',
    activeAgentsCount: 1,
    totalTasks: runtimeTasks.length,
    completedTasks: completedCount,
    failedTasks: failedCount,
    managersActive: [],
    activeAgentNames: ['CEO'],
  });

  updateRoleStatus(db, ctx.userId, 'ceo', {
    status: 'verifying',
    currentTaskTitle: `Final review of "${projectName}"`,
    progress: 95,
  });

  const statusDecision = classifyFinalProjectStatus({
    report: finalWorkspaceReport,
    failedTaskCount: failedCount,
    unrecoveredTaskCount: failedCount,
    totalTaskCount: runtimeTasks.length,
    ceoVerdict: finalVerificationPassed && failedCount === 0 ? 'approve' : 'reject',
    hasIndexHtml: finalFiles.some((f) => f.path.toLowerCase() === 'index.html'),
  });
  const finalProjectStatus = statusDecision.status;

  const firstFailure = runtimeTasks.find((t) => t.status === 'FAILED' && t.errorMessage)?.errorMessage;
  let ceoVerdict =
    finalProjectStatus === 'COMPLETED_VERIFIED'
      ? `Approved after verification across ${finalFiles.length} files (${totalLines} lines).`
      : finalProjectStatus === 'COMPLETED_WITH_WARNINGS'
        ? `Ready with minor issues (${statusDecision.remainingWarnings.length} notice(s)).`
        : firstFailure
          ? `Review required: ${firstFailure}`
          : `Flagged remaining issues (${failedCount} failed task(s), ${lastReport.failedChecks} failed check(s)).`;

  try {
    const ceoFinal = await executeForRole(db, {
      userId: ctx.userId,
      role: 'ceo',
      timeoutMs: ctx.timeoutMs,
      systemPrompt:
        'You are the CEO of Kaal Z performing final review. Write a concise 2-sentence final sign-off verdict summarizing project readiness or any remaining issues.',
      userPrompt: `Project: ${projectName}\nStatus: ${finalProjectStatus}\nFiles: ${finalFiles.length} (${totalLines} lines)\nManager Review: ${managerReviewNote}\nFailed Tasks: ${failedCount}${firstFailure ? `\nError: ${firstFailure}` : ''}`,
    });
    ceoVerdict = ceoFinal.text;
    updateRoleStatus(db, ctx.userId, 'ceo', {
      status: 'idle',
      currentApiId: ceoFinal.connectionId,
      currentApiName: ceoFinal.connectionName,
      currentModel: ceoFinal.modelName,
      progress: 100,
      incrementCompleted: true,
    });
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    updateRoleStatus(db, ctx.userId, 'ceo', {
      status: 'error',
      lastError: msg,
      incrementError: true,
    });
  }

  db.prepare(`
    UPDATE projects
    SET status = ?,
        progress = ?,
        total_lines = ?,
        total_files = ?,
        verification_status = ?,
        ceo_verdict = ?,
        updated_at = ?
    WHERE id = ?
  `).run(
    finalProjectStatus,
    finalProjectStatus === 'COMPLETED_VERIFIED' ? 100 : finalProjectStatus === 'COMPLETED_WITH_WARNINGS' ? 95 : computeProjectProgress(runtimeTasks),
    totalLines,
    finalFiles.length,
    statusDecision.verificationStatus,
    ceoVerdict,
    new Date().toISOString(),
    projectId,
  );

  if (finalProjectStatus === 'COMPLETED_VERIFIED' || finalProjectStatus === 'COMPLETED_WITH_WARNINGS') {
    db.prepare(`
      UPDATE tasks SET status = 'VERIFIED', verification_status = 'passed'
      WHERE project_id = ? AND status = 'COMPLETED'
    `).run(projectId);
  }

  wsHub.emitToUser(ctx.userId, 'project:update', {
    id: projectId,
    status: finalProjectStatus,
    progress: finalProjectStatus === 'COMPLETED_VERIFIED' ? 100 : finalProjectStatus === 'COMPLETED_WITH_WARNINGS' ? 95 : computeProjectProgress(runtimeTasks),
  });

  logActivity(db, {
    userId: ctx.userId,
    projectId,
    conversationId: ctx.conversationId || null,
    level: finalProjectStatus === 'COMPLETED_VERIFIED' ? 'success' : 'warn',
    category: 'ceo',
    actor: 'CEO',
    message: ceoVerdict,
  });

  const fileTreeText = finalFiles.map((f) => `- \`${f.path}\` (${f.lines} lines)`).join('\n');
  const summaryMarkdown =
    finalProjectStatus === 'COMPLETED_VERIFIED'
      ? `I've built **${projectName}** (${finalFiles.length} files, ${totalLines.toLocaleString()} lines).

${projectDescription}

**Files created:**
${fileTreeText || '_No files generated yet._'}`
      : finalProjectStatus === 'COMPLETED_WITH_WARNINGS'
        ? `I've built **${projectName}** (${finalFiles.length} files, ${totalLines.toLocaleString()} lines) — **Completed with minor issues** (Preview and ZIP export are ready).

${fileTreeText ? `**Files created:**\n${fileTreeText}` : ''}`
        : `I created **${projectName}**, though ${failedCount > 0 ? `${failedCount} task(s)` : 'some checks'} need attention.

${statusDecision.remainingWarnings.slice(0, 3).map((w) => `- ${w}`).join('\n') || ceoVerdict}

**Files in workspace:**
${fileTreeText || '_No files generated yet._'}`;

  const orchestrationSummary: OrchestrationSummary = {
    mode: 'project',
    projectId,
    activeAgentsCount: 5,
    managersInvolved: ['Manager'],
    tasksTotal: runtimeTasks.length,
    tasksCompleted: completedCount,
    tasksFailed: failedCount,
    verificationPassed: statusDecision.verificationStatus === 'passed',
    ceoApproved: finalProjectStatus === 'COMPLETED_VERIFIED',
    phase:
      finalProjectStatus === 'COMPLETED_VERIFIED'
        ? 'Verified'
        : finalProjectStatus === 'COMPLETED_WITH_WARNINGS'
          ? 'Completed (minor issues)'
          : 'Needs Review',
  };

  emitLiveState(ctx.userId, {
    conversationId: ctx.conversationId,
    projectId,
    isRunning: false,
    phase: finalProjectStatus === 'COMPLETED_VERIFIED' ? 'Verified' : finalProjectStatus === 'COMPLETED_WITH_WARNINGS' ? 'Completed (minor issues)' : 'Completed',
    activeAgentsCount: 0,
    totalTasks: runtimeTasks.length,
    completedTasks: completedCount,
    failedTasks: failedCount,
    managersActive: [],
    activeAgentNames: [],
  });

  return {
    finalProjectStatus,
    ceoVerdict,
    summaryMarkdown,
    orchestrationSummary,
  };
}

function updateProjectStats(
  db: DatabaseSync,
  projectId: string,
  runtimeTasks: ReadonlyArray<{ status: TaskStatus }>,
): void {
  const stats = db
    .prepare(
      'SELECT COUNT(*) as files, COALESCE(SUM(lines), 0) as lines FROM project_files WHERE project_id = ?',
    )
    .get(projectId) as { files: number; lines: number };

  const progress = computeProjectProgress(runtimeTasks);
  db.prepare(
    'UPDATE projects SET progress = ?, total_files = ?, total_lines = ?, updated_at = ? WHERE id = ?',
  ).run(progress, stats.files, stats.lines, new Date().toISOString(), projectId);
}
