import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  Download,
  Eye,
  FlaskConical,
  FolderGit2,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../apiClient';
import { bundleProjectToHtml, sanitizeProjectSlug } from '../lib/projectBundler';
import { runBrowserRuntimeVerification, synthesizeRuntimeTests } from '../lib/runtimeVerifier';
import { downloadProjectZip, triggerBlobDownload } from '../lib/zipBuilder';
import type { ApiRole, ProjectDetail, ProjectRecord, RuntimeProbeReport } from '../../shared/types';
import { PreviewModal } from './PreviewModal';
import { WorkspacePanel } from './WorkspacePanel';

interface ProjectsViewProps {
  selectedProjectId: string | null;
  onSelectProject: (id: string | null) => void;
  liveSignal?: number;
  onFixProjectErrorsInChat?: (project: ProjectDetail, fixPrompt: string) => void;
}

const ROLE_LABEL: Record<ApiRole, string> = {
  ceo: 'CEO',
  manager: 'Manager',
  worker_1: 'Worker 1',
  worker_2: 'Worker 2',
  worker_3: 'Worker 3',
};

export function ProjectsView({
  selectedProjectId,
  onSelectProject,
  liveSignal = 0,
  onFixProjectErrorsInChat,
}: ProjectsViewProps) {
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteProjectId, setConfirmDeleteProjectId] = useState<string | null>(null);
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [newWorkspaceName, setNewWorkspaceName] = useState('');
  const [activeTab, setActiveTab] = useState<'files' | 'tasks' | 'qa' | 'overview'>('files');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [runningLiveProbe, setRunningLiveProbe] = useState(false);
  const [liveRuntimeReport, setLiveRuntimeReport] = useState<RuntimeProbeReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function loadProjects() {
    setLoadingList(true);
    setError(null);
    try {
      const data = await apiFetch<{ projects: ProjectRecord[] }>('/api/projects');
      setProjects(data.projects);
      if (selectedProjectId && !data.projects.some((p) => p.id === selectedProjectId)) {
        onSelectProject(data.projects[0]?.id ?? null);
      } else if (!selectedProjectId && data.projects.length > 0) {
        onSelectProject(data.projects[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load projects.');
    } finally {
      setLoadingList(false);
    }
  }

  async function loadDetail(projectId: string) {
    setLoadingDetail(true);
    try {
      const data = await apiFetch<{ project: ProjectDetail }>(`/api/projects/${projectId}`);
      setDetail(data.project);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load project.');
    } finally {
      setLoadingDetail(false);
    }
  }

  useEffect(() => {
    void loadProjects();
  }, [liveSignal]);

  useEffect(() => {
    if (!selectedProjectId) {
      setDetail(null);
      return;
    }
    void loadDetail(selectedProjectId);
  }, [selectedProjectId, liveSignal]);

  async function handleRetryProject(projectId: string) {
    setRetryingId(projectId);
    setError(null);
    try {
      await apiFetch(`/api/projects/${projectId}/retry`, { method: 'POST' });
      await loadProjects();
      await loadDetail(projectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to retry project.');
    } finally {
      setRetryingId(null);
    }
  }

  async function handleDuplicateProject(projectId: string) {
    setError(null);
    try {
      const res = await apiFetch<{ project: { id: string } }>(`/api/projects/${projectId}/duplicate`, {
        method: 'POST',
      });
      await loadProjects();
      onSelectProject(res.project.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to duplicate project.');
    }
  }

  async function handleCreateProject(e: React.FormEvent) {
    e.preventDefault();
    const name = newWorkspaceName.trim() || 'New Workspace';
    setError(null);
    try {
      const res = await apiFetch<{ project: { id: string } }>('/api/projects', {
        method: 'POST',
        body: JSON.stringify({ name }),
      });
      setCreatingWorkspace(false);
      setNewWorkspaceName('');
      await loadProjects();
      onSelectProject(res.project.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create project.');
    }
  }

  async function handleDeleteProject(projectId: string) {
    setDeletingId(projectId);
    setError(null);
    try {
      await apiFetch(`/api/projects/${projectId}`, { method: 'DELETE' });
      const remaining = projects.filter((p) => p.id !== projectId);
      setProjects(remaining);
      setConfirmDeleteProjectId(null);
      onSelectProject(remaining[0]?.id ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete project.');
    } finally {
      setDeletingId(null);
    }
  }

  async function handleDownloadZip() {
    if (!detail) return;
    await downloadProjectZip(detail.name, detail.files);
  }

  function handleExportSingleHtml() {
    if (!detail) return;
    const html = bundleProjectToHtml(detail.files, {
      injectErrorBridge: false,
      titleFallback: detail.name,
    });
    triggerBlobDownload(
      new Blob([html], { type: 'text/html;charset=utf-8' }),
      `${sanitizeProjectSlug(detail.name)}.html`,
    );
  }

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-900 dark:text-white">Projects &amp; Workspace</h2>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Manage generated files, edit source code, preview live apps, inspect Manager &amp; CEO verification reports, and export ZIP bundles.
          </p>
        </div>
        <div className="flex items-center gap-2 self-start">
          <button
            type="button"
            onClick={() => setCreatingWorkspace((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            New Workspace
          </button>
          <button
            type="button"
            onClick={() => loadProjects()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            Refresh
          </button>
        </div>
      </div>

      {creatingWorkspace && (
        <form
          onSubmit={(e) => void handleCreateProject(e)}
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-wrap items-center gap-2"
        >
          <input
            type="text"
            aria-label="New workspace name"
            value={newWorkspaceName}
            onChange={(e) => setNewWorkspaceName(e.target.value)}
            placeholder="Workspace name (e.g. Portfolio Site)"
            autoFocus
            className="flex-1 min-w-[200px] px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg"
          />
          <button
            type="submit"
            className="px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
          >
            Create Workspace
          </button>
          <button
            type="button"
            onClick={() => setCreatingWorkspace(false)}
            className="px-3 py-2 text-xs text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 rounded-lg cursor-pointer"
          >
            Cancel
          </button>
        </form>
      )}

      {error && (
        <div
          role="alert"
          className="text-sm text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-lg px-4 py-3"
        >
          {error}
        </div>
      )}

      {loadingList ? (
        <div className="h-48 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl animate-pulse" />
      ) : projects.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-10 text-center">
          <FolderGit2 className="w-8 h-8 text-slate-400 mx-auto mb-3" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-1">
            No generated projects yet
          </h3>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Ask Kaal Z in Chat to build a website, game, or application — or click New Workspace above.
          </p>
        </div>
      ) : (
        <div className="grid lg:grid-cols-12 gap-6 items-start">
          {/* Project List Sidebar */}
          <div className="lg:col-span-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl divide-y divide-slate-200 dark:divide-slate-800">
            {projects.map((p) => {
              const selected = p.id === selectedProjectId;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setConfirmDeleteProjectId(null);
                    onSelectProject(p.id);
                  }}
                  className={`w-full text-left px-4 py-3.5 transition-colors cursor-pointer ${
                    selected
                      ? 'bg-blue-50/70 dark:bg-blue-950/40'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                      {p.name}
                    </span>
                    <span
                      className={`text-xs font-medium tabular-nums shrink-0 ${
                        p.status === 'COMPLETED_VERIFIED'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : p.status === 'COMPLETED_WITH_WARNINGS'
                            ? 'text-amber-600 dark:text-amber-400'
                            : p.status === 'FAILED' || p.status === 'BLOCKED'
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-blue-600 dark:text-blue-400'
                      }`}
                    >
                      {p.progress}%
                    </span>
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 flex items-center gap-2 tabular-nums">
                    <span
                      className={
                        p.status === 'COMPLETED_WITH_WARNINGS'
                          ? 'text-amber-600 dark:text-amber-400 font-medium'
                          : undefined
                      }
                    >
                      {p.status === 'COMPLETED_WITH_WARNINGS'
                        ? 'Completed (minor issues)'
                        : p.status.replace('_', ' ')}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{p.totalFiles} files</span>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Project Inspector */}
          <div className="lg:col-span-9 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            {loadingDetail || !detail ? (
              <div className="p-8 text-sm text-slate-500 dark:text-slate-400">
                {loadingDetail ? 'Loading project workspace...' : 'Select a project to inspect.'}
              </div>
            ) : (
              <div>
                <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
                  <div className="min-w-0">
                    <h3 className="text-base font-semibold text-slate-900 dark:text-white truncate">
                      {detail.name}
                    </h3>
                    <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 flex flex-wrap items-center gap-2 tabular-nums">
                      {detail.status === 'COMPLETED_WITH_WARNINGS' ? (
                        <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded-md bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                          Completed (minor issues)
                        </span>
                      ) : detail.status === 'COMPLETED_VERIFIED' ? (
                        <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded-md bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                          Verified
                        </span>
                      ) : (
                        <span>Status: {detail.status}</span>
                      )}
                      <span aria-hidden="true">·</span>
                      <span>Verification: {detail.verificationStatus}</span>
                      <span aria-hidden="true">·</span>
                      <span>{detail.totalFiles} files</span>
                      <span aria-hidden="true">·</span>
                      <span>{detail.totalLines.toLocaleString()} lines</span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setPreviewOpen(true)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer whitespace-nowrap"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      Preview
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDownloadZip()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg cursor-pointer whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Download ZIP
                    </button>
                    <button
                      type="button"
                      onClick={handleExportSingleHtml}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg cursor-pointer whitespace-nowrap"
                    >
                      Single HTML
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDuplicateProject(detail.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg cursor-pointer whitespace-nowrap"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      Duplicate
                    </button>
                    <button
                      type="button"
                      disabled={retryingId === detail.id}
                      onClick={() => handleRetryProject(detail.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 rounded-lg cursor-pointer whitespace-nowrap"
                    >
                      <RotateCcw
                        className={`w-3.5 h-3.5 ${retryingId === detail.id ? 'animate-spin' : ''}`}
                      />
                      {retryingId === detail.id ? 'Retrying...' : 'Retry'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteProjectId(detail.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-600 dark:text-red-400 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg cursor-pointer whitespace-nowrap"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Delete
                    </button>
                  </div>
                </div>

                {confirmDeleteProjectId === detail.id && (
                  <div className="px-5 py-3 bg-red-50 dark:bg-red-950/60 border-b border-red-200 dark:border-red-900 flex flex-wrap items-center justify-between gap-3 text-xs">
                    <span className="font-medium text-red-800 dark:text-red-300">
                      Permanently delete project "{detail.name}" and all {detail.files.length} files?
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={deletingId === detail.id}
                        onClick={() => void handleDeleteProject(detail.id)}
                        className="px-3 py-1 font-medium text-white bg-red-600 hover:bg-red-700 rounded cursor-pointer"
                      >
                        {deletingId === detail.id ? 'Deleting...' : 'Confirm Delete'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteProjectId(null)}
                        className="px-3 py-1 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {detail.status === 'COMPLETED_WITH_WARNINGS' &&
                  detail.remainingWarnings &&
                  detail.remainingWarnings.length > 0 && (
                    <div className="px-5 py-2.5 bg-amber-50 dark:bg-amber-950/40 border-b border-amber-200 dark:border-amber-900 text-xs text-amber-900 dark:text-amber-200">
                      <span className="font-semibold">Completed (minor issues):</span>{' '}
                      {detail.remainingWarnings.slice(0, 3).join(' · ')}
                    </div>
                  )}

                {/* Segmented Tabs */}
                <div className="px-5 py-2.5 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex items-center gap-1 overflow-x-auto">
                  {(
                    [
                      ['files', `Workspace (${detail.files.length})`],
                      ['tasks', `Task List (${detail.tasks.length})`],
                      ['qa', `Tests & QA (${detail.testResults.length})`],
                      ['overview', 'Checklist & Overview'],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setActiveTab(key)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                        activeTab === key
                          ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white border border-slate-200 dark:border-slate-700'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {/* Tab Content */}
                {activeTab === 'files' && (
                  <div className="h-[600px] xl:h-[680px]">
                    <WorkspacePanel
                      project={detail}
                      onProjectMutated={async () => {
                        await loadProjects();
                        await loadDetail(detail.id);
                      }}
                      onProjectDeleted={() => {
                        void loadProjects();
                      }}
                      onFixErrorsInChat={
                        onFixProjectErrorsInChat
                          ? (prompt) => onFixProjectErrorsInChat(detail, prompt)
                          : undefined
                      }
                    />
                  </div>
                )}

                {activeTab === 'tasks' && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-50 dark:bg-slate-950 text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                        <tr>
                          <th className="py-2.5 px-4 font-medium">Task</th>
                          <th className="py-2.5 px-4 font-medium">Executor</th>
                          <th className="py-2.5 px-4 font-medium">Target File</th>
                          <th className="py-2.5 px-4 font-medium">Model</th>
                          <th className="py-2.5 px-4 font-medium">Status</th>
                          <th className="py-2.5 px-4 font-medium text-right">Duration</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                        {detail.tasks.map((task) => (
                          <tr key={task.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                            <td className="py-2.5 px-4">
                              <div className="font-medium text-slate-900 dark:text-white">{task.title}</div>
                              <div className="text-slate-500 dark:text-slate-400 mt-0.5">
                                {task.requiredCapability} · {task.dependencies.length} deps · {task.retryCount} retries
                              </div>
                              {task.errorMessage && (
                                <div className="text-red-600 dark:text-red-400 mt-0.5 break-words">
                                  {task.errorMessage}
                                </div>
                              )}
                            </td>
                            <td className="py-2.5 px-4 whitespace-nowrap text-slate-700 dark:text-slate-300">
                              {task.assignedRole ? ROLE_LABEL[task.assignedRole] : 'Worker'}
                            </td>
                            <td className="py-2.5 px-4 font-mono text-slate-600 dark:text-slate-300">
                              {task.targetFile ?? '—'}
                            </td>
                            <td className="py-2.5 px-4 font-mono text-slate-600 dark:text-slate-300">
                              {task.modelUsed ?? '—'}
                            </td>
                            <td className="py-2.5 px-4">
                              <span
                                className={`font-medium ${
                                  task.status === 'VERIFIED' || task.status === 'COMPLETED'
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : task.status === 'FAILED' || task.status === 'REJECTED'
                                      ? 'text-red-600 dark:text-red-400'
                                      : 'text-blue-600 dark:text-blue-400'
                                }`}
                              >
                                {task.status}
                              </span>
                            </td>
                            <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300">
                              {task.durationMs != null ? `${task.durationMs}ms` : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {activeTab === 'qa' && (
                  <div className="p-6 space-y-6">
                    {detail.ceoReviewJson ? (
                      <div className="p-4 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold text-slate-900 dark:text-white">
                            CEO Final Gate Verdict
                          </span>
                          <span
                            className={`text-xs font-bold uppercase ${
                              detail.ceoReviewJson.verdict === 'approve'
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-red-600 dark:text-red-400'
                            }`}
                          >
                            {detail.ceoReviewJson.verdict}
                          </span>
                        </div>
                        <p className="text-sm text-slate-700 dark:text-slate-300">
                          {detail.ceoReviewJson.summary}
                        </p>
                        {detail.ceoReviewJson.issues.length > 0 && (
                          <ul className="space-y-1 text-xs text-red-600 dark:text-red-400 pt-1">
                            {detail.ceoReviewJson.issues.map((iss, idx) => (
                              <li key={idx}>
                                [{iss.severity}] {iss.file}: {iss.problem} ({iss.requiredFix})
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ) : detail.ceoVerdict ? (
                      <div className="p-4 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
                        <div className="text-xs font-semibold text-slate-900 dark:text-white mb-1">
                          CEO Final Review Verdict
                        </div>
                        <p className="text-sm text-slate-700 dark:text-slate-300">{detail.ceoVerdict}</p>
                      </div>
                    ) : null}

                    {detail.managerReport && detail.managerReport.length > 0 && (
                      <div className="space-y-2">
                        <h4 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                          Manager File-by-File Review Report
                        </h4>
                        {detail.consistencySummary && (
                          <p className="text-xs text-slate-600 dark:text-slate-400">
                            {detail.consistencySummary}
                          </p>
                        )}
                        <div className="grid sm:grid-cols-2 gap-2">
                          {detail.managerReport.map((mr) => (
                            <div
                              key={mr.path}
                              className="p-2.5 border border-slate-200 dark:border-slate-800 rounded-lg text-xs flex items-start justify-between gap-2"
                            >
                              <div className="min-w-0">
                                <div className="font-mono font-medium text-slate-900 dark:text-white truncate">
                                  {mr.path}
                                </div>
                                {mr.issues.length > 0 && (
                                  <div className="text-red-600 dark:text-red-400 mt-1">
                                    {mr.issues.join(' · ')}
                                  </div>
                                )}
                              </div>
                              <span
                                className={`shrink-0 font-semibold ${
                                  mr.passed ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600'
                                }`}
                              >
                                {mr.passed ? (mr.fixedByRetry ? 'FIXED' : 'PASS') : 'ISSUES'}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h4 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                          Automated Static, DOM &amp; Live Browser Runtime Verification
                        </h4>
                        <button
                          type="button"
                          disabled={runningLiveProbe}
                          onClick={async () => {
                            if (!detail || runningLiveProbe) return;
                            setRunningLiveProbe(true);
                            try {
                              const tests =
                                detail.runtimeTests && detail.runtimeTests.length > 0
                                  ? detail.runtimeTests
                                  : synthesizeRuntimeTests(detail.files, detail.checklist);
                              const report = await runBrowserRuntimeVerification(detail.files, tests, {
                                timeoutMs: 7000,
                              });
                              setLiveRuntimeReport(report);
                            } finally {
                              setRunningLiveProbe(false);
                            }
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 disabled:opacity-60 rounded-lg cursor-pointer"
                        >
                          <FlaskConical className={`w-3.5 h-3.5 ${runningLiveProbe ? 'animate-pulse' : ''}`} />
                          {runningLiveProbe ? 'Running Live Tests...' : 'Run Live Runtime Tests'}
                        </button>
                      </div>

                      {liveRuntimeReport && (
                        <div
                          className={`p-4 border rounded-lg space-y-2 ${
                            liveRuntimeReport.passed
                              ? 'border-emerald-200 dark:border-emerald-800 bg-emerald-50/50 dark:bg-emerald-950/30'
                              : 'border-red-200 dark:border-red-900 bg-red-50/60 dark:bg-red-950/30'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="font-semibold text-slate-900 dark:text-white">
                              Live Browser Sandbox Verification ({liveRuntimeReport.durationMs}ms)
                            </span>
                            <div className="flex items-center gap-2">
                              <span
                                className={`font-medium tabular-nums ${
                                  liveRuntimeReport.passed
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : 'text-red-600 dark:text-red-400'
                                }`}
                              >
                                {liveRuntimeReport.passed ? 'PASSED' : 'FAILED'} · {liveRuntimeReport.passedChecks}/
                                {liveRuntimeReport.totalChecks} checks
                              </span>
                              {!liveRuntimeReport.passed && onFixProjectErrorsInChat && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    const errDetails = [
                                      ...(liveRuntimeReport.blankScreen ? ['- Blank screen rendered'] : []),
                                      ...liveRuntimeReport.runtimeErrors.map(
                                        (e) =>
                                          `- ${e.source ? `${e.source}:` : ''}${e.line ? `L${e.line}: ` : ''}${e.message}`,
                                      ),
                                      ...liveRuntimeReport.assertionResults
                                        .filter((a) => !a.passed)
                                        .map((a) => `- ${a.label}: ${a.detail}`),
                                    ].join('\n');
                                    onFixProjectErrorsInChat(
                                      detail,
                                      `Fix these runtime verification failures in "${detail.name}":\n${errDetails}`,
                                    );
                                  }}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-white bg-zinc-900 dark:bg-blue-600 rounded-md cursor-pointer"
                                >
                                  <Sparkles className="w-3 h-3" />
                                  Fix with AI
                                </button>
                              )}
                            </div>
                          </div>
                          <pre className="text-xs font-mono text-slate-600 dark:text-slate-400 whitespace-pre-wrap">
                            {[
                              liveRuntimeReport.summary,
                              ...liveRuntimeReport.runtimeErrors.map(
                                (e) =>
                                  `[ERROR] ${e.source ? `${e.source}:` : ''}${e.line ? `L${e.line}: ` : ''}${e.message}`,
                              ),
                              ...liveRuntimeReport.assertionResults.map((a) => `[${a.passed ? 'PASS' : 'FAIL'}] ${a.label} — ${a.detail}`),
                            ].join('\n')}
                          </pre>
                        </div>
                      )}

                      {detail.testResults.map((tr) => (
                        <div
                          key={tr.id}
                          className="p-4 border border-slate-200 dark:border-slate-800 rounded-lg space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-semibold text-slate-900 dark:text-white">
                              {tr.suiteName}
                            </span>
                            <span
                              className={`font-medium tabular-nums ${
                                tr.passed
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-red-600 dark:text-red-400'
                              }`}
                            >
                              {tr.passed ? 'PASSED' : 'FAILED'} · {tr.passedChecks}/{tr.totalChecks} checks
                            </span>
                          </div>
                          <pre className="text-xs font-mono text-slate-600 dark:text-slate-400 whitespace-pre-wrap">
                            {tr.outputLog}
                          </pre>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {activeTab === 'overview' && (
                  <div className="p-6 space-y-5 text-sm">
                    {detail.blockedReason && (
                      <div className="p-3 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-lg text-xs text-red-700 dark:text-red-300">
                        <strong>Blocked:</strong> {detail.blockedReason}
                      </div>
                    )}
                    <div>
                      <h4 className="text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1">
                        Description
                      </h4>
                      <p className="text-slate-800 dark:text-slate-200">{detail.description}</p>
                    </div>
                    {detail.allocationPlan && (
                      <div>
                        <h4 className="text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1">
                          Manager Allocation Plan
                        </h4>
                        <p className="text-xs font-mono text-slate-800 dark:text-slate-200">
                          {detail.allocationPlan}
                        </p>
                      </div>
                    )}
                    <div>
                      <h4 className="text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1">
                        Architecture Summary
                      </h4>
                      <p className="text-slate-800 dark:text-slate-200 whitespace-pre-wrap">
                        {detail.architectureSummary || 'Pending architecture summary.'}
                      </p>
                    </div>
                    <div>
                      <h4 className="text-xs font-semibold text-slate-500 dark:text-slate-400 mb-2">
                        Requirements Checklist ({(detail.checklist ?? detail.requirements).length})
                      </h4>
                      {detail.checklist && detail.checklist.length > 0 ? (
                        <ul className="space-y-2">
                          {detail.checklist.map((item) => (
                            <li
                              key={item.id}
                              className="flex items-start gap-2 text-xs text-slate-700 dark:text-slate-300"
                            >
                              {item.passed === true ? (
                                <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                              ) : item.checked ? (
                                <XCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                              ) : (
                                <span className="w-4 h-4 rounded-full border border-slate-400 shrink-0 mt-0.5" />
                              )}
                              <div>
                                <div className="font-medium text-slate-900 dark:text-white">{item.text}</div>
                                <div className="text-slate-500 dark:text-slate-400">
                                  {item.evidence || (item.checked ? 'Checked' : 'not checked')}
                                </div>
                              </div>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <ul className="list-disc pl-5 space-y-1 text-slate-700 dark:text-slate-300">
                          {detail.requirements.map((req, i) => (
                            <li key={i}>{req}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {detail && (
        <PreviewModal
          isOpen={previewOpen}
          projectName={detail.name}
          files={detail.files}
          runtimeTests={detail.runtimeTests}
          onFixErrorsInChat={
            onFixProjectErrorsInChat
              ? (prompt) => onFixProjectErrorsInChat(detail, prompt)
              : undefined
          }
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </div>
  );
}
