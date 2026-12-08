import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  initializeEncryptionKey,
  redactSecrets,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
} from './crypto.ts';
import {
  computeProjectProgress,
  detectCycle,
  FileLockRegistry,
  getReadyTasks,
  topologicalSort,
  type SchedulableTask,
} from './dagScheduler.ts';
import {
  DEFAULT_GEMINI_MODEL,
  extractReadableApiError,
  FIXED_API_ROLES,
  isConnectionEligible,
  isDeprecatedOrMissingModelError,
  isJsonFormatUnsupportedError,
  isTemperatureUnsupportedError,
  missingRoleApiMessage,
  pickFallbackModelsForProvider,
  resolveAnthropicMessagesEndpoint,
  resolveGeminiGenerateEndpoint,
  resolveModelsEndpoint,
  resolveOllamaChatEndpoint,
  resolveOpenAiChatEndpoint,
  sanitizeApiKey,
  selectBestConnection,
  selectConnectionForRole,
  validateKeyForProvider,
  validateProviderUrl,
  type RoutableConnection,
} from './routerLogic.ts';
import { verifyProjectFiles } from './verifier.ts';

function makeConn(overrides: Partial<RoutableConnection> = {}): RoutableConnection {
  return {
    id: 'api_1',
    name: 'Test API',
    providerType: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    modelName: 'gpt-4.1',
    availableModels: ['gpt-4.1'],
    capabilities: ['coding', 'reasoning', 'general'],
    enabled: true,
    status: 'connected',
    health: 'healthy',
    rateLimitState: 'ok',
    cooldownUntil: null,
    quotaUsed: 0,
    quotaLimit: 0,
    priority: 50,
    weight: 50,
    latencyMs: 300,
    errorCount: 0,
    costPer1kTokens: 0.002,
    inFlight: 0,
    ...overrides,
  };
}

test('API Router excludes disabled, unhealthy, quota-exhausted, and cooling-down connections', () => {
  const now = Date.now();
  assert.equal(isConnectionEligible(makeConn({ enabled: false }), { nowMs: now }), false);
  assert.equal(isConnectionEligible(makeConn({ health: 'unhealthy' }), { nowMs: now }), false);
  assert.equal(
    isConnectionEligible(makeConn({ quotaLimit: 100, quotaUsed: 100 }), { nowMs: now }),
    false,
  );
  assert.equal(
    isConnectionEligible(
      makeConn({
        rateLimitState: 'limited',
        cooldownUntil: new Date(now + 10_000).toISOString(),
      }),
      { nowMs: now },
    ),
    false,
  );
  assert.equal(
    isConnectionEligible(
      makeConn({
        rateLimitState: 'limited',
        cooldownUntil: new Date(now - 1_000).toISOString(),
      }),
      { nowMs: now },
    ),
    true,
  );
});

test('API Router balances workload and selects matching capabilities & Ollama local-first preference', () => {
  const cloudBusy = makeConn({
    id: 'api_cloud_busy',
    name: 'Cloud Busy',
    priority: 70,
    inFlight: 4,
    capabilities: ['coding'],
  });
  const cloudIdle = makeConn({
    id: 'api_cloud_idle',
    name: 'Cloud Idle',
    priority: 70,
    inFlight: 0,
    capabilities: ['coding'],
  });
  const ollama = makeConn({
    id: 'api_ollama',
    name: 'Local Ollama',
    providerType: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    priority: 60,
    capabilities: ['coding', 'local'],
  });

  const bestBalanced = selectBestConnection([cloudBusy, cloudIdle, ollama], {
    requiredCapability: 'coding',
    preferredTier: 'balanced',
  });
  assert.equal(bestBalanced?.id, 'api_cloud_idle');

  const bestLocal = selectBestConnection([cloudIdle, ollama], {
    requiredCapability: 'coding',
    preferredTier: 'local-first',
  });
  assert.equal(bestLocal?.id, 'api_ollama');
});

test('URL validator blocks SSRF private/metadata hosts for cloud providers while permitting local Ollama', () => {
  assert.equal(validateProviderUrl('https://169.254.169.254/latest', 'custom').ok, false);
  assert.equal(validateProviderUrl('http://127.0.0.1:8080', 'custom').ok, false);
  assert.equal(validateProviderUrl('http://127.0.0.1:11434', 'ollama').ok, true);
  assert.equal(validateProviderUrl('https://api.groq.com/openai/v1', 'groq').ok, true);
});

test('DAG scheduler runs dependency-free tasks in parallel and respects file locks', () => {
  const tasks: SchedulableTask[] = [
    { id: 't1', status: 'PENDING', priority: 90, dependencies: [], targetFile: 'src/a.ts' },
    { id: 't2', status: 'PENDING', priority: 80, dependencies: [], targetFile: 'src/b.ts' },
    { id: 't3', status: 'PENDING', priority: 70, dependencies: ['t1', 't2'], targetFile: 'src/index.ts' },
    { id: 't4', status: 'PENDING', priority: 60, dependencies: [], targetFile: 'src/a.ts' },
  ];

  assert.equal(detectCycle(tasks), false);
  const locks = new FileLockRegistry();
  assert.equal(locks.acquire('src/a.ts', 'agent_1'), true);
  assert.equal(locks.acquire('src/a.ts', 'agent_2'), false);

  const ready = getReadyTasks(tasks, locks.getLockedPaths());
  assert.deepEqual(
    ready.map((t) => t.id),
    ['t2'],
  );

  locks.release('src/a.ts', 'agent_1');
  tasks[0].status = 'COMPLETED';
  tasks[1].status = 'COMPLETED';

  const readyAfter = getReadyTasks(tasks, locks.getLockedPaths());
  assert.deepEqual(
    readyAfter.map((t) => t.id),
    ['t3', 't4'],
  );

  const ordered = topologicalSort(tasks);
  assert.ok(ordered.findIndex((t) => t.id === 't3') > ordered.findIndex((t) => t.id === 't1'));
  assert.equal(computeProjectProgress(tasks), 50);
});

test('DAG scheduler detects cyclic dependency graphs', () => {
  const cyclic: SchedulableTask[] = [
    { id: 'a', status: 'PENDING', priority: 50, dependencies: ['b'], targetFile: null },
    { id: 'b', status: 'PENDING', priority: 50, dependencies: ['a'], targetFile: null },
  ];
  assert.equal(detectCycle(cyclic), true);
});

test('Crypto utilities encrypt/decrypt secrets, hash passwords, sign tokens, and redact keys', () => {
  initializeEncryptionKey();
  const cipher = encryptSecret('sk-test-secret-1234567890abcdef');
  assert.notEqual(cipher.includes('sk-test-secret'), true);
  assert.equal(decryptSecret(cipher), 'sk-test-secret-1234567890abcdef');

  const pwHash = hashPassword('CorrectHorseBattery99');
  assert.equal(verifyPassword('CorrectHorseBattery99', pwHash), true);
  assert.equal(verifyPassword('WrongPassword', pwHash), false);

  const token = signSessionToken({ uid: 'usr_1', email: 'a@b.com', role: 'admin' });
  const verified = verifySessionToken(token);
  assert.equal(verified?.uid, 'usr_1');
  assert.equal(verifySessionToken(`${token}tamper`), null);

  assert.equal(
    redactSecrets('Error with AIzaSyDummySecretKey12345678901234567890'),
    'Error with [REDACTED_KEY]',
  );
});

test('Project verifier catches syntax errors, invalid JSON, and leaked secrets via esbuild', () => {
  const badReport = verifyProjectFiles([
    { path: 'package.json', language: 'json', content: '{ bad json' },
    { path: 'src/app.ts', language: 'typescript', content: 'export const x: number = ;' },
  ]);
  assert.equal(badReport.passed, false);
  assert.equal(badReport.issues.length, 2);

  const goodReport = verifyProjectFiles(
    [
      { path: 'package.json', language: 'json', content: '{"name":"demo-app","version":"1.0.0"}' },
      { path: 'src/app.ts', language: 'typescript', content: 'export const sum = (a: number, b: number): number => a + b;\n' },
    ],
    ['Add numbers cleanly'],
  );
  assert.equal(goodReport.passed, true);
  assert.equal(goodReport.failedChecks, 0);
});

test('Fixed-role API router strictly isolates ceo, manager, worker_1, worker_2, and worker_3 without cross-role fallback', () => {
  assert.deepEqual(FIXED_API_ROLES, ['ceo', 'manager', 'worker_1', 'worker_2', 'worker_3']);

  const ceoConn = makeConn({ id: 'api_ceo', apiRole: 'ceo', name: 'CEO API' });
  const mgrConn = makeConn({ id: 'api_mgr', apiRole: 'manager', name: 'Manager API' });
  const w1Conn = makeConn({ id: 'api_w1', apiRole: 'worker_1', name: 'Worker 1 API' });
  const w2Disabled = makeConn({
    id: 'api_w2',
    apiRole: 'worker_2',
    name: 'Worker 2 API',
    enabled: false,
    status: 'disabled',
  });

  const conns = [ceoConn, mgrConn, w1Conn, w2Disabled];

  assert.equal(selectConnectionForRole(conns, 'ceo')?.id, 'api_ceo');
  assert.equal(selectConnectionForRole(conns, 'manager')?.id, 'api_mgr');
  assert.equal(selectConnectionForRole(conns, 'worker_1')?.id, 'api_w1');
  // Disabled Worker 2 must NOT fall back to Worker 1, Manager, or CEO
  assert.equal(selectConnectionForRole(conns, 'worker_2'), null);
  // Missing Worker 3 must NOT fall back to any other role
  assert.equal(selectConnectionForRole(conns, 'worker_3'), null);

  assert.equal(
    missingRoleApiMessage('worker_2'),
    'Worker 2 API is not connected. Add its API key in APIs.',
  );
  assert.equal(
    missingRoleApiMessage('ceo'),
    'CEO API is not connected. Add its API key in APIs.',
  );
});

test('API key sanitization, provider validation, endpoint resolution, and error extraction work reliably', () => {
  assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-3.5-flash-lite');
  assert.equal(sanitizeApiKey('  "Bearer gsk_abc123" \n'), 'gsk_abc123');
  assert.equal(sanitizeApiKey(" 'AIzaTestKey123' "), 'AIzaTestKey123');

  assert.equal(validateKeyForProvider('AIzaSyTest123456', 'gemini').ok, true);
  assert.equal(validateKeyForProvider('AIzaSyTest123456', 'groq').ok, false);
  assert.equal(validateKeyForProvider('gsk_test123456', 'groq').ok, true);
  assert.equal(validateKeyForProvider('gsk_test123456', 'gemini').ok, false);
  assert.equal(validateKeyForProvider('gsk_test123456', 'custom').ok, true);

  assert.equal(
    resolveOpenAiChatEndpoint('https://api.groq.com', 'groq'),
    'https://api.groq.com/openai/v1/chat/completions',
  );
  assert.equal(
    resolveOpenAiChatEndpoint('https://api.groq.com/openai', 'groq'),
    'https://api.groq.com/openai/v1/chat/completions',
  );
  assert.equal(
    resolveOpenAiChatEndpoint('https://api.groq.com/openai/v1', 'groq'),
    'https://api.groq.com/openai/v1/chat/completions',
  );
  assert.equal(
    resolveOpenAiChatEndpoint('https://openrouter.ai/api/v1', 'openrouter'),
    'https://openrouter.ai/api/v1/chat/completions',
  );
  assert.equal(
    resolveOpenAiChatEndpoint('https://generativelanguage.googleapis.com/v1beta/openai', 'custom'),
    'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  );
  assert.equal(
    resolveModelsEndpoint('https://api.groq.com/openai/v1', 'groq'),
    'https://api.groq.com/openai/v1/models',
  );
  assert.equal(
    resolveModelsEndpoint('https://generativelanguage.googleapis.com', 'gemini'),
    'https://generativelanguage.googleapis.com/v1beta/models',
  );

  assert.equal(
    extractReadableApiError('{"error":{"code":404,"message":"This model models/gemini-2.5-flash is no longer available to new users."}}'),
    'This model models/gemini-2.5-flash is no longer available to new users.',
  );
  assert.equal(
    isDeprecatedOrMissingModelError('This model models/gemini-2.5-flash is no longer available to new users.'),
    true,
  );
  assert.equal(
    isJsonFormatUnsupportedError("'messages' must contain the word 'json' to use 'response_format' of type 'json_object'"),
    true,
  );
  assert.equal(
    sanitizeApiKey('GROQ_API_KEY="gsk_test\u200B999"'),
    'gsk_test999',
  );
  assert.equal(
    sanitizeApiKey("export GEMINI_API_KEY='AIzaSyExample\uFEFF'"),
    'AIzaSyExample',
  );
  assert.equal(
    resolveOpenAiChatEndpoint('https://api.groq.com/v1', 'groq'),
    'https://api.groq.com/openai/v1/chat/completions',
  );
  assert.equal(
    resolveGeminiGenerateEndpoint('https://generativelanguage.googleapis.com/v1beta', 'models/gemini-3.5-flash-lite'),
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
  );
  assert.equal(
    resolveAnthropicMessagesEndpoint('https://api.anthropic.com/v1'),
    'https://api.anthropic.com/v1/messages',
  );
  assert.equal(
    resolveOllamaChatEndpoint('http://127.0.0.1:11434/v1'),
    'http://127.0.0.1:11434/api/chat',
  );
  assert.equal(
    resolveModelsEndpoint('https://api.anthropic.com/v1', 'anthropic'),
    'https://api.anthropic.com/v1/models',
  );
  assert.equal(
    isTemperatureUnsupportedError("Unsupported parameter: 'temperature' is not supported for this model"),
    true,
  );
  assert.deepEqual(
    pickFallbackModelsForProvider('groq', 'decommissioned-model', [
      'whisper-large-v3',
      'meta-llama/llama-guard-4-12b',
      'llama-3.1-8b-instant',
      'llama-3.3-70b-versatile',
    ]),
    ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
  );
  assert.deepEqual(
    pickFallbackModelsForProvider('gemini', 'gemini-2.5-flash', [
      'gemini-2.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-4-hydrogen',
    ]),
    ['gemini-3.5-flash-lite', 'gemini-4-hydrogen'],
  );
});

