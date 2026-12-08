import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  FlaskConical,
  Maximize2,
  Minimize2,
  Monitor,
  RefreshCw,
  Smartphone,
  Sparkles,
  Tablet,
  X,
  XCircle,
} from 'lucide-react';
import type { RuntimeProbeReport, RuntimeTestAssertion } from '../../shared/types';
import { bundleProjectToHtml, sanitizeProjectSlug, type BundleableFile } from '../lib/projectBundler';
import { runBrowserRuntimeVerification, synthesizeRuntimeTests } from '../lib/runtimeVerifier';
import { triggerBlobDownload } from '../lib/zipBuilder';

interface PreviewModalProps {
  isOpen: boolean;
  projectName: string;
  files: BundleableFile[];
  initialEntryPath?: string;
  runtimeTests?: RuntimeTestAssertion[];
  onFixErrorsInChat?: (fixPrompt: string) => void;
  onClose: () => void;
}

type ViewportMode = 'mobile' | 'tablet' | 'desktop';

interface PreviewRuntimeError {
  id: string;
  message: string;
  source: string;
  line: number | null;
}

export function PreviewModal({
  isOpen,
  projectName,
  files,
  initialEntryPath,
  runtimeTests,
  onFixErrorsInChat,
  onClose,
}: PreviewModalProps) {
  const htmlFiles = useMemo(
    () => files.filter((f) => f.path.toLowerCase().endsWith('.html') || f.path.toLowerCase().endsWith('.htm')),
    [files],
  );
  const defaultEntry =
    initialEntryPath ||
    htmlFiles.find((f) => f.path.toLowerCase() === 'index.html')?.path ||
    htmlFiles[0]?.path ||
    'index.html';

  const [entryPath, setEntryPath] = useState(defaultEntry);
  const [viewport, setViewport] = useState<ViewportMode>('desktop');
  const [fullscreen, setFullscreen] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [runtimeErrors, setRuntimeErrors] = useState<PreviewRuntimeError[]>([]);
  const [probeRunning, setProbeRunning] = useState(false);
  const [probeReport, setProbeReport] = useState<RuntimeProbeReport | null>(null);

  useEffect(() => {
    setEntryPath(defaultEntry);
    setProbeReport(null);
    setRuntimeErrors([]);
  }, [defaultEntry, isOpen]);

  const bundledHtml = useMemo(
    () =>
      bundleProjectToHtml(files, {
        entryPath,
        injectErrorBridge: true,
        titleFallback: projectName,
      }),
    [files, entryPath, projectName, reloadNonce],
  );

  const [blobUrl, setBlobUrl] = useState('');

  useEffect(() => {
    if (!isOpen || !bundledHtml) {
      setBlobUrl('');
      return;
    }
    const blob = new Blob([bundledHtml], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    setBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [bundledHtml, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onMessage = (ev: MessageEvent) => {
      if (ev.data && typeof ev.data === 'object') {
        if (ev.data.type === 'kaalz:preview-escape') {
          onClose();
          return;
        }
        if (ev.data.type === 'kaalz:preview-error') {
          const payload = ev.data as { message?: string; source?: string; line?: number | null };
          setRuntimeErrors((prev) => [
            ...prev.slice(-14),
            {
              id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              message: payload.message || 'Runtime error in preview',
              source: payload.source || '',
              line: payload.line ?? null,
            },
          ]);
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const frameWidth =
    viewport === 'mobile' ? '375px' : viewport === 'tablet' ? '768px' : '100%';

  function handleDownloadPreviewHtml() {
    const cleanHtml = bundleProjectToHtml(files, {
      entryPath,
      injectErrorBridge: false,
      titleFallback: projectName,
    });
    const blob = new Blob([cleanHtml], { type: 'text/html;charset=utf-8' });
    triggerBlobDownload(blob, `${sanitizeProjectSlug(projectName)}-preview.html`);
  }

  async function handleRunRuntimeTests() {
    if (probeRunning) return;
    setProbeRunning(true);
    try {
      const tests =
        runtimeTests && runtimeTests.length > 0
          ? runtimeTests
          : synthesizeRuntimeTests(files);
      const report = await runBrowserRuntimeVerification(files, tests, {
        entryPath,
        timeoutMs: 7000,
      });
      setProbeReport(report);
    } finally {
      setProbeRunning(false);
    }
  }

  function handleSendFixToChat() {
    if (!onFixErrorsInChat) return;
    const errLines = [
      ...runtimeErrors.map((e) => `- ${e.source ? `${e.source}:` : ''}${e.line ? `L${e.line}: ` : ''}${e.message}`),
      ...(probeReport && !probeReport.passed
        ? [
            ...(probeReport.blankScreen ? ['- Blank screen rendered (empty visible DOM / canvas).'] : []),
            ...probeReport.runtimeErrors.map((e) => `- ${e.source ? `${e.source}:` : ''}${e.line ? `L${e.line}: ` : ''}${e.message}`),
            ...probeReport.assertionResults
              .filter((a) => !a.passed)
              .map((a) => `- Runtime assertion failed: "${a.label}" (${a.detail})`),
          ]
        : []),
    ];
    const uniqueLines = Array.from(new Set(errLines));
    const prompt = `Fix these runtime errors and failing preview checks in "${projectName}" (${entryPath}):\n${uniqueLines.join('\n')}`;
    onClose();
    onFixErrorsInChat(prompt);
  }

  const hasAnyError =
    runtimeErrors.length > 0 ||
    Boolean(probeReport && (probeReport.executed || probeReport.timedOut) && !probeReport.passed);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Live preview for ${projectName}`}
      className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4"
    >
      <div
        className={`bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-2xl flex flex-col overflow-hidden ${
          fullscreen ? 'w-full h-full' : 'w-full max-w-6xl h-[88vh]'
        }`}
      >
        {/* Toolbar */}
        <div className="px-4 py-2.5 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="text-xs font-semibold text-slate-900 dark:text-white truncate">
              Preview · {projectName}
            </span>
            {htmlFiles.length > 1 && (
              <select
                aria-label="Preview entry HTML file"
                value={entryPath}
                onChange={(e) => {
                  setRuntimeErrors([]);
                  setProbeReport(null);
                  setEntryPath(e.target.value);
                }}
                className="px-2 py-1 text-xs font-mono bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md"
              >
                {htmlFiles.map((hf) => (
                  <option key={hf.path} value={hf.path}>
                    {hf.path}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {/* Viewport sizes */}
            <div className="inline-flex items-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg p-0.5">
              <button
                type="button"
                aria-label="Mobile 375px viewport"
                onClick={() => setViewport('mobile')}
                className={`inline-flex items-center gap-1 px-2 py-1 text-xs rounded-md cursor-pointer ${
                  viewport === 'mobile'
                    ? 'bg-slate-900 dark:bg-blue-600 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">375px</span>
              </button>
              <button
                type="button"
                aria-label="Tablet 768px viewport"
                onClick={() => setViewport('tablet')}
                className={`inline-flex items-center gap-1 px-2 py-1 text-xs rounded-md cursor-pointer ${
                  viewport === 'tablet'
                    ? 'bg-slate-900 dark:bg-blue-600 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <Tablet className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">768px</span>
              </button>
              <button
                type="button"
                aria-label="Desktop 100% viewport"
                onClick={() => setViewport('desktop')}
                className={`inline-flex items-center gap-1 px-2 py-1 text-xs rounded-md cursor-pointer ${
                  viewport === 'desktop'
                    ? 'bg-slate-900 dark:bg-blue-600 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <Monitor className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">100%</span>
              </button>
            </div>

            <button
              type="button"
              disabled={probeRunning}
              onClick={() => void handleRunRuntimeTests()}
              aria-label="Run live runtime tests"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 disabled:opacity-60 rounded-lg cursor-pointer"
            >
              <FlaskConical className={`w-3.5 h-3.5 ${probeRunning ? 'animate-pulse' : ''}`} />
              <span>{probeRunning ? 'Testing...' : 'Run Tests'}</span>
            </button>

            <button
              type="button"
              aria-label="Reload preview"
              onClick={() => {
                setRuntimeErrors([]);
                setReloadNonce((n) => n + 1);
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span className="hidden md:inline">Reload</span>
            </button>

            {blobUrl && (
              <a
                href={blobUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span className="hidden md:inline">New tab</span>
              </a>
            )}

            <button
              type="button"
              onClick={handleDownloadPreviewHtml}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">Download HTML</span>
            </button>

            <button
              type="button"
              aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen preview'}
              onClick={() => setFullscreen((v) => !v)}
              className="p-1.5 text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
            >
              {fullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
            </button>

            <button
              type="button"
              aria-label="Close preview"
              onClick={onClose}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white bg-slate-900 dark:bg-blue-600 hover:opacity-90 rounded-lg cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
              Close
            </button>
          </div>
        </div>

        {/* Live Iframe Canvas */}
        <div className="flex-1 bg-slate-200/70 dark:bg-slate-950 overflow-auto flex justify-center p-2 sm:p-4">
          <div
            style={{ width: frameWidth, maxWidth: '100%' }}
            className="h-full bg-white rounded-lg shadow-sm border border-slate-300 dark:border-slate-700 overflow-hidden transition-all"
          >
            <iframe
              key={`${entryPath}_${reloadNonce}`}
              title={`Preview of ${projectName}`}
              srcDoc={bundledHtml}
              sandbox="allow-scripts allow-forms allow-modals allow-pointer-lock"
              className="w-full h-full border-0 bg-white"
            />
          </div>
        </div>

        {/* Live Browser Runtime Probe Report Banner */}
        {probeReport && (
          <div
            role="status"
            aria-label="Runtime test report"
            className={`px-4 py-2.5 border-t text-xs max-h-36 overflow-y-auto shrink-0 space-y-1.5 ${
              probeReport.passed
                ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-900 text-emerald-800 dark:text-emerald-200'
                : 'bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-900 text-amber-900 dark:text-amber-200'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-semibold">
                {probeReport.passed ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <XCircle className="w-4 h-4 shrink-0 text-red-600 dark:text-red-400" />
                )}
                <span>
                  Runtime Tests: {probeReport.passedChecks}/{probeReport.totalChecks} passed ({probeReport.durationMs}ms)
                </span>
              </div>
              <div className="flex items-center gap-2">
                {hasAnyError && onFixErrorsInChat && (
                  <button
                    type="button"
                    onClick={handleSendFixToChat}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-white bg-zinc-900 dark:bg-blue-600 hover:opacity-90 rounded-md cursor-pointer"
                  >
                    <Sparkles className="w-3 h-3" />
                    Fix with AI
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setProbeReport(null)}
                  className="underline cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            </div>
            {probeReport.assertionResults.length > 0 && (
              <div className="grid sm:grid-cols-2 gap-1 font-mono text-[11px]">
                {probeReport.assertionResults.map((ar) => (
                  <div key={ar.id} className="truncate">
                    {ar.passed ? 'PASS' : 'FAIL'}: {ar.label} ({ar.detail})
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Runtime Error Console Bar */}
        {runtimeErrors.length > 0 && (
          <div
            role="status"
            className="px-4 py-2 bg-red-50 dark:bg-red-950/70 border-t border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 flex items-start justify-between gap-3 max-h-28 overflow-y-auto shrink-0"
          >
            <div className="space-y-1 font-mono">
              <div className="flex items-center gap-1.5 font-sans font-semibold">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>Preview Runtime Errors ({runtimeErrors.length})</span>
              </div>
              {runtimeErrors.map((err) => (
                <div key={err.id}>
                  {err.line ? `L${err.line}: ` : ''}
                  {err.message}
                  {err.source ? ` (${err.source})` : ''}
                </div>
              ))}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {onFixErrorsInChat && (
                <button
                  type="button"
                  onClick={handleSendFixToChat}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-white bg-red-700 hover:bg-red-800 rounded-md cursor-pointer"
                >
                  <Sparkles className="w-3 h-3" />
                  Fix with AI
                </button>
              )}
              <button
                type="button"
                onClick={() => setRuntimeErrors([])}
                className="px-2 py-1 text-xs underline cursor-pointer shrink-0"
              >
                Clear
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

