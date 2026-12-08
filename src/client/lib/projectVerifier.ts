import type { ChecklistItem } from '../../shared/types';
import {
  detectUnstyledUtilityClasses,
  findJsHtmlSelectorMismatches,
  normalizeRepoPath,
  resolveRelativePath,
} from './projectBundler';

export interface VerifierFileInput {
  path: string;
  content: string;
  language?: string;
  isBinary?: boolean;
}

export interface VerifierIssue {
  file: string;
  line: number;
  severity: 'error' | 'warning';
  category: 'syntax' | 'json' | 'html' | 'css' | 'links' | 'stub' | 'security' | 'a11y' | 'checklist';
  message: string;
}

export interface WorkspaceVerificationReport {
  passed: boolean;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  issues: VerifierIssue[];
  checklistResults: ChecklistItem[];
  summary: string;
}

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'Google API key literal', regex: /AIza[0-9A-Za-z\-_]{30,}/ },
  { label: 'OpenAI/Anthropic secret key literal', regex: /sk-(?:proj-|ant-)?[0-9A-Za-z\-_]{24,}/ },
  { label: 'GitHub PAT literal', regex: /ghp_[0-9A-Za-z]{30,}/ },
  { label: 'Groq key literal', regex: /gsk_[0-9A-Za-z]{30,}/ },
  { label: 'AWS Access Key literal', regex: /AKIA[0-9A-Z]{16}/ },
  { label: 'Stripe secret key literal', regex: /sk_live_[0-9a-zA-Z]{24,}/ },
  { label: 'Hardcoded Bearer token literal', regex: /Bearer\s+[A-Za-z0-9\-_.]{20,}/ },
  { label: 'Slack token literal', regex: /xox[baprs]-[0-9A-Za-z\-]{10,}/ },
];

const STUB_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'Placeholder "// implement later" stub', regex: /\/\/\s*implement\s+later\b/i },
  { label: 'Placeholder "TODO: implement" stub', regex: /\/\/\s*TODO:?\s*implement\b/i },
  { label: 'Throw not-implemented stub', regex: /throw\s+new\s+Error\s*\(\s*['"`]not\s+implemented/i },
  { label: 'Lorem ipsum placeholder text', regex: /\blorem\s+ipsum\b/i },
  { label: 'Placeholder "coming soon" text', regex: /\bcoming\s+soon\b/i },
  { label: 'Placeholder "sample data only/placeholder" comment', regex: /\bsample\s+data\s+(?:only|placeholder)\b/i },
  { label: 'FIXME placeholder marker', regex: /\bFIXME\b/ },
];

function findLineNumber(text: string, index: number): number {
  if (index <= 0) return 1;
  return text.slice(0, index).split('\n').length;
}

function scrubJsEsmSyntax(code: string): string {
  return code
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?/gm, '')
    .replace(/^\s*import\s+['"][^'"]+['"];?/gm, '')
    .replace(/^\s*export\s+default\s+/gm, 'const __default_export__ = ')
    .replace(/^\s*export\s+(?=(async\s+)?function|const|let|var|class)/gm, '');
}

function validateJsSyntax(code: string): { ok: boolean; line: number; error?: string } {
  // Strip top-level ESM import/export syntax lightly so new Function can validate JS statements
  const scrubbed = scrubJsEsmSyntax(code);

  try {
    // eslint-disable-next-line no-new-func
    new Function(scrubbed);
    return { ok: true, line: 1 };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const lineMatch = msg.match(/line\s+(\d+)/i) ?? (err instanceof Error && err.stack?.match(/<anonymous>:(\d+):/));
    const line = lineMatch ? Math.max(1, Number(lineMatch[1]) - 2) : 1;
    return { ok: false, line, error: msg };
  }
}

function validateCssBraces(css: string): { ok: boolean; line: number; error?: string } {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inComment = false;
  let line = 1;
  let firstUnclosedLine = 1;

  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    const next = css[i + 1] ?? '';
    if (ch === '\n') line++;
    if (inComment) {
      if (ch === '*' && next === '/') {
        inComment = false;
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
    if (ch === '/' && next === '*') {
      inComment = true;
      i++;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '{') {
      if (depth === 0) firstUnclosedLine = line;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth < 0) return { ok: false, line, error: 'Unexpected closing "}" in CSS' };
    }
  }

  if (inComment) return { ok: false, line, error: 'Unclosed CSS comment /* ... */' };
  if (depth !== 0) {
    return { ok: false, line: firstUnclosedLine, error: `Unclosed CSS block (${depth} missing "}")` };
  }
  return { ok: true, line: 1 };
}

function isRemoteOrAnchor(ref: string): boolean {
  const lower = ref.trim().toLowerCase();
  return (
    !lower ||
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('data:') ||
    lower.startsWith('blob:') ||
    lower.startsWith('#') ||
    lower.startsWith('mailto:') ||
    lower.startsWith('tel:') ||
    lower.startsWith('javascript:')
  );
}

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripTagsToText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Fallback lightweight HTML selector matcher used only when browser DOMParser is absent
 * (e.g., Node.js unit test runner). Supports #id, .class, tag, tag#id, tag.class, and [attr].
 * Returns null if selector is unsupported/malformed so caller falls back cleanly.
 */
function fallbackQueryHtmlElements(
  html: string,
  selector: string,
): Array<{ attrs: string; innerText: string }> | null {
  const sel = selector.trim();
  if (!sel || /[,>+~\s:]/.test(sel)) return null;

  const attrMatch = sel.match(/^([a-z0-9-]+)?\[([a-z0-9_-]+)(?:=['"]?([^'"\]]+)['"]?)?\]$/i);
  let tagName: string | null = null;
  let idVal: string | null = null;
  let classVal: string | null = null;
  let attrName: string | null = null;
  let attrVal: string | null = null;

  if (attrMatch) {
    tagName = attrMatch[1]?.toLowerCase() ?? null;
    attrName = attrMatch[2] ?? null;
    attrVal = attrMatch[3] ?? null;
  } else if (/^[a-z0-9-]*#[a-z0-9_-]+$/i.test(sel)) {
    const [t, id] = sel.split('#');
    tagName = t ? t.toLowerCase() : null;
    idVal = id;
  } else if (/^[a-z0-9-]*\.[a-z0-9_-]+$/i.test(sel)) {
    const [t, cls] = sel.split('.');
    tagName = t ? t.toLowerCase() : null;
    classVal = cls;
  } else if (/^[a-z][a-z0-9-]*$/i.test(sel)) {
    tagName = sel.toLowerCase();
  } else {
    return null;
  }

  const tagPattern = tagName ? escapeRegexLiteral(tagName) : '[a-z][a-z0-9-]*';
  const openRe = new RegExp(`<(${tagPattern})\\b([^>]*)>`, 'gi');
  const matches: Array<{ attrs: string; innerText: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(html)) !== null) {
    const foundTag = m[1].toLowerCase();
    const attrs = m[2] ?? '';
    if (idVal && !new RegExp(`\\bid\\s*=\\s*(['"])${escapeRegexLiteral(idVal)}\\1`, 'i').test(attrs)) {
      continue;
    }
    if (
      classVal &&
      !new RegExp(`\\bclass\\s*=\\s*(['"])[^'"]*\\b${escapeRegexLiteral(classVal)}\\b[^'"]*\\1`, 'i').test(attrs)
    ) {
      continue;
    }
    if (attrName) {
      const hasAttr = attrVal
        ? new RegExp(`\\b${escapeRegexLiteral(attrName)}\\s*=\\s*(['"])${escapeRegexLiteral(attrVal)}\\1`, 'i').test(attrs)
        : new RegExp(`\\b${escapeRegexLiteral(attrName)}(?:\\s*=|\\s|$)`, 'i').test(attrs);
      if (!hasAttr) continue;
    }
    const afterOpen = html.slice(m.index + m[0].length);
    const closeIdx = afterOpen.toLowerCase().indexOf(`</${foundTag}>`);
    const innerHtml = closeIdx >= 0 ? afterOpen.slice(0, closeIdx) : '';
    matches.push({ attrs, innerText: stripTagsToText(innerHtml) });
  }
  return matches;
}

function evaluateStructuredChecklistItem(
  item: ChecklistItem,
  files: VerifierFileInput[],
): { passed: boolean; checkedFile: string; evidence: string } | null {
  const check = item.check;
  if (!check || check.type === 'none') return null;

  const textFiles = files.filter((f) => !f.isBinary);
  const findHtmlTarget = (): VerifierFileInput | undefined => {
    if (item.targetFile) {
      const norm = normalizeRepoPath(item.targetFile).toLowerCase();
      return textFiles.find((f) => normalizeRepoPath(f.path).toLowerCase() === norm);
    }
    return (
      textFiles.find((f) => normalizeRepoPath(f.path).toLowerCase() === 'index.html') ??
      textFiles.find((f) => /\.(html|htm)$/i.test(f.path))
    );
  };

  if (check.type === 'element_exists' || check.type === 'attribute_present' || check.type === 'text_contains') {
    const htmlFile = findHtmlTarget();
    if (!htmlFile || !/\.(html|htm)$/i.test(htmlFile.path)) return null;

    if (check.type === 'element_exists') {
      if (!check.selector?.trim()) return null;
      if (typeof DOMParser !== 'undefined') {
        try {
          const doc = new DOMParser().parseFromString(htmlFile.content, 'text/html');
          if (!doc || !doc.documentElement) return null;
          const el = doc.querySelector(check.selector);
          return el
            ? {
                passed: true,
                checkedFile: htmlFile.path,
                evidence: `DOM check passed: found "${check.selector}" in ${htmlFile.path}`,
              }
            : {
                passed: false,
                checkedFile: htmlFile.path,
                evidence: `DOM check failed: selector "${check.selector}" not found in ${htmlFile.path}`,
              };
        } catch {
          return null;
        }
      }
      const fallbackEls = fallbackQueryHtmlElements(htmlFile.content, check.selector);
      if (fallbackEls === null) return null;
      return fallbackEls.length > 0
        ? {
            passed: true,
            checkedFile: htmlFile.path,
            evidence: `HTML check passed: found "${check.selector}" in ${htmlFile.path}`,
          }
        : {
            passed: false,
            checkedFile: htmlFile.path,
            evidence: `HTML check failed: selector "${check.selector}" not found in ${htmlFile.path}`,
          };
    }

    if (check.type === 'attribute_present') {
      const attr = check.attribute?.trim();
      if (!attr) return null;
      const sel = check.selector?.trim() || `[${attr}]`;
      if (typeof DOMParser !== 'undefined') {
        try {
          const doc = new DOMParser().parseFromString(htmlFile.content, 'text/html');
          if (!doc || !doc.documentElement) return null;
          const el = doc.querySelector(sel);
          const ok = Boolean(el && el.hasAttribute(attr));
          return ok
            ? {
                passed: true,
                checkedFile: htmlFile.path,
                evidence: `Attribute check passed: "${attr}" present on "${sel}" in ${htmlFile.path}`,
              }
            : {
                passed: false,
                checkedFile: htmlFile.path,
                evidence: `Attribute check failed: "${attr}" missing on "${sel}" in ${htmlFile.path}`,
              };
        } catch {
          return null;
        }
      }
      const fallbackEls = fallbackQueryHtmlElements(htmlFile.content, sel);
      if (fallbackEls === null) return null;
      const attrRe = new RegExp(`\\b${escapeRegexLiteral(attr)}(?:\\s*=|\\s|$)`, 'i');
      const ok = fallbackEls.some((el) => attrRe.test(el.attrs));
      return ok
        ? {
            passed: true,
            checkedFile: htmlFile.path,
            evidence: `Attribute check passed: "${attr}" present on "${sel}" in ${htmlFile.path}`,
          }
        : {
            passed: false,
            checkedFile: htmlFile.path,
            evidence: `Attribute check failed: "${attr}" missing on "${sel}" in ${htmlFile.path}`,
          };
    }

    if (check.type === 'text_contains') {
      const expectedText = (check.text ?? check.identifier ?? '').trim();
      if (!expectedText) return null;
      const sel = check.selector?.trim();
      if (typeof DOMParser !== 'undefined') {
        try {
          const doc = new DOMParser().parseFromString(htmlFile.content, 'text/html');
          if (!doc || !doc.documentElement) return null;
          const container = sel ? doc.querySelector(sel) : doc.body ?? doc.documentElement;
          const haystack = (container?.textContent ?? '').toLowerCase();
          const ok = Boolean(container && haystack.includes(expectedText.toLowerCase()));
          return ok
            ? {
                passed: true,
                checkedFile: htmlFile.path,
                evidence: `Text check passed: found "${expectedText}" in ${htmlFile.path}`,
              }
            : {
                passed: false,
                checkedFile: htmlFile.path,
                evidence: `Text check failed: "${expectedText}" missing${sel ? ` inside "${sel}"` : ''} in ${htmlFile.path}`,
              };
        } catch {
          return null;
        }
      }
      if (sel) {
        const fallbackEls = fallbackQueryHtmlElements(htmlFile.content, sel);
        if (fallbackEls === null) return null;
        const ok = fallbackEls.some((el) => el.innerText.toLowerCase().includes(expectedText.toLowerCase()));
        return ok
          ? {
              passed: true,
              checkedFile: htmlFile.path,
              evidence: `Text check passed: found "${expectedText}" inside "${sel}" in ${htmlFile.path}`,
            }
          : {
              passed: false,
              checkedFile: htmlFile.path,
              evidence: `Text check failed: "${expectedText}" missing inside "${sel}" in ${htmlFile.path}`,
            };
      }
      const ok = stripTagsToText(htmlFile.content).toLowerCase().includes(expectedText.toLowerCase());
      return ok
        ? {
            passed: true,
            checkedFile: htmlFile.path,
            evidence: `Text check passed: found "${expectedText}" in ${htmlFile.path}`,
          }
        : {
            passed: false,
            checkedFile: htmlFile.path,
            evidence: `Text check failed: "${expectedText}" missing in ${htmlFile.path}`,
          };
    }
  }

  if (check.type === 'js_identifier_exists') {
    const ident = check.identifier?.trim();
    if (!ident) return null;

    const targetJsFiles: Array<{ path: string; code: string }> = [];
    if (item.targetFile) {
      const norm = normalizeRepoPath(item.targetFile).toLowerCase();
      const matched = textFiles.find((f) => normalizeRepoPath(f.path).toLowerCase() === norm);
      if (!matched) return null;
      if (/\.(js|mjs)$/i.test(matched.path)) {
        targetJsFiles.push({ path: matched.path, code: scrubJsEsmSyntax(matched.content) });
      } else if (/\.(html|htm)$/i.test(matched.path)) {
        const inlineScripts = Array.from(matched.content.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi))
          .map((m) => m[1] ?? '')
          .join('\n');
        targetJsFiles.push({ path: matched.path, code: scrubJsEsmSyntax(inlineScripts) });
      }
    } else {
      for (const f of textFiles) {
        if (/\.(js|mjs)$/i.test(f.path)) {
          targetJsFiles.push({ path: f.path, code: scrubJsEsmSyntax(f.content) });
        } else if (/\.(html|htm)$/i.test(f.path)) {
          const inlineScripts = Array.from(f.content.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi))
            .map((m) => m[1] ?? '')
            .join('\n');
          if (inlineScripts.trim()) {
            targetJsFiles.push({ path: f.path, code: scrubJsEsmSyntax(inlineScripts) });
          }
        }
      }
    }

    if (targetJsFiles.length === 0) return null;

    const escaped = escapeRegexLiteral(ident);
    const declRe = new RegExp(
      `(?:\\b(?:async\\s+)?function\\s+${escaped}\\b|\\bclass\\s+${escaped}\\b|\\b(?:const|let|var)\\s+${escaped}\\b|\\b(?:window|globalThis)\\.${escaped}\\s*=|\\b${escaped}\\s*:\\s*(?:async\\s+)?(?:function|\\([^)]*\\)\\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\\s*=>))`,
    );

    const matchedFile = targetJsFiles.find((jf) => declRe.test(jf.code));
    const checkedFile = matchedFile?.path ?? targetJsFiles[0].path;
    return matchedFile
      ? {
          passed: true,
          checkedFile,
          evidence: `JS check passed: identifier "${ident}" declared in ${checkedFile}`,
        }
      : {
          passed: false,
          checkedFile,
          evidence: `JS check failed: identifier "${ident}" not declared in ${checkedFile}`,
        };
  }

  return null;
}

export function verifyWorkspaceFiles(
  files: VerifierFileInput[],
  checklist: ChecklistItem[] = [],
  extraIssues: VerifierIssue[] = [],
): WorkspaceVerificationReport {
  const issues: VerifierIssue[] = [...extraIssues];
  let totalChecks = extraIssues.length;
  let passedChecks = 0;

  if (files.length === 0) {
    return {
      passed: false,
      totalChecks: 1,
      passedChecks: 0,
      failedChecks: 1,
      issues: [
        {
          file: '(workspace)',
          line: 1,
          severity: 'error',
          category: 'stub',
          message: 'Workspace has no files.',
        },
      ],
      checklistResults: checklist.map((c) => ({ ...c, checked: false, passed: null, evidence: 'not checked (no files)' })),
      summary: 'Verification failed: workspace contains zero files.',
    };
  }

  const filePathSet = new Set(files.map((f) => normalizeRepoPath(f.path).toLowerCase()));

  for (const file of files) {
    if (file.isBinary) {
      totalChecks++;
      if (file.content.length > 0) passedChecks++;
      else {
        issues.push({
          file: file.path,
          line: 1,
          severity: 'error',
          category: 'stub',
          message: 'Binary asset file is empty.',
        });
      }
      continue;
    }

    const ext = file.path.split('.').pop()?.toLowerCase() ?? '';

    // 1. Non-empty check
    totalChecks++;
    if (!file.content || file.content.trim().length < 4) {
      issues.push({
        file: file.path,
        line: 1,
        severity: 'error',
        category: 'stub',
        message: 'File content is empty.',
      });
    } else {
      passedChecks++;
    }

    // 2. Placeholder / stub detection (skip documentation README.md for lorem mention check? keep everywhere except ignore literal example strings if needed)
    if (ext !== 'md') {
      totalChecks++;
      let stubHit = false;
      for (const pat of STUB_PATTERNS) {
        const m = pat.regex.exec(file.content);
        if (m) {
          stubHit = true;
          issues.push({
            file: file.path,
            line: findLineNumber(file.content, m.index),
            severity: 'error',
            category: 'stub',
            message: `${pat.label} found.`,
          });
        }
      }
      if (!stubHit) passedChecks++;
    }

    // 3. Secret leakage check
    totalChecks++;
    let secretHit = false;
    for (const pat of SECRET_PATTERNS) {
      const m = pat.regex.exec(file.content);
      if (m) {
        secretHit = true;
        issues.push({
          file: file.path,
          line: findLineNumber(file.content, m.index),
          severity: 'error',
          category: 'security',
          message: `${pat.label} detected.`,
        });
      }
    }
    if (!secretHit) passedChecks++;

    // 4. Language-specific real checks
    if (ext === 'json') {
      totalChecks++;
      try {
        JSON.parse(file.content);
        passedChecks++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        issues.push({
          file: file.path,
          line: 1,
          severity: 'error',
          category: 'json',
          message: `Invalid JSON: ${msg}`,
        });
      }
    } else if (ext === 'js' || ext === 'mjs') {
      totalChecks++;
      const res = validateJsSyntax(file.content);
      if (res.ok) passedChecks++;
      else {
        issues.push({
          file: file.path,
          line: res.line,
          severity: 'error',
          category: 'syntax',
          message: `JavaScript syntax error: ${res.error}`,
        });
      }
    } else if (ext === 'css') {
      totalChecks++;
      const res = validateCssBraces(file.content);
      if (res.ok) passedChecks++;
      else {
        issues.push({
          file: file.path,
          line: res.line,
          severity: 'error',
          category: 'css',
          message: res.error ?? 'Invalid CSS',
        });
      }
    } else if (ext === 'html' || ext === 'htm') {
      // Tag completeness
      totalChecks++;
      if (!/<html[\s>]/i.test(file.content) || !/<\/html>/i.test(file.content)) {
        issues.push({
          file: file.path,
          line: 1,
          severity: 'error',
          category: 'html',
          message: 'HTML file missing <html> or closing </html> tag.',
        });
      } else {
        passedChecks++;
      }

      // Browser DOMParser check when available
      if (typeof DOMParser !== 'undefined') {
        totalChecks++;
        try {
          const doc = new DOMParser().parseFromString(file.content, 'text/html');
          if (!doc || !doc.body) {
            issues.push({
              file: file.path,
              line: 1,
              severity: 'error',
              category: 'html',
              message: 'DOMParser could not construct document body.',
            });
          } else {
            passedChecks++;
          }
        } catch (e) {
          issues.push({
            file: file.path,
            line: 1,
            severity: 'error',
            category: 'html',
            message: `HTML parse failed: ${e instanceof Error ? e.message : String(e)}`,
          });
        }
      }

      // Inline <script> blocks JS parse
      const scriptRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
      let sm: RegExpExecArray | null;
      while ((sm = scriptRegex.exec(file.content)) !== null) {
        const attrs = sm[1] ?? '';
        const body = sm[2] ?? '';
        if (/\bsrc\s*=/i.test(attrs) || !body.trim()) continue;
        totalChecks++;
        const jsCheck = validateJsSyntax(body);
        if (jsCheck.ok) {
          passedChecks++;
        } else {
          const baseLine = findLineNumber(file.content, sm.index);
          issues.push({
            file: file.path,
            line: baseLine + jsCheck.line - 1,
            severity: 'error',
            category: 'syntax',
            message: `Inline script JS error: ${jsCheck.error}`,
          });
        }
      }

      // Inline <style> CSS brace check
      const styleRegex = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
      let stm: RegExpExecArray | null;
      while ((stm = styleRegex.exec(file.content)) !== null) {
        const body = stm[1] ?? '';
        if (!body.trim()) continue;
        totalChecks++;
        const cssCheck = validateCssBraces(body);
        if (cssCheck.ok) passedChecks++;
        else {
          const baseLine = findLineNumber(file.content, stm.index);
          issues.push({
            file: file.path,
            line: baseLine + cssCheck.line - 1,
            severity: 'error',
            category: 'css',
            message: `Inline style error: ${cssCheck.error}`,
          });
        }
      }

      // Duplicate IDs check
      totalChecks++;
      const seenIds = new Map<string, number>();
      let dupFound = false;
      const idRegex = /\bid\s*=\s*(['"])([^'"]+)\1/gi;
      let im: RegExpExecArray | null;
      while ((im = idRegex.exec(file.content)) !== null) {
        const idVal = im[2].trim();
        const ln = findLineNumber(file.content, im.index);
        if (seenIds.has(idVal)) {
          dupFound = true;
          issues.push({
            file: file.path,
            line: ln,
            severity: 'error',
            category: 'html',
            message: `Duplicate DOM id "${idVal}" (first defined on line ${seenIds.get(idVal)}).`,
          });
        } else {
          seenIds.set(idVal, ln);
        }
      }
      if (!dupFound) passedChecks++;

      // Broken relative links / scripts / stylesheets / images
      totalChecks++;
      let brokenLink = false;
      const refRegex = /\b(?:src|href)\s*=\s*(['"])([^'"]+)\1/gi;
      let rm: RegExpExecArray | null;
      while ((rm = refRegex.exec(file.content)) !== null) {
        const ref = rm[2];
        if (isRemoteOrAnchor(ref)) continue;
        const resolved = resolveRelativePath(file.path, ref).toLowerCase();
        const direct = normalizeRepoPath(ref.split('#')[0].split('?')[0]).toLowerCase();
        if (!filePathSet.has(resolved) && !filePathSet.has(direct)) {
          brokenLink = true;
          issues.push({
            file: file.path,
            line: findLineNumber(file.content, rm.index),
            severity: 'error',
            category: 'links',
            message: `Broken local reference "${ref}" — file does not exist in workspace.`,
          });
        }
      }
      if (!brokenLink) passedChecks++;

      // Accessibility: <img> without alt attribute
      const imgRegex = /<img\b([^>]*)>/gi;
      let imgm: RegExpExecArray | null;
      while ((imgm = imgRegex.exec(file.content)) !== null) {
        totalChecks++;
        if (!/\balt\s*=/i.test(imgm[1])) {
          issues.push({
            file: file.path,
            line: findLineNumber(file.content, imgm.index),
            severity: 'warning',
            category: 'a11y',
            message: '<img> element is missing alt attribute.',
          });
        } else {
          passedChecks++;
        }
      }
    }
  }

  // Cross-file JS -> HTML DOM selector check (deduplicating against extraIssues)
  const htmlEntry = files.find((f) => !f.isBinary && normalizeRepoPath(f.path).toLowerCase() === 'index.html');
  if (htmlEntry) {
    for (const f of files) {
      if (f.isBinary || !/\.(js|mjs)$/i.test(f.path)) continue;
      totalChecks++;
      const mismatches = findJsHtmlSelectorMismatches(htmlEntry.content, f.content, f.path);
      const freshMismatches = mismatches.filter(
        (m) => !issues.some((existing) => existing.file === m.file && existing.message === m.message),
      );
      if (freshMismatches.length === 0) {
        passedChecks++;
      } else {
        for (const mm of freshMismatches) {
          issues.push(mm);
        }
      }
    }
  }

  // Evaluate checklist items strictly against real file contents (honest matching — never auto-pass!)
  const combinedLower = files
    .filter((f) => !f.isBinary)
    .map((f) => `${f.path}\n${f.content}`)
    .join('\n')
    .toLowerCase();

  const checklistResults: ChecklistItem[] = checklist.map((item) => {
    totalChecks++;
    const words = item.text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !['with', 'that', 'this', 'from', 'user', 'must', 'have', 'page', 'file'].includes(w));

    if (item.targetFile) {
      const exists = filePathSet.has(normalizeRepoPath(item.targetFile).toLowerCase());
      if (!exists) {
        issues.push({
          file: item.targetFile,
          line: 1,
          severity: 'error',
          category: 'checklist',
          message: `Checklist item missing target file ${item.targetFile}: "${item.text}"`,
        });
        return { ...item, checked: true, passed: false, evidence: `Missing ${item.targetFile}` };
      }
    }

    // Attempt structured DOM / JS identifier check before word-overlap fallback
    const structured = evaluateStructuredChecklistItem(item, files);
    if (structured) {
      if (structured.passed) {
        passedChecks++;
        return {
          ...item,
          checked: true,
          passed: true,
          evidence: structured.evidence,
        };
      }
      issues.push({
        file: item.targetFile || structured.checkedFile || '(workspace)',
        line: 1,
        severity: 'error',
        category: 'checklist',
        message: `${structured.evidence} — "${item.text}"`,
      });
      return {
        ...item,
        checked: true,
        passed: false,
        evidence: structured.evidence,
      };
    }

    if (words.length === 0) {
      return { ...item, checked: false, passed: null, evidence: 'not checked (too generic for static match)' };
    }

    const matchedWords = words.filter((w) => combinedLower.includes(w));
    const ratio = matchedWords.length / words.length;
    if (ratio >= 0.4) {
      passedChecks++;
      return {
        ...item,
        checked: true,
        passed: true,
        evidence: `Matched terms: ${matchedWords.slice(0, 4).join(', ')}`,
      };
    }

    issues.push({
      file: item.targetFile || '(workspace)',
      line: 1,
      severity: 'warning',
      category: 'checklist',
      message: `Checklist requirement may be missing or under-implemented: "${item.text}"`,
    });
    return {
      ...item,
      checked: true,
      passed: false,
      evidence: `Low term match (${matchedWords.length}/${words.length})`,
    };
  });

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const failedChecks = Math.max(0, totalChecks - passedChecks);
  const passed = errorCount === 0 && failedChecks === 0;

  return {
    passed,
    totalChecks,
    passedChecks,
    failedChecks,
    issues,
    checklistResults,
    summary: errorCount === 0
      ? `Verified ${passedChecks}/${totalChecks} checks cleanly.`
      : `${errorCount} blocking issue(s) across ${totalChecks} checks.`,
  };
}

/**
 * Computes honest final project status supporting partial success ('COMPLETED_WITH_WARNINGS')
 * whenever index.html has zero blocking errors and remaining blocking issues are confined
 * solely to non-essential files (not index.html and not any unmet structured checklist target).
 */
export function classifyFinalProjectStatus(opts: {
  report: WorkspaceVerificationReport;
  failedTaskCount: number;
  unrecoveredTaskCount: number;
  totalTaskCount: number;
  ceoVerdict: 'approve' | 'reject';
  hasIndexHtml?: boolean;
}): {
  status: 'COMPLETED_VERIFIED' | 'COMPLETED_WITH_WARNINGS' | 'FAILED' | 'BLOCKED';
  verificationStatus: 'passed' | 'failed';
  remainingWarnings: string[];
} {
  if (opts.totalTaskCount > 0 && opts.unrecoveredTaskCount === opts.totalTaskCount) {
    return {
      status: 'BLOCKED',
      verificationStatus: 'failed',
      remainingWarnings: opts.report.issues.map((i) => `${i.file}:${i.line} — ${i.message}`),
    };
  }

  const isVerified = opts.report.passed && opts.failedTaskCount === 0 && opts.ceoVerdict === 'approve';
  if (isVerified) {
    return {
      status: 'COMPLETED_VERIFIED',
      verificationStatus: 'passed',
      remainingWarnings: [],
    };
  }

  const blockingIssues = opts.report.issues.filter((i) => i.severity === 'error');
  const warningIssues = opts.report.issues.filter((i) => i.severity === 'warning');

  const unmetStructuredFiles = new Set(
    opts.report.checklistResults
      .filter((c) => c.check && c.check.type !== 'none' && c.passed === false)
      .map((c) => (c.targetFile ? normalizeRepoPath(c.targetFile).toLowerCase() : 'index.html')),
  );

  const hasFatalEntryError =
    opts.hasIndexHtml === false ||
    blockingIssues.some((i) => {
      const f = normalizeRepoPath(i.file).toLowerCase();
      return f === 'index.html' || f === '(workspace)' || unmetStructuredFiles.has(f);
    });

  const allRemainingText = opts.report.issues.map((i) => `${i.file}:${i.line} — ${i.message}`);

  if (!hasFatalEntryError && unmetStructuredFiles.size === 0) {
    return {
      status: 'COMPLETED_WITH_WARNINGS',
      verificationStatus: 'passed',
      remainingWarnings:
        allRemainingText.length > 0
          ? allRemainingText
          : warningIssues.map((w) => `${w.file}:${w.line} — ${w.message}`),
    };
  }

  return {
    status: 'FAILED',
    verificationStatus: 'failed',
    remainingWarnings: allRemainingText,
  };
}

export function checkCrossFileConsistency(files: VerifierFileInput[]): VerifierIssue[] {
  const extra: VerifierIssue[] = [];
  const htmlFile =
    files.find((f) => !f.isBinary && normalizeRepoPath(f.path).toLowerCase() === 'index.html') ??
    files.find((f) => !f.isBinary && /\.(html|htm)$/i.test(f.path));
  if (!htmlFile) return extra;

  for (const f of files) {
    if (f.isBinary || !/\.(js|mjs)$/i.test(f.path)) continue;
    extra.push(...findJsHtmlSelectorMismatches(htmlFile.content, f.content, f.path));
  }

  const combinedCss = files
    .filter((f) => !f.isBinary && /\.css$/i.test(f.path))
    .map((f) => f.content)
    .join('\n');
  const utilCheck = detectUnstyledUtilityClasses(htmlFile.content, combinedCss);
  if (!utilCheck.hasTailwindScript && utilCheck.tailwindClassCount >= 4 && !utilCheck.hasUtilityCssRules) {
    extra.push({
      file: htmlFile.path,
      line: 1,
      severity: 'error',
      category: 'css',
      message: `${htmlFile.path} uses unbacked utility CSS classes (${utilCheck.sampleUnstyled.slice(0, 6).join(', ')}) with no matching rules in css/app.css — refactor ${htmlFile.path} to use semantic classes defined in css/app.css.`,
    });
  }

  return extra;
}


