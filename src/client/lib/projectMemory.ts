import type { RuntimeProbeReport } from '../../shared/types';
import type { VerifierIssue } from './projectVerifier';

export interface MemoryLesson {
  id: string;
  category: 'dom' | 'css' | 'js' | 'links' | 'runtime' | 'general';
  domains?: string[];
  pattern: string;
  lesson: string;
  count: number;
  lastSeenAt: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const MEMORY_STORAGE_KEY = 'kaalz_lessons_v1';
const MAX_STORED_LESSONS = 60;

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
  } catch {
    // sandboxed or unavailable
  }
  return null;
}

export function loadMemoryLessons(storage?: StorageLike | null): MemoryLesson[] {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return [];
  try {
    const raw = store.getItem(MEMORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is MemoryLesson =>
        Boolean(item && typeof item.id === 'string' && typeof item.lesson === 'string'),
    );
  } catch {
    return [];
  }
}

export function saveMemoryLessons(lessons: MemoryLesson[], storage?: StorageLike | null): void {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return;
  try {
    const capped = [...lessons]
      .sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count;
        return b.lastSeenAt.localeCompare(a.lastSeenAt);
      })
      .slice(0, MAX_STORED_LESSONS);
    store.setItem(MEMORY_STORAGE_KEY, JSON.stringify(capped));
  } catch {
    // ignore storage quota failure silently
  }
}

export function extractLessonsFromFindings(
  issues: VerifierIssue[],
  runtimeReport?: RuntimeProbeReport | null,
): Array<Pick<MemoryLesson, 'category' | 'domains' | 'pattern' | 'lesson'>> {
  const out: Array<Pick<MemoryLesson, 'category' | 'domains' | 'pattern' | 'lesson'>> = [];
  const seenPatterns = new Set<string>();

  const pushUnique = (
    category: MemoryLesson['category'],
    pattern: string,
    lesson: string,
    domains: string[] = ['web'],
  ) => {
    if (seenPatterns.has(pattern)) return;
    seenPatterns.add(pattern);
    out.push({ category, domains, pattern, lesson });
  };

  for (const iss of issues) {
    const msg = iss.message;
    if (/Duplicate DOM id/i.test(msg)) {
      pushUnique(
        'dom',
        'duplicate-dom-id',
        'Never duplicate id="..." attributes across sections; assign unique semantic IDs to each element.',
        ['web', 'form', 'dashboard'],
      );
    } else if (/does not exist in merged index\.html|missing DOM id/i.test(msg)) {
      pushUnique(
        'js',
        'js-missing-dom-id',
        'Verify every document.getElementById(...) and querySelector("#...") selector matches an exact id in index.html.',
        ['web', 'form', 'game', 'dashboard'],
      );
    } else if (/Broken relative/i.test(msg)) {
      pushUnique(
        'links',
        'broken-relative-ref',
        'Ensure every relative href/src (css/app.css, js/app.js, assets/*) matches exact workspace file paths.',
        ['web'],
      );
    } else if (/unbacked Tailwind|unstyled utility/i.test(msg)) {
      pushUnique(
        'css',
        'unbacked-utility-classes',
        'Write semantic class names with matching CSS rules in css/app.css instead of unbacked Tailwind utility classes.',
        ['web', 'dashboard', 'form'],
      );
    } else if (/timed out|infinite loop/i.test(msg)) {
      pushUnique(
        'runtime',
        'runtime-timeout-hang',
        'Avoid blocking while(true) loops or heavy synchronous work on load; use requestAnimationFrame cleanly for loops.',
        ['game', 'canvas', 'web'],
      );
    } else if (/no observable effect|unwired button/i.test(msg)) {
      pushUnique(
        'runtime',
        'runtime-dead-control',
        'Every visible <button> and <input> must have a real addEventListener handler updating visible DOM state.',
        ['web', 'form', 'dashboard'],
      );
    } else if (iss.category === 'syntax') {
      pushUnique(
        'js',
        'js-syntax-error',
        'Double-check balanced braces, parentheses, string quotes, and script completeness with zero browser-incompatible ESM/JSX syntax.',
        ['web', 'game', 'form', 'dashboard'],
      );
    } else if (iss.category === 'stub') {
      pushUnique(
        'general',
        'placeholder-stub',
        'Never emit TODO comments, "implement later", or Lorem ipsum placeholders; write full working logic.',
        ['web'],
      );
    }
  }

  if (runtimeReport?.timedOut) {
    pushUnique(
      'runtime',
      'runtime-timeout-hang',
      'Avoid blocking while(true) loops or heavy synchronous work on load; use requestAnimationFrame cleanly for loops.',
      ['game', 'canvas', 'web'],
    );
  }

  if (runtimeReport?.executed) {
    if (runtimeReport.blankScreen) {
      pushUnique(
        'runtime',
        'runtime-blank-screen',
        'Ensure initial DOM renders visible content synchronously without waiting for failed network fetches or throwing on init.',
        ['web', 'dashboard', 'form'],
      );
    }
    if (runtimeReport.zeroSizedCanvases > 0) {
      pushUnique(
        'runtime',
        'runtime-zero-canvas',
        'Always set explicit positive width and height attributes/dimensions on <canvas> elements.',
        ['game', 'canvas', 'chart'],
      );
    }
    if (runtimeReport.horizontalOverflow) {
      pushUnique(
        'css',
        'runtime-overflow',
        'Avoid fixed pixel widths exceeding mobile viewport width; use box-sizing: border-box and max-width: 100%.',
        ['web', 'mobile', 'dashboard'],
      );
    }
    for (const err of runtimeReport.runtimeErrors) {
      if (/Cannot read propert|null is not an object|is not defined|ReferenceError|TypeError/i.test(err.message)) {
        pushUnique(
          'runtime',
          'runtime-null-or-ref-error',
          'Guard DOM element lookups for null before calling addEventListener or reading .value/.textContent.',
          ['web', 'form', 'game', 'dashboard'],
        );
      }
    }
    for (const ar of runtimeReport.assertionResults) {
      if (!ar.passed && (ar.type === 'click_updates_dom' || ar.type === 'input_changes_output')) {
        pushUnique(
          'runtime',
          'runtime-dead-control',
          'Every visible <button> and <input> must have a real addEventListener handler updating visible DOM state.',
          ['web', 'form', 'dashboard'],
        );
      }
    }
  }

  return out;
}

function upsertLessons(
  candidates: Array<Pick<MemoryLesson, 'category' | 'domains' | 'pattern' | 'lesson'>>,
  storage?: StorageLike | null,
): MemoryLesson[] {
  if (candidates.length === 0) return loadMemoryLessons(storage);
  const existing = loadMemoryLessons(storage);
  const now = new Date().toISOString();
  for (const c of candidates) {
    const found = existing.find((e) => e.pattern === c.pattern);
    if (found) {
      found.count += 1;
      found.lastSeenAt = now;
      found.lesson = c.lesson;
      if (c.domains && c.domains.length > 0) {
        found.domains = Array.from(new Set([...(found.domains ?? []), ...c.domains]));
      }
    } else {
      existing.push({
        id: `mem_${c.pattern}`,
        category: c.category,
        domains: c.domains ?? ['web'],
        pattern: c.pattern,
        lesson: c.lesson,
        count: 1,
        lastSeenAt: now,
      });
    }
  }
  saveMemoryLessons(existing, storage);
  return existing;
}

export function recordVerificationLessons(
  issues: VerifierIssue[],
  runtimeReport?: RuntimeProbeReport | null,
  storage?: StorageLike | null,
): MemoryLesson[] {
  const candidates = extractLessonsFromFindings(issues, runtimeReport);
  return upsertLessons(candidates, storage);
}

/**
 * Records concrete failure/timeout/truncation/abort lessons even when a run terminates
 * as BLOCKED, FAILED, or cancelled mid-way.
 */
export function recordExecutionFailureLesson(
  errorMessage: string,
  contextHints: string[] = [],
  storage?: StorageLike | null,
): MemoryLesson[] {
  const combined = `${errorMessage} ${contextHints.join(' ')}`.toLowerCase();
  const candidates: Array<Pick<MemoryLesson, 'category' | 'domains' | 'pattern' | 'lesson'>> = [];

  if (/timeout|timed out|abort|hang|slow/i.test(combined)) {
    candidates.push({
      category: 'general',
      domains: ['web', 'game'],
      pattern: 'execution-timeout-size',
      lesson: 'Keep generated files modular and concise so every file finishes cleanly without timing out or truncating.',
    });
  }
  if (/truncat|unclosed|unexpected end/i.test(combined)) {
    candidates.push({
      category: 'js',
      domains: ['web'],
      pattern: 'execution-truncated-code',
      lesson: 'Always close all HTML tags, CSS braces, and JS functions cleanly within output limits.',
    });
  }
  if (/patch|search target|ambiguous/i.test(combined)) {
    candidates.push({
      category: 'general',
      domains: ['web'],
      pattern: 'execution-ambiguous-patch',
      lesson: 'When issuing SEARCH/REPLACE patches, include 2-3 surrounding context lines so each target is unique.',
    });
  }

  return upsertLessons(candidates, storage);
}

function inferDomainsFromPrompt(text: string): Set<string> {
  const lower = text.toLowerCase();
  const domains = new Set<string>(['web']);
  if (/\b(game|snake|tetris|pong|arcade|canvas|sprite|score|loop|player)\b/.test(lower)) {
    domains.add('game');
    domains.add('canvas');
  }
  if (/\b(form|login|signup|auth|register|checkout|contact|input|validation)\b/.test(lower)) {
    domains.add('form');
  }
  if (/\b(dashboard|analytics|table|chart|graph|kpi|sidebar|filter|admin)\b/.test(lower)) {
    domains.add('dashboard');
    domains.add('chart');
  }
  if (/\b(mobile|responsive|375px|phone|touch)\b/.test(lower)) {
    domains.add('mobile');
  }
  return domains;
}

export function selectRelevantLessons(
  promptOrTarget: string,
  maxCount = 6,
  storage?: StorageLike | null,
): MemoryLesson[] {
  const all = loadMemoryLessons(storage);
  if (all.length === 0) return [];
  const lower = promptOrTarget.toLowerCase();
  const inferredDomains = inferDomainsFromPrompt(promptOrTarget);

  return [...all]
    .sort((a, b) => {
      const scoreItem = (item: MemoryLesson): number => {
        let s = 0;
        if (lower.includes('css') && item.category === 'css') s += 3;
        if ((lower.includes('js') || lower.includes('click') || lower.includes('script')) && (item.category === 'js' || item.category === 'runtime')) s += 3;
        if ((lower.includes('html') || lower.includes('dom')) && (item.category === 'dom' || item.category === 'links')) s += 3;
        for (const d of item.domains ?? []) {
          if (d !== 'web' && inferredDomains.has(d)) s += 2;
        }
        s += Math.min(3, item.count - 1);
        return s;
      };
      const diff = scoreItem(b) - scoreItem(a);
      if (diff !== 0) return diff;
      if (b.count !== a.count) return b.count - a.count;
      return b.lastSeenAt.localeCompare(a.lastSeenAt);
    })
    .slice(0, maxCount);
}

export function formatLessonsPromptBlock(lessons: MemoryLesson[]): string {
  if (lessons.length === 0) return '';
  return `LEARNED GUARDRAILS FROM PAST RUNS (DO NOT REPEAT THESE MISTAKES):\n${lessons
    .map((l) => `- ${l.lesson}`)
    .join('\n')}`;
}
