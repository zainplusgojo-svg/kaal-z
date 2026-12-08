export interface TruncationReport {
  truncated: boolean;
  reasons: string[];
}

function scanDelimiters(code: string): {
  curlyDepth: number;
  parenDepth: number;
  bracketDepth: number;
  unclosedBlockComment: boolean;
} {
  let curlyDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = code[i + 1] ?? '';

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '\\') i++;
      else if (ch === '`') inTemplate = false;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      continue;
    }

    if (ch === '{') curlyDepth++;
    else if (ch === '}') curlyDepth--;
    else if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth--;
  }

  return {
    curlyDepth,
    parenDepth,
    bracketDepth,
    unclosedBlockComment: inBlockComment,
  };
}

export function stripLeadingTrailingFences(raw: string): string {
  const trimmed = raw.trim();
  const closedMatch = trimmed.match(/^```[a-zA-Z0-9_.-]*\r?\n([\s\S]*?)\r?\n```$/);
  if (closedMatch) return closedMatch[1];
  if (/^```[a-zA-Z0-9_.-]*\r?\n/.test(trimmed)) {
    return trimmed.replace(/^```[a-zA-Z0-9_.-]*\r?\n/, '').replace(/\r?\n```$/, '');
  }
  return trimmed;
}

export function detectTruncation(rawContent: string, filePath: string): TruncationReport {
  const reasons: string[] = [];
  const trimmed = rawContent.trim();
  if (!trimmed) {
    return { truncated: true, reasons: ['Empty response'] };
  }

  // Detect dangling cut markdown fence inside raw response
  const fenceMatches = trimmed.match(/```/g);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    reasons.push('Unclosed markdown code fence');
  }

  const content = stripLeadingTrailingFences(trimmed);
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';

  if (ext === 'html' || ext === 'htm') {
    const lower = content.toLowerCase();
    if (/<html[\s>]/i.test(lower) && !/<\/html>/i.test(lower)) {
      reasons.push('Missing closing </html> tag');
    }
    if (/<body[\s>]/i.test(lower) && !/<\/body>/i.test(lower)) {
      reasons.push('Missing closing </body> tag');
    }
    const openScripts = (lower.match(/<script\b/g) ?? []).length;
    const closeScripts = (lower.match(/<\/script>/g) ?? []).length;
    if (openScripts > closeScripts) {
      reasons.push('Unclosed <script> tag');
    }
    const openStyles = (lower.match(/<style\b/g) ?? []).length;
    const closeStyles = (lower.match(/<\/style>/g) ?? []).length;
    if (openStyles > closeStyles) {
      reasons.push('Unclosed <style> tag');
    }
  } else if (ext === 'js' || ext === 'mjs' || ext === 'ts' || ext === 'tsx' || ext === 'jsx' || ext === 'css') {
    const scan = scanDelimiters(content);
    if (scan.curlyDepth > 0) reasons.push(`Unbalanced curly braces (+${scan.curlyDepth} unclosed)`);
    if (scan.parenDepth > 0) reasons.push(`Unbalanced parentheses (+${scan.parenDepth} unclosed)`);
    if (scan.bracketDepth > 0) reasons.push(`Unbalanced brackets (+${scan.bracketDepth} unclosed)`);
    if (scan.unclosedBlockComment) reasons.push('Unclosed /* block comment */');
  } else if (ext === 'json') {
    try {
      JSON.parse(content);
    } catch {
      const scan = scanDelimiters(content);
      if (scan.curlyDepth > 0 || scan.bracketDepth > 0) {
        reasons.push('Truncated JSON structure');
      }
    }
  }

  return {
    truncated: reasons.length > 0,
    reasons,
  };
}

export function mergeContinuedChunk(existingRaw: string, continuationRaw: string): string {
  const base = stripLeadingTrailingFences(existingRaw);
  const next = stripLeadingTrailingFences(continuationRaw);
  if (!next) return base;
  if (!base) return next;

  const baseLines = base.split('\n');
  const nextLines = next.split('\n');
  const maxOverlap = Math.min(10, baseLines.length, nextLines.length);

  for (let overlap = maxOverlap; overlap >= 1; overlap--) {
    const tail = baseLines.slice(baseLines.length - overlap).join('\n').trim();
    const head = nextLines.slice(0, overlap).join('\n').trim();
    if (tail && tail === head) {
      return [...baseLines, ...nextLines.slice(overlap)].join('\n');
    }
  }

  // Also check single-line partial token overlap at exact boundary
  const lastLine = baseLines[baseLines.length - 1] ?? '';
  const firstNextLine = nextLines[0] ?? '';
  if (lastLine.length >= 6 && firstNextLine.startsWith(lastLine)) {
    return [...baseLines.slice(0, -1), ...nextLines].join('\n');
  }

  const needsNewline = !base.endsWith('\n') && !next.startsWith('\n');
  return `${base}${needsNewline ? '\n' : ''}${next}`;
}
