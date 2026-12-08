import { extractHtmlDomSummary } from './projectBundler';

export interface CodeMapFileInput {
  path: string;
  content: string;
  lines?: number;
  isBinary?: boolean;
}

function takeHeadAndTail(content: string, maxSnippetChars: number): string {
  const clean = content.trim();
  if (clean.length <= maxSnippetChars) return clean;
  const half = Math.max(200, Math.floor((maxSnippetChars - 40) / 2));
  const omittedChars = clean.length - half * 2;
  return `${clean.slice(0, half)}\n/* ... (${omittedChars} chars omitted) ... */\n${clean.slice(clean.length - half)}`;
}

function summarizeHtmlSymbols(content: string): string[] {
  const summary = extractHtmlDomSummary(content);
  const parts: string[] = [];

  const titleMatch = content.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch && titleMatch[1].trim()) {
    parts.push(`Title: "${titleMatch[1].trim().slice(0, 80)}"`);
  }

  const controls: string[] = [];
  const ctrlRe = /<(button|form|input|select|textarea|canvas|a)\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = ctrlRe.exec(content)) !== null && controls.length < 30) {
    const tag = m[1].toLowerCase();
    const idM = m[0].match(/\bid\s*=\s*['"]([^'"]+)['"]/i);
    const nameM = m[0].match(/\bname\s*=\s*['"]([^'"]+)['"]/i);
    const typeM = m[0].match(/\btype\s*=\s*['"]([^'"]+)['"]/i);
    if (tag === 'a' && !idM) continue;
    const desc = [tag];
    if (idM) desc.push(`#${idM[1]}`);
    if (nameM) desc.push(`[name=${nameM[1]}]`);
    if (typeM) desc.push(`(${typeM[1]})`);
    controls.push(desc.join(''));
  }

  if (summary.ids.length > 0) parts.push(`DOM IDs (${summary.ids.length}): ${summary.ids.slice(0, 45).join(', ')}`);
  if (controls.length > 0) parts.push(`Controls: ${controls.join(', ')}`);
  if (summary.classes.length > 0) {
    parts.push(`Classes (${summary.classes.length}): ${summary.classes.slice(0, 35).join(', ')}`);
  }

  const links: string[] = [];
  const linkRe = /<(?:link|script)\b[^>]*(?:href|src)\s*=\s*['"]([^'"]+)['"]/gi;
  while ((m = linkRe.exec(content)) !== null && links.length < 15) {
    links.push(m[1]);
  }
  if (links.length > 0) parts.push(`Assets/Links: ${links.join(', ')}`);

  return parts;
}

function summarizeCssSymbols(content: string): string[] {
  const parts: string[] = [];
  const stripped = content.replace(/\/\*[\s\S]*?\*\//g, '');
  const vars = new Set<string>();
  const varRe = /(--[a-z0-9_-]+)\s*:/gi;
  let m: RegExpExecArray | null;
  while ((m = varRe.exec(stripped)) !== null && vars.size < 30) {
    vars.add(m[1]);
  }
  if (vars.size > 0) parts.push(`CSS Vars: ${Array.from(vars).join(', ')}`);

  const selectors = new Set<string>();
  const keyframes = new Set<string>();
  let depth = 0;
  let buf = '';
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '{') {
      const sel = buf.trim().replace(/\s+/g, ' ').slice(0, 70);
      if (sel) {
        const kfM = sel.match(/^@keyframes\s+([A-Za-z0-9_-]+)/i);
        if (kfM) keyframes.add(kfM[1]);
        else if (depth === 0 || !sel.startsWith('@')) {
          if (selectors.size < 45) selectors.add(sel);
        }
      }
      buf = '';
      depth++;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
      buf = '';
    } else if (ch === ';') {
      if (depth > 0) buf = '';
      else buf += ch;
    } else {
      buf += ch;
    }
  }
  if (keyframes.size > 0) parts.push(`Keyframes: ${Array.from(keyframes).join(', ')}`);
  if (selectors.size > 0) parts.push(`Selectors/Rules: ${Array.from(selectors).join(' | ')}`);
  return parts;
}

interface JsToken {
  type: 'ident' | 'str' | 'punct' | 'num';
  value: string;
}

/**
 * Lightweight zero-dependency JS/TS lexer tracking comments, strings, regex/template literals,
 * so multi-line functions, destructuring, class methods, and nested handlers are extracted cleanly.
 */
function tokenizeJsSource(code: string): JsToken[] {
  const tokens: JsToken[] = [];
  const n = code.length;
  let i = 0;

  while (i < n) {
    const ch = code[i];
    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    // Line comment
    if (ch === '/' && code[i + 1] === '/') {
      i += 2;
      while (i < n && code[i] !== '\n') i++;
      continue;
    }
    // Block comment
    if (ch === '/' && code[i + 1] === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    // Quoted strings & template strings
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i++;
      let val = '';
      while (i < n && code[i] !== quote) {
        if (code[i] === '\\' && i + 1 < n) {
          val += code[i + 1];
          i += 2;
          continue;
        }
        val += code[i];
        i++;
      }
      i++;
      tokens.push({ type: 'str', value: val });
      continue;
    }
    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let ident = ch;
      i++;
      while (i < n && /[A-Za-z0-9_$]/.test(code[i])) {
        ident += code[i];
        i++;
      }
      tokens.push({ type: 'ident', value: ident });
      continue;
    }
    // Numbers
    if (/[0-9]/.test(ch)) {
      let num = ch;
      i++;
      while (i < n && /[0-9._]/.test(code[i])) {
        num += code[i];
        i++;
      }
      tokens.push({ type: 'num', value: num });
      continue;
    }
    // Multi-char operators relevant to grammar
    if (ch === '=' && code[i + 1] === '>') {
      tokens.push({ type: 'punct', value: '=>' });
      i += 2;
      continue;
    }
    tokens.push({ type: 'punct', value: ch });
    i++;
  }
  return tokens;
}

function summarizeJsSymbols(content: string): string[] {
  const parts: string[] = [];
  const tokens = tokenizeJsSource(content);
  const symbols = new Set<string>();
  const domRefs = new Set<string>();
  const events = new Set<string>();

  const NON_METHOD_KEYWORDS = new Set([
    'if',
    'for',
    'while',
    'switch',
    'catch',
    'function',
    'return',
    'typeof',
    'await',
    'new',
    'throw',
    'else',
  ]);

  let braceDepth = 0;
  let activeClass: string | null = null;
  let activeClassDepth = -1;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === '{') braceDepth++;
      else if (t.value === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        if (activeClass && braceDepth < activeClassDepth) {
          activeClass = null;
          activeClassDepth = -1;
        }
      }
      continue;
    }

    if (t.type !== 'ident') continue;

    // 1. class Name
    if (t.value === 'class' && tokens[i + 1]?.type === 'ident') {
      const cls = tokens[i + 1].value;
      if (symbols.size < 50) symbols.add(`class ${cls}`);
      activeClass = cls;
      activeClassDepth = braceDepth + 1;
      continue;
    }

    // 2. function name(...) (both top-level & nested!)
    if (t.value === 'function') {
      const next = tokens[i + 1];
      const nameTok = next?.type === 'punct' && next.value === '*' ? tokens[i + 2] : next;
      if (nameTok?.type === 'ident' && symbols.size < 50) {
        symbols.add(`fn ${nameTok.value}()`);
      }
      continue;
    }

    // 3. const/let/var name = (async)? (...) => or function(...)
    if (t.value === 'const' || t.value === 'let' || t.value === 'var') {
      const nameTok = tokens[i + 1];
      const eqTok = tokens[i + 2];
      if (nameTok?.type === 'ident' && eqTok?.type === 'punct' && eqTok.value === '=') {
        // Scan ahead bounded up to next ';' or '{' or 24 tokens to see '=>' or 'function'
        for (let k = i + 3; k < Math.min(tokens.length, i + 28); k++) {
          const kt = tokens[k];
          if (kt.type === 'punct' && (kt.value === ';' || kt.value === '=>')) {
            if (kt.value === '=>' && symbols.size < 50) {
              symbols.add(`fn ${nameTok.value}()`);
            }
            break;
          }
          if (kt.type === 'ident' && kt.value === 'function' && symbols.size < 50) {
            symbols.add(`fn ${nameTok.value}()`);
            break;
          }
        }
      } else if (nameTok?.type === 'punct' && (nameTok.value === '{' || nameTok.value === '[')) {
        // Destructured declaration: collect top identifiers cleanly
        const closeCh = nameTok.value === '{' ? '}' : ']';
        const dNames: string[] = [];
        for (let k = i + 2; k < Math.min(tokens.length, i + 20); k++) {
          const kt = tokens[k];
          if (kt.type === 'punct' && kt.value === closeCh) break;
          if (kt.type === 'ident' && tokens[k + 1]?.value !== ':' && dNames.length < 4) {
            dNames.push(kt.value);
          }
        }
        if (dNames.length > 0 && symbols.size < 50) {
          symbols.add(`destruct {${dNames.join(',')}}`);
        }
      }
      continue;
    }

    // 4. Class / object method: ident(...) { ... }
    if (
      activeClass &&
      braceDepth === activeClassDepth &&
      !NON_METHOD_KEYWORDS.has(t.value) &&
      tokens[i + 1]?.type === 'punct' &&
      tokens[i + 1].value === '('
    ) {
      if (symbols.size < 50) symbols.add(`${activeClass}.${t.value}()`);
    }

    // 5. DOM queries: getElementById / querySelector / querySelectorAll
    if (
      (t.value === 'getElementById' || t.value === 'querySelector' || t.value === 'querySelectorAll') &&
      tokens[i + 1]?.value === '('
    ) {
      const arg = tokens[i + 2];
      if (arg?.type === 'str' && arg.value && domRefs.size < 35) {
        domRefs.add(arg.value);
      }
    }

    // 6. addEventListener('type', ...)
    if (t.value === 'addEventListener' && tokens[i + 1]?.value === '(') {
      const arg = tokens[i + 2];
      if (arg?.type === 'str' && arg.value && events.size < 20) {
        events.add(arg.value);
      }
    }
  }

  if (symbols.size > 0) parts.push(`Symbols: ${Array.from(symbols).join(', ')}`);
  if (domRefs.size > 0) parts.push(`DOM Queries: ${Array.from(domRefs).join(', ')}`);
  if (events.size > 0) parts.push(`Event Listeners: ${Array.from(events).join(', ')}`);

  return parts;
}

/**
 * Builds a structured symbol map + smart head/tail excerpt across every text file in the
 * workspace, preventing CEO Gate & Manager QA from going blind past character 2200.
 */
export function buildWorkspaceSymbolMap(
  files: CodeMapFileInput[],
  maxTotalChars = 14000,
): string {
  const textFiles = files.filter((f) => !f.isBinary && f.path !== 'manifest.json');
  if (textFiles.length === 0) return '(no workspace source files)';

  const perFileBudget = Math.max(900, Math.floor(maxTotalChars / Math.max(1, textFiles.length)));
  const sections: string[] = [];
  let usedChars = 0;

  for (const f of textFiles) {
    const linesCount = f.lines ?? f.content.split('\n').length;
    const lower = f.path.toLowerCase();
    let metaLines: string[] = [];
    if (lower.endsWith('.html') || lower.endsWith('.htm')) {
      metaLines = summarizeHtmlSymbols(f.content);
    } else if (lower.endsWith('.css')) {
      metaLines = summarizeCssSymbols(f.content);
    } else if (lower.endsWith('.js') || lower.endsWith('.ts') || lower.endsWith('.jsx') || lower.endsWith('.tsx')) {
      metaLines = summarizeJsSymbols(f.content);
    }

    const header = `=== ${f.path} (${linesCount} lines, ${f.content.length} chars) ===`;
    const symbolBlock = metaLines.length > 0 ? `[SYMBOL MAP]\n${metaLines.join('\n')}` : '';
    const remainingBudget = Math.max(400, perFileBudget - header.length - symbolBlock.length - 20);
    const codeExcerpt = takeHeadAndTail(f.content, remainingBudget);

    const block = [header, symbolBlock, codeExcerpt].filter(Boolean).join('\n');
    if (usedChars + block.length > maxTotalChars && sections.length > 0) {
      const compactOnly = [header, symbolBlock || f.content.slice(0, 300)].filter(Boolean).join('\n');
      sections.push(compactOnly);
      usedChars += compactOnly.length;
    } else {
      sections.push(block);
      usedChars += block.length;
    }
  }

  return sections.join('\n\n');
}
