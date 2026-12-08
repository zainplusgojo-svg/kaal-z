import type {
  ChecklistItem,
  RuntimeAssertionOutcome,
  RuntimeProbeError,
  RuntimeProbeReport,
  RuntimeTestAssertion,
} from '../../shared/types';
import {
  bundleProjectToHtml,
  extractInlinedScriptRanges,
  type BundleableFile,
  type InlinedScriptRange,
} from './projectBundler';
import type { VerifierIssue } from './projectVerifier';

const MAX_SYNTHESIZED_TESTS = 15;
const SAFE_BUTTON_SKIP_RE = /\b(delete|remove|erase|destroy|reset|clear|logout|signout|download|export|print|close|cancel)\b/i;

function normalizeId(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned || fallback;
}

function escapeCssId(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, (c) => `\\${c}`);
}

/**
 * Normalizes optional CEO/LLM-authored runtime tests and synthesizes comprehensive behavioral
 * checks from index.html + checklist items so buttons, inputs, canvases, and layout are exercised live.
 */
export function synthesizeRuntimeTests(
  files: BundleableFile[],
  checklist: ChecklistItem[] = [],
  explicitTests: Partial<RuntimeTestAssertion>[] = [],
): RuntimeTestAssertion[] {
  const tests: RuntimeTestAssertion[] = [];
  const seenKeys = new Set<string>();

  const addTest = (t: RuntimeTestAssertion) => {
    const key = `${t.type}:${t.selector ?? ''}:${t.targetSelector ?? ''}:${t.expectedText ?? ''}`;
    if (seenKeys.has(key) || tests.length >= MAX_SYNTHESIZED_TESTS) return;
    seenKeys.add(key);
    tests.push(t);
  };

  addTest({
    id: 'rt_no_errors',
    label: 'Boot cleanly with zero runtime or console errors',
    type: 'no_console_errors',
  });

  // 1. Merge CEO / LLM-authored behavioral assertions first
  explicitTests.forEach((raw, idx) => {
    if (!raw || typeof raw.label !== 'string' || !raw.label.trim()) return;
    const validType =
      raw.type === 'exists' ||
      raw.type === 'text_contains' ||
      raw.type === 'click_updates_dom' ||
      raw.type === 'input_changes_output' ||
      raw.type === 'dimensions_nonzero' ||
      raw.type === 'no_console_errors'
        ? raw.type
        : 'exists';
    if (validType !== 'no_console_errors' && (!raw.selector || typeof raw.selector !== 'string')) {
      return;
    }
    addTest({
      id: normalizeId(raw.id ?? '', `rt_plan_${idx + 1}`),
      label: raw.label.trim().slice(0, 120),
      type: validType,
      selector: raw.selector?.trim(),
      targetSelector: raw.targetSelector?.trim(),
      expectedText: raw.expectedText?.trim(),
      inputValue: raw.inputValue?.trim(),
      strictDomChange: raw.strictDomChange,
    });
  });

  // 2. Deterministic checks derived from CEO checklist
  for (const item of checklist) {
    if (tests.length >= MAX_SYNTHESIZED_TESTS) break;
    const spec = item.check;
    if (!spec || spec.type === 'none') continue;
    if (spec.type === 'element_exists' && spec.selector) {
      addTest({
        id: normalizeId(`rt_chk_${item.id}`, `rt_chk_${tests.length + 1}`),
        label: item.text.slice(0, 100),
        type: 'exists',
        selector: spec.selector,
      });
    } else if (spec.type === 'text_contains' && spec.selector && spec.text) {
      addTest({
        id: normalizeId(`rt_chk_${item.id}`, `rt_chk_${tests.length + 1}`),
        label: item.text.slice(0, 100),
        type: 'text_contains',
        selector: spec.selector,
        expectedText: spec.text,
      });
    }
  }

  // 3. Auto-synthesize behavioral checks across interactive HTML controls
  const htmlFile =
    files.find((f) => f.path.toLowerCase() === 'index.html') ??
    files.find((f) => f.path.toLowerCase().endsWith('.html'));
  if (htmlFile) {
    const html = htmlFile.content;
    if (/<(?:main|section)\b/i.test(html) || /\bid\s*=\s*['"](?:app|app-root|root)['"]/i.test(html)) {
      addTest({
        id: 'rt_main_visible',
        label: 'Main content renders with non-zero layout dimensions',
        type: 'dimensions_nonzero',
        selector: 'main, #app, #app-root, #root, section',
      });
    }
    if (/<canvas\b/i.test(html)) {
      addTest({
        id: 'rt_canvas_dims',
        label: 'Canvas element has non-zero width and height',
        type: 'dimensions_nonzero',
        selector: 'canvas',
      });
    }

    // Exercise up to 3 safe interactive buttons with real click_updates_dom checks
    const buttonRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
    let btnExec: RegExpExecArray | null;
    let synthesizedBtnCount = 0;
    while ((btnExec = buttonRe.exec(html)) !== null && synthesizedBtnCount < 3 && tests.length < MAX_SYNTHESIZED_TESTS) {
      const attrs = btnExec[1];
      const text = btnExec[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const idM = attrs.match(/\bid\s*=\s*(['"])([^'"]+)\1/i);
      const typeM = attrs.match(/\btype\s*=\s*(['"])([^'"]+)\1/i);
      const hasDisabledAttr = /\bdisabled(?:\s*=|[\s/>]|$)/i.test(attrs);
      const isSubmit = typeM && typeM[2].toLowerCase() === 'submit';
      const normalizedBtnLabel = `${idM?.[2] ?? ''} ${text}`.replace(/([a-z])([A-Z])/g, '$1 $2');
      if (hasDisabledAttr || SAFE_BUTTON_SKIP_RE.test(normalizedBtnLabel)) continue;
      if (!idM?.[2]) continue;

      const id = idM[2];
      // Verify button has interactive click behavior unless it's a pure form submit trigger
      addTest({
        id: `rt_btn_click_${normalizeId(id, String(synthesizedBtnCount + 1))}`,
        label: `Button #${id}${text ? ` ("${text.slice(0, 24)}")` : ''} triggers a live UI update without errors`,
        type: isSubmit ? 'exists' : 'click_updates_dom',
        selector: `#${escapeCssId(id)}`,
        strictDomChange: !isSubmit,
      });
      synthesizedBtnCount++;
    }

    // Exercise up to 2 interactive inputs / selects / textareas
    const inputRe = /<(input|select|textarea)\b([^>]*)>/gi;
    let inpExec: RegExpExecArray | null;
    let synthesizedInputCount = 0;
    while ((inpExec = inputRe.exec(html)) !== null && synthesizedInputCount < 2 && tests.length < MAX_SYNTHESIZED_TESTS) {
      const tag = inpExec[1].toLowerCase();
      const attrs = inpExec[2];
      const idM = attrs.match(/\bid\s*=\s*(['"])([^'"]+)\1/i);
      const typeM = attrs.match(/\btype\s*=\s*(['"])([^'"]+)\1/i);
      const inputType = typeM?.[2]?.toLowerCase() ?? 'text';
      if (!idM?.[2] || ['hidden', 'file', 'submit', 'button', 'reset'].includes(inputType)) continue;
      const sampleVal =
        inputType === 'number' || inputType === 'range'
          ? '5'
          : inputType === 'email'
            ? 'test@example.com'
            : 'KaalZCheck';
      addTest({
        id: `rt_inp_${normalizeId(idM[2], String(synthesizedInputCount + 1))}`,
        label: `Interactive ${tag} #${idM[2]} accepts user input cleanly`,
        type: 'input_changes_output',
        selector: `#${escapeCssId(idM[2])}`,
        inputValue: sampleVal,
        strictDomChange: false,
      });
      synthesizedInputCount++;
    }

    // Check visible nav / header presence if navbar exists
    if (/<(?:header|nav)\b/i.test(html)) {
      addTest({
        id: 'rt_nav_visible',
        label: 'Navigation/header landmark renders with visible layout bounds',
        type: 'dimensions_nonzero',
        selector: 'header, nav',
      });
    }
  }

  return tests;
}

/**
 * Head error collector injected before app scripts execute so synchronous boot/parse errors
 * are captured and mapped accurately back to their exact workspace source file & line.
 */
export function buildRuntimeErrorCaptureHeadScript(ranges: InlinedScriptRange[] = []): string {
  const rangesJson = JSON.stringify(ranges).replace(/<\/script/gi, '<\\/script');
  return `<script data-source="kaalz-probe-head">(function(){
  if (window.__kaalzProbeHeadInstalled) return;
  window.__kaalzProbeHeadInstalled = true;
  window.__kaalzEarlyProbeErrors = window.__kaalzEarlyProbeErrors || [];
  var SCRIPT_RANGES = ${rangesJson === '[]' ? '__KAALZ_PROBE_SCRIPT_RANGES__' : rangesJson};
  function resolveErrLoc(src, line, stack) {
    var s = String(src || '');
    var ln = typeof line === 'number' ? line : null;
    var st = String(stack || '');
    var stMatch = st.match(/kaalz-file:\\/\\/([^:\\s)]+):(\\d+)/);
    if (stMatch) {
      try { return { source: decodeURIComponent(stMatch[1]), line: parseInt(stMatch[2], 10) || ln }; } catch (e) {}
    }
    var srcMatch = s.match(/kaalz-file:\\/\\/([^\\s:)]+)/);
    if (srcMatch) {
      try { return { source: decodeURIComponent(srcMatch[1]), line: ln }; } catch (e) {}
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
  window.__kaalzResolveRuntimeLoc = resolveErrLoc;
  function recordEarly(msg, src, line, stack) {
    if (window.__kaalzEarlyProbeErrors.length >= 25) return;
    var loc = resolveErrLoc(src, line, stack);
    window.__kaalzEarlyProbeErrors.push({
      message: String(msg || 'Runtime error').slice(0, 300),
      source: loc.source,
      line: loc.line
    });
  }
  window.addEventListener('error', function(ev) {
    if (ev && ev.message) recordEarly(ev.message, ev.filename, ev.lineno, ev.error && ev.error.stack);
  });
  window.addEventListener('unhandledrejection', function(ev) {
    var r = ev && ev.reason;
    recordEarly(r && r.message ? r.message : String(r || 'Unhandled rejection'), 'promise', null, r && r.stack);
  });
  var origErr = console.error;
  console.error = function() {
    try {
      var out = [];
      for (var i = 0; i < arguments.length; i++) {
        out.push(typeof arguments[i] === 'string' ? arguments[i] : JSON.stringify(arguments[i]));
      }
      recordEarly(out.join(' '), 'console.error', null, '');
    } catch (e) {}
    return origErr.apply(console, arguments);
  };
})();</script>`;
}

/**
 * Generates an inline self-contained probe evaluator executed inside the sandboxed preview iframe.
 * Uses pure ES5/DOM APIs and communicates exclusively via postMessage (no allow-same-origin).
 */
export function buildRuntimeProbeScript(
  probeId: string,
  tests: RuntimeTestAssertion[],
): string {
  const safeTestsJson = JSON.stringify(tests).replace(/<\/script/gi, '<\\/script');
  const safeProbeId = JSON.stringify(probeId);

  return `<script data-source="kaalz-runtime-probe">
(function(){
  if (window.__kaalzProbeRunning) return;
  window.__kaalzProbeRunning = true;
  var PROBE_ID = ${safeProbeId};
  var TESTS = ${safeTestsJson};
  var runtimeErrors = [];
  var earlyErrors = Array.isArray(window.__kaalzEarlyProbeErrors) ? window.__kaalzEarlyProbeErrors : [];
  for (var ei = 0; ei < earlyErrors.length && runtimeErrors.length < 25; ei++) {
    runtimeErrors.push(earlyErrors[ei]);
  }
  window.__kaalzEarlyProbeErrors = runtimeErrors;

  var startedAt = Date.now();
  var sent = false;

  try {
    window.localStorage.getItem('__kz_p');
  } catch (e) {
    try {
      var makeMem = function() {
        var d = {};
        return {
          getItem: function(k) { return Object.prototype.hasOwnProperty.call(d, k) ? d[k] : null; },
          setItem: function(k, v) { d[k] = String(v); },
          removeItem: function(k) { delete d[k]; },
          clear: function() { d = {}; },
          key: function(i) { return Object.keys(d)[i] || null; },
          get length() { return Object.keys(d).length; }
        };
      };
      var ls = makeMem(), ss = makeMem();
      Object.defineProperty(window, 'localStorage', { configurable: true, get: function() { return ls; } });
      Object.defineProperty(window, 'sessionStorage', { configurable: true, get: function() { return ss; } });
    } catch (err) {}
  }

  function pushError(msg, src, line, stack) {
    if (runtimeErrors.length >= 25) return;
    var loc = typeof window.__kaalzResolveRuntimeLoc === 'function'
      ? window.__kaalzResolveRuntimeLoc(src, line, stack)
      : { source: String(src || ''), line: typeof line === 'number' ? line : null };
    runtimeErrors.push({
      message: String(msg || 'Runtime error').slice(0, 300),
      source: loc.source,
      line: loc.line
    });
  }

  if (!window.__kaalzProbeHeadInstalled) {
    window.addEventListener('error', function(ev) {
      if (ev && ev.message) pushError(ev.message, ev.filename, ev.lineno, ev.error && ev.error.stack);
    });
    window.addEventListener('unhandledrejection', function(ev) {
      var r = ev && ev.reason;
      pushError(r && r.message ? r.message : String(r || 'Unhandled rejection'), 'promise', null, r && r.stack);
    });
    var origErr = console.error;
    console.error = function() {
      try {
        var out = [];
        for (var i = 0; i < arguments.length; i++) {
          out.push(typeof arguments[i] === 'string' ? arguments[i] : JSON.stringify(arguments[i]));
        }
        pushError(out.join(' '), 'console.error', null, '');
      } catch (e) {}
      return origErr.apply(console, arguments);
    };
  }

  function safeQuery(sel) {
    try {
      return document.querySelector(sel);
    } catch (e) {
      return null;
    }
  }

  function snapshotInteractiveState(targetEl, controlEl) {
    var htmlSig = targetEl ? targetEl.innerHTML : '';
    var rootSig = [
      document.documentElement ? (document.documentElement.className || '') : '',
      document.documentElement ? (document.documentElement.getAttribute('data-theme') || '') : '',
      document.body ? (document.body.className || '') : '',
      document.body ? (document.body.getAttribute('data-theme') || '') : ''
    ].join('|');
    var ctrlSig = controlEl
      ? [
          controlEl.className || '',
          controlEl.getAttribute('aria-pressed') || '',
          controlEl.getAttribute('aria-expanded') || '',
          controlEl.getAttribute('aria-selected') || '',
          controlEl.disabled ? '1' : '0',
          'value' in controlEl ? String(controlEl.value || '') : ''
        ].join('|')
      : '';
    var canvasSig = '';
    try {
      var cvs = document.querySelector('canvas');
      if (cvs && cvs.width > 0 && cvs.height > 0) {
        canvasSig = cvs.toDataURL().slice(-48);
      }
    } catch (ce) {}
    return htmlSig + '::' + rootSig + '::' + ctrlSig + '::' + canvasSig;
  }

  function evaluateTests() {
    if (sent) return;
    sent = true;

    var outcomes = [];
    for (var i = 0; i < TESTS.length; i++) {
      var t = TESTS[i];
      var passed = false;
      var detail = '';
      try {
        if (t.type === 'no_console_errors') {
          passed = runtimeErrors.length === 0;
          detail = passed ? 'No runtime or console errors' : runtimeErrors.length + ' runtime error(s)';
        } else if (t.type === 'exists') {
          var el = safeQuery(t.selector);
          passed = !!el;
          detail = passed ? 'Element found: ' + t.selector : 'Missing element: ' + t.selector;
        } else if (t.type === 'dimensions_nonzero') {
          var dimEl = safeQuery(t.selector);
          if (!dimEl) {
            passed = false;
            detail = 'Missing element: ' + t.selector;
          } else {
            var rect = dimEl.getBoundingClientRect();
            passed = rect.width > 0 && rect.height > 0;
            detail = passed
              ? Math.round(rect.width) + 'x' + Math.round(rect.height) + 'px'
              : 'Element has zero bounding box (' + Math.round(rect.width) + 'x' + Math.round(rect.height) + ')';
          }
        } else if (t.type === 'text_contains') {
          var txtEl = safeQuery(t.selector);
          var actual = txtEl ? (txtEl.textContent || '') : '';
          var needle = String(t.expectedText || '').toLowerCase();
          passed = !!txtEl && actual.toLowerCase().indexOf(needle) !== -1;
          detail = passed ? 'Matched text "' + t.expectedText + '"' : 'Expected text "' + t.expectedText + '" not found in ' + t.selector;
        } else if (t.type === 'click_updates_dom') {
          var btn = safeQuery(t.selector);
          var outTarget = t.targetSelector ? safeQuery(t.targetSelector) : document.body;
          if (!btn || !outTarget) {
            passed = false;
            detail = 'Missing click trigger or target element (' + t.selector + ')';
          } else if (btn.disabled && t.id && t.id.indexOf('rt_btn_click_') === 0) {
            passed = true;
            detail = 'Control starts disabled until state changes (skipped click probe)';
          } else {
            var errsBeforeClick = runtimeErrors.length;
            var beforeSnap = snapshotInteractiveState(outTarget, btn);
            btn.click();
            var afterSnap = snapshotInteractiveState(outTarget, btn);
            var hadNewErr = runtimeErrors.length > errsBeforeClick;
            var changed = afterSnap !== beforeSnap;
            if (hadNewErr) {
              passed = false;
              detail = 'Click threw a runtime error';
            } else if (t.expectedText) {
              passed = (outTarget.textContent || '').toLowerCase().indexOf(t.expectedText.toLowerCase()) !== -1;
              detail = passed ? 'Click updated expected text' : 'Expected text "' + t.expectedText + '" missing after click';
            } else if (t.strictDomChange !== false || t.targetSelector) {
              passed = changed;
              detail = passed ? 'Click updated DOM/UI state cleanly' : 'Click had no observable effect on DOM or UI state (unwired button?)';
            } else {
              passed = true;
              detail = changed ? 'Click updated UI state cleanly' : 'Click executed without runtime error';
            }
          }
        } else if (t.type === 'input_changes_output') {
          var inp = safeQuery(t.selector);
          var tgt = t.targetSelector ? safeQuery(t.targetSelector) : document.body;
          if (!inp || !tgt) {
            passed = false;
            detail = 'Missing input or target element (' + t.selector + ')';
          } else {
            var errsBeforeInp = runtimeErrors.length;
            var prevSnap = snapshotInteractiveState(tgt, inp);
            var valToSet = t.inputValue != null ? t.inputValue : 'KaalZTest';
            if (inp.tagName === 'SELECT') {
              if (inp.options && inp.options.length > 1) {
                inp.selectedIndex = inp.selectedIndex === 0 ? 1 : 0;
              }
            } else if (inp.type === 'checkbox' || inp.type === 'radio') {
              inp.checked = !inp.checked;
            } else {
              inp.value = valToSet;
            }
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
            var afterInpSnap = snapshotInteractiveState(tgt, inp);
            var valueAccepted = inp.tagName === 'SELECT' || inp.type === 'checkbox' || inp.type === 'radio' || String(inp.value) === String(valToSet);
            if (runtimeErrors.length > errsBeforeInp) {
              passed = false;
              detail = 'Input handler threw a runtime error';
            } else if (t.expectedText) {
              passed = (tgt.textContent || '').toLowerCase().indexOf(t.expectedText.toLowerCase()) !== -1;
              detail = passed ? 'Input updated output text' : 'Expected output "' + t.expectedText + '" missing';
            } else if (t.strictDomChange || t.targetSelector) {
              passed = afterInpSnap !== prevSnap;
              detail = passed ? 'Input updated output cleanly' : 'Input change did not update target output';
            } else {
              passed = valueAccepted;
              detail = valueAccepted ? 'Input updated state cleanly' : 'Input failed to accept value';
            }
          }
        }
      } catch (testErr) {
        passed = false;
        detail = 'Assertion threw: ' + (testErr && testErr.message ? testErr.message : String(testErr));
      }
      outcomes.push({
        id: t.id,
        label: t.label,
        type: t.type,
        passed: !!passed,
        detail: detail
      });
    }

    var bodyText = document.body ? (document.body.innerText || '').trim() : '';
    var canvases = document.querySelectorAll('canvas');
    var zeroSizedCanvases = 0;
    var hasUsableCanvas = false;
    for (var c = 0; c < canvases.length; c++) {
      var cr = canvases[c].getBoundingClientRect();
      if (cr.width <= 0 || cr.height <= 0) {
        zeroSizedCanvases++;
      } else {
        hasUsableCanvas = true;
      }
    }
    var visibleMedia = document.querySelectorAll('img, svg').length;
    var blankScreen = bodyText.length === 0 && !hasUsableCanvas && visibleMedia === 0;
    var horizontalOverflow = document.documentElement
      ? document.documentElement.scrollWidth > (window.innerWidth || 1280) + 16
      : false;

    var failedOutcomes = 0;
    for (var o = 0; o < outcomes.length; o++) {
      if (!outcomes[o].passed) failedOutcomes++;
    }
    var totalChecks = outcomes.length + 2;
    var failedChecks = failedOutcomes + (blankScreen ? 1 : 0) + (zeroSizedCanvases > 0 ? 1 : 0);
    var passedChecks = Math.max(0, totalChecks - failedChecks);
    var overallPass = failedChecks === 0 && runtimeErrors.length === 0;

    try {
      window.parent && window.parent.postMessage({
        type: 'kaalz:runtime-report',
        probeId: PROBE_ID,
        report: {
          executed: true,
          passed: overallPass,
          totalChecks: totalChecks,
          passedChecks: passedChecks,
          failedChecks: failedChecks,
          runtimeErrors: runtimeErrors,
          blankScreen: blankScreen,
          horizontalOverflow: horizontalOverflow,
          zeroSizedCanvases: zeroSizedCanvases,
          assertionResults: outcomes,
          summary: overallPass
            ? 'All ' + passedChecks + '/' + totalChecks + ' live browser runtime checks passed (0 console errors).'
            : (runtimeErrors.length > 0 ? runtimeErrors.length + ' runtime error(s); ' : '') + failedChecks + ' live runtime check(s) failed.',
          durationMs: Date.now() - startedAt
        }
      }, '*');
    } catch (postErr) {}
  }

  function scheduleRun() {
    setTimeout(evaluateTests, 240);
  }

  if (document.readyState === 'complete') {
    scheduleRun();
  } else {
    window.addEventListener('load', scheduleRun);
    setTimeout(evaluateTests, 2200);
  }
})();
</script>`;
}

export function injectRuntimeProbeIntoHtml(
  bundledHtml: string,
  probeId: string,
  tests: RuntimeTestAssertion[],
): string {
  const headScript = buildRuntimeErrorCaptureHeadScript([]);
  let html = bundledHtml;

  if (/<head[^>]*>/i.test(html)) {
    html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${headScript}`);
  } else if (/<html[^>]*>/i.test(html)) {
    html = html.replace(/<html[^>]*>/i, (m) => `${m}\n<head>${headScript}</head>`);
  } else {
    html = `${headScript}\n${html}`;
  }

  const ranges = extractInlinedScriptRanges(html);
  html = html.replace('__KAALZ_PROBE_SCRIPT_RANGES__', JSON.stringify(ranges));

  const probeScript = buildRuntimeProbeScript(probeId, tests);
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `${probeScript}\n</body>`);
  }
  return `${html}\n${probeScript}`;
}

function inferErrorSourceFile(
  rawSource: string,
  entryFile: string,
  jsFiles: string[] = [],
): string {
  const s = (rawSource || '').trim();
  const kaalzMatch = s.match(/^kaalz-file:\/\/(.+)$/);
  if (kaalzMatch) {
    try {
      return decodeURIComponent(kaalzMatch[1]);
    } catch {
      return kaalzMatch[1];
    }
  }
  if (!s || s === 'about:srcdoc' || s.startsWith('blob:') || s === 'console.error' || s === 'promise') {
    if (jsFiles.length === 1) return jsFiles[0];
    return entryFile;
  }
  return s;
}

export function convertRuntimeReportToIssues(
  report: RuntimeProbeReport,
  entryFile = 'index.html',
  workspaceJsFiles: string[] = [],
): VerifierIssue[] {
  if (!report.executed && !report.timedOut) return [];
  const issues: VerifierIssue[] = [];

  if (report.timedOut) {
    issues.push({
      file: workspaceJsFiles.length === 1 ? workspaceJsFiles[0] : entryFile,
      line: 1,
      severity: 'error',
      category: 'syntax',
      message:
        report.skippedReason ||
        'Live browser runtime probe timed out (possible infinite loop, blocking synchronous loop, or hung script).',
    });
  }

  if (report.blankScreen) {
    issues.push({
      file: entryFile,
      line: 1,
      severity: 'error',
      category: 'html',
      message: 'Live browser runtime rendered a blank screen (empty body text and no visible canvas/media).',
    });
  }

  if (report.zeroSizedCanvases > 0) {
    issues.push({
      file: entryFile,
      line: 1,
      severity: 'error',
      category: 'html',
      message: `Live browser runtime found ${report.zeroSizedCanvases} <canvas> element(s) with zero width or height.`,
    });
  }

  if (report.horizontalOverflow) {
    issues.push({
      file: 'css/app.css',
      line: 1,
      severity: 'warning',
      category: 'css',
      message: 'Live browser runtime detected horizontal page overflow wider than viewport.',
    });
  }

  for (const err of report.runtimeErrors) {
    const inferredFile = inferErrorSourceFile(err.source, entryFile, workspaceJsFiles);
    issues.push({
      file: inferredFile,
      line: err.line ?? 1,
      severity: 'error',
      category: 'syntax',
      message: `Live browser runtime error: ${err.message}`,
    });
  }

  for (const res of report.assertionResults) {
    if (!res.passed && res.type !== 'no_console_errors') {
      const targetFixFile =
        res.type === 'click_updates_dom' || res.type === 'input_changes_output'
          ? workspaceJsFiles.length === 1
            ? workspaceJsFiles[0]
            : entryFile
          : entryFile;
      issues.push({
        file: targetFixFile,
        line: 1,
        severity: 'error',
        category: 'checklist',
        message: `Runtime test "${res.label}" failed: ${res.detail}`,
      });
    }
  }

  return issues;
}

/**
 * Executes the bundled project inside an isolated, offscreen sandboxed <iframe>
 * (allow-scripts allow-forms allow-modals — NO allow-same-origin) to verify live DOM rendering,
 * runtime console errors, and behavioral test assertions in the user's real browser.
 */
export async function runBrowserRuntimeVerification(
  files: BundleableFile[],
  tests: RuntimeTestAssertion[],
  opts: { entryPath?: string; timeoutMs?: number } = {},
): Promise<RuntimeProbeReport> {
  const effectiveTests = tests.length > 0 ? tests : synthesizeRuntimeTests(files);
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return {
      executed: false,
      timedOut: false,
      skippedReason: 'Browser DOM is not available in this runtime environment.',
      passed: true,
      totalChecks: 0,
      passedChecks: 0,
      failedChecks: 0,
      runtimeErrors: [],
      blankScreen: false,
      horizontalOverflow: false,
      zeroSizedCanvases: 0,
      assertionResults: [],
      summary: 'Live runtime probe skipped (non-browser runtime).',
      durationMs: 0,
    };
  }

  const entryFile = opts.entryPath ?? 'index.html';
  const probeId = `kzprobe_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const bundled = bundleProjectToHtml(files, {
    entryPath: entryFile,
    injectErrorBridge: false,
    injectSourceMaps: true,
  });
  const htmlWithProbe = injectRuntimeProbeIntoHtml(bundled, probeId, effectiveTests);
  const timeoutMs = opts.timeoutMs ?? 7000;
  const startedAt = Date.now();

  return await new Promise<RuntimeProbeReport>((resolve) => {
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.position = 'fixed';
    iframe.style.left = '-10000px';
    iframe.style.top = '-10000px';
    iframe.style.width = '1280px';
    iframe.style.height = '800px';
    iframe.style.opacity = '0';
    iframe.style.pointerEvents = 'none';
    iframe.style.border = '0';

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      try {
        iframe.remove();
      } catch {
        // ignore if already detached
      }
    };

    const finish = (report: RuntimeProbeReport) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(report);
    };

    const onMessage = (ev: MessageEvent) => {
      if (
        ev.data &&
        typeof ev.data === 'object' &&
        ev.data.type === 'kaalz:runtime-report' &&
        ev.data.probeId === probeId &&
        ev.data.report
      ) {
        finish(ev.data.report as RuntimeProbeReport);
      }
    };

    window.addEventListener('message', onMessage);
    timer = setTimeout(() => {
      const timeoutMsg = `Runtime probe timed out after ${timeoutMs}ms (possible infinite loop, blocking script, or page hang).`;
      finish({
        executed: false,
        timedOut: true,
        skippedReason: timeoutMsg,
        passed: false,
        totalChecks: 1,
        passedChecks: 0,
        failedChecks: 1,
        runtimeErrors: [
          {
            message: timeoutMsg,
            source: entryFile,
            line: 1,
          },
        ],
        blankScreen: false,
        horizontalOverflow: false,
        zeroSizedCanvases: 0,
        assertionResults: [
          {
            id: 'rt_probe_timeout',
            label: 'Respond cleanly within execution timeout',
            type: 'no_console_errors',
            passed: false,
            detail: timeoutMsg,
          },
        ],
        summary: timeoutMsg,
        durationMs: Date.now() - startedAt,
      });
    }, timeoutMs);

    iframe.srcdoc = htmlWithProbe;
    (document.body ?? document.documentElement).appendChild(iframe);
  });
}
