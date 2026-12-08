import type { TokenEstimate } from '../../shared/types';
import { normalizeRepoPath } from './projectBundler';

export type WorkerRole = 'worker_1' | 'worker_2' | 'worker_3';
export type SplitStrategy = 'layer' | 'feature';

export type ExecutionShape =
  | 'single_worker_single_task'
  | 'single_worker_multi_task'
  | 'two_workers_balanced'
  | 'three_workers_parallel'
  | 'mixed_workload'
  | 'failover_single_worker'
  | 'manager_fallback';

export interface ProposedTaskInput {
  key: string;
  title: string;
  description: string;
  requiredCapability?: string;
  priority?: number;
  workerRole?: string;
  targetFile: string | null;
  dependsOnKeys?: string[];
  mergeSectionRole?: 'full' | 'styles_header' | 'logic_core' | 'polish_docs';
  featureSliceName?: string;
}

export interface AllocatedTask {
  key: string;
  title: string;
  description: string;
  requiredCapability: string;
  priority: number;
  workerRole: WorkerRole | 'manager';
  targetFile: string | null;
  dependsOnKeys: string[];
  mergeIntoSingleFile?: boolean;
  mergeFeatureSlice?: boolean;
  featureSliceName?: string;
}

export interface AllocationPlanResult {
  shape: ExecutionShape;
  splitStrategy: SplitStrategy;
  isSingleFileMode: boolean;
  tasks: AllocatedTask[];
  displayPlan: string;
  roleSummary: Record<WorkerRole, string[]>;
}

const ALL_WORKERS: readonly WorkerRole[] = ['worker_1', 'worker_2', 'worker_3'] as const;
const WORKER_NAMES: Record<WorkerRole, string> = {
  worker_1: 'Worker 1',
  worker_2: 'Worker 2',
  worker_3: 'Worker 3',
};

const FEATURE_AREA_PATTERNS: RegExp[] = [
  /\b(auth|login|signup|register|session)\b/i,
  /\b(dashboard|analytics|metrics|overview|charts?)\b/i,
  /\b(settings|preferences|theme|config)\b/i,
  /\b(cart|checkout|billing|payment|pricing)\b/i,
  /\b(chat|messaging|comments?|inbox|notifications?)\b/i,
  /\b(search|filter|sort|catalog|products?|inventory)\b/i,
  /\b(profile|account|users?|admin|roles?)\b/i,
  /\b(calendar|schedule|booking|tasks?|kanban|board)\b/i,
  /\b(editor|canvas|drawing|builder|workspace)\b/i,
  /\b(reports?|export|csv|pdf|history|audit)\b/i,
];

export function detectSplitStrategy(opts: {
  userPrompt: string;
  checklist: string[];
  proposedStrategy?: string;
  isSingleFile?: boolean;
}): SplitStrategy {
  if (opts.isSingleFile) return 'layer';
  if (opts.proposedStrategy === 'feature' || opts.proposedStrategy === 'layer') {
    return opts.proposedStrategy;
  }
  const combined = `${opts.userPrompt} ${opts.checklist.join(' ')}`;
  const matchedDomains = FEATURE_AREA_PATTERNS.filter((re) => re.test(combined)).length;
  const plusParts = opts.userPrompt.split(/\s*\+\s*|\s+&\s+/).filter((p) => p.trim().length >= 3);
  if (matchedDomains >= 3 || plusParts.length >= 3 || opts.checklist.length >= 4) {
    return 'feature';
  }
  return 'layer';
}

export function detectSingleFileRequest(prompt: string): boolean {
  const lower = prompt.toLowerCase();
  if (
    /\b(multi[-\s]?file|separate\s+(css|js|files)|folder\s+structure|css\/app\.css|js\/app\.js|multiple\s+files)\b/i.test(
      lower,
    )
  ) {
    return false;
  }
  return /\b(one\s+single[-\s]?file|single[-\s]?file\s+html|single\s+html\s+file|one\s+html\s+file|all\s+in\s+one\s+html|self[-\s]?contained\s+html)\b/i.test(
    lower,
  );
}

export function decideExecutionPlan(opts: {
  userPrompt: string;
  checklist: string[];
  isSingleFile?: boolean;
  splitStrategy?: SplitStrategy;
  healthyWorkers: WorkerRole[];
  maxConcurrency: number;
  proposedTasks: ProposedTaskInput[];
}): AllocationPlanResult {
  const isSingleFileMode = opts.isSingleFile ?? detectSingleFileRequest(opts.userPrompt);
  const effectiveSplitStrategy: SplitStrategy = isSingleFileMode
    ? 'layer'
    : opts.splitStrategy ?? 'layer';
  const conc = Math.min(3, Math.max(1, opts.maxConcurrency));
  const availableWorkers =
    opts.healthyWorkers.length > 0 ? opts.healthyWorkers.slice(0, conc) : [];

  // Fallback when ALL 3 workers are unavailable -> Manager executes tasks sequentially
  if (availableWorkers.length === 0) {
    const mgrTasks: AllocatedTask[] = opts.proposedTasks.map((t, i) => ({
      key: t.key || `task_${i}`,
      title: t.title,
      description: t.description,
      requiredCapability: t.requiredCapability || 'coding',
      priority: t.priority ?? 80 - i * 5,
      workerRole: 'manager',
      targetFile: isSingleFileMode ? 'index.html' : deduplicateTargetPath(t.targetFile, new Set()),
      dependsOnKeys: t.dependsOnKeys ?? [],
    }));
    const single = isSingleFileMode ? collapseToSingleFileTasks(mgrTasks, ['manager']) : mgrTasks;
    return {
      shape: 'manager_fallback',
      splitStrategy: effectiveSplitStrategy,
      isSingleFileMode,
      tasks: single,
      displayPlan: `Plan: Manager executes directly (${single.length} task(s); no worker APIs available)`,
      roleSummary: { worker_1: ['unavailable'], worker_2: ['unavailable'], worker_3: ['unavailable'] },
    };
  }

  // Determine optimal task list respecting single-file rule and complexity
  let normalizedTasks: AllocatedTask[] = [];
  const usedPaths = new Set<string>();

  if (isSingleFileMode) {
    // Strictly ONE HTML output file (+ README/manifest optional or assembled together)
    if (availableWorkers.length === 1 || opts.checklist.length <= 2) {
      const w = availableWorkers[0];
      normalizedTasks = [
        {
          key: 'single_html',
          title: 'Build complete single-file index.html',
          description: opts.userPrompt,
          requiredCapability: 'coding',
          priority: 100,
          workerRole: w,
          targetFile: 'index.html',
          dependsOnKeys: [],
        },
      ];
    } else {
      // Split sections across workers, merged deterministically into index.html (never creating duplicate files)
      const firstWorker = availableWorkers[0];
      const secondWorker = availableWorkers[1];
      normalizedTasks = [
        {
          key: 'sec_shell',
          title: 'Design single-file HTML shell & CSS design tokens',
          description: 'Produce the complete HTML layout skeleton and cohesive <style> block for index.html.',
          requiredCapability: 'design',
          priority: 95,
          workerRole: firstWorker,
          targetFile: '__part_html_shell.fragment',
          dependsOnKeys: [],
          mergeIntoSingleFile: true,
        },
        {
          key: 'sec_logic',
          title: 'Implement single-file interactive <script> & controls',
          description: 'Write the complete client-side interactive JavaScript module/handlers for index.html.',
          requiredCapability: 'coding',
          priority: 90,
          workerRole: secondWorker,
          targetFile: '__part_script.fragment',
          dependsOnKeys: [],
          mergeIntoSingleFile: true,
        },
      ];
      if (availableWorkers[2]) {
        normalizedTasks.push({
          key: 'sec_docs',
          title: 'Write README.md & manifest.json documentation',
          description: 'Document the single-file project features and controls in README.md.',
          requiredCapability: 'research',
          priority: 60,
          workerRole: availableWorkers[2],
          targetFile: 'README.md',
          dependsOnKeys: [],
        });
      }
    }
  } else if (effectiveSplitStrategy === 'feature' && availableWorkers.length >= 2) {
    // Change 1: Feature-based vertical slicing (each worker owns HTML + CSS + JS for a feature slice)
    const rawList = [...opts.proposedTasks].filter(
      (t) => t.targetFile?.toLowerCase() !== 'readme.md' && t.targetFile?.toLowerCase() !== 'manifest.json',
    );
    const hasExplicitFeatureSlices = rawList.some(
      (t) => Boolean(t.featureSliceName) || (t.targetFile ?? '').startsWith('__feature_slice_'),
    );
    const looksLikeRigidLayerSplit =
      rawList.length > 0 &&
      rawList.every((t) =>
        ['index.html', 'css/app.css', 'js/app.js'].includes((t.targetFile ?? '').toLowerCase()),
      );

    const sliceSources: ProposedTaskInput[] =
      hasExplicitFeatureSlices || (rawList.length >= 2 && !looksLikeRigidLayerSplit)
        ? rawList
        : (opts.checklist.length > 0 ? opts.checklist : [opts.userPrompt]).slice(0, 5).map((item, idx) => ({
            key: `feature_${idx + 1}`,
            title: item.slice(0, 72),
            description: `Build complete vertical feature slice (HTML section + CSS rules + JS logic) for: ${item}`,
            featureSliceName: item.slice(0, 48),
            priority: Math.max(50, 95 - idx * 8),
            workerRole: availableWorkers[idx % availableWorkers.length],
            targetFile: `__feature_slice_${idx + 1}.slice`,
          }));

    sliceSources.forEach((t, idx) => {
      const requested = normalizeRequestedWorker(t.workerRole);
      const picked =
        requested && availableWorkers.includes(requested)
          ? requested
          : availableWorkers[idx % availableWorkers.length];
      const sliceName = (t.featureSliceName || t.title || `Feature ${idx + 1}`).trim();
      normalizedTasks.push({
        key: t.key || `feature_${idx + 1}`,
        title: t.title || `Feature Slice: ${sliceName}`,
        description: t.description,
        requiredCapability: t.requiredCapability || 'coding',
        priority: t.priority ?? Math.max(40, 95 - idx * 8),
        workerRole: picked,
        targetFile: `__feature_slice_${idx + 1}.slice`,
        dependsOnKeys: [],
        mergeFeatureSlice: true,
        featureSliceName: sliceName,
      });
    });

    if (normalizedTasks.length >= 2 && !usedPaths.has('readme.md')) {
      normalizedTasks.push({
        key: 'project_readme',
        title: 'Write README.md',
        description: 'Project overview, feature slices, and usage instructions.',
        requiredCapability: 'research',
        priority: 30,
        workerRole: availableWorkers[availableWorkers.length - 1],
        targetFile: deduplicateTargetPath('README.md', usedPaths),
        dependsOnKeys: [],
      });
    }
  } else {
    // Multi-file layer mode (unchanged for small/standard builds)
    const rawList = [...opts.proposedTasks];
    // For small prompts (1-2 simple items, no multi-file mandate), avoid pointless boilerplate split
    if (rawList.length <= 1 && opts.checklist.length <= 2) {
      const only = rawList[0] ?? {
        key: 'main_app',
        title: 'Build complete project',
        description: opts.userPrompt,
        targetFile: 'index.html',
      };
      const w = availableWorkers[0];
      normalizedTasks = [
        {
          key: only.key || 'main_app',
          title: only.title,
          description: only.description,
          requiredCapability: only.requiredCapability || 'coding',
          priority: only.priority ?? 90,
          workerRole: w,
          targetFile: deduplicateTargetPath(only.targetFile || 'index.html', usedPaths),
          dependsOnKeys: [],
        },
      ];
    } else {
      // Spread workload across healthy workers up to maxConcurrency, keeping same-specialty grouping
      rawList.forEach((t, idx) => {
        const requested = normalizeRequestedWorker(t.workerRole);
        const picked =
          requested && availableWorkers.includes(requested)
            ? requested
            : availableWorkers[idx % availableWorkers.length];
        normalizedTasks.push({
          key: t.key || `t_${idx}`,
          title: t.title,
          description: t.description,
          requiredCapability: t.requiredCapability || 'coding',
          priority: t.priority ?? Math.max(20, 95 - idx * 10),
          workerRole: picked,
          targetFile: deduplicateTargetPath(t.targetFile, usedPaths),
          dependsOnKeys: (t.dependsOnKeys ?? []).filter((k) => k !== t.key),
        });
      });

      // Ensure README.md + manifest.json exist in multi-file builds
      if (normalizedTasks.length >= 2 && !usedPaths.has('readme.md')) {
        normalizedTasks.push({
          key: 'project_readme',
          title: 'Write README.md',
          description: 'Project overview, file map, and usage instructions.',
          requiredCapability: 'research',
          priority: 40,
          workerRole: availableWorkers[availableWorkers.length - 1],
          targetFile: deduplicateTargetPath('README.md', usedPaths),
          dependsOnKeys: [],
        });
      }
    }
  }

  // Compute shape classification
  const perWorkerFiles: Record<WorkerRole, string[]> = {
    worker_1: [],
    worker_2: [],
    worker_3: [],
  };
  for (const t of normalizedTasks) {
    if (t.workerRole !== 'manager') {
      const label = t.mergeFeatureSlice
        ? `${t.featureSliceName || t.title} (feature slice)`
        : (t.targetFile ?? t.title);
      perWorkerFiles[t.workerRole].push(label);
    }
  }
  const activeWorkers = ALL_WORKERS.filter((w) => perWorkerFiles[w].length > 0);
  const shape = classifyShape(activeWorkers, perWorkerFiles, normalizedTasks.length, opts.healthyWorkers.length);

  const segments = ALL_WORKERS.map((w) => {
    const items = perWorkerFiles[w];
    if (items.length === 0) {
      return `${WORKER_NAMES[w]} -> ${opts.healthyWorkers.includes(w) ? 'idle' : 'unavailable'}`;
    }
    return `${WORKER_NAMES[w]} -> ${items.map((x) => (x.startsWith('__part_') ? 'index.html (section)' : x)).join(', ')}`;
  });

  return {
    shape,
    splitStrategy: effectiveSplitStrategy,
    isSingleFileMode,
    tasks: normalizedTasks,
    displayPlan: `Plan: ${segments.join(' | ')}`,
    roleSummary: perWorkerFiles,
  };
}

function collapseToSingleFileTasks(
  tasks: AllocatedTask[],
  _roles: Array<WorkerRole | 'manager'>,
): AllocatedTask[] {
  if (tasks.length === 0) return [];
  const first = tasks[0];
  return [
    {
      ...first,
      key: 'single_html',
      title: 'Build complete single-file index.html',
      targetFile: 'index.html',
      dependsOnKeys: [],
    },
  ];
}

function deduplicateTargetPath(raw: string | null, usedLower: Set<string>): string | null {
  if (!raw) return null;
  const norm = normalizeRepoPath(raw);
  if (!usedLower.has(norm.toLowerCase())) {
    usedLower.add(norm.toLowerCase());
    return norm;
  }
  const dotIdx = norm.lastIndexOf('.');
  let counter = 2;
  while (counter < 20) {
    const candidate =
      dotIdx > 0
        ? `${norm.slice(0, dotIdx)}.v${counter}${norm.slice(dotIdx)}`
        : `${norm}.v${counter}`;
    if (!usedLower.has(candidate.toLowerCase())) {
      usedLower.add(candidate.toLowerCase());
      return candidate;
    }
    counter++;
  }
  return norm;
}

function normalizeRequestedWorker(raw?: string): WorkerRole | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (s === 'worker_1' || s === 'worker1' || s === 'worker 1') return 'worker_1';
  if (s === 'worker_2' || s === 'worker2' || s === 'worker 2') return 'worker_2';
  if (s === 'worker_3' || s === 'worker3' || s === 'worker 3') return 'worker_3';
  return null;
}

function classifyShape(
  activeWorkers: WorkerRole[],
  perWorkerFiles: Record<WorkerRole, string[]>,
  totalTasks: number,
  healthyCount: number,
): ExecutionShape {
  if (activeWorkers.length === 1) {
    if (healthyCount === 1 && totalTasks > 1) return 'failover_single_worker';
    return totalTasks <= 1 ? 'single_worker_single_task' : 'single_worker_multi_task';
  }
  if (activeWorkers.length === 2) {
    const counts = activeWorkers.map((w) => perWorkerFiles[w].length);
    if (counts[0] !== counts[1]) return 'mixed_workload';
    return 'two_workers_balanced';
  }
  const counts = activeWorkers.map((w) => perWorkerFiles[w].length);
  const allEqual = counts.every((c) => c === counts[0]);
  return allEqual ? 'three_workers_parallel' : 'mixed_workload';
}

export function pickFailoverWorker(
  failedRole: WorkerRole,
  healthyWorkers: WorkerRole[],
  activeTaskCounts: Record<WorkerRole, number>,
): WorkerRole | 'manager' {
  const candidates = healthyWorkers
    .filter((w) => w !== failedRole)
    .sort((a, b) => (activeTaskCounts[a] ?? 0) - (activeTaskCounts[b] ?? 0));
  return candidates[0] ?? 'manager';
}

export function chooseNextFailoverRole(opts: {
  failedRole: WorkerRole | 'manager';
  attemptedRoles: ReadonlySet<WorkerRole | 'manager'>;
  exhaustedWorkers: ReadonlySet<WorkerRole>;
  activeTaskCounts: Record<WorkerRole, number>;
}): WorkerRole | 'manager' | null {
  if (opts.failedRole === 'manager') return null;
  const eligibleHealthy = ALL_WORKERS.filter(
    (w) => w !== opts.failedRole && !opts.exhaustedWorkers.has(w) && !opts.attemptedRoles.has(w),
  );
  if (eligibleHealthy.length > 0) {
    return pickFailoverWorker(opts.failedRole, eligibleHealthy, opts.activeTaskCounts);
  }
  return opts.attemptedRoles.has('manager') ? null : 'manager';
}

export function estimateRunBudget(opts: {
  promptLength: number;
  isProject: boolean;
  isSingleFile: boolean;
  fileCountEstimate: number;
  checklistCount: number;
  costPer1kTokensAvg?: number;
}): TokenEstimate {
  const basePromptTokens = Math.max(150, Math.round(opts.promptLength / 3.5));
  if (!opts.isProject) {
    const input = basePromptTokens * 5 + 1200;
    const output = 1400;
    const rate = opts.costPer1kTokensAvg ?? 0.0008;
    return {
      estimatedInputTokens: input,
      estimatedOutputTokens: output,
      estimatedCostUsd: Number((((input + output) / 1000) * rate).toFixed(4)),
      fileCountEstimate: 0,
      warning: null,
    };
  }
  const filesEst = opts.isSingleFile ? 1 : Math.max(2, opts.fileCountEstimate);
  const tokensPerFile = opts.isSingleFile ? 3600 : 1800;
  const input = basePromptTokens * (filesEst + 3) + opts.checklistCount * 140 + 2400;
  const output = filesEst * tokensPerFile + 1500;
  const rate = opts.costPer1kTokensAvg ?? 0.0012;
  const cost = Number((((input + output) / 1000) * rate).toFixed(4));
  const warning =
    filesEst >= 5 || output >= 12000
      ? `Large build estimate (~${filesEst} files, ~${Math.round((input + output) / 1000)}k tokens). Confirm before running if using a metered API.`
      : null;

  return {
    estimatedInputTokens: input,
    estimatedOutputTokens: output,
    estimatedCostUsd: cost,
    fileCountEstimate: filesEst,
    warning,
  };
}

// Change 3: Trivial chat complexity routing (skip Manager + 3-Worker fan-out)
export type ChatComplexity = 'trivial' | 'standard';

export function shouldSkipWorkerFanout(
  isProjectMode: boolean,
  complexity?: string,
): boolean {
  if (isProjectMode) return false;
  return typeof complexity === 'string' && complexity.trim().toLowerCase() === 'trivial';
}

const TRIVIAL_GREETING_RE =
  /^(?:hi+|hello+|hey+|yo+|salam|assalam[\w\s-]*|good\s+(?:morning|afternoon|evening|night)|how\s+are\s+you\??|what'?s\s+up\??|thx|thanks?(?:\s+you)?|ok(?:ay)?|cool|nice|great|bye)[!.?]*$/i;

export function isTrivialPrompt(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return true;
  if (TRIVIAL_GREETING_RE.test(trimmed)) return true;
  const wordCount = trimmed.split(/\s+/).length;
  const hasHeavyIntent =
    /\b(build|create|develop|generate|architect|implement|make|write|code|debug|fix|compare|analyze|explain\s+in\s+detail|architecture|plan|website|app|game|sql|api|script)\b/i.test(
      trimmed,
    );
  return wordCount <= 3 && !hasHeavyIntent && trimmed.length <= 32;
}

const ACTIONABLE_EDIT_OR_BUILD_RE =
  /\b(build|create|develop|generate|architect|implement|make|write|code|fix|repair|retry|rebuild|rerun|re-run|update|upgrade|change|edit|modify|add|remove|delete|refactor|convert|deploy|banana|banao|bana|theek|sai\s*kar)\b/i;

const EXPLICIT_CONFUSION_RE =
  /^(?:wtf|wth|omfg?|omg|bruh|bro|seriously|huh|what|why|how|lol|lmao|smh|kya|kya\s+hua|kya\s+kiya|ye\s+kya|yeh\s+kya|what\s+happened|what\s+is\s+this|what\s+did\s+(?:it|you)\s+do|didn'?t\s+work|not\s+working|nothing\s+happened|why\s+did\s+it\s+fail|pata\s+nai\s+kya\s+kiya)[\s!?.,]*$/i;

export function isConfusionOrReactionPrompt(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  if (ACTIONABLE_EDIT_OR_BUILD_RE.test(trimmed)) return false;
  if (EXPLICIT_CONFUSION_RE.test(trimmed)) return true;
  const words = trimmed.split(/\s+/);
  return words.length <= 4 && trimmed.length <= 32 && /[!?]|^(?:what|why|huh|kya|wtf|wth)\b/i.test(trimmed);
}

export function enforceHtmlFirstLayerDependencies(
  tasks: ProposedTaskInput[],
  isSingleFileMode: boolean,
  isUpdatingExisting: boolean,
): ProposedTaskInput[] {
  if (isSingleFileMode || isUpdatingExisting) return tasks;
  const htmlTask = tasks.find((t) => (t.targetFile ?? '').toLowerCase() === 'index.html');
  if (!htmlTask) return tasks;
  const htmlKey = htmlTask.key || 'html';
  return tasks.map((t) => {
    const tf = (t.targetFile ?? '').toLowerCase();
    if ((tf.endsWith('.css') || tf.endsWith('.js')) && !(t.dependsOnKeys ?? []).includes(htmlKey)) {
      return {
        ...t,
        dependsOnKeys: [...(t.dependsOnKeys ?? []), htmlKey],
      };
    }
    return t;
  });
}

export async function executeChatComplexityRoute(opts: {
  isProjectMode: boolean;
  complexity?: string;
  directReply?: string;
  runDirectAnswer: () => Promise<string>;
  runFullWorkerFanout: () => Promise<string>;
}): Promise<{ text: string; skippedFanout: boolean }> {
  if (shouldSkipWorkerFanout(opts.isProjectMode, opts.complexity)) {
    const inline = typeof opts.directReply === 'string' ? opts.directReply.trim() : '';
    const text = inline || (await opts.runDirectAnswer());
    return { text, skippedFanout: true };
  }
  const text = await opts.runFullWorkerFanout();
  return { text, skippedFanout: false };
}

// Change 5: Scoped follow-up file selection (top 6 relevant + ALWAYS any explicitly named file)
const FOLLOWUP_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'please', 'make',
  'update', 'change', 'modify', 'edit', 'add', 'remove', 'fix', 'have', 'only', 'need',
  'project', 'file', 'files', 'code', 'existing', 'page', 'would', 'should', 'could',
]);

function extractFollowupKeywords(message: string): string[] {
  const tokens = message.toLowerCase().match(/[a-z0-9_.-]{3,}/g) ?? [];
  return Array.from(new Set(tokens.filter((t) => !FOLLOWUP_STOP_WORDS.has(t))));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isFileExplicitlyMentioned(message: string, filePath: string): boolean {
  const norm = normalizeRepoPath(filePath);
  const baseName = norm.split('/').pop() ?? norm;
  const candidates = Array.from(new Set([norm, baseName].filter(Boolean)));
  for (const candidate of candidates) {
    const pattern = new RegExp(`(^|[^a-zA-Z0-9_./-])${escapeRegExp(candidate)}($|[^a-zA-Z0-9_-])`, 'i');
    if (pattern.test(message)) return true;
  }
  return false;
}

export interface ScopedFollowupSelection<T> {
  selectedFiles: T[];
  explicitlyNamedPaths: string[];
  scoreByPath: Record<string, number>;
}

export function selectRelevantFilesForFollowup<
  T extends { path: string; content: string; isBinary?: boolean },
>(
  message: string,
  files: T[],
  limit = 6,
): ScopedFollowupSelection<T> {
  const keywords = extractFollowupKeywords(message);
  const explicitlyNamedPaths: string[] = [];
  const scoreByPath: Record<string, number> = {};

  const scored = files.map((file, index) => {
    const explicit = isFileExplicitlyMentioned(message, file.path);
    if (explicit) explicitlyNamedPaths.push(file.path);
    const haystack = `${file.path.toLowerCase()} ${file.isBinary ? '' : file.content.slice(0, 300).toLowerCase()}`;
    let overlap = 0;
    for (const kw of keywords) {
      if (haystack.includes(kw)) overlap += 1;
    }
    if (explicit) overlap = Math.max(overlap, 1);
    scoreByPath[file.path] = overlap;
    return { file, index, explicit, overlap };
  });

  const explicitItems = scored.filter((s) => s.explicit);
  const nonExplicitSorted = scored
    .filter((s) => !s.explicit)
    .sort((a, b) => (b.overlap !== a.overlap ? b.overlap - a.overlap : a.index - b.index));

  const maxSlots = Math.max(limit, explicitItems.length);
  const remainingSlots = Math.max(0, maxSlots - explicitItems.length);
  const selected = [
    ...explicitItems.map((s) => s.file),
    ...nonExplicitSorted.slice(0, remainingSlots).map((s) => s.file),
  ];

  return {
    selectedFiles: selected,
    explicitlyNamedPaths,
    scoreByPath,
  };
}

// Change 7: Conditional CEO self-critique pass (only when mode === 'project' && objectives.length > 3)
export function shouldRunCeoSelfCritique(
  mode: 'standard' | 'project',
  objectivesCount: number,
): boolean {
  return mode === 'project' && objectivesCount > 3;
}

export async function maybeRunCeoSelfCritique<
  TPlan extends { checklist?: unknown[]; objectives?: unknown[] },
>(opts: {
  mode: 'standard' | 'project';
  objectivesCount: number;
  draftPlan: TPlan;
  runCritiqueCall: () => Promise<string>;
  parsePlan: (raw: string) => TPlan | null;
}): Promise<{ plan: TPlan; critiqued: boolean }> {
  if (!shouldRunCeoSelfCritique(opts.mode, opts.objectivesCount)) {
    return { plan: opts.draftPlan, critiqued: false };
  }
  try {
    const raw = await opts.runCritiqueCall();
    const parsed = opts.parsePlan(raw);
    if (!parsed) return { plan: opts.draftPlan, critiqued: false };
    const hasChecklist =
      (Array.isArray(parsed.checklist) && parsed.checklist.length > 0) ||
      (Array.isArray(parsed.objectives) && parsed.objectives.length > 0);
    if (!hasChecklist) return { plan: opts.draftPlan, critiqued: false };
    return { plan: parsed, critiqued: true };
  } catch {
    return { plan: opts.draftPlan, critiqued: false };
  }
}
