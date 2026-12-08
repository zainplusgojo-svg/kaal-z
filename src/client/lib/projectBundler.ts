export interface BundleableFile {
  path: string;
  content: string;
  isBinary?: boolean;
  mimeType?: string;
}

export interface FolderTreeNode {
  name: string;
  path: string;
  type: 'folder' | 'file';
  children: FolderTreeNode[];
  file?: BundleableFile;
}

export interface DiffLine {
  type: 'same' | 'add' | 'del';
  lineOld: number | null;
  lineNew: number | null;
  text: string;
}

export function sanitizeProjectSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'kaal-z-project'
  );
}

export function normalizeRepoPath(rawPath: string): string {
  const segs = rawPath.replace(/\\/g, '/').split('/').filter((s) => s && s !== '.');
  const stack: string[] = [];
  for (const s of segs) {
    if (s === '..') stack.pop();
    else stack.push(s);
  }
  return stack.join('/');
}

export function resolveRelativePath(baseFilePath: string, refPath: string): string {
  const cleanRef = refPath.split('#')[0].split('?')[0].trim();
  if (!cleanRef) return '';
  if (cleanRef.startsWith('/')) {
    return normalizeRepoPath(cleanRef.slice(1));
  }
  const baseParts = normalizeRepoPath(baseFilePath).split('/');
  baseParts.pop(); // remove filename
  return normalizeRepoPath([...baseParts, cleanRef].join('/'));
}

export function guessMimeType(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'html':
    case 'htm':
      return 'text/html';
    case 'css':
      return 'text/css';
    case 'js':
    case 'mjs':
      return 'application/javascript';
    case 'json':
      return 'application/json';
    case 'md':
      return 'text/markdown';
    case 'svg':
      return 'image/svg+xml';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'ico':
      return 'image/x-icon';
    default:
      return 'text/plain';
  }
}

export function fileToDataUrl(file: BundleableFile): string {
  if (file.content.startsWith('data:')) return file.content;
  const mime = file.mimeType || guessMimeType(file.path);
  return `data:${mime};charset=utf-8,${encodeURIComponent(file.content)}`;
}

function isExternalOrSpecialUrl(url: string): boolean {
  const u = url.trim().toLowerCase();
  return (
    !u ||
    u.startsWith('http://') ||
    u.startsWith('https://') ||
    u.startsWith('data:') ||
    u.startsWith('blob:') ||
    u.startsWith('#') ||
    u.startsWith('mailto:') ||
    u.startsWith('tel:') ||
    u.startsWith('javascript:')
  );
}

function findWorkspaceFile(
  fileMap: Map<string, BundleableFile>,
  basePath: string,
  rawRef: string,
): BundleableFile | undefined {
  const resolved = resolveRelativePath(basePath, rawRef);
  if (fileMap.has(resolved)) return fileMap.get(resolved);
  const cleaned = normalizeRepoPath(rawRef.split('#')[0].split('?')[0]);
  if (fileMap.has(cleaned)) return fileMap.get(cleaned);
  for (const [k, v] of fileMap.entries()) {
    if (k.toLowerCase() === resolved.toLowerCase() || k.toLowerCase() === cleaned.toLowerCase()) {
      return v;
    }
  }
  return undefined;
}

export interface InlinedScriptRange {
  file: string;
  startLine: number;
  endLine: number;
}

export function extractInlinedScriptRanges(html: string): InlinedScriptRange[] {
  const ranges: InlinedScriptRange[] = [];
  const re = /<script\b[^>]*\bdata-source\s*=\s*(['"])([^'"]+)\1[^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const file = m[2];
    if (!file || file.startsWith('kaalz-')) continue;
    const openTagEnd = m.index + m[0].indexOf('>') + 1;
    const rawBody = m[3];
    // +1 if tag inserted leading newline before script line 1
    const bodyOffset = rawBody.startsWith('\n') ? 1 : 0;
    const startLine = html.slice(0, openTagEnd + bodyOffset).split('\n').length;
    const cleanBody = rawBody.replace(/\n\/\/# sourceURL=[^\n]*\n?$/, '');
    const lineCount = Math.max(1, cleanBody.split('\n').length);
    ranges.push({
      file,
      startLine,
      endLine: startLine + lineCount - 1,
    });
  }
  return ranges;
}

const PREVIEW_ERROR_BRIDGE_SCRIPT = `<script data-source="kaalz-error-bridge">(function(){
  if (window.__kaalzErrorBridgeInstalled) return;
  window.__kaalzErrorBridgeInstalled = true;
  var SCRIPT_RANGES = __KAALZ_SCRIPT_RANGES__;
  try {
    var _ls = window.localStorage;
    _ls.getItem('__kz_probe__');
  } catch (e) {
    try {
      var makeMemStore = function() {
        var data = {};
        return {
          getItem: function(k) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
          setItem: function(k, v) { data[k] = String(v); },
          removeItem: function(k) { delete data[k]; },
          clear: function() { data = {}; },
          key: function(i) { return Object.keys(data)[i] || null; },
          get length() { return Object.keys(data).length; }
        };
      };
      var memLs = makeMemStore();
      var memSs = makeMemStore();
      Object.defineProperty(window, 'localStorage', { configurable: true, get: function() { return memLs; } });
      Object.defineProperty(window, 'sessionStorage', { configurable: true, get: function() { return memSs; } });
    } catch (err) {}
  }
  function resolveLocation(src, line, stack) {
    var s = String(src || '');
    var ln = typeof line === 'number' ? line : null;
    var st = String(stack || '');
    var stMatch = st.match(/kaalz-file:\\/\\/([^:\\s)]+):(\\d+)/);
    if (stMatch) {
      try {
        return { source: decodeURIComponent(stMatch[1]), line: parseInt(stMatch[2], 10) || ln };
      } catch (e) {}
    }
    var srcMatch = s.match(/kaalz-file:\\/\\/([^\\s:)]+)/);
    if (srcMatch) {
      try {
        return { source: decodeURIComponent(srcMatch[1]), line: ln };
      } catch (e) {}
    }
    if (ln !== null && Array.isArray(SCRIPT_RANGES)) {
      for (var i = 0; i < SCRIPT_RANGES.length; i++) {
        var r = SCRIPT_RANGES[i];
        if (ln >= r.startLine && ln <= r.endLine) {
          return { source: r.file, line: Math.max(1, ln - r.startLine + 1) };
        }
      }
    }
    if (!s || s === 'about:srcdoc' || s.indexOf('blob:') === 0) {
      return { source: 'index.html', line: ln };
    }
    return { source: s, line: ln };
  }
  function send(msg, src, line, stack) {
    try {
      var loc = resolveLocation(src, line, stack);
      window.parent && window.parent.postMessage({
        type: 'kaalz:preview-error',
        message: String(msg || 'Runtime error'),
        source: loc.source,
        line: loc.line
      }, '*');
    } catch (e) {}
  }
  window.addEventListener('error', function(ev) {
    if (ev && ev.message) send(ev.message, ev.filename, ev.lineno, ev.error && ev.error.stack);
  });
  window.addEventListener('unhandledrejection', function(ev) {
    var reason = ev && ev.reason;
    send(reason && reason.message ? reason.message : String(reason || 'Unhandled promise rejection'), 'promise', null, reason && reason.stack);
  });
  var origError = console.error;
  console.error = function() {
    try {
      var parts = [];
      for (var i = 0; i < arguments.length; i++) {
        parts.push(typeof arguments[i] === 'string' ? arguments[i] : JSON.stringify(arguments[i]));
      }
      send(parts.join(' '), 'console.error', null, '');
    } catch (e) {}
    return origError.apply(console, arguments);
  };
  window.addEventListener('keydown', function(ev) {
    if (ev && ev.key === 'Escape') {
      try {
        window.parent && window.parent.postMessage({ type: 'kaalz:preview-escape' }, '*');
      } catch (e) {}
    }
  });
})();</script>`;

function rewriteCssAssets(
  cssText: string,
  cssPath: string,
  fileMap: Map<string, BundleableFile>,
): string {
  return cssText.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (full, _q, ref) => {
    if (isExternalOrSpecialUrl(ref)) return full;
    const match = findWorkspaceFile(fileMap, cssPath, ref);
    if (!match) return full;
    return `url("${fileToDataUrl(match)}")`;
  });
}

function escapeScriptClose(jsText: string): string {
  return jsText.replace(/<\/script/gi, '<\\/script');
}

const TAILWIND_PALETTE: Record<string, Record<string, string>> = {
  slate: {
    '50': '248 250 252',
    '100': '241 245 249',
    '200': '226 232 240',
    '300': '203 213 225',
    '400': '148 163 184',
    '500': '100 116 139',
    '600': '71 85 105',
    '700': '51 65 85',
    '800': '30 41 59',
    '900': '15 23 42',
    '950': '2 6 23',
  },
  zinc: {
    '50': '250 250 250',
    '100': '244 244 245',
    '200': '228 228 231',
    '300': '212 212 216',
    '400': '161 161 170',
    '500': '113 113 122',
    '600': '82 82 91',
    '700': '63 63 70',
    '800': '39 39 42',
    '900': '24 24 27',
    '950': '9 9 11',
  },
  gray: {
    '50': '249 250 251',
    '100': '243 244 246',
    '200': '229 231 235',
    '300': '209 213 219',
    '400': '156 163 175',
    '500': '107 114 128',
    '600': '75 85 99',
    '700': '55 65 81',
    '800': '31 41 55',
    '900': '17 24 39',
    '950': '3 7 18',
  },
  indigo: {
    '50': '238 242 255',
    '100': '224 231 255',
    '200': '199 210 254',
    '400': '129 140 248',
    '500': '99 102 241',
    '600': '79 70 229',
    '700': '67 56 202',
    '800': '55 48 163',
    '900': '49 46 129',
    '950': '30 27 75',
  },
  violet: {
    '50': '245 243 255',
    '100': '237 233 254',
    '400': '167 139 250',
    '500': '139 92 246',
    '600': '124 58 237',
    '700': '109 40 217',
    '900': '76 29 149',
  },
  blue: {
    '50': '239 246 255',
    '100': '219 234 254',
    '400': '96 165 250',
    '500': '59 130 246',
    '600': '37 99 235',
    '700': '29 78 216',
    '900': '30 58 138',
  },
  emerald: {
    '50': '236 253 245',
    '100': '209 250 229',
    '200': '167 243 208',
    '400': '52 211 153',
    '500': '16 185 129',
    '600': '5 150 105',
    '700': '4 120 87',
    '800': '6 95 70',
    '900': '6 78 59',
  },
  amber: {
    '50': '255 251 235',
    '400': '251 191 36',
    '500': '245 158 11',
    '600': '217 119 6',
  },
  rose: {
    '50': '255 241 242',
    '400': '251 113 133',
    '500': '244 63 94',
    '600': '225 29 72',
  },
  red: {
    '50': '254 242 242',
    '400': '248 113 113',
    '500': '239 68 68',
    '600': '220 38 38',
    '700': '185 28 28',
  },
  purple: {
    '50': '250 245 255',
    '100': '243 232 255',
    '400': '192 132 252',
    '500': '168 85 247',
    '600': '147 51 234',
    '700': '126 34 206',
    '900': '88 28 135',
  },
  pink: {
    '50': '253 242 248',
    '400': '244 114 182',
    '500': '236 72 153',
    '600': '219 39 119',
  },
  green: {
    '50': '240 253 244',
    '100': '220 252 231',
    '400': '74 222 128',
    '500': '34 197 94',
    '600': '22 163 74',
    '700': '21 128 61',
  },
  teal: {
    '50': '240 253 250',
    '400': '45 212 191',
    '500': '20 184 166',
    '600': '13 148 136',
  },
  cyan: {
    '50': '236 254 255',
    '400': '34 211 238',
    '500': '6 182 212',
    '600': '8 145 178',
  },
  sky: {
    '50': '240 249 255',
    '400': '56 189 248',
    '500': '14 165 233',
    '600': '2 132 199',
  },
  orange: {
    '50': '255 247 237',
    '400': '251 146 60',
    '500': '249 115 22',
    '600': '234 88 12',
  },
  yellow: {
    '50': '254 252 232',
    '400': '250 204 21',
    '500': '234 179 8',
    '600': '202 138 4',
  },
};

function resolveTwColor(token: string): string | null {
  const [namePart, alphaPart] = token.split('/');
  const alpha = alphaPart && /^\d+$/.test(alphaPart) ? String(Number(alphaPart) / 100) : null;
  if (namePart === 'white') return alpha ? `rgb(255 255 255 / ${alpha})` : '#ffffff';
  if (namePart === 'black') return alpha ? `rgb(0 0 0 / ${alpha})` : '#000000';
  if (namePart === 'transparent') return 'transparent';
  if (namePart === 'current') return 'currentColor';
  const hexArb = namePart.match(/^\[(#[0-9a-fA-F]{3,8})\]$/);
  if (hexArb) return hexArb[1];
  const m = namePart.match(/^([a-z]+)-(\d{2,3})$/);
  if (!m) return null;
  const rgb = TAILWIND_PALETTE[m[1]]?.[m[2]];
  if (!rgb) return null;
  return alpha ? `rgb(${rgb} / ${alpha})` : `rgb(${rgb})`;
}

function resolveTwScale(val: string): string | null {
  if (val === 'px') return '1px';
  if (val === 'full') return '100%';
  if (val === 'screen') return '100vh';
  if (val === 'auto') return 'auto';
  if (val === '1/2') return '50%';
  if (val === '1/3') return '33.333333%';
  if (val === '2/3') return '66.666667%';
  if (val === '1/4') return '25%';
  if (val === '3/4') return '75%';
  const arb = val.match(/^\[(.+)\]$/);
  if (arb) return arb[1];
  const n = Number(val);
  if (!Number.isNaN(n) && Number.isFinite(n)) {
    return `${n * 0.25}rem`;
  }
  return null;
}

function escapeCssClassName(cls: string): string {
  return cls.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}

function compileUtilityRule(baseCls: string): string | null {
  let neg = false;
  let u = baseCls;
  if (u.startsWith('-') && u.length > 1) {
    neg = true;
    u = u.slice(1);
  }
  const signed = (v: string) => (neg ? `-${v}` : v);

  // Display & positioning
  const simpleMap: Record<string, string> = {
    block: 'display: block;',
    'inline-block': 'display: inline-block;',
    inline: 'display: inline;',
    flex: 'display: flex;',
    'inline-flex': 'display: inline-flex;',
    grid: 'display: grid;',
    'inline-grid': 'display: inline-grid;',
    hidden: 'display: none;',
    fixed: 'position: fixed;',
    absolute: 'position: absolute;',
    relative: 'position: relative;',
    sticky: 'position: sticky;',
    static: 'position: static;',
    'inset-0': 'inset: 0px;',
    'inset-y-0': 'top: 0px; bottom: 0px;',
    'inset-x-0': 'left: 0px; right: 0px;',
    'w-screen': 'width: 100vw;',
    'min-h-screen': 'min-height: 100vh;',
    'h-screen': 'height: 100vh;',
    'flex-row': 'flex-direction: row;',
    'flex-col': 'flex-direction: column;',
    'flex-wrap': 'flex-wrap: wrap;',
    'flex-1': 'flex: 1 1 0%;',
    'flex-shrink-0': 'flex-shrink: 0;',
    'shrink-0': 'flex-shrink: 0;',
    'items-start': 'align-items: flex-start;',
    'items-center': 'align-items: center;',
    'items-end': 'align-items: flex-end;',
    'items-stretch': 'align-items: stretch;',
    'justify-start': 'justify-content: flex-start;',
    'justify-center': 'justify-content: center;',
    'justify-end': 'justify-content: flex-end;',
    'justify-between': 'justify-content: space-between;',
    'mx-auto': 'margin-left: auto; margin-right: auto;',
    'overflow-hidden': 'overflow: hidden;',
    'overflow-x-auto': 'overflow-x: auto;',
    'overflow-y-auto': 'overflow-y: auto;',
    'whitespace-nowrap': 'white-space: nowrap;',
    truncate: 'overflow: hidden; text-overflow: ellipsis; white-space: nowrap;',
    'sr-only': 'position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); border-width: 0;',
    'object-cover': 'object-fit: cover;',
    'object-contain': 'object-fit: contain;',
    'pointer-events-none': 'pointer-events: none;',
    'cursor-pointer': 'cursor: pointer;',
    'scroll-smooth': 'scroll-behavior: smooth;',
    antialiased: '-webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale;',
    'font-sans': 'font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;',
    'font-mono': 'font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;',
    'font-normal': 'font-weight: 400;',
    'font-medium': 'font-weight: 500;',
    'font-semibold': 'font-weight: 600;',
    'font-bold': 'font-weight: 700;',
    'font-extrabold': 'font-weight: 800;',
    'font-black': 'font-weight: 900;',
    uppercase: 'text-transform: uppercase;',
    lowercase: 'text-transform: lowercase;',
    capitalize: 'text-transform: capitalize;',
    'text-left': 'text-align: left;',
    'text-center': 'text-align: center;',
    'text-right': 'text-align: right;',
    'text-xs': 'font-size: 0.75rem; line-height: 1rem;',
    'text-sm': 'font-size: 0.875rem; line-height: 1.25rem;',
    'text-base': 'font-size: 1rem; line-height: 1.5rem;',
    'text-lg': 'font-size: 1.125rem; line-height: 1.75rem;',
    'text-xl': 'font-size: 1.25rem; line-height: 1.75rem;',
    'text-2xl': 'font-size: 1.5rem; line-height: 2rem;',
    'text-3xl': 'font-size: 1.875rem; line-height: 2.25rem;',
    'text-4xl': 'font-size: 2.25rem; line-height: 2.5rem;',
    'text-5xl': 'font-size: 3rem; line-height: 1.08;',
    'text-6xl': 'font-size: 3.75rem; line-height: 1.05;',
    'leading-none': 'line-height: 1;',
    'leading-tight': 'line-height: 1.25;',
    'leading-snug': 'line-height: 1.375;',
    'leading-normal': 'line-height: 1.5;',
    'leading-relaxed': 'line-height: 1.625;',
    'tracking-tight': 'letter-spacing: -0.025em;',
    'tracking-wide': 'letter-spacing: 0.025em;',
    'tracking-wider': 'letter-spacing: 0.05em;',
    'tracking-widest': 'letter-spacing: 0.1em;',
    'bg-clip-text': '-webkit-background-clip: text; background-clip: text;',
    'fill-current': 'fill: currentColor;',
    border: 'border-width: 1px; border-style: solid;',
    'border-0': 'border-width: 0px;',
    'border-t': 'border-top-width: 1px; border-top-style: solid;',
    'border-b': 'border-bottom-width: 1px; border-bottom-style: solid;',
    'border-l': 'border-left-width: 1px; border-left-style: solid;',
    'border-r': 'border-right-width: 1px; border-right-style: solid;',
    rounded: 'border-radius: 0.25rem;',
    'rounded-md': 'border-radius: 0.375rem;',
    'rounded-lg': 'border-radius: 0.5rem;',
    'rounded-xl': 'border-radius: 0.75rem;',
    'rounded-2xl': 'border-radius: 1rem;',
    'rounded-3xl': 'border-radius: 1.5rem;',
    'rounded-full': 'border-radius: 9999px;',
    'shadow-sm': 'box-shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05);',
    shadow: 'box-shadow: 0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1);',
    'shadow-md': 'box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1);',
    'shadow-lg': 'box-shadow: 0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1);',
    'shadow-xl': 'box-shadow: 0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1);',
    'shadow-2xl': 'box-shadow: 0 25px 50px -12px rgb(0 0 0 / 0.25);',
    'focus:outline-none': 'outline: 2px solid transparent; outline-offset: 2px;',
    'outline-none': 'outline: 2px solid transparent; outline-offset: 2px;',
    'backdrop-blur-xs': 'backdrop-filter: blur(4px);',
    'backdrop-blur-sm': 'backdrop-filter: blur(4px);',
    'backdrop-blur-md': 'backdrop-filter: blur(12px);',
    'blur-2xl': 'filter: blur(40px);',
    'blur-3xl': 'filter: blur(64px);',
    'transition-all': 'transition-property: all; transition-duration: 150ms;',
    'transition-colors': 'transition-property: color, background-color, border-color; transition-duration: 150ms;',
    'transition-transform': 'transition-property: transform; transition-duration: 150ms;',
    'duration-300': 'transition-duration: 300ms;',
    'animate-pulse': 'animation: kzPulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite;',
    'animate-ping': 'animation: kzPing 1.5s cubic-bezier(0, 0, 0.2, 1) infinite;',
    'bg-gradient-to-r': '--tw-gradient-from: initial; --tw-gradient-via: initial; --tw-gradient-to: initial; background-image: linear-gradient(to right, var(--tw-gradient-from, transparent), var(--tw-gradient-via, var(--tw-gradient-to, transparent)), var(--tw-gradient-to, transparent));',
    'bg-gradient-to-l': '--tw-gradient-from: initial; --tw-gradient-via: initial; --tw-gradient-to: initial; background-image: linear-gradient(to left, var(--tw-gradient-from, transparent), var(--tw-gradient-via, var(--tw-gradient-to, transparent)), var(--tw-gradient-to, transparent));',
    'bg-gradient-to-b': '--tw-gradient-from: initial; --tw-gradient-via: initial; --tw-gradient-to: initial; background-image: linear-gradient(to bottom, var(--tw-gradient-from, transparent), var(--tw-gradient-via, var(--tw-gradient-to, transparent)), var(--tw-gradient-to, transparent));',
    'bg-gradient-to-t': '--tw-gradient-from: initial; --tw-gradient-via: initial; --tw-gradient-to: initial; background-image: linear-gradient(to top, var(--tw-gradient-from, transparent), var(--tw-gradient-via, var(--tw-gradient-to, transparent)), var(--tw-gradient-to, transparent));',
    'bg-gradient-to-tr': '--tw-gradient-from: initial; --tw-gradient-via: initial; --tw-gradient-to: initial; background-image: linear-gradient(to top right, var(--tw-gradient-from, transparent), var(--tw-gradient-via, var(--tw-gradient-to, transparent)), var(--tw-gradient-to, transparent));',
    'bg-gradient-to-br': '--tw-gradient-from: initial; --tw-gradient-via: initial; --tw-gradient-to: initial; background-image: linear-gradient(to bottom right, var(--tw-gradient-from, transparent), var(--tw-gradient-via, var(--tw-gradient-to, transparent)), var(--tw-gradient-to, transparent));',
    'bg-gradient-to-tl': '--tw-gradient-from: initial; --tw-gradient-via: initial; --tw-gradient-to: initial; background-image: linear-gradient(to top left, var(--tw-gradient-from, transparent), var(--tw-gradient-via, var(--tw-gradient-to, transparent)), var(--tw-gradient-to, transparent));',
    'bg-gradient-to-bl': '--tw-gradient-from: initial; --tw-gradient-via: initial; --tw-gradient-to: initial; background-image: linear-gradient(to bottom left, var(--tw-gradient-from, transparent), var(--tw-gradient-via, var(--tw-gradient-to, transparent)), var(--tw-gradient-to, transparent));',
    'max-w-none': 'max-width: none;',
    'max-w-xs': 'max-width: 20rem;',
    'max-w-sm': 'max-width: 24rem;',
    'max-w-md': 'max-width: 28rem;',
    'max-w-lg': 'max-width: 32rem;',
    'max-w-xl': 'max-width: 36rem;',
    'max-w-2xl': 'max-width: 42rem;',
    'max-w-3xl': 'max-width: 48rem;',
    'max-w-4xl': 'max-width: 56rem;',
    'max-w-5xl': 'max-width: 64rem;',
    'max-w-6xl': 'max-width: 72rem;',
    'max-w-7xl': 'max-width: 80rem;',
  };
  if (simpleMap[u]) return simpleMap[u];

  let m: RegExpMatchArray | null;
  if ((m = u.match(/^z-(\d+)$/))) return `z-index: ${m[1]};`;
  if ((m = u.match(/^grid-cols-(\d+)$/))) return `grid-template-columns: repeat(${m[1]}, minmax(0, 1fr));`;
  if ((m = u.match(/^col-span-(\d+)$/))) return `grid-column: span ${m[1]} / span ${m[1]};`;
  if ((m = u.match(/^leading-\[(.+)\]$/))) return `line-height: ${m[1]};`;
  if ((m = u.match(/^aspect-video$/))) return 'aspect-ratio: 16 / 9;';
  if ((m = u.match(/^aspect-square$/))) return 'aspect-ratio: 1 / 1;';
  if ((m = u.match(/^opacity-(\d+)$/))) return `opacity: ${Number(m[1]) / 100};`;

  if ((m = u.match(/^(w|h)-(.+)$/))) {
    const dim = resolveTwScale(m[2]);
    if (dim) return `${m[1] === 'w' ? 'width' : 'height'}: ${dim};`;
  }
  if ((m = u.match(/^min-h-(.+)$/))) {
    const dim = resolveTwScale(m[1]);
    if (dim) return `min-height: ${dim};`;
  }
  if ((m = u.match(/^max-w-\[(.+)\]$/))) {
    return `max-width: ${m[1]};`;
  }
  if ((m = u.match(/^gap-(.+)$/))) {
    const dim = resolveTwScale(m[1]);
    if (dim) return `gap: ${dim};`;
  }
  if ((m = u.match(/^gap-x-(.+)$/))) {
    const dim = resolveTwScale(m[1]);
    if (dim) return `column-gap: ${dim};`;
  }
  if ((m = u.match(/^gap-y-(.+)$/))) {
    const dim = resolveTwScale(m[1]);
    if (dim) return `row-gap: ${dim};`;
  }
  if ((m = u.match(/^(top|right|bottom|left)-(.+)$/))) {
    const dim = resolveTwScale(m[2]);
    if (dim) return `${m[1]}: ${signed(dim)};`;
  }
  if ((m = u.match(/^translate-(x|y)-(.+)$/))) {
    const dim = resolveTwScale(m[2]);
    if (dim) return `transform: translate${m[1].toUpperCase()}(${signed(dim)});`;
  }
  if ((m = u.match(/^scale-(\d+)$/))) {
    return `transform: scale(${Number(m[1]) / 100});`;
  }
  if ((m = u.match(/^p-(.+)$/))) {
    const dim = resolveTwScale(m[1]);
    if (dim) return `padding: ${dim};`;
  }
  if ((m = u.match(/^px-(.+)$/))) {
    const dim = resolveTwScale(m[1]);
    if (dim) return `padding-left: ${dim}; padding-right: ${dim};`;
  }
  if ((m = u.match(/^py-(.+)$/))) {
    const dim = resolveTwScale(m[1]);
    if (dim) return `padding-top: ${dim}; padding-bottom: ${dim};`;
  }
  if ((m = u.match(/^p([trbl])-(.+)$/))) {
    const dirMap: Record<string, string> = { t: 'top', r: 'right', b: 'bottom', l: 'left' };
    const dim = resolveTwScale(m[2]);
    if (dim) return `padding-${dirMap[m[1]]}: ${dim};`;
  }
  if ((m = u.match(/^m-(.+)$/))) {
    const dim = resolveTwScale(m[1]);
    if (dim) return `margin: ${signed(dim)};`;
  }
  if ((m = u.match(/^mx-(.+)$/))) {
    const dim = resolveTwScale(m[1]);
    if (dim) return `margin-left: ${signed(dim)}; margin-right: ${signed(dim)};`;
  }
  if ((m = u.match(/^my-(.+)$/))) {
    const dim = resolveTwScale(m[1]);
    if (dim) return `margin-top: ${signed(dim)}; margin-bottom: ${signed(dim)};`;
  }
  if ((m = u.match(/^m([trbl])-(.+)$/))) {
    const dirMap: Record<string, string> = { t: 'top', r: 'right', b: 'bottom', l: 'left' };
    const dim = resolveTwScale(m[2]);
    if (dim) return `margin-${dirMap[m[1]]}: ${signed(dim)};`;
  }
  if ((m = u.match(/^from-(.+)$/))) {
    const col = resolveTwColor(m[1]);
    if (col) return `--tw-gradient-from: ${col};`;
  }
  if ((m = u.match(/^via-(.+)$/))) {
    const col = resolveTwColor(m[1]);
    if (col) return `--tw-gradient-via: ${col};`;
  }
  if ((m = u.match(/^to-(.+)$/))) {
    const col = resolveTwColor(m[1]);
    if (col) return `--tw-gradient-to: ${col};`;
  }
  if ((m = u.match(/^bg-(.+)$/))) {
    const col = resolveTwColor(m[1]);
    if (col) return `background-color: ${col};`;
  }
  if ((m = u.match(/^text-(.+)$/))) {
    const col = resolveTwColor(m[1]);
    if (col) return `color: ${col};`;
  }
  if ((m = u.match(/^border-(.+)$/))) {
    const col = resolveTwColor(m[1]);
    if (col) return `border-color: ${col};`;
  }
  if ((m = u.match(/^ring-(\d+)$/))) {
    return `box-shadow: 0 0 0 ${m[1]}px rgb(79 70 229 / 0.35);`;
  }
  return null;
}

export function extractHtmlDomSummary(
  html: string,
  maxIds = 80,
  maxClasses = 120,
): {
  ids: string[];
  classes: string[];
} {
  const idSet = new Set<string>();
  const classSet = new Set<string>();
  const idRe = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m: RegExpExecArray | null;
  while ((m = idRe.exec(html)) !== null) {
    const val = (m[1] ?? m[2] ?? '').trim();
    if (val) idSet.add(val);
  }
  const classRe = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  while ((m = classRe.exec(html)) !== null) {
    const raw = m[1] ?? m[2] ?? '';
    for (const token of raw.split(/\s+/)) {
      if (token.trim()) classSet.add(token.trim());
    }
  }
  return {
    ids: Array.from(idSet).slice(0, maxIds),
    classes: Array.from(classSet).slice(0, maxClasses),
  };
}

export function detectUnstyledUtilityClasses(
  html: string,
  extraCss = '',
): {
  tailwindClassCount: number;
  hasTailwindScript: boolean;
  hasUtilityCssRules: boolean;
  usedClasses: string[];
  sampleUnstyled: string[];
} {
  const hasTailwindScript = /cdn\.tailwindcss\.com|tailwindcss/i.test(html);
  const { classes: usedClasses } = extractHtmlDomSummary(html, 500, 5000);
  const twIndicatorRe =
    /^(?:sm:|md:|lg:|xl:|hover:|focus:)?-?(?:flex|inline-flex|grid|hidden|w-\d+|h-\d+|px-\d+|py-\d+|p-\d+|mx-auto|bg-[a-z]+-\d+|text-[a-z]+-\d+|rounded-(?:lg|xl|2xl|full)|max-w-[a-z0-9]+|grid-cols-\d+)$/;
  const tailwindClasses = usedClasses.filter((c) => twIndicatorRe.test(c));
  const styleContent = [
    extraCss,
    ...Array.from(html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)).map((m) => m[1] ?? ''),
  ].join('\n');
  const definedUtilityCount = tailwindClasses.filter((c) => {
    const base = c.split(':').pop() ?? c;
    return styleContent.includes(`.${base}`) || styleContent.includes(`.${escapeCssClassName(c)}`);
  }).length;
  const unstyledList = tailwindClasses.filter((c) => {
    const base = c.split(':').pop() ?? c;
    return !styleContent.includes(`.${base}`) && !styleContent.includes(`.${escapeCssClassName(c)}`);
  });
  const hasUtilityCssRules =
    tailwindClasses.length === 0 || definedUtilityCount >= Math.min(4, tailwindClasses.length);
  return {
    tailwindClassCount: tailwindClasses.length,
    hasTailwindScript,
    hasUtilityCssRules,
    usedClasses,
    sampleUnstyled: unstyledList.slice(0, 12),
  };
}

function buildOfflineUtilityShim(usedClasses: string[]): string {
  const baseRules: string[] = [
    '/* Kaal Z Offline Utility CSS Shim (zero CDN) */',
    '@keyframes kzPulse { 0%, 100% { opacity: 1; } 50% { opacity: .5; } }',
    '@keyframes kzPing { 75%, 100% { transform: scale(2); opacity: 0; } }',
    '*, *::before, *::after { box-sizing: border-box; }',
    'body { margin: 0; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.5; }',
    'img, video { max-width: 100%; height: auto; }',
    'button, input, select, textarea { font: inherit; }',
    'svg[class*="w-"] { flex-shrink: 0; max-width: 100%; }',
    'svg:not([width]):not([class*="w-"]) { max-width: 48px; max-height: 48px; }',
  ];
  const gradientStopRules: string[] = [];
  const smRules: string[] = [];
  const mdRules: string[] = [];
  const lgRules: string[] = [];
  const xlRules: string[] = [];

  for (const fullCls of usedClasses) {
    const parts = fullCls.split(':');
    const util = parts.pop()!;

    let bp: 'sm' | 'md' | 'lg' | 'xl' | null = null;
    let pseudo = '';
    let isGroupHover = false;
    for (const mod of parts) {
      if (mod === 'sm' || mod === 'md' || mod === 'lg' || mod === 'xl') bp = mod;
      else if (mod === 'hover' || mod === 'focus' || mod === 'active') pseudo += `:${mod}`;
      else if (mod === 'group-hover') isGroupHover = true;
      else if (mod === 'selection') pseudo += '::selection';
    }

    const escaped = escapeCssClassName(fullCls);
    let rule: string | null = null;

    const spaceMatch = util.match(/^space-(x|y)-(.+)$/);
    if (spaceMatch) {
      const dim = resolveTwScale(spaceMatch[2]);
      if (dim) {
        const prop = spaceMatch[1] === 'y' ? 'margin-top' : 'margin-left';
        rule = `.${escaped} > :not([hidden]) ~ :not([hidden]) { ${prop}: ${dim}; }`;
      }
    } else {
      const body = compileUtilityRule(util);
      if (!body) continue;
      rule = isGroupHover
        ? `.group:hover .${escaped} { ${body} }`
        : `.${escaped}${pseudo} { ${body} }`;
    }
    if (!rule) continue;

    if (bp === 'sm') smRules.push(rule);
    else if (bp === 'md') mdRules.push(rule);
    else if (bp === 'lg') lgRules.push(rule);
    else if (bp === 'xl') xlRules.push(rule);
    else if (/^(?:from|via|to)-/.test(util)) gradientStopRules.push(rule);
    else baseRules.push(rule);
  }

  if (gradientStopRules.length > 0) baseRules.push(...gradientStopRules);
  if (smRules.length > 0) baseRules.push(`@media (min-width: 640px) {\n${smRules.join('\n')}\n}`);
  if (mdRules.length > 0) baseRules.push(`@media (min-width: 768px) {\n${mdRules.join('\n')}\n}`);
  if (lgRules.length > 0) baseRules.push(`@media (min-width: 1024px) {\n${lgRules.join('\n')}\n}`);
  if (xlRules.length > 0) baseRules.push(`@media (min-width: 1280px) {\n${xlRules.join('\n')}\n}`);

  return `<style data-source="kaalz-utility-fallback">\n${baseRules.join('\n')}\n</style>`;
}

export function bundleProjectToHtml(
  files: BundleableFile[],
  opts: {
    entryPath?: string;
    injectErrorBridge?: boolean;
    injectSourceMaps?: boolean;
    titleFallback?: string;
  } = {},
): string {
  const fileMap = new Map<string, BundleableFile>();
  for (const f of files) {
    fileMap.set(normalizeRepoPath(f.path), { ...f, path: normalizeRepoPath(f.path) });
  }

  const shouldTagSource = Boolean(opts.injectErrorBridge || opts.injectSourceMaps);
  const preferredEntry = opts.entryPath ? normalizeRepoPath(opts.entryPath) : 'index.html';
  const entry =
    fileMap.get(preferredEntry) ??
    files.find((f) => normalizeRepoPath(f.path).toLowerCase() === 'index.html') ??
    files.find((f) => f.path.toLowerCase().endsWith('.html'));

  if (!entry) {
    const title = opts.titleFallback || 'Kaal Z Project Preview';
    const cssFiles = files.filter((f) => f.path.endsWith('.css'));
    const jsFiles = files.filter((f) => f.path.endsWith('.js') && !f.path.startsWith('server/'));
    const hasNodeOrModuleJs = jsFiles.some((j) =>
      /\b(import\s+[\w{*\s]|export\s+(default|const|function|class)|require\s*\(|module\.exports)\b/.test(j.content),
    );
    const hasReactOrTsx = files.some((f) => /\.(tsx|jsx|ts)$/i.test(f.path));

    if (jsFiles.length > 0 && !hasNodeOrModuleJs && !hasReactOrTsx) {
      let fallbackHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(title)}</title>
${opts.injectErrorBridge ? PREVIEW_ERROR_BRIDGE_SCRIPT : ''}
<style>${cssFiles.map((c) => c.content).join('\n')}</style>
</head>
<body>
<div id="app"></div>
${jsFiles
  .map((j) => {
    const srcTag = shouldTagSource ? `\n//# sourceURL=kaalz-file://${encodeURI(j.path)}` : '';
    return `<script data-source="${escapeHtml(j.path)}">\n${escapeScriptClose(j.content)}${srcTag}\n</script>`;
  })
  .join('\n')}
</body>
</html>`;
      if (opts.injectErrorBridge) {
        const ranges = extractInlinedScriptRanges(fallbackHtml);
        fallbackHtml = fallbackHtml.replace('__KAALZ_SCRIPT_RANGES__', JSON.stringify(ranges));
      }
      return fallbackHtml;
    }

    const detectedType = hasReactOrTsx
      ? 'React / TypeScript source files (requires Node/Vite build step)'
      : hasNodeOrModuleJs
        ? 'Node.js / ES module backend files'
        : 'Workspace documentation / configuration files';

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 28px; color: #18181b; background: #fafafa; line-height: 1.5; }
  .card { max-width: 680px; margin: 0 auto; background: #fff; border: 1px solid #e4e4e7; border-radius: 14px; padding: 24px; box-shadow: 0 2px 10px rgba(0,0,0,0.04); }
  h1 { margin: 0 0 8px; font-size: 18px; }
  p { margin: 0 0 12px; font-size: 14px; color: #52525b; }
  .hint { background: #f4f4f5; border-left: 3px solid #18181b; padding: 12px 14px; border-radius: 8px; font-size: 13px; color: #27272a; margin: 14px 0; }
  ul { margin: 8px 0 0; padding-left: 20px; font-size: 13px; font-family: ui-monospace, monospace; color: #3f3f46; }
  li { margin: 3px 0; }
</style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>Preview requires a browser-runnable <code>index.html</code> entry file. This project currently contains <strong>${escapeHtml(detectedType)}</strong> without an <code>index.html</code>.</p>
    <div class="hint">
      <strong>How to preview it live:</strong> Ask Kaal Z in this chat:<br />
      <code>Make this project runnable in browser preview with index.html, css/app.css, and js/app.js</code>
    </div>
    <p style="margin-bottom:4px;font-weight:600;color:#18181b;">Files in workspace (${files.length}):</p>
    <ul>${files.map((f) => `<li>${escapeHtml(f.path)}</li>`).join('')}</ul>
  </div>
</body>
</html>`;
  }

  let html = entry.content;

  // Replace <link rel="stylesheet" href="..."> with inline <style>
  html = html.replace(/<link\b[^>]*>/gi, (tag) => {
    const relMatch = tag.match(/\brel\s*=\s*(['"])(.*?)\1/i);
    const hrefMatch = tag.match(/\bhref\s*=\s*(['"])(.*?)\1/i);
    if (!hrefMatch) return tag;
    const href = hrefMatch[2];
    if (isExternalOrSpecialUrl(href)) return tag;
    const target = findWorkspaceFile(fileMap, entry.path, href);
    if (!target) return tag;

    const rel = (relMatch?.[2] ?? '').toLowerCase();
    if (rel.includes('stylesheet') || target.path.endsWith('.css')) {
      const inlinedCss = rewriteCssAssets(target.content, target.path, fileMap);
      return `<style data-source="${escapeHtml(target.path)}">\n${inlinedCss}\n</style>`;
    }
    if (rel.includes('icon')) {
      return tag.replace(href, fileToDataUrl(target));
    }
    return tag;
  });

  // Inline local CSS <style> url(...) references too
  html = html.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (full, cssBody: string) => {
    const rewritten = rewriteCssAssets(cssBody, entry.path, fileMap);
    return full.replace(cssBody, rewritten);
  });

  // Inject zero-CDN utility CSS fallback if HTML relies on Tailwind utility classes with no backing utility stylesheet
  const utilCheck = detectUnstyledUtilityClasses(html);
  if (!utilCheck.hasTailwindScript && utilCheck.tailwindClassCount >= 4 && !utilCheck.hasUtilityCssRules) {
    const shimStyle = buildOfflineUtilityShim(utilCheck.usedClasses);
    if (/<\/head>/i.test(html)) {
      html = html.replace(/<\/head>/i, `${shimStyle}\n</head>`);
    } else if (/<body\b[^>]*>/i.test(html)) {
      html = html.replace(/<body\b[^>]*>/i, (m) => `${shimStyle}\n${m}`);
    } else {
      html = `${shimStyle}\n${html}`;
    }
  }

  // Replace <script src="...">...</script> with inline <script>
  html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (full, attrs: string, _body: string) => {
    const srcMatch = attrs.match(/\bsrc\s*=\s*(['"])(.*?)\1/i);
    if (!srcMatch) return full;
    const src = srcMatch[2];
    if (isExternalOrSpecialUrl(src)) return full;
    const target = findWorkspaceFile(fileMap, entry.path, src);
    if (!target) return full;
    const cleanedAttrs = attrs
      .replace(/\bsrc\s*=\s*(['"]).*?\1/i, '')
      .replace(/\btype\s*=\s*(['"])module\1/i, '')
      .trim();
    const attrStr = cleanedAttrs ? ` ${cleanedAttrs}` : '';
    const sourceUrlComment = shouldTagSource ? `\n//# sourceURL=kaalz-file://${encodeURI(target.path)}` : '';
    return `<script${attrStr} data-source="${escapeHtml(target.path)}">\n${escapeScriptClose(target.content)}${sourceUrlComment}\n</script>`;
  });

  // Replace local asset attributes (src="...", poster="...") with Data URLs
  html = html.replace(
    /\b(src|poster)\s*=\s*(['"])([^'"]+)\2/gi,
    (full, attr: string, quote: string, val: string) => {
      if (isExternalOrSpecialUrl(val)) return full;
      const target = findWorkspaceFile(fileMap, entry.path, val);
      if (!target) return full;
      return `${attr}=${quote}${fileToDataUrl(target)}${quote}`;
    },
  );

  // Inject error bridge at top of <head> or document start with exact line ranges
  if (opts.injectErrorBridge) {
    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${PREVIEW_ERROR_BRIDGE_SCRIPT}`);
    } else if (/<html[^>]*>/i.test(html)) {
      html = html.replace(/<html[^>]*>/i, (m) => `${m}\n<head>${PREVIEW_ERROR_BRIDGE_SCRIPT}</head>`);
    } else {
      html = `${PREVIEW_ERROR_BRIDGE_SCRIPT}\n${html}`;
    }
    const ranges = extractInlinedScriptRanges(html);
    html = html.replace('__KAALZ_SCRIPT_RANGES__', JSON.stringify(ranges));
  }

  return html;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function findFileReferences(files: BundleableFile[], targetPath: string): string[] {
  const norm = normalizeRepoPath(targetPath);
  const baseName = norm.split('/').pop() ?? norm;
  const refs: string[] = [];
  for (const f of files) {
    const fNorm = normalizeRepoPath(f.path);
    if (fNorm === norm || f.isBinary) continue;
    if (f.content.includes(norm) || (baseName && f.content.includes(baseName))) {
      refs.push(f.path);
    }
  }
  return refs;
}

export function buildFolderTree(
  files: BundleableFile[],
  explicitFolders: string[] = [],
): FolderTreeNode[] {
  const root: FolderTreeNode = { name: '', path: '', type: 'folder', children: [] };

  const ensureFolder = (folderPath: string): FolderTreeNode => {
    const parts = normalizeRepoPath(folderPath).split('/').filter(Boolean);
    let curr = root;
    let accum = '';
    for (const part of parts) {
      accum = accum ? `${accum}/${part}` : part;
      let next = curr.children.find((c) => c.type === 'folder' && c.name === part);
      if (!next) {
        next = { name: part, path: accum, type: 'folder', children: [] };
        curr.children.push(next);
      }
      curr = next;
    }
    return curr;
  };

  for (const folder of explicitFolders) {
    if (folder.trim()) ensureFolder(folder);
  }

  for (const file of files) {
    const norm = normalizeRepoPath(file.path);
    const parts = norm.split('/').filter(Boolean);
    if (parts.length === 0) continue;
    const fileName = parts.pop()!;
    const parent = parts.length > 0 ? ensureFolder(parts.join('/')) : root;
    parent.children.push({
      name: fileName,
      path: norm,
      type: 'file',
      children: [],
      file,
    });
  }

  const sortNodes = (nodes: FolderTreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const n of nodes) {
      if (n.type === 'folder') sortNodes(n.children);
    }
  };
  sortNodes(root.children);
  return root.children;
}

export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  const n = a.length;
  const m = b.length;

  // For huge files > 600 lines, fall back to clean prefix/suffix diff to stay <5ms
  if (n * m > 250000) {
    const result: DiffLine[] = [];
    const maxLen = Math.max(n, m);
    for (let i = 0; i < maxLen; i++) {
      if (i < n && i < m && a[i] === b[i]) {
        result.push({ type: 'same', lineOld: i + 1, lineNew: i + 1, text: a[i] });
      } else {
        if (i < n) result.push({ type: 'del', lineOld: i + 1, lineNew: null, text: a[i] });
        if (i < m) result.push({ type: 'add', lineOld: null, lineNew: i + 1, text: b[i] });
      }
    }
    return result;
  }

  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const diff: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      diff.push({ type: 'same', lineOld: i + 1, lineNew: j + 1, text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      diff.push({ type: 'del', lineOld: i + 1, lineNew: null, text: a[i] });
      i++;
    } else {
      diff.push({ type: 'add', lineOld: null, lineNew: j + 1, text: b[j] });
      j++;
    }
  }
  while (i < n) {
    diff.push({ type: 'del', lineOld: i + 1, lineNew: null, text: a[i] });
    i++;
  }
  while (j < m) {
    diff.push({ type: 'add', lineOld: null, lineNew: j + 1, text: b[j] });
    j++;
  }
  return diff;
}

export interface FeatureSliceSection {
  name: string;
  priority: number;
  rawContent: string;
}

export interface SelectorCrossCheckIssue {
  file: string;
  line: number;
  severity: 'error' | 'warning';
  category: 'html';
  message: string;
}

export interface MergedFeatureBundle {
  html: string;
  css: string;
  js: string;
  crossCheckIssues: SelectorCrossCheckIssue[];
}

function lineNumberAt(text: string, idx: number): number {
  if (idx <= 0) return 1;
  return text.slice(0, idx).split('\n').length;
}

export function findJsHtmlSelectorMismatches(
  html: string,
  js: string,
  sourceFile = 'js/app.js',
): SelectorCrossCheckIssue[] {
  const issues: SelectorCrossCheckIssue[] = [];
  if (!html.trim() || !js.trim()) return issues;

  const htmlIds = new Set<string>();
  const idAttrRe = /\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let m: RegExpExecArray | null;
  while ((m = idAttrRe.exec(html)) !== null) {
    const val = (m[1] ?? m[2] ?? '').trim();
    if (val && !val.includes('${')) htmlIds.add(val);
  }

  // Also allow IDs dynamically created inside JS (e.g. el.id = "modal" or `<div id="toast">`)
  const dynamicJsIds = new Set<string>();
  const jsAssignedIdRe = /\.id\s*=\s*(['"])([A-Za-z_][A-Za-z0-9_-]*)\1/g;
  while ((m = jsAssignedIdRe.exec(js)) !== null) {
    dynamicJsIds.add(m[2]);
  }
  const jsSetAttrIdRe = /setAttribute\s*\(\s*['"]id['"]\s*,\s*['"]([A-Za-z_][A-Za-z0-9_-]*)['"]\s*\)/g;
  while ((m = jsSetAttrIdRe.exec(js)) !== null) {
    dynamicJsIds.add(m[1]);
  }
  const jsMarkupIdRe = /\bid\s*=\s*['"]([A-Za-z_][A-Za-z0-9_-]*)['"]/gi;
  while ((m = jsMarkupIdRe.exec(js)) !== null) {
    dynamicJsIds.add(m[1]);
  }

  const flagged = new Set<string>();
  const refPatterns: RegExp[] = [
    /\bgetElementById\s*\(\s*(['"])([A-Za-z_][A-Za-z0-9_-]*)\1\s*\)/g,
    /\bquerySelector(?:All)?\s*\(\s*(['"])#([A-Za-z_][A-Za-z0-9_-]*)(?:\s[^'"]*)?\1\s*\)/g,
  ];

  for (const pattern of refPatterns) {
    while ((m = pattern.exec(js)) !== null) {
      const targetId = m[2];
      // Skip likely concatenation like getElementById('row-' + id)
      const tailSlice = js.slice(m.index + m[0].length, m.index + m[0].length + 6);
      if (/^\s*\+/.test(tailSlice)) continue;
      if (htmlIds.has(targetId) || dynamicJsIds.has(targetId) || flagged.has(targetId)) continue;
      flagged.add(targetId);
      issues.push({
        file: sourceFile,
        line: lineNumberAt(js, m.index),
        severity: 'error',
        category: 'html',
        message: `JS references DOM id "#${targetId}" which does not exist in merged index.html.`,
      });
    }
  }

  return issues;
}

function extractBetweenMarkers(raw: string, startRe: RegExp, endRe: RegExp): string | null {
  const s = startRe.exec(raw);
  if (!s) return null;
  const after = raw.slice(s.index + s[0].length);
  const e = endRe.exec(after);
  if (!e) return after.trim();
  return after.slice(0, e.index).trim();
}

export function extractFeatureSliceParts(rawContent: string): {
  html: string;
  css: string;
  js: string;
} {
  const cleaned = rawContent.trim();
  const explicitHtml = extractBetweenMarkers(
    cleaned,
    /<!--\s*KAALZ_FEATURE_HTML_START[^>]*-->/i,
    /<!--\s*KAALZ_FEATURE_HTML_END[^>]*-->/i,
  );
  const explicitCss = extractBetweenMarkers(
    cleaned,
    /\/\*\s*KAALZ_FEATURE_CSS_START[^*]*\*\//i,
    /\/\*\s*KAALZ_FEATURE_CSS_END[^*]*\*\//i,
  );
  const explicitJs = extractBetweenMarkers(
    cleaned,
    /\/\/\s*KAALZ_FEATURE_JS_START[^\n]*/i,
    /\/\/\s*KAALZ_FEATURE_JS_END[^\n]*/i,
  );

  if (explicitHtml !== null || explicitCss !== null || explicitJs !== null) {
    return {
      html: explicitHtml ?? '',
      css: explicitCss ?? '',
      js: explicitJs ?? '',
    };
  }

  // Fallback extraction for <style>/<script> tags or fenced blocks
  let cssAcc = '';
  let jsAcc = '';
  let remainder = cleaned;

  remainder = remainder.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_full, body: string) => {
    cssAcc += (cssAcc ? '\n\n' : '') + body.trim();
    return '';
  });
  remainder = remainder.replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gi, (_full, body: string) => {
    jsAcc += (jsAcc ? '\n\n' : '') + body.trim();
    return '';
  });

  if (!cssAcc && /```css\b/i.test(remainder)) {
    remainder = remainder.replace(/```css\s*([\s\S]*?)```/gi, (_f, body: string) => {
      cssAcc += (cssAcc ? '\n\n' : '') + body.trim();
      return '';
    });
  }
  if (!jsAcc && /```(?:js|javascript)\b/i.test(remainder)) {
    remainder = remainder.replace(/```(?:js|javascript)\s*([\s\S]*?)```/gi, (_f, body: string) => {
      jsAcc += (jsAcc ? '\n\n' : '') + body.trim();
      return '';
    });
  }
  remainder = remainder.replace(/```html\s*([\s\S]*?)```/gi, (_f, body: string) => body.trim());
  remainder = remainder.replace(/```[\w]*\s*/g, '').replace(/```/g, '').trim();

  // If full <html> document was returned by a slice worker, unwrap <body> content
  const bodyMatch = remainder.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const htmlPart = bodyMatch ? bodyMatch[1].trim() : remainder;

  return {
    html: htmlPart,
    css: cssAcc,
    js: jsAcc,
  };
}

export function mergeFeatureSectionsStandalone(
  slices: FeatureSliceSection[],
  opts: {
    title?: string;
    description?: string;
    designTokens?: Record<string, string>;
  } = {},
): MergedFeatureBundle {
  const ordered = [...slices].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  const title = opts.title?.trim() || 'Kaal Z Application';
  const htmlSections: string[] = [];
  const cssSections: string[] = [];
  const jsSections: string[] = [];

  for (const slice of ordered) {
    const slug = sanitizeProjectSlug(slice.name);
    const parts = extractFeatureSliceParts(slice.rawContent);

    if (parts.html) {
      const hasSectionWrapper = /^\s*<(section|header|main|footer|nav|aside)\b/i.test(parts.html);
      const wrappedHtml = hasSectionWrapper
        ? parts.html
        : `<section id="section-${slug}" data-section="${escapeHtml(slice.name)}">\n${parts.html}\n</section>`;
      htmlSections.push(`<!-- SECTION START: ${slice.name} (priority ${slice.priority}) -->\n${wrappedHtml}\n<!-- SECTION END: ${slice.name} -->`);
    }

    if (parts.css) {
      cssSections.push(`/* === SECTION: ${slice.name} (priority ${slice.priority}) === */\n${parts.css}`);
    }

    if (parts.js) {
      jsSections.push(
        `/* === SECTION NAMESPACE: ${slice.name} (priority ${slice.priority}) === */\n(function() {\n${parts.js}\n})();`,
      );
    }
  }

  const tokens = opts.designTokens ?? {};
  const tokenCssLines = [
    ':root {',
    `  --kz-primary: ${tokens.primary || '#2563eb'};`,
    `  --kz-bg: ${tokens.background || '#f8fafc'};`,
    `  --kz-font: ${tokens.font || 'system-ui, -apple-system, sans-serif'};`,
    '}',
    '* { box-sizing: border-box; }',
    'body { margin: 0; font-family: var(--kz-font); background: var(--kz-bg); color: #0f172a; }',
  ].join('\n');

  const css = [tokenCssLines, ...cssSections].filter(Boolean).join('\n\n');
  const js = jsSections.join('\n\n') || '// No interactive scripts generated.\n';
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="css/app.css" />
</head>
<body>
  <main id="app-root">
${htmlSections.join('\n\n')}
  </main>
  <script src="js/app.js"></script>
</body>
</html>`;

  const crossCheckIssues = findJsHtmlSelectorMismatches(html, js, 'js/app.js');
  return { html, css, js, crossCheckIssues };
}
