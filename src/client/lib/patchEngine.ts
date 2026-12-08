import { stripLeadingTrailingFences } from './codeTruncate';

export interface PatchApplyResult {
  usedPatchMode: boolean;
  appliedCount: number;
  failedCount: number;
  content: string;
  errors: string[];
}

export const PATCH_FORMAT_INSTRUCTIONS =
  'To make a targeted edit cleanly WITHOUT rewriting the whole file, output one or more diff blocks using EXACT format:\n' +
  '<<<SEARCH\n' +
  'exact unique lines from current file (include 2-3 surrounding context lines if repeated)\n' +
  '===\n' +
  'replacement lines\n' +
  '>>>REPLACE\n' +
  'Only rewrite the full file if more than half of the file needs changing.';

interface SearchReplaceBlock {
  search: string;
  replace: string;
}

function parsePatchBlocks(raw: string): SearchReplaceBlock[] {
  const cleaned = stripLeadingTrailingFences(raw).replace(/\r\n/g, '\n');
  const blocks: SearchReplaceBlock[] = [];
  const blockRe = /(?:^|\n)<<<+\s*SEARCH\s*\n([\s\S]*?)\n===+\s*\n([\s\S]*?)\n>>>+\s*REPLACE(?=\n|$)/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(cleaned)) !== null) {
    blocks.push({
      search: m[1],
      replace: m[2],
    });
  }
  return blocks;
}

function findTrimmedLineBlockRange(
  lines: string[],
  searchLines: string[],
): { start: number; end: number; ambiguous: boolean } | null {
  if (searchLines.length === 0) return null;
  const trimmedSearch = searchLines.map((l) => l.trim());
  let startOffset = 0;
  while (startOffset < trimmedSearch.length && trimmedSearch[startOffset] === '') {
    startOffset++;
  }
  let endOffset = trimmedSearch.length;
  while (endOffset > startOffset && trimmedSearch[endOffset - 1] === '') {
    endOffset--;
  }
  const core = trimmedSearch.slice(startOffset, endOffset);
  if (core.length === 0) return null;

  const matches: Array<{ start: number; end: number }> = [];
  for (let i = 0; i <= lines.length - core.length; i++) {
    let matched = true;
    for (let j = 0; j < core.length; j++) {
      if (lines[i + j].trim() !== core[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      matches.push({ start: i, end: i + core.length });
      if (matches.length > 1) {
        return { start: matches[0].start, end: matches[0].end, ambiguous: true };
      }
    }
  }
  if (matches.length === 1) {
    return { ...matches[0], ambiguous: false };
  }
  return null;
}

/**
 * Applies structured SEARCH/REPLACE hunks strictly:
 * - Rejects ambiguous targets matching more than once so duplicate elements are never mis-patched.
 * - Reports failed hunks explicitly (caller must check failedCount === 0 before treating as complete).
 * - Falls back to full-file replacement only when no patch markers were emitted.
 */
export function applySearchReplacePatches(
  originalContent: string,
  llmResponse: string,
): PatchApplyResult {
  const normalizedOrig = originalContent.replace(/\r\n/g, '\n');
  const cleanedResp = stripLeadingTrailingFences(llmResponse).replace(/\r\n/g, '\n');

  const hasPatchMarkers = /(?:^|\n)<<<+\s*SEARCH\b/.test(cleanedResp);
  if (!hasPatchMarkers) {
    return {
      usedPatchMode: false,
      appliedCount: 0,
      failedCount: 0,
      content: cleanedResp,
      errors: [],
    };
  }

  const blocks = parsePatchBlocks(cleanedResp);
  if (blocks.length === 0) {
    return {
      usedPatchMode: true,
      appliedCount: 0,
      failedCount: 1,
      content: normalizedOrig,
      errors: ['Malformed SEARCH/REPLACE patch markers (missing === or >>>REPLACE).'],
    };
  }

  let working = normalizedOrig;
  let appliedCount = 0;
  let failedCount = 0;
  const errors: string[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const { search, replace } = blocks[i];
    if (!search.trim()) {
      failedCount++;
      errors.push(`Patch hunk #${i + 1} has an empty SEARCH block.`);
      continue;
    }

    const firstExact = working.indexOf(search);
    if (firstExact !== -1) {
      const secondExact = working.indexOf(search, firstExact + Math.max(1, search.length));
      if (secondExact !== -1) {
        failedCount++;
        errors.push(
          `Patch hunk #${i + 1} matches multiple locations in file (ambiguous target — include more surrounding context lines).`,
        );
        continue;
      }
      working = working.slice(0, firstExact) + replace + working.slice(firstExact + search.length);
      appliedCount++;
      continue;
    }

    // Fallback: unique trimmed line-by-line match preserving surrounding context
    const workingLines = working.split('\n');
    const searchLines = search.split('\n');
    const range = findTrimmedLineBlockRange(workingLines, searchLines);
    if (range?.ambiguous) {
      failedCount++;
      errors.push(
        `Patch hunk #${i + 1} matches multiple locations after whitespace normalization (include more context lines).`,
      );
      continue;
    }
    if (range) {
      const replaceLines = replace.split('\n');
      workingLines.splice(range.start, range.end - range.start, ...replaceLines);
      working = workingLines.join('\n');
      appliedCount++;
      continue;
    }

    failedCount++;
    errors.push(`Patch hunk #${i + 1} search target not found in file.`);
  }

  return {
    usedPatchMode: true,
    appliedCount,
    failedCount,
    content: appliedCount > 0 ? working : normalizedOrig,
    errors,
  };
}
