import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectTruncation,
  mergeContinuedChunk,
  stripLeadingTrailingFences,
} from './codeTruncate.ts';
import {
  chooseNextFailoverRole,
  decideExecutionPlan,
  detectSingleFileRequest,
  detectSplitStrategy,
  enforceHtmlFirstLayerDependencies,
  estimateRunBudget,
  executeChatComplexityRoute,
  isConfusionOrReactionPrompt,
  isTrivialPrompt,
  maybeRunCeoSelfCritique,
  pickFailoverWorker,
  selectRelevantFilesForFollowup,
} from './managerAllocator.ts';
import { parseInlineMarkdown, parseMarkdownBlocks, sanitizeLinkUrl } from './markdownSafe.ts';
import {
  buildFolderTree,
  bundleProjectToHtml,
  computeLineDiff,
  detectUnstyledUtilityClasses,
  extractHtmlDomSummary,
  extractInlinedScriptRanges,
  findFileReferences,
  findJsHtmlSelectorMismatches,
  mergeFeatureSectionsStandalone,
  normalizeRepoPath,
} from './projectBundler.ts';
import { checkCrossFileConsistency, classifyFinalProjectStatus, verifyWorkspaceFiles } from './projectVerifier.ts';
import { buildZipUint8Array, crc32, decodeEntryToBytes } from './zipBuilder.ts';
import { filterActivityLogs, mergeActivityLogs } from './activityFilter.ts';
import { applySearchReplacePatches } from './patchEngine.ts';
import { buildWorkspaceSymbolMap } from './codeMap.ts';
import {
  formatLessonsPromptBlock,
  loadMemoryLessons,
  recordExecutionFailureLesson,
  recordVerificationLessons,
  saveMemoryLessons,
  selectRelevantLessons,
  type StorageLike,
} from './projectMemory.ts';
import {
  buildRuntimeProbeScript,
  convertRuntimeReportToIssues,
  injectRuntimeProbeIntoHtml,
  runBrowserRuntimeVerification,
  synthesizeRuntimeTests,
} from './runtimeVerifier.ts';

test('zipBuilder generates valid PK ZIP headers, preserves nested folders, and decodes binary assets', async () => {
  const pngDataUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  const bytes = await buildZipUint8Array(
    [
      { path: 'index.html', content: '<!doctype html><html><body>Hi</body></html>' },
      { path: 'css/app.css', content: 'body { margin: 0; color: #111; }' },
      { path: 'assets/dot.png', content: pngDataUrl, isBinary: true, mimeType: 'image/png' },
    ],
    'my-project',
  );

  // Local file header signature PK\x03\x04
  assert.equal(bytes[0], 0x50);
  assert.equal(bytes[1], 0x4b);
  assert.equal(bytes[2], 0x03);
  assert.equal(bytes[3], 0x04);

  // End of central directory signature PK\x05\x06 at bytes.length - 22
  const eocdOffset = bytes.length - 22;
  assert.equal(bytes[eocdOffset], 0x50);
  assert.equal(bytes[eocdOffset + 1], 0x4b);
  assert.equal(bytes[eocdOffset + 2], 0x05);
  assert.equal(bytes[eocdOffset + 3], 0x06);

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(dv.getUint16(eocdOffset + 8, true), 3);

  const textView = Buffer.from(bytes).toString('utf8');
  assert.equal(textView.includes('my-project/index.html'), true);
  assert.equal(textView.includes('my-project/css/app.css'), true);
  assert.equal(textView.includes('my-project/assets/dot.png'), true);

  const decodedPng = decodeEntryToBytes({ path: 'assets/dot.png', content: pngDataUrl, isBinary: true });
  assert.equal(decodedPng[0], 0x89);
  assert.equal(decodedPng[1], 0x50);
  assert.notEqual(crc32(decodedPng), 0);
});

test('projectBundler inlines relative CSS, JS, images, error bridge, and computes tree/refs/diffs', () => {
  const files = [
    {
      path: 'index.html',
      content:
        '<!doctype html><html><head><link rel="stylesheet" href="css/app.css"></head><body><img src="assets/logo.svg" alt="Logo"><script src="js/app.js"></script></body></html>',
    },
    {
      path: 'css/app.css',
      content: 'body { background: url("../assets/logo.svg"); }',
    },
    {
      path: 'js/app.js',
      content: 'console.log("ready");',
    },
    {
      path: 'assets/logo.svg',
      content: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
    },
  ];

  const bundled = bundleProjectToHtml(files, { injectErrorBridge: true });
  assert.equal(bundled.includes('data-source="css/app.css"'), true);
  assert.equal(bundled.includes('data-source="js/app.js"'), true);
  assert.equal(bundled.includes('data:image/svg+xml;charset=utf-8,'), true);
  assert.equal(bundled.includes('__kaalzErrorBridgeInstalled'), true);

  assert.deepEqual(findFileReferences(files, 'css/app.css'), ['index.html']);
  assert.deepEqual(findFileReferences(files, 'assets/logo.svg').sort(), ['css/app.css', 'index.html']);

  const tree = buildFolderTree(files, ['empty-folder']);
  assert.equal(tree[0].name, 'assets');
  assert.equal(tree.some((n) => n.name === 'empty-folder' && n.type === 'folder'), true);

  assert.equal(normalizeRepoPath('css/../js/app.js'), 'js/app.js');

  const diff = computeLineDiff('a\nb\nc', 'a\nx\nc\nd');
  assert.equal(diff.some((d) => d.type === 'del' && d.text === 'b'), true);
  assert.equal(diff.some((d) => d.type === 'add' && d.text === 'x'), true);
  assert.equal(diff.some((d) => d.type === 'add' && d.text === 'd'), true);
});

test('codeTruncate detects unclosed delimiters/HTML tags/fences and merges overlapping chunks cleanly', () => {
  assert.equal(detectTruncation('```js\nconst a = { x: 1', 'app.js').truncated, true);
  assert.equal(detectTruncation('<html><body><h1>Hi</h1>', 'index.html').truncated, true);
  assert.equal(detectTruncation('body { color: red;', 'app.css').truncated, true);
  assert.equal(detectTruncation('<html><body><script>const x = 1;</script></body></html>', 'index.html').truncated, false);
  assert.equal(detectTruncation('function ok() { return "{"; }', 'app.js').truncated, false);

  assert.equal(stripLeadingTrailingFences('```html\n<h1>Hi</h1>\n```'), '<h1>Hi</h1>');

  const part1 = 'function calc(a, b) {\n  const sum = a + b;\n  return';
  const part2 = 'const sum = a + b;\n  return sum * 2;\n}';
  const merged = mergeContinuedChunk(part1, part2);
  assert.equal(merged.includes('const sum = a + b;\n  return sum * 2;\n}'), true);

  const partialLine1 = 'const longName = "hello';
  const partialLine2 = 'const longName = "hello world";';
  assert.equal(mergeContinuedChunk(partialLine1, partialLine2), 'const longName = "hello world";');
});

test('projectVerifier detects syntax errors, duplicate DOM IDs, broken relative links, stubs, secrets, and evaluates checklists', () => {
  const brokenReport = verifyWorkspaceFiles(
    [
      {
        path: 'index.html',
        content:
          '<!doctype html><html><body><div id="hero">A</div><div id="hero">B</div><script src="js/missing.js"></script><script>const broken = ;</script></body></html>',
      },
      {
        path: 'js/app.js',
        content: '// implement later\nconst key = "gsk_12345678901234567890123456789012";',
      },
    ],
    [{ id: 'chk_1', text: 'Create calculator module with clear button', targetFile: 'js/calc.js', checked: false, passed: null }],
  );

  assert.equal(brokenReport.passed, false);
  assert.equal(brokenReport.issues.some((i) => i.category === 'html' && i.message.includes('Duplicate DOM id')), true);
  assert.equal(brokenReport.issues.some((i) => i.category === 'links' && i.message.includes('js/missing.js')), true);
  assert.equal(brokenReport.issues.some((i) => i.category === 'syntax'), true);
  assert.equal(brokenReport.issues.some((i) => i.category === 'stub'), true);
  assert.equal(brokenReport.issues.some((i) => i.category === 'security'), true);
  assert.equal(brokenReport.checklistResults[0].passed, false);

  const cleanReport = verifyWorkspaceFiles(
    [
      {
        path: 'index.html',
        content:
          '<!doctype html><html><head><title>App</title><link rel="stylesheet" href="css/app.css"></head><body><main id="app"><img src="assets/a.svg" alt="Icon"></main><script src="js/app.js"></script></body></html>',
      },
      { path: 'css/app.css', content: 'body { margin: 0; font-family: sans-serif; }' },
      { path: 'js/app.js', content: 'document.getElementById("app").dataset.ready = "1";' },
      { path: 'assets/a.svg', content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' },
    ],
    [{ id: 'chk_ok', text: 'Render application container in index.html', targetFile: 'index.html', checked: false, passed: null }],
  );
  assert.equal(cleanReport.passed, true);
  assert.equal(cleanReport.checklistResults[0].passed, true);
});

test('managerAllocator picks dynamic shapes (1x1, 1+1+1, single-file, failover, manager fallback) and estimates budget', () => {
  assert.equal(detectSingleFileRequest('Build one single-file HTML snake game'), true);
  assert.equal(detectSingleFileRequest('Create index.html, css/app.css and js/app.js multi-file site'), false);

  const smallPlan = decideExecutionPlan({
    userPrompt: 'Make a tiny tip calculator page',
    checklist: ['Tip calculator form'],
    healthyWorkers: ['worker_1', 'worker_2', 'worker_3'],
    maxConcurrency: 3,
    proposedTasks: [
      { key: 'calc', title: 'Build calculator', description: 'Tip form', targetFile: 'index.html' },
    ],
  });
  assert.equal(smallPlan.shape, 'single_worker_single_task');
  assert.equal(smallPlan.tasks.length, 1);

  const parallelPlan = decideExecutionPlan({
    userPrompt: 'Build multi-file storefront with separate CSS and JS',
    checklist: ['Hero section', 'Menu grid', 'Cart drawer'],
    healthyWorkers: ['worker_1', 'worker_2', 'worker_3'],
    maxConcurrency: 3,
    proposedTasks: [
      { key: 'html', title: 'HTML', description: 'index', workerRole: 'worker_1', targetFile: 'index.html' },
      { key: 'css', title: 'CSS', description: 'css', workerRole: 'worker_2', targetFile: 'css/app.css' },
      { key: 'js', title: 'JS', description: 'js', workerRole: 'worker_3', targetFile: 'js/app.js' },
    ],
  });
  assert.equal(parallelPlan.displayPlan.includes('Worker 1 -> index.html'), true);
  assert.equal(parallelPlan.displayPlan.includes('Worker 2 -> css/app.css'), true);
  assert.equal(parallelPlan.displayPlan.includes('Worker 3 -> js/app.js'), true);

  const singleFilePlan = decideExecutionPlan({
    userPrompt: 'Build one single-file HTML game',
    checklist: ['Canvas', 'Score', 'Restart'],
    healthyWorkers: ['worker_1', 'worker_2', 'worker_3'],
    maxConcurrency: 3,
    proposedTasks: [],
  });
  assert.equal(singleFilePlan.isSingleFileMode, true);
  assert.equal(singleFilePlan.tasks.filter((t) => t.targetFile === 'css/app.css').length, 0);

  const managerFallback = decideExecutionPlan({
    userPrompt: 'Build portfolio',
    checklist: ['Hero', 'Projects'],
    healthyWorkers: [],
    maxConcurrency: 3,
    proposedTasks: [{ key: 'p', title: 'Portfolio', description: 'Build', targetFile: 'index.html' }],
  });
  assert.equal(managerFallback.shape, 'manager_fallback');
  assert.equal(managerFallback.tasks[0].workerRole, 'manager');

  assert.equal(pickFailoverWorker('worker_2', ['worker_1', 'worker_2', 'worker_3'], { worker_1: 2, worker_2: 1, worker_3: 0 }), 'worker_3');
  assert.equal(pickFailoverWorker('worker_1', ['worker_1'], { worker_1: 1, worker_2: 0, worker_3: 0 }), 'manager');

  const budget = estimateRunBudget({
    promptLength: 200,
    isProject: true,
    isSingleFile: false,
    fileCountEstimate: 6,
    checklistCount: 5,
  });
  assert.ok(budget.estimatedInputTokens > 0);
  assert.ok(budget.warning !== null);
});

test('markdownSafe sanitizes javascript: URLs while preserving safe links and blocks', () => {
  assert.equal(sanitizeLinkUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeLinkUrl('https://example.com'), 'https://example.com');

  const tokens = parseInlineMarkdown('[Bad](javascript:alert(1)) and [Good](https://example.com)');
  assert.equal(tokens.some((t) => t.type === 'link' && t.href.startsWith('javascript:')), false);
  assert.equal(tokens.some((t) => t.type === 'link' && t.href === 'https://example.com'), true);

  const blocks = parseMarkdownBlocks('# Title\n\n- item 1\n- item 2\n\n```js\nconst a = 1;\n```');
  assert.equal(blocks[0].type, 'heading');
  assert.equal(blocks[1].type, 'list');
  assert.equal(blocks[2].type, 'code');
});

test('activityFilter strictly isolates logs per conversationId when scope is chat and merges without duplicates', () => {
  const logs = [
    {
      id: 'log_1',
      conversationId: 'conv_a',
      projectId: null,
      category: 'ceo' as const,
      level: 'info' as const,
      actor: 'CEO',
      message: 'Chat A planned',
      details: null,
      createdAt: '2026-12-01T10:00:00.000Z',
    },
    {
      id: 'log_2',
      conversationId: 'conv_b',
      projectId: null,
      category: 'worker' as const,
      level: 'info' as const,
      actor: 'Worker 1',
      message: 'Chat B built index.html',
      details: null,
      createdAt: '2026-12-01T10:05:00.000Z',
    },
    {
      id: 'log_global',
      conversationId: null,
      projectId: null,
      category: 'api' as const,
      level: 'success' as const,
      actor: 'System',
      message: 'Tested Groq API key',
      details: null,
      createdAt: '2026-12-01T10:10:00.000Z',
    },
  ];

  // Strict per-chat scope for conv_a must exclude conv_b and unscoped global logs
  const onlyChatA = filterActivityLogs(logs, { conversationId: 'conv_a', scope: 'chat' });
  assert.deepEqual(onlyChatA.map((l) => l.id), ['log_1']);

  // Strict per-chat scope with null conversationId returns nothing
  const noActiveChat = filterActivityLogs(logs, { conversationId: null, scope: 'chat' });
  assert.equal(noActiveChat.length, 0);

  // All-chats scope includes global and all chats, with category & search support
  const allApiLogs = filterActivityLogs(logs, { conversationId: 'conv_a', scope: 'all', category: 'api' });
  assert.deepEqual(allApiLogs.map((l) => l.id), ['log_global']);

  const searched = filterActivityLogs(logs, { conversationId: 'conv_b', scope: 'chat', search: 'index.html' });
  assert.deepEqual(searched.map((l) => l.id), ['log_2']);

  // Merge deduplicates and orders newest-first
  const merged = mergeActivityLogs([logs[0], logs[2]], [logs[0], logs[1]]);
  assert.deepEqual(merged.map((l) => l.id), ['log_global', 'log_2', 'log_1']);
});

test('projectBundler renders helpful diagnostic card instead of broken script injection when React/TSX/Node project lacks index.html', () => {
  const tsxHtml = bundleProjectToHtml(
    [
      { path: 'frontend/src/App.tsx', content: 'export default function App() { return <div>Titan X</div>; }' },
      { path: 'server/index.js', content: 'const express = require("express");' },
    ],
    { titleFallback: 'Project Titan X' },
  );
  assert.equal(tsxHtml.includes('React / TypeScript source files'), true);
  assert.equal(tsxHtml.includes('Make this project runnable in browser preview with index.html, css/app.css, and js/app.js'), true);
  assert.equal(tsxHtml.includes('require("express")'), false);

  const nodeModuleHtml = bundleProjectToHtml(
    [{ path: 'src/app.js', content: 'import express from "express";\nexport const ok = true;' }],
    { titleFallback: 'API Backend' },
  );
  assert.equal(nodeModuleHtml.includes('Node.js / ES module backend files'), true);
  assert.equal(nodeModuleHtml.includes('import express from "express"'), false);
});

test('Change 6: projectVerifier detects expanded secret literals and stub/FIXME markers', () => {
  const report = verifyWorkspaceFiles([
    {
      path: 'index.html',
      content: '<!doctype html><html><body><p>Feature coming soon for dashboard</p></body></html>',
    },
    {
      path: 'js/app.js',
      content: [
        '// FIXME wire real billing endpoint',
        'const sample = "sample data placeholder";',
        'const aws = "AKIA1234567890ABCDEF";',
        'const stripe = "sk_live_abcdefghijklmnopqrstuvwx";',
        'const hdr = "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";',
        'const slack = "xoxb-1234567890-abcdefghi";',
      ].join('\n'),
    },
  ]);

  const secMessages = report.issues.filter((i) => i.category === 'security').map((i) => i.message);
  assert.equal(secMessages.some((m) => m.includes('AWS')), true);
  assert.equal(secMessages.some((m) => m.includes('Stripe')), true);
  assert.equal(secMessages.some((m) => m.includes('Bearer')), true);
  assert.equal(secMessages.some((m) => m.includes('Slack')), true);

  const stubMessages = report.issues.filter((i) => i.category === 'stub').map((i) => i.message);
  assert.equal(stubMessages.some((m) => m.includes('coming soon')), true);
  assert.equal(stubMessages.some((m) => m.includes('sample data')), true);
  assert.equal(stubMessages.some((m) => m.includes('FIXME')), true);
});

test('Change 3: trivial chat routing skips Manager and 3-Worker fan-out while standard mode executes full fan-out', async () => {
  const called: string[] = [];
  const trivialRes = await executeChatComplexityRoute({
    isProjectMode: false,
    complexity: 'trivial',
    directReply: '2 + 2 = 4.',
    runDirectAnswer: async () => {
      called.push('ceo_direct');
      return '2 + 2 = 4.';
    },
    runFullWorkerFanout: async () => {
      called.push('manager', 'worker_1', 'worker_2', 'worker_3');
      return 'Full answer';
    },
  });
  assert.equal(trivialRes.skippedFanout, true);
  assert.equal(trivialRes.text, '2 + 2 = 4.');
  assert.deepEqual(called, []);

  const standardCalled: string[] = [];
  const standardRes = await executeChatComplexityRoute({
    isProjectMode: false,
    complexity: 'standard',
    runDirectAnswer: async () => {
      standardCalled.push('ceo_direct');
      return 'Direct';
    },
    runFullWorkerFanout: async () => {
      standardCalled.push('manager', 'worker_1', 'worker_2', 'worker_3');
      return 'Synthesized answer';
    },
  });
  assert.equal(standardRes.skippedFanout, false);
  assert.deepEqual(standardCalled, ['manager', 'worker_1', 'worker_2', 'worker_3']);
});

test('Change 1: feature-based splitting vs layer splitting, section merge priority order, and mismatched ID detection', () => {
  assert.equal(
    detectSplitStrategy({
      userPrompt: 'Build a clean calculator page',
      checklist: ['Numeric keypad', 'Equals calculation'],
    }),
    'layer',
  );
  assert.equal(
    detectSplitStrategy({
      userPrompt: 'Build SaaS web app with auth + analytics dashboard + user settings',
      checklist: ['Login & auth flow', 'Analytics dashboard charts', 'Settings preferences panel'],
    }),
    'feature',
  );

  const featurePlan = decideExecutionPlan({
    userPrompt: 'Build app with auth + dashboard + settings',
    checklist: ['Auth panel', 'Dashboard metrics', 'Settings panel'],
    splitStrategy: 'feature',
    healthyWorkers: ['worker_1', 'worker_2', 'worker_3'],
    maxConcurrency: 3,
    proposedTasks: [],
  });
  assert.equal(featurePlan.splitStrategy, 'feature');
  assert.equal(featurePlan.tasks.some((t) => t.mergeFeatureSlice === true), true);

  const merged = mergeFeatureSectionsStandalone(
    [
      {
        name: 'Settings',
        priority: 60,
        rawContent: [
          '<!-- KAALZ_FEATURE_HTML_START: Settings -->',
          '<section id="settings-panel"><button id="save-settings">Save</button></section>',
          '<!-- KAALZ_FEATURE_HTML_END -->',
          '/* KAALZ_FEATURE_CSS_START: Settings */',
          '#settings-panel { padding: 12px; }',
          '/* KAALZ_FEATURE_CSS_END */',
          '// KAALZ_FEATURE_JS_START: Settings',
          'document.getElementById("save-settings").addEventListener("click", () => {});',
          'document.getElementById("ghost-missing-btn").textContent = "Broken";',
          '// KAALZ_FEATURE_JS_END',
        ].join('\n'),
      },
      {
        name: 'Auth Hero',
        priority: 95,
        rawContent: [
          '<!-- KAALZ_FEATURE_HTML_START: Auth Hero -->',
          '<section id="auth-panel"><form id="login-form"></form></section>',
          '<!-- KAALZ_FEATURE_HTML_END -->',
        ].join('\n'),
      },
    ],
    { title: 'Feature Portal' },
  );

  // Priority order: Auth Hero (95) precedes Settings (60)
  assert.ok(merged.html.indexOf('Auth Hero') < merged.html.indexOf('Settings'));
  assert.equal(merged.crossCheckIssues.length, 1);
  assert.equal(merged.crossCheckIssues[0].message.includes('ghost-missing-btn'), true);

  // Cross-check issues feed cleanly into verifyWorkspaceFiles
  const verified = verifyWorkspaceFiles(
    [
      { path: 'index.html', content: merged.html },
      { path: 'css/app.css', content: merged.css },
      { path: 'js/app.js', content: merged.js },
    ],
    [],
    merged.crossCheckIssues,
  );
  assert.equal(verified.passed, false);
  assert.equal(verified.issues.some((i) => i.message.includes('ghost-missing-btn')), true);
  assert.deepEqual(findJsHtmlSelectorMismatches(merged.html, 'document.getElementById("save-settings");'), []);
});

test('Change 5: selectRelevantFilesForFollowup retains explicitly named file with 0 keyword overlap among >6 files', () => {
  const workspaceFiles = [
    { path: 'index.html', content: '<html><header class="hero">Portfolio Hero Header</header></html>' },
    { path: 'css/app.css', content: '.hero { background: #111; color: #fff; padding: 24px; }' },
    { path: 'css/theme.css', content: ':root { --hero-bg: #222; } .hero-btn { color: red; }' },
    { path: 'js/app.js', content: 'function initHeroHeader() { console.log("hero"); }' },
    { path: 'js/nav.js', content: 'function renderHeaderMenu() { return true; }' },
    { path: 'js/footer.js', content: 'function renderFooter() { return true; }' },
    { path: 'js/utils.js', content: 'function formatHeaderTitle(s) { return s.trim(); }' },
    { path: 'data/rates.json', content: '{"usd": 1, "eur": 0.9}' }, // 0 overlap with "hero header styling"
  ];

  const picked = selectRelevantFilesForFollowup(
    'Update the hero header styling and also inspect data/rates.json',
    workspaceFiles,
    6,
  );
  assert.equal(picked.selectedFiles.length, 6);
  assert.equal(picked.explicitlyNamedPaths.includes('data/rates.json'), true);
  assert.equal(picked.selectedFiles.some((f) => f.path === 'data/rates.json'), true);
});

test('Change 2: structured checklist checks pass/fail deterministically, fall back per item cleanly, and keep "none" word-overlap intact', () => {
  const files = [
    {
      path: 'index.html',
      content:
        '<!doctype html><html><body><header data-theme="dark"><h1>Kaal Store</h1></header><button id="checkout-btn">Buy Now</button></body></html>',
    },
    {
      path: 'js/app.js',
      content: 'function handleCheckout() { return true; }',
    },
  ];

  const report = verifyWorkspaceFiles(files, [
    {
      id: 'c_elem_pass',
      text: 'Checkout button present',
      targetFile: 'index.html',
      check: { type: 'element_exists', selector: '#checkout-btn' },
      checked: false,
      passed: null,
    },
    {
      id: 'c_attr_pass',
      text: 'Dark theme header attribute',
      targetFile: 'index.html',
      check: { type: 'attribute_present', selector: 'header', attribute: 'data-theme' },
      checked: false,
      passed: null,
    },
    {
      id: 'c_js_pass',
      text: 'Checkout JS handler declared',
      targetFile: 'js/app.js',
      check: { type: 'js_identifier_exists', identifier: 'handleCheckout' },
      checked: false,
      passed: null,
    },
    {
      id: 'c_fail',
      text: 'Missing sidebar navigation',
      targetFile: 'index.html',
      check: { type: 'element_exists', selector: '#missing-sidebar' },
      checked: false,
      passed: null,
    },
    {
      id: 'c_fallback',
      text: 'Checkout handler works cleanly',
      targetFile: 'nonexistent.html',
      check: { type: 'element_exists', selector: '#hero' }, // targetFile missing -> per-item word-overlap fallback
      checked: false,
      passed: null,
    },
    {
      id: 'c_none',
      text: 'Include Kaal Store dark header',
      targetFile: 'index.html',
      check: { type: 'none' },
      checked: false,
      passed: null,
    },
  ]);

  assert.equal(report.checklistResults.find((c) => c.id === 'c_elem_pass')?.passed, true);
  assert.equal(report.checklistResults.find((c) => c.id === 'c_attr_pass')?.passed, true);
  assert.equal(report.checklistResults.find((c) => c.id === 'c_js_pass')?.passed, true);
  assert.equal(report.checklistResults.find((c) => c.id === 'c_fail')?.passed, false);
  // Missing targetFile falls back cleanly to word overlap (index/js contains "checkout", "handler") without throwing
  assert.equal(report.checklistResults.find((c) => c.id === 'c_fallback')?.checked, true);
  assert.equal(report.checklistResults.find((c) => c.id === 'c_none')?.passed, true);
});

test('Change 4: classifyFinalProjectStatus distinguishes COMPLETED_WITH_WARNINGS from FAILED', () => {
  // Non-essential secondary file error while index.html & structured checks pass -> COMPLETED_WITH_WARNINGS
  const minorReport = verifyWorkspaceFiles(
    [
      {
        path: 'index.html',
        content: '<!doctype html><html><body><main id="app">Ready</main><script src="js/app.js"></script></body></html>',
      },
      { path: 'js/app.js', content: 'const ready = true;' },
      { path: 'js/optional-widget.js', content: 'const broken = ;' },
    ],
    [
      {
        id: 'c1',
        text: 'Main app element exists',
        targetFile: 'index.html',
        check: { type: 'element_exists', selector: '#app' },
        checked: false,
        passed: null,
      },
    ],
  );
  const partialDecision = classifyFinalProjectStatus({
    report: minorReport,
    failedTaskCount: 0,
    unrecoveredTaskCount: 0,
    totalTaskCount: 3,
    ceoVerdict: 'reject',
    hasIndexHtml: true,
  });
  assert.equal(partialDecision.status, 'COMPLETED_WITH_WARNINGS');
  assert.equal(partialDecision.verificationStatus, 'passed');
  assert.equal(partialDecision.remainingWarnings.some((w) => w.includes('optional-widget.js')), true);

  // Unmet structured check -> FAILED
  const unmetStructuredReport = verifyWorkspaceFiles(
    [{ path: 'index.html', content: '<!doctype html><html><body><div>Hello</div></body></html>' }],
    [
      {
        id: 'c_req',
        text: 'Required app container',
        targetFile: 'index.html',
        check: { type: 'element_exists', selector: '#app' },
        checked: false,
        passed: null,
      },
    ],
  );
  const unmetStructuredDecision = classifyFinalProjectStatus({
    report: unmetStructuredReport,
    failedTaskCount: 0,
    unrecoveredTaskCount: 0,
    totalTaskCount: 1,
    ceoVerdict: 'reject',
    hasIndexHtml: true,
  });
  assert.equal(unmetStructuredDecision.status, 'FAILED');

  // Critical error directly inside index.html -> FAILED
  const criticalReport = verifyWorkspaceFiles([
    {
      path: 'index.html',
      content: '<!doctype html><html><body><script>const broken = ;</script></body></html>',
    },
  ]);
  const failedDecision = classifyFinalProjectStatus({
    report: criticalReport,
    failedTaskCount: 0,
    unrecoveredTaskCount: 0,
    totalTaskCount: 1,
    ceoVerdict: 'reject',
    hasIndexHtml: true,
  });
  assert.equal(failedDecision.status, 'FAILED');
});

test('Change 7: maybeRunCeoSelfCritique runs only when mode === project and objectives > 3, with safe fallback on bad JSON', async () => {
  let critiqueCalls = 0;
  const skippedSmall = await maybeRunCeoSelfCritique({
    mode: 'project',
    objectivesCount: 3,
    draftPlan: { checklist: ['a', 'b', 'c'] },
    runCritiqueCall: async () => {
      critiqueCalls++;
      return '{"checklist":["refined"]}';
    },
    parsePlan: (r) => JSON.parse(r),
  });
  assert.equal(skippedSmall.critiqued, false);
  assert.equal(critiqueCalls, 0);

  const refinedComplex = await maybeRunCeoSelfCritique({
    mode: 'project',
    objectivesCount: 4,
    draftPlan: { checklist: ['a', 'b', 'c', 'd'] },
    runCritiqueCall: async () => {
      critiqueCalls++;
      return '{"checklist":["a","b","c","d","edge-case validation"]}';
    },
    parsePlan: (r) => JSON.parse(r),
  });
  assert.equal(critiqueCalls, 1);
  assert.equal(refinedComplex.critiqued, true);
  assert.equal(refinedComplex.plan.checklist?.length, 5);

  const fallbackOnBadJson = await maybeRunCeoSelfCritique({
    mode: 'project',
    objectivesCount: 5,
    draftPlan: { checklist: ['1', '2', '3', '4', '5'] },
    runCritiqueCall: async () => 'not json at all',
    parsePlan: (r) => {
      try {
        return JSON.parse(r);
      } catch {
        return null;
      }
    },
  });
  assert.equal(fallbackOnBadJson.critiqued, false);
  assert.equal(fallbackOnBadJson.plan.checklist?.length, 5);
});

test('Zero-CDN offline utility shim, SVG sizing guard, localStorage sandbox fallback, and DOM summary extraction', () => {
  const twHtml = `<!doctype html><html><head><link rel="stylesheet" href="css/app.css"></head>
  <body class="bg-slate-50 text-slate-900">
    <header class="max-w-7xl mx-auto px-4 flex justify-between items-center">
      <svg class="w-6 h-6 text-indigo-600" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>
      <button id="menuBtn" class="md:hidden bg-indigo-600 text-white rounded-lg p-2">Menu</button>
    </header>
  </body></html>`;

  const domSummary = extractHtmlDomSummary(twHtml);
  assert.deepEqual(domSummary.ids, ['menuBtn']);
  assert.equal(domSummary.classes.includes('max-w-7xl'), true);
  assert.equal(domSummary.classes.includes('w-6'), true);

  const detectRes = detectUnstyledUtilityClasses(twHtml, '.custom-only { color: red; }');
  assert.equal(detectRes.hasTailwindScript, false);
  assert.equal(detectRes.hasUtilityCssRules, false);
  assert.equal(detectRes.tailwindClassCount >= 4, true);

  const bundled = bundleProjectToHtml(
    [
      { path: 'index.html', content: twHtml },
      { path: 'css/app.css', content: '.custom-only { color: red; }' },
    ],
    { injectErrorBridge: true },
  );

  // Injects offline utility CSS shim & safe sandbox storage bridge
  assert.equal(bundled.includes('data-source="kaalz-utility-fallback"'), true);
  assert.equal(bundled.includes('.bg-slate-50'), true);
  assert.equal(bundled.includes('.max-w-7xl'), true);
  assert.equal(bundled.includes('.w-6 { width: 1.5rem; }'), true);
  assert.equal(bundled.includes('svg:not([width]):not([class*="w-"])'), true);
  assert.equal(bundled.includes('makeMemStore'), true);

  const gradHtml = `<!doctype html><html><body class="flex items-center max-w-7xl mx-auto px-4 py-4">
    <section class="bg-gradient-to-b from-indigo-50 via-white to-white">
      <span class="from-indigo-600 to-violet-600 bg-gradient-to-r bg-clip-text text-transparent">Gradient</span>
    </section>
  </body></html>`;
  const gradBundled = bundleProjectToHtml([{ path: 'index.html', content: gradHtml }], { injectErrorBridge: false });
  assert.equal(gradBundled.includes('--tw-gradient-via: initial'), true);
  assert.ok(gradBundled.indexOf('.bg-gradient-to-r') < gradBundled.indexOf('.via-white'));
  assert.ok(gradBundled.indexOf('.bg-gradient-to-r') < gradBundled.indexOf('.from-indigo-600'));
});

test('isTrivialPrompt, enforceHtmlFirstLayerDependencies, and checkCrossFileConsistency work deterministically', () => {
  assert.equal(isTrivialPrompt('hi'), true);
  assert.equal(isTrivialPrompt('Assalam o alaikum'), true);
  assert.equal(isTrivialPrompt('what is 2+2?'), true);
  assert.equal(isTrivialPrompt('Build a modern SaaS website with pricing and contact form'), false);

  const enforced = enforceHtmlFirstLayerDependencies(
    [
      { key: 'html', title: 'HTML', description: 'markup', targetFile: 'index.html', dependsOnKeys: [] },
      { key: 'css', title: 'CSS', description: 'styles', targetFile: 'css/app.css', dependsOnKeys: [] },
      { key: 'js', title: 'JS', description: 'logic', targetFile: 'js/app.js', dependsOnKeys: [] },
    ],
    false,
    false,
  );
  assert.deepEqual(enforced.find((t) => t.key === 'css')?.dependsOnKeys, ['html']);
  assert.deepEqual(enforced.find((t) => t.key === 'js')?.dependsOnKeys, ['html']);

  const crossIssues = checkCrossFileConsistency([
    {
      path: 'index.html',
      content: '<!doctype html><html><body class="bg-slate-50 max-w-7xl mx-auto px-4 flex"><div id="realBox">Hi</div></body></html>',
    },
    {
      path: 'css/app.css',
      content: '.unrelated { color: red; }',
    },
    {
      path: 'js/app.js',
      content: 'document.getElementById("ghostMissingBtn").addEventListener("click", () => {});',
    },
  ]);
  assert.equal(crossIssues.some((i) => i.file === 'js/app.js' && i.message.includes('ghostMissingBtn')), true);
  assert.equal(crossIssues.some((i) => i.file === 'index.html' && i.category === 'css'), true);
});

test('patchEngine applies multi-hunk SEARCH/REPLACE patches, tolerates indentation, and falls back safely', () => {
  const original = [
    '<header class="hero">',
    '  <h1 id="title">Old Title</h1>',
    '</header>',
    '<main>',
    '  <button id="go">Run</button>',
    '</main>',
  ].join('\n');

  const patchResponse = [
    '<<<SEARCH',
    '<h1 id="title">Old Title</h1>',
    '===',
    '<h1 id="title">New Shiny Title</h1>',
    '>>>REPLACE',
    '',
    '<<<SEARCH',
    '<button id="go">Run</button>', // intentionally unindented to test trimmed fallback
    '===',
    '  <button id="go">Launch Now</button>',
    '>>>REPLACE',
  ].join('\n');

  const applied = applySearchReplacePatches(original, patchResponse);
  assert.equal(applied.usedPatchMode, true);
  assert.equal(applied.appliedCount, 2);
  assert.equal(applied.failedCount, 0);
  assert.equal(applied.content.includes('New Shiny Title'), true);
  assert.equal(applied.content.includes('Launch Now'), true);

  // When patch hunk fails completely, preserve original rather than corrupting file
  const missed = applySearchReplacePatches(
    original,
    '<<<SEARCH\nnonexistent line xyz\n===\nreplacement\n>>>REPLACE',
  );
  assert.equal(missed.usedPatchMode, true);
  assert.equal(missed.appliedCount, 0);
  assert.equal(missed.failedCount, 1);
  assert.equal(missed.content, original);

  // Plain full-file output without SEARCH markers passes through directly
  const fullReplace = applySearchReplacePatches(original, '<html><body>Clean Full File</body></html>');
  assert.equal(fullReplace.usedPatchMode, false);
  assert.equal(fullReplace.content, '<html><body>Clean Full File</body></html>');
});

test('codeMap builds compact symbol maps exposing IDs, JS functions, and EOF code beyond 2200 chars', () => {
  const paddingComment = `/* ${'x'.repeat(3000)} */\n`;
  const files = [
    {
      path: 'index.html',
      content: `<!doctype html><html><head><title>Analytics</title></head><body>${paddingComment}<main id="rootApp"><button id="btnLate">Go</button></main><script src="js/app.js"></script></body></html>`,
    },
    {
      path: 'js/app.js',
      content: `function initFirst() {}\n${paddingComment}\nfunction handleLateFooterAction() { document.getElementById("btnLate").addEventListener("click", () => {}); }`,
    },
  ];

  const symbolMap = buildWorkspaceSymbolMap(files, 8000);
  assert.equal(symbolMap.includes('btnLate'), true);
  assert.equal(symbolMap.includes('handleLateFooterAction'), true);
  assert.equal(symbolMap.includes('Event Listeners: click'), true);
});

test('projectMemory records deduplicated lessons, caps size, and formats relevant prompt guardrails', () => {
  const storeMap = new Map<string, string>();
  const mockStorage: StorageLike = {
    getItem: (k) => storeMap.get(k) ?? null,
    setItem: (k, v) => {
      storeMap.set(k, v);
    },
  };

  recordVerificationLessons(
    [
      { file: 'index.html', line: 12, severity: 'error', category: 'html', message: 'Duplicate DOM id "card"' },
      { file: 'js/app.js', line: 5, severity: 'error', category: 'html', message: 'JS references missing DOM id "#saveBtn"' },
    ],
    {
      executed: true,
      passed: false,
      totalChecks: 2,
      passedChecks: 1,
      failedChecks: 1,
      runtimeErrors: [{ message: 'TypeError: Cannot read properties of null', source: 'js/app.js', line: 9 }],
      blankScreen: true,
      horizontalOverflow: false,
      zeroSizedCanvases: 1,
      assertionResults: [],
      summary: 'failed',
      durationMs: 25,
    },
    mockStorage,
  );

  // Record duplicate again -> count increments without duplicating entry
  recordVerificationLessons(
    [{ file: 'index.html', line: 12, severity: 'error', category: 'html', message: 'Duplicate DOM id "card"' }],
    null,
    mockStorage,
  );

  const loaded = loadMemoryLessons(mockStorage);
  assert.equal(loaded.find((l) => l.pattern === 'duplicate-dom-id')?.count, 2);
  const jsRelevant = selectRelevantLessons('Fix js/app.js runtime click bug', 4, mockStorage);
  const jsFormatted = formatLessonsPromptBlock(jsRelevant);
  assert.equal(jsFormatted.includes('LEARNED GUARDRAILS'), true);
  assert.equal(jsFormatted.includes('Guard DOM element lookups'), true);
  assert.equal(jsFormatted.includes('getElementById'), true);

  const htmlRelevant = selectRelevantLessons('Fix index.html duplicate card layout', 5, mockStorage);
  const htmlFormatted = formatLessonsPromptBlock(htmlRelevant);
  assert.equal(htmlFormatted.includes('unique semantic IDs'), true);
});

test('runtimeVerifier synthesizes behavioral tests, generates syntactically valid JS probe, converts errors, and skips safely in Node', async () => {
  const files = [
    {
      path: 'index.html',
      content:
        '<!doctype html><html><body><main id="app"><input id="taskInput" /><button id="addBtn">Add</button><canvas id="chart"></canvas></main><script src="js/app.js"></script></body></html>',
    },
    {
      path: 'js/app.js',
      content: 'document.getElementById("addBtn").addEventListener("click", () => {});',
    },
  ];

  const synthesized = synthesizeRuntimeTests(files, [
    {
      id: 'c1',
      text: 'Render main app container',
      targetFile: 'index.html',
      check: { type: 'element_exists', selector: '#app' },
      checked: false,
      passed: null,
    },
  ]);

  assert.equal(synthesized.some((t) => t.type === 'no_console_errors'), true);
  assert.equal(synthesized.some((t) => t.selector === '#app'), true);
  assert.equal(synthesized.some((t) => t.selector === '#addBtn'), true);
  assert.equal(synthesized.some((t) => t.selector === 'canvas'), true);

  const probeTag = buildRuntimeProbeScript('probe_123', synthesized);
  const innerJs = probeTag.replace(/^<script[^>]*>\s*/i, '').replace(/\s*<\/script>$/i, '');
  // Must parse as valid ES5 JavaScript cleanly
  assert.doesNotThrow(() => new Function(innerJs));

  const html = injectRuntimeProbeIntoHtml('<html><body><h1>Hi</h1></body></html>', 'probe_123', synthesized);
  assert.equal(html.includes('kaalz-runtime-probe'), true);
  assert.equal(html.indexOf('kaalz-runtime-probe') < html.indexOf('</body>'), true);

  const issues = convertRuntimeReportToIssues({
    executed: true,
    passed: false,
    totalChecks: 4,
    passedChecks: 1,
    failedChecks: 3,
    runtimeErrors: [{ message: 'ReferenceError: foo is not defined', source: 'js/app.js', line: 14 }],
    blankScreen: true,
    horizontalOverflow: true,
    zeroSizedCanvases: 1,
    assertionResults: [{ id: 'a1', label: 'Add button works', type: 'click_updates_dom', passed: false, detail: 'No change' }],
    summary: 'Failed',
    durationMs: 120,
  });

  assert.equal(issues.some((i) => i.file === 'index.html' && i.message.includes('blank screen')), true);
  assert.equal(issues.some((i) => i.file === 'index.html' && i.message.includes('<canvas>')), true);
  assert.equal(issues.some((i) => i.file === 'js/app.js' && i.line === 14), true);
  assert.equal(issues.some((i) => i.category === 'checklist' && i.message.includes('Add button works')), true);

  // Under Node.js without document, skips safely without failing
  const nodeRes = await runBrowserRuntimeVerification(files, synthesized);
  assert.equal(nodeRes.executed, false);
  assert.equal(nodeRes.timedOut, false);
  assert.equal(nodeRes.passed, true);
});

test('runtimeVerifier A1/A4/A6: timeout becomes blocking issue, multi-control tests synthesize cleanly, and script sources resolve to workspace files', () => {
  // A1: Timed-out probe report MUST emit a blocking error issue, never silent pass
  const timeoutIssues = convertRuntimeReportToIssues(
    {
      executed: false,
      timedOut: true,
      skippedReason: 'Runtime probe timed out after 7000ms (possible infinite loop).',
      passed: false,
      totalChecks: 1,
      passedChecks: 0,
      failedChecks: 1,
      runtimeErrors: [],
      blankScreen: false,
      horizontalOverflow: false,
      zeroSizedCanvases: 0,
      assertionResults: [],
      summary: 'Timed out',
      durationMs: 7000,
    },
    'index.html',
    ['js/app.js'],
  );
  assert.equal(timeoutIssues.length >= 1, true);
  assert.equal(timeoutIssues[0].severity, 'error');
  assert.equal(timeoutIssues[0].file, 'js/app.js');

  // A6: Source Attribution resolves kaalz-file:// paths and ambiguous about:srcdoc when single JS exists
  const mappedIssues = convertRuntimeReportToIssues(
    {
      executed: true,
      timedOut: false,
      passed: false,
      totalChecks: 2,
      passedChecks: 1,
      failedChecks: 1,
      runtimeErrors: [
        { message: 'ReferenceError: x is not defined', source: 'kaalz-file://js/app.js', line: 19 },
        { message: 'TypeError: null target', source: 'about:srcdoc', line: 7 },
      ],
      blankScreen: false,
      horizontalOverflow: false,
      zeroSizedCanvases: 0,
      assertionResults: [],
      summary: 'Errors',
      durationMs: 90,
    },
    'index.html',
    ['js/app.js'],
  );
  assert.equal(mappedIssues.some((i) => i.file === 'js/app.js' && i.line === 19), true);
  assert.equal(mappedIssues.some((i) => i.file === 'js/app.js' && i.line === 7), true);

  // A6: Bundle source maps emit //# sourceURL only when injectSourceMaps/injectErrorBridge is true
  const workspace = [
    {
      path: 'index.html',
      content:
        '<!doctype html><html><body><header><nav>Nav</nav></header><main id="app"><input id="q" /><input id="tag" /><button id="btnAdd">Add</button><button id="btnFilter">Filter</button><button id="btnReset">Reset</button><button id="btnExport">Export</button></main><script src="js/app.js"></script></body></html>',
    },
    {
      path: 'js/app.js',
      content: 'function runApp() {\n  return 42;\n}\nrunApp();',
    },
  ];
  const cleanBundle = bundleProjectToHtml(workspace);
  assert.equal(cleanBundle.includes('kaalz-file://'), false);

  const previewBundle = bundleProjectToHtml(workspace, { injectErrorBridge: true });
  const bridgeMatch = previewBundle.match(/<script data-source="kaalz-error-bridge">([\s\S]*?)<\/script>/i);
  assert.equal(Boolean(bridgeMatch && bridgeMatch[1]), true);
  assert.doesNotThrow(() => new Function(bridgeMatch![1]));

  const probeBundle = bundleProjectToHtml(workspace, { injectSourceMaps: true });
  assert.equal(probeBundle.includes('//# sourceURL=kaalz-file://js/app.js'), true);
  const ranges = extractInlinedScriptRanges(probeBundle);
  assert.equal(ranges.some((r) => r.file === 'js/app.js' && r.startLine >= 1 && r.endLine >= r.startLine), true);

  // A4: Synthesizes up to 3 safe buttons (skipping Reset), 2 inputs, and landmark checks
  const richTests = synthesizeRuntimeTests(workspace);
  const clickTests = richTests.filter((t) => t.type === 'click_updates_dom');
  assert.equal(clickTests.length, 2);
  assert.equal(clickTests.every((t) => t.strictDomChange === true), true);
  assert.equal(richTests.some((t) => t.selector === '#btnReset'), false);
  assert.equal(richTests.filter((t) => t.type === 'input_changes_output').length, 2);
  assert.equal(richTests.some((t) => t.selector === 'header, nav'), true);

  const injectedHead = injectRuntimeProbeIntoHtml(probeBundle, 'probe_a4', richTests);
  assert.equal(injectedHead.includes('__kaalzEarlyProbeErrors'), true);
});

test('patchEngine A2/A3 rejects ambiguous duplicate search targets and reports partial failure counts', () => {
  const duplicateSource = [
    '<div>',
    '  <button class="btn">Save</button>',
    '</div>',
    '<div>',
    '  <button class="btn">Save</button>',
    '</div>',
  ].join('\n');

  const ambiguous = applySearchReplacePatches(
    duplicateSource,
    '<<<SEARCH\n  <button class="btn">Save</button>\n===\n  <button class="btn">Update</button>\n>>>REPLACE',
  );
  assert.equal(ambiguous.usedPatchMode, true);
  assert.equal(ambiguous.appliedCount, 0);
  assert.equal(ambiguous.failedCount, 1);
  assert.equal(/multiple locations/i.test(ambiguous.errors[0] ?? ''), true);
  assert.equal(ambiguous.content, duplicateSource);

  const partial = applySearchReplacePatches(
    'line1\nline2\nline3',
    '<<<SEARCH\nline1\n===\nLINE_ONE\n>>>REPLACE\n<<<SEARCH\nmissing_line\n===\nFAIL\n>>>REPLACE',
  );
  assert.equal(partial.appliedCount, 1);
  assert.equal(partial.failedCount, 1);
  assert.equal(partial.errors.length, 1);
});

test('codeMap B.3 lexical parser extracts multi-line arrows, destructured bindings, and class methods without string false positives', () => {
  const files = [
    {
      path: 'js/game.js',
      content: [
        'const fake = "function fakeInsideString() {}";',
        '/* function fakeInsideComment() {} */',
        'const renderFrame = (',
        '  ctx,',
        '  score',
        ') => {',
        '  return score;',
        '};',
        'const { playerName, highScore: topScore } = loadState();',
        'class GameEngine {',
        '  async stepTick(dt) {',
        '    return dt;',
        '  }',
        '}',
      ].join('\n'),
    },
  ];
  const map = buildWorkspaceSymbolMap(files, 8000);
  const symbolLine = map.split('\n').find((l) => l.startsWith('Symbols:')) ?? '';
  assert.equal(symbolLine.includes('renderFrame'), true);
  assert.equal(symbolLine.includes('playerName'), true);
  assert.equal(symbolLine.includes('topScore'), true);
  assert.equal(symbolLine.includes('GameEngine.stepTick'), true);
  assert.equal(symbolLine.includes('fakeInsideString'), false);
  assert.equal(symbolLine.includes('fakeInsideComment'), false);
});

test('projectMemory B.2 records execution/timeout failures, scores by domain, and caps stored lessons at 60', () => {
  const storeMap = new Map<string, string>();
  const mockStorage: StorageLike = {
    getItem: (k) => storeMap.get(k) ?? null,
    setItem: (k, v) => {
      storeMap.set(k, v);
    },
  };

  recordExecutionFailureLesson('Run timed out on infinite game loop', ['Build a canvas snake game'], mockStorage);
  recordVerificationLessons(
    [{ file: 'css/app.css', line: 1, severity: 'error', category: 'css', message: 'unbacked Tailwind utility' }],
    null,
    mockStorage,
  );
  const gameLessons = selectRelevantLessons('Build a fast HTML5 canvas snake game', 2, mockStorage);
  assert.equal(gameLessons.some((l) => l.pattern === 'execution-timeout-size'), true);

  // Verify cap at 60 lessons
  const oversized = Array.from({ length: 75 }, (_, i) => ({
    id: `mem_${i}`,
    category: 'general' as const,
    domains: ['web'],
    pattern: `pat_${i}`,
    lesson: `Lesson #${i}`,
    count: i,
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  }));
  saveMemoryLessons(oversized, mockStorage);
  const reloaded = loadMemoryLessons(mockStorage);
  assert.equal(reloaded.length, 60);
});

test('isConfusionOrReactionPrompt flags short confusion reactions without blocking real build/fix prompts', () => {
  assert.equal(isConfusionOrReactionPrompt('wtf'), true);
  assert.equal(isConfusionOrReactionPrompt('kya hua?'), true);
  assert.equal(isConfusionOrReactionPrompt('pata nai kya kiya'), true);
  assert.equal(isConfusionOrReactionPrompt('why did it fail?'), true);

  assert.equal(isConfusionOrReactionPrompt('fix it'), false);
  assert.equal(isConfusionOrReactionPrompt('retry'), false);
  assert.equal(isConfusionOrReactionPrompt('add dark mode'), false);
  assert.equal(isConfusionOrReactionPrompt('Build Orbit Kanban board'), false);
});

test('chooseNextFailoverRole redistributes failed worker tasks across healthy workers then manager', () => {
  const step1 = chooseNextFailoverRole({
    failedRole: 'worker_3',
    attemptedRoles: new Set(['worker_3']),
    exhaustedWorkers: new Set(['worker_3']),
    activeTaskCounts: { worker_1: 0, worker_2: 2, worker_3: 0 },
  });
  assert.equal(step1, 'worker_1');

  const step2 = chooseNextFailoverRole({
    failedRole: 'worker_1',
    attemptedRoles: new Set(['worker_3', 'worker_1']),
    exhaustedWorkers: new Set(['worker_3', 'worker_1']),
    activeTaskCounts: { worker_1: 0, worker_2: 0, worker_3: 0 },
  });
  assert.equal(step2, 'worker_2');

  const step3 = chooseNextFailoverRole({
    failedRole: 'worker_2',
    attemptedRoles: new Set(['worker_3', 'worker_1', 'worker_2']),
    exhaustedWorkers: new Set(['worker_3', 'worker_1', 'worker_2']),
    activeTaskCounts: { worker_1: 0, worker_2: 0, worker_3: 0 },
  });
  assert.equal(step3, 'manager');

  const exhaustedAll = chooseNextFailoverRole({
    failedRole: 'manager',
    attemptedRoles: new Set(['worker_3', 'worker_1', 'worker_2', 'manager']),
    exhaustedWorkers: new Set(['worker_3', 'worker_1', 'worker_2']),
    activeTaskCounts: { worker_1: 0, worker_2: 0, worker_3: 0 },
  });
  assert.equal(exhaustedAll, null);
});

test('synthesizeRuntimeTests skips disabled buttons so Undo/Redo disabled states do not false-fail', () => {
  const tests = synthesizeRuntimeTests([
    {
      path: 'index.html',
      content: `<!doctype html><html><body>
        <header>
          <button id="undoBtn" disabled>Undo</button>
          <button id="themeToggleBtn">Theme</button>
        </header>
        <main id="app">Ready</main>
      </body></html>`,
    },
  ]);
  assert.equal(tests.some((t) => t.selector === '#undoBtn'), false);
  assert.equal(tests.some((t) => t.selector === '#themeToggleBtn' && t.type === 'click_updates_dom'), true);
});





