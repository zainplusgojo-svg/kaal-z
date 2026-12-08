# Kaal Z — Fixes, Architecture Upgrade & Verification Report

## 1. Delivery Form & `file://` Standalone Compliance

| Area | Before | After |
| --- | --- | --- |
| Build Output | Standard Vite multi-chunk ESM output (`<script type="module">`, external CSS/JS assets, CDN font links) that failed or opened blank on `file://`. | Single self-contained `kaal-z.html` (also copied to `dist/kaal-z.html`) produced via Vite + async `esbuild.build` IIFE bundle (`vite.config.ts`). |
| Script Loading | ES modules (`import`/`export`, `type="module"`) blocked by CORS under `file://`. | Classic inline `<script>` IIFE bundle with `moduleScripts = 0`, zero local `fetch()` asset requests, zero external CDN dependencies (`fonts.googleapis.com` links stripped; graceful system font fallback). |
| Spaces in Folder Path | Sensitive to relative ESM path resolution under `file://`. | Verified running directly from `file:///tmp/Kaal%20Z%20Folder%20With%20Spaces/kaal-z.html` with full `localStorage` persistence (`kaalz_standalone_store_v1`). |

## 2. Core Platform & Builder Upgrades

1. **Qwen-Style Collapsible Workspace Panel (`WorkspacePanel.tsx`, `CodeViewerPane.tsx`)**
   - Live hierarchical file tree with nested folders (`css/`, `js/`, `assets/`, etc.), per-file status dots (`writing` / `done`), file byte/line counters, and live search across file names & contents.
   - Line-numbered source viewer, in-panel `Edit` + `Save Version`, version history diff (`Diff (N)` line additions/deletions), copy, single-file download, folder/file create, rename, duplicate, drag/upload (including raster image downscaling to protect `localStorage` quota), and reference-checked delete confirmation (`Referenced by: index.html`) without `window.alert`/`window.confirm`/`window.open`.
   - Mobile accessibility fix: file row action buttons switched to `flex sm:hidden sm:group-hover:flex sm:group-focus-within:flex` so touch devices (`375px`) and keyboard users can access rename/duplicate/delete actions.
   - Cross-chat workspace isolation: cleared `liveFiles` at the start of every orchestration run and scoped live workspace state to `liveState?.conversationId === conversationId`.

2. **Sandboxed Live Preview Modal (`PreviewModal.tsx`, `projectBundler.ts`)**
   - Inlines local CSS (`<link rel="stylesheet">`), local JS (`<script src="...">`), `url(...)` references, and uploaded/SVG image assets via `data:` URLs inside a sandboxed `Blob` URL iframe (`allow-scripts allow-forms allow-modals allow-pointer-lock allow-same-origin`).
   - Viewport toggles (`Mobile 375px`, `Tablet 768px`, `Desktop 100%`), entry selector (multi-HTML pages), fullscreen toggle, clean single-HTML export, and live runtime error capture bar (`window.error`, `unhandledrejection`, `console.error`).
   - Escape key bridge (`kaalz:preview-escape` via `postMessage`) ensures pressing `Escape` closes the preview modal even when keyboard focus is trapped inside an interactive game `<canvas>`.
   - Graceful fallback preview HTML when `index.html` is absent or deleted.

3. **Pure-TypeScript ZIP Packager (`zipBuilder.ts`)**
   - Pure TS RFC 1951 / PKZIP writer using CRC-32 + browser `CompressionStream('deflate-raw')` (with STORE method fallback when unavailable), supporting both UTF-8 source files and binary `data:` URL image assets.

4. **Strict 1 CEO + 1 Manager + 3 Workers Orchestration (`standaloneRuntime.ts`, `managerAllocator.ts`)**
   - **Fidelity Checklist**: CEO parses the user prompt into a 1:1 `"I will build: ..."` checklist shown before execution and verified at completion.
   - **Dynamic Manager Allocation**: Manager allocates work strictly by task size and worker health (`single_worker_single_task` for tiny/single-file tasks leaving unused workers idle, vs `balanced_parallel` / `sequential_with_deps` across Worker 1, Worker 2, Worker 3 with DAG cycle protection and file write locks).
   - **Deterministic Failover & `BLOCKED` Honesty**: Worker failure triggers reassignment to the healthiest remaining worker -> else Manager fallback -> else marks tasks `FAILED` and project `BLOCKED` if all executors fail (never fakes `COMPLETED`).
   - **CEO Final Gate Normalization**: Safely normalizes `verdict` (`'approve' | 'reject'`), `issues`, and `summary` (fixing an earlier `Cannot read properties of undefined (reading 'toUpperCase')` runtime exception when model JSON omitted `verdict`), enforces up to 3 targeted fix rounds, and forbids CEO approval whenever static verification detects blocking errors.
   - **Truncation Auto-Continuation (`codeTruncate.ts`)**: Detects unbalanced braces/HTML tags, cut code fences, or incomplete tails and auto-continues the same file up to 3 continuations cleanly merging overlaps.
   - **Honest Static, DOM & Security Verifier (`projectVerifier.ts`)**: Checks empty files, `// implement later` / `TODO: implement` / `Lorem ipsum` stubs, accidental API key patterns, JSON parsing, JS syntax (`new Function`), CSS brace matching, duplicate DOM IDs, broken relative `src`/`href` references, `<img alt>` checks, and checklist alignment. Also updated `handleStandaloneProjectRetry` to record new `TestResultRecord` entries in `project.testResults` after manual edits.
   - **Instant Cancel & Abort Propagation (`AbortController`)**: Clicking `Stop` aborts active provider `fetch()` requests immediately (< 100ms in browser test), resets all agents idle, records `"Execution stopped by user."`, and re-enables Chat input.

5. **Workspace UI/UX Workbench Redesign (`WorkspacePanel.tsx`, `CodeViewerPane.tsx`, `ChatView.tsx`, `ProjectsView.tsx`)**
   - Unified single-row workbench header with inline **`Code` | `Preview`** segmented toggle, `ZIP` download, `Expand`/`Dock` overlay mode in Chat, overflow `More` actions menu (`New file`, `New folder`, `Upload files / images`, `Export single HTML`, `Download all files`, `Delete project`), and clean close button.
   - Inline sandboxed **`Preview`** mode inside Workspace with responsive viewport switcher (`375px`, `768px`, `100%`), entry HTML `<select>`, reload, `Pop out` modal launcher, and runtime error console.
   - Horizontal **Explorer + full-height Code Viewer** split on desktop (`lg:w-[500px] xl:w-[660px] 2xl:w-[760px]` in Chat; `h-[600px] xl:h-[680px]` in Projects), toggleable `Files (N)` drawer on narrow/mobile viewports, CSS & JSON syntax highlighting, soft line-wrap toggle, and compact icon-first code toolbar so file paths stay legible without clipping.

6. **Cross-Provider API Connection Hardening (`routerLogic.ts`, `apiRouter.ts`, `standaloneRuntime.ts`, `ApisView.tsx`, `routes.ts`)**
   - Hardened `sanitizeApiKey()` to strip zero-width/BOM/NBSP characters, `export VAR=` / `VAR_NAME=` env assignments (e.g. `GROQ_API_KEY="..."`), quotes, `Bearer ` prefixes, and surrounding whitespace.
   - Normalized provider endpoints (`resolveOpenAiChatEndpoint`, `resolveGeminiGenerateEndpoint`, `resolveAnthropicMessagesEndpoint`, `resolveOllamaChatEndpoint`, `resolveModelsEndpoint`), automatically fixing Groq `/v1` URLs to `/openai/v1/chat/completions` and preventing duplicate `/v1beta/v1beta` or `/v1/v1` segments.
   - Universal minimal test probe with HTTP 400 fallback retries (dropping `response_format` and `temperature` when unsupported) plus automatic `/models` + curated fallback candidate recovery across Groq, Gemini, OpenRouter, OpenAI, Anthropic, Mistral, DeepSeek, and Together.
   - Replaced `<datalist>` model inputs with native `<select>` dropdowns + `Custom ID` toggle and added **`Apply to All 5 Roles`** (`/api/apis/role/:role/clone-all`) to verify and configure `ceo`, `manager`, `worker_1`, `worker_2`, and `worker_3` cleanly in one click.

## 3. Files Modified / Added

- `vite.config.ts` — Async `esbuild` IIFE single-file packer producing `kaal-z.html` and `dist/kaal-z.html` with zero ESM tags or CDN stylesheet links.
- `src/server/routerLogic.ts`, `src/server/apiRouter.ts`, `src/server/routes.ts` — Key sanitization, endpoint normalization, `isTemperatureUnsupportedError`, non-chat model filter, universal provider fallback testing, and `/api/apis/role/:role/clone-all`.
- `src/client/standaloneRuntime.ts` — Checklist emission, `liveFiles` reset, Worker failover/Manager fallback/BLOCKED state, normalized CEO Final Gate loop, abort handling, universal provider connection/model recovery, `clone-all`, and `TestResultRecord` persistence.
- `src/client/lib/projectBundler.ts` — Relative path asset/CSS/JS bundling, fallback HTML rendering, and `kaalz:preview-escape` postMessage forwarding.
- `src/client/lib/projectVerifier.ts` — Real JS/CSS/HTML/JSON/link/stub/secret verifier + checklist matcher.
- `src/client/lib/zipBuilder.ts` — Pure TypeScript ZIP builder (CRC-32 + deflate/store + binary `data:` decode).
- `src/client/lib/managerAllocator.ts` — Dynamic single-worker vs multi-worker parallel/DAG allocator & token budget estimator.
- `src/client/lib/codeTruncate.ts` — Fence stripping, truncation detection, and overlap merging.
- `src/client/lib/markdownSafe.ts` — Safe inline markdown formatting without raw HTML injection.
- `src/client/components/BrandLogo.tsx` — Redesigned brand emblem replacing the cartoon robot mascot with an architectural geometric prism-Z squircle mark (`BrandLogo` sizes `xs`–`lg`).
- `src/client/components/WorkspacePanel.tsx`, `CodeViewerPane.tsx`, `PreviewModal.tsx`, `ChatView.tsx`, `ProjectsView.tsx`, `ActivityView.tsx`, `ApisView.tsx` — Workspace IDE workbench + inline/modal live preview with exact workspace source/line attribution, behavioral `Run Live Runtime Tests`, wrap toggle, and `Apply to All 5 Roles`.
- `src/client/lib/runtimeVerifier.ts`, `patchEngine.ts`, `codeMap.ts`, `projectMemory.ts` — Isolated offscreen browser runtime verification probe, strict search/replace patch engine, zero-dependency JS/TS/CSS lexical symbol mapper, and domain-aware episodic memory.
- `src/server/orchestrator.ts` — Server-mode parity integrating `codeMap`, strict patch completeness retries, synthesized runtime test plans, and disk-backed `.kaalz-data/lessons.json` memory.
- `src/server/core.test.ts`, `src/client/lib/builder.test.ts` — Unit test suites (`node:test`).
- `FIXES.md` — This summary document.

## 4. Reliability & Verification Hardening (Sections A & B)

1. **Brand Identity Redesign (`BrandLogo.tsx`)**: Replaced cartoon robot SVG with a sleek dark monolith squircle (`#18181B` -> `#09090B`) featuring an indigo-cyan edge bevel and sharp geometric white **Z** planes.
2. **Fail-Closed Runtime Probe Timeouts (A1 — `runtimeVerifier.ts`, `standaloneRuntime.ts`)**: Probe timeouts (`7000ms`) now report `executed: false, timedOut: true, passed: false` with an explicit blocking error diagnostic instead of silently passing hung or infinite-loop builds through CEO Final Gate.
3. **Strict Atomic Patch Validation (A2 & A3 — `patchEngine.ts`, `standaloneRuntime.ts`, `orchestrator.ts`)**: Rejects ambiguous search blocks matching multiple occurrences in a file (`matches multiple locations`) and refuses silent partial patch application (`failedCount > 0`), triggering an explicit clean full-file fallback retry.
4. **Behavioral Dead-Control Detection & Expanded Assertions (A4 — `runtimeVerifier.ts`)**: Expanded synthesized probe coverage up to 15 checks (testing multiple visible safe buttons with `click_updates_dom` + `strictDomChange`, inputs, landmarks, `main`, and `<canvas>`), capturing before/after DOM/control/canvas state snapshots to catch dead unwired buttons.
5. **Head Collector & Exact File/Line Error Attribution (A6 — `projectBundler.ts`, `runtimeVerifier.ts`, `PreviewModal.tsx`, `WorkspacePanel.tsx`, `ProjectsView.tsx`)**: Preview & verification bundles tag inlined scripts with `//# sourceURL=kaalz-file://<path>` and line-range tables (`__KAALZ_SCRIPT_RANGES__`), while runtime probe injects an early `<head>` listener before app scripts run so boot errors map cleanly back to workspace files (`js/app.js:L3`) instead of `about:srcdoc`. Clean user HTML exports remain untagged.
6. **Lexical Tokenizer, Domain Memory & Debounced Storage (B.1–B.5 — `codeMap.ts`, `projectMemory.ts`, `standaloneRuntime.ts`, `orchestrator.ts`)**:
   - Upgraded `codeMap.ts` to a zero-dependency JS/TS lexical tokenizer + CSS brace tracker handling multi-line arrows, destructured bindings, and class methods accurately while ignoring comments and strings.
   - Upgraded `projectMemory.ts` to a 60-lesson cap with domain tagging (`game`, `canvas`, `form`, `dashboard`, `mobile`, `chart`), recording lessons on QA failures, `BLOCKED` outcomes, aborts/timeouts, and server runs (`.kaalz-data/lessons.json`).
   - Added coalesced debounced `scheduleSaveStore` (`350ms` + `pagehide` flush) in `standaloneRuntime.ts` while preserving immediate synchronous saves on critical state checkpoints.

## 5. Verification Summary

- **Unit Tests (`npx --yes tsx --test src/server/core.test.ts src/client/lib/builder.test.ts`)**: All unit tests passing across standalone builder libraries, runtime probe timeout/attribution/synthesis, ambiguous/partial patch rejection, lexical `codeMap`, domain-aware `projectMemory`, and server API routing.
- **Browser Acceptance Tests (`playwright-cli` on running app & sandboxed iframe)**:
  - Verified crisp geometric prism-Z `BrandLogo` across desktop (`1440x900`) and mobile (`390x844`) with zero host console errors and zero horizontal overflow.
  - Verified live Chromium iframe probe detecting wired vs dead unwired `<button>` controls and attributing inline runtime errors to exact workspace `js/*.js` file paths and line numbers.
- **Known Scope / Limitations**:
  - Real external Gemini / OpenAI / Groq / Anthropic / Ollama HTTP calls depend on user-supplied API keys (and browser CORS allowance for direct `file://` calls; OpenAI blocks `Origin: null` under `file://` and shows a clear diagnostic message, while local Ollama requires `OLLAMA_ORIGINS="*"`).
  - Previews run as client-side static HTML/CSS/JS/asset bundles; projects requiring custom Node/Python backends cannot execute server code inside the browser preview iframe.

