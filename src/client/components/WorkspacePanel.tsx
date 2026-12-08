import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  Edit2,
  Eye,
  FileCode2,
  FileJson,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Image as ImageIcon,
  Maximize2,
  Minimize2,
  Monitor,
  MoreHorizontal,
  RefreshCw,
  Search,
  Smartphone,
  Sparkles,
  Tablet,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { LiveFileStatus, ProjectDetail, ProjectFileRecord } from '../../shared/types';
import { apiFetch } from '../apiClient';
import {
  buildFolderTree,
  bundleProjectToHtml,
  findFileReferences,
  guessMimeType,
  normalizeRepoPath,
  sanitizeProjectSlug,
  type FolderTreeNode,
} from '../lib/projectBundler';
import { decodeEntryToBytes, downloadProjectZip, triggerBlobDownload } from '../lib/zipBuilder';
import { CodeViewerPane } from './CodeViewerPane';
import { PreviewModal } from './PreviewModal';

interface WorkspacePanelProps {
  project: ProjectDetail | null;
  liveFiles?: LiveFileStatus[];
  isBuilding?: boolean;
  compact?: boolean;
  expanded?: boolean;
  onToggleExpand?: () => void;
  onClose?: () => void;
  onProjectMutated: () => void | Promise<void>;
  onProjectDeleted?: () => void;
  onFixErrorsInChat?: (fixPrompt: string) => void;
}

type WorkbenchTab = 'code' | 'preview';
type PreviewViewport = 'mobile' | 'tablet' | 'desktop';

interface InlineRuntimeError {
  id: string;
  message: string;
  source: string;
  line: number | null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function fileIcon(path: string) {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'ico'].includes(ext)) {
    return <ImageIcon className="w-3.5 h-3.5 text-violet-500 shrink-0" aria-hidden="true" />;
  }
  if (ext === 'json') {
    return <FileJson className="w-3.5 h-3.5 text-amber-500 shrink-0" aria-hidden="true" />;
  }
  if (ext === 'md' || ext === 'txt') {
    return <FileText className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />;
  }
  if (ext === 'zip') {
    return <Archive className="w-3.5 h-3.5 text-emerald-500 shrink-0" aria-hidden="true" />;
  }
  return <FileCode2 className="w-3.5 h-3.5 text-blue-500 shrink-0" aria-hidden="true" />;
}

async function optimizeImageIfNeeded(file: File): Promise<{ content: string; mimeType: string }> {
  const rawUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });

  if (file.type === 'image/svg+xml' || file.size <= 350 * 1024) {
    return { content: rawUrl, mimeType: file.type || 'image/png' };
  }

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image load error'));
      el.src = rawUrl;
    });
    const maxDim = 1200;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return { content: rawUrl, mimeType: file.type || 'image/png' };
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const outType = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
    return {
      content: canvas.toDataURL(outType, 0.82),
      mimeType: outType,
    };
  } catch {
    return { content: rawUrl, mimeType: file.type || 'image/png' };
  }
}

export function WorkspacePanel({
  project,
  liveFiles = [],
  isBuilding = false,
  compact = false,
  expanded = false,
  onToggleExpand,
  onClose,
  onProjectMutated,
  onProjectDeleted,
  onFixErrorsInChat,
}: WorkspacePanelProps) {
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>('code');
  const [narrowExplorerOpen, setNarrowExplorerOpen] = useState(false);
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  // Inline Preview & Modal state
  const [previewEntry, setPreviewEntry] = useState<string | undefined>(undefined);
  const [previewViewport, setPreviewViewport] = useState<PreviewViewport>('desktop');
  const [previewNonce, setPreviewNonce] = useState(0);
  const [inlineRuntimeErrors, setInlineRuntimeErrors] = useState<InlineRuntimeError[]>([]);
  const [modalPreviewOpen, setModalPreviewOpen] = useState(false);

  // Create / Rename / Delete state
  const [creatingType, setCreatingType] = useState<'file' | 'folder' | null>(null);
  const [createPrefix, setCreatePrefix] = useState('');
  const [createValue, setCreateValue] = useState('');
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<{
    kind: 'file' | 'folder' | 'project';
    target: string;
    refs?: string[];
  } | null>(null);

  const [dragActive, setDragActive] = useState(false);
  const [busyMsg, setBusyMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const uploadTargetFolderRef = useRef<string>('');
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [moreMenuOpen]);

  useEffect(() => {
    if (workbenchTab !== 'preview') return;
    const onMessage = (ev: MessageEvent) => {
      if (ev.data && typeof ev.data === 'object' && ev.data.type === 'kaalz:preview-error') {
        const payload = ev.data as { message?: string; source?: string; line?: number | null };
        setInlineRuntimeErrors((prev) => [
          ...prev.slice(-9),
          {
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            message: payload.message || 'Runtime error in preview',
            source: payload.source || '',
            line: payload.line ?? null,
          },
        ]);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [workbenchTab]);

  const files = project?.files ?? [];
  const liveStatusMap = useMemo(() => {
    const m = new Map<string, LiveFileStatus>();
    for (const lf of liveFiles) m.set(normalizeRepoPath(lf.path).toLowerCase(), lf);
    return m;
  }, [liveFiles]);

  const mergedDisplayFiles: ProjectFileRecord[] = useMemo(() => {
    const list = [...files];
    const seen = new Set(files.map((f) => normalizeRepoPath(f.path).toLowerCase()));
    for (const lf of liveFiles) {
      const k = normalizeRepoPath(lf.path).toLowerCase();
      if (!seen.has(k) && project) {
        list.push({
          id: `live_${k}`,
          projectId: project.id,
          path: lf.path,
          language: lf.path.split('.').pop() || 'text',
          content: '// Writing file...',
          lines: lf.lines,
          ownerAgentId: null,
          version: 1,
          checksum: '',
          updatedAt: new Date().toISOString(),
          status: lf.status,
          sizeBytes: lf.sizeBytes,
        });
      }
    }
    return list;
  }, [files, liveFiles, project]);

  const htmlFiles = useMemo(
    () =>
      mergedDisplayFiles.filter(
        (f) => f.path.toLowerCase().endsWith('.html') || f.path.toLowerCase().endsWith('.htm'),
      ),
    [mergedDisplayFiles],
  );

  const effectivePreviewEntry =
    previewEntry && htmlFiles.some((h) => h.path === previewEntry)
      ? previewEntry
      : htmlFiles.find((h) => h.path.toLowerCase() === 'index.html')?.path ??
        htmlFiles[0]?.path ??
        'index.html';

  const inlineBundledHtml = useMemo(() => {
    if (workbenchTab !== 'preview' || mergedDisplayFiles.length === 0) return '';
    return bundleProjectToHtml(mergedDisplayFiles, {
      entryPath: effectivePreviewEntry,
      injectErrorBridge: true,
      titleFallback: project?.name ?? 'Preview',
    });
  }, [workbenchTab, mergedDisplayFiles, effectivePreviewEntry, project?.name, previewNonce]);

  const activeFile =
    mergedDisplayFiles.find((f) => f.path === selectedPath) ??
    mergedDisplayFiles.find((f) => f.path.toLowerCase() === 'index.html') ??
    mergedDisplayFiles[0] ??
    null;

  const treeNodes = useMemo(
    () => buildFolderTree(mergedDisplayFiles, project?.folders ?? []),
    [mergedDisplayFiles, project?.folders],
  );

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    const results: Array<{ path: string; lineNum: number; snippet: string }> = [];
    for (const f of mergedDisplayFiles) {
      if (f.path.toLowerCase().includes(q)) {
        results.push({ path: f.path, lineNum: 1, snippet: `File matches "${searchQuery}"` });
      }
      if (f.isBinary) continue;
      const lines = f.content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(q)) {
          results.push({ path: f.path, lineNum: i + 1, snippet: lines[i].trim().slice(0, 80) });
          break;
        }
      }
    }
    return results;
  }, [mergedDisplayFiles, searchQuery]);

  if (!project && liveFiles.length === 0) {
    return (
      <div className="h-full flex flex-col bg-white dark:bg-slate-900">
        {onClose && (
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-900 dark:text-white">Workspace</span>
            <button
              type="button"
              aria-label="Close workspace panel"
              onClick={onClose}
              className="p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-white rounded-md cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
          <div className="w-11 h-11 rounded-xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center mb-3">
            <Folder className="w-5 h-5 text-slate-400" aria-hidden="true" />
          </div>
          <p className="text-sm font-medium text-slate-800 dark:text-slate-200">Workspace Empty</p>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-xs leading-relaxed">
            Describe an app or website in Chat to generate live workspace files, edit source code, preview inline, and export ZIP bundles.
          </p>
        </div>
      </div>
    );
  }

  const totalBytes = mergedDisplayFiles.reduce(
    (s, f) => s + (f.sizeBytes ?? new TextEncoder().encode(f.content).byteLength),
    0,
  );
  const totalLines = mergedDisplayFiles.reduce((s, f) => s + f.lines, 0);

  // Use always side-by-side layout when wide (!compact or expanded), or on xl+ in compact mode;
  // Below xl in compact mode (or mobile), show crisp toggleable Files drawer so nothing squashes vertically.
  const alwaysSplitHorizontal = !compact || expanded;

  async function handleDownloadZip() {
    if (!project || mergedDisplayFiles.length === 0) return;
    setBusyMsg('Building ZIP archive...');
    setErrorMsg(null);
    try {
      await downloadProjectZip(project.name, mergedDisplayFiles);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'ZIP export failed.');
    } finally {
      setBusyMsg(null);
    }
  }

  function handleExportSingleHtml() {
    if (!project) return;
    const html = bundleProjectToHtml(mergedDisplayFiles, {
      injectErrorBridge: false,
      titleFallback: project.name,
    });
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    triggerBlobDownload(blob, `${sanitizeProjectSlug(project.name)}.html`);
  }

  async function handleDownloadAllFilesSeparately() {
    for (const f of mergedDisplayFiles) {
      const bytes = decodeEntryToBytes({
        path: f.path,
        content: f.content,
        isBinary: f.isBinary,
        mimeType: f.mimeType,
      });
      const buf = new Uint8Array(bytes.byteLength);
      buf.set(bytes);
      const blob = new Blob([buf], { type: f.mimeType || guessMimeType(f.path) });
      const base = f.path.split('/').pop() || 'file.txt';
      triggerBlobDownload(blob, base);
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!project || !creatingType) return;
    const clean = normalizeRepoPath(createPrefix ? `${createPrefix}/${createValue}` : createValue);
    if (!clean) return;
    setErrorMsg(null);
    try {
      if (creatingType === 'folder') {
        await apiFetch(`/api/projects/${project.id}/folders`, {
          method: 'POST',
          body: JSON.stringify({ folderPath: clean }),
        });
        setExpandedFolders((prev) => ({ ...prev, [clean]: true }));
      } else {
        await apiFetch(`/api/projects/${project.id}/files`, {
          method: 'POST',
          body: JSON.stringify({
            path: clean,
            content: clean.endsWith('.html')
              ? `<!doctype html>\n<html lang="en">\n<head><meta charset="UTF-8"><title>${clean}</title></head>\n<body>\n  <h1>${clean}</h1>\n</body>\n</html>\n`
              : clean.endsWith('.json')
                ? '{\n  "ok": true\n}\n'
                : '',
          }),
        });
        setSelectedPath(clean);
        setWorkbenchTab('code');
        setNarrowExplorerOpen(false);
      }
      setCreatingType(null);
      setCreatePrefix('');
      setCreateValue('');
      await onProjectMutated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Creation failed.');
    }
  }

  async function handleRenameSubmit(oldPath: string) {
    if (!project) return;
    const nextPath = normalizeRepoPath(renameValue);
    if (!nextPath || nextPath === oldPath) {
      setRenamingPath(null);
      return;
    }
    setErrorMsg(null);
    try {
      await apiFetch(`/api/projects/${project.id}/files`, {
        method: 'PATCH',
        body: JSON.stringify({ action: 'rename', path: oldPath, newPath: nextPath }),
      });
      setRenamingPath(null);
      setSelectedPath(nextPath);
      await onProjectMutated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Rename failed.');
    }
  }

  async function handleDuplicateFile(path: string) {
    if (!project) return;
    setErrorMsg(null);
    try {
      await apiFetch(`/api/projects/${project.id}/files`, {
        method: 'PATCH',
        body: JSON.stringify({ action: 'duplicate', path }),
      });
      await onProjectMutated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Duplicate failed.');
    }
  }

  async function handleSaveFileEdit(filePath: string, nextContent: string) {
    if (!project) return;
    await apiFetch(`/api/projects/${project.id}/files`, {
      method: 'PATCH',
      body: JSON.stringify({ action: 'update', path: filePath, content: nextContent }),
    });
    await onProjectMutated();
  }

  async function executeConfirmedDelete() {
    if (!project || !confirmDelete) return;
    setErrorMsg(null);
    try {
      if (confirmDelete.kind === 'file') {
        await apiFetch(`/api/projects/${project.id}/files`, {
          method: 'DELETE',
          body: JSON.stringify({ path: confirmDelete.target }),
        });
        if (selectedPath === confirmDelete.target) setSelectedPath(null);
        await onProjectMutated();
      } else if (confirmDelete.kind === 'folder') {
        await apiFetch(`/api/projects/${project.id}/folders`, {
          method: 'DELETE',
          body: JSON.stringify({ folderPath: confirmDelete.target }),
        });
        await onProjectMutated();
      } else if (confirmDelete.kind === 'project') {
        await apiFetch(`/api/projects/${project.id}`, { method: 'DELETE' });
        onProjectDeleted?.();
      }
      setConfirmDelete(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Delete failed.');
    }
  }

  async function handleFilesUpload(fileList: FileList | null, targetFolder = '') {
    if (!project || !fileList || fileList.length === 0) return;
    setBusyMsg('Uploading to workspace...');
    setErrorMsg(null);
    try {
      for (const f of Array.from(fileList)) {
        const cleanName = f.name.replace(/[^a-zA-Z0-9._-]/g, '_');
        const destPath = normalizeRepoPath(targetFolder ? `${targetFolder}/${cleanName}` : cleanName);
        if (f.type.startsWith('image/') && f.type !== 'image/svg+xml') {
          const opt = await optimizeImageIfNeeded(f);
          await apiFetch(`/api/projects/${project.id}/files`, {
            method: 'POST',
            body: JSON.stringify({
              path: destPath,
              content: opt.content,
              isBinary: true,
              mimeType: opt.mimeType,
            }),
          });
        } else {
          const text = await f.text();
          await apiFetch(`/api/projects/${project.id}/files`, {
            method: 'POST',
            body: JSON.stringify({ path: destPath, content: text, isBinary: false }),
          });
        }
        setSelectedPath(destPath);
        setWorkbenchTab('code');
        setNarrowExplorerOpen(false);
      }
      await onProjectMutated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setBusyMsg(null);
    }
  }

  function openInlinePreview(entry?: string) {
    setInlineRuntimeErrors([]);
    if (entry) setPreviewEntry(entry);
    setWorkbenchTab('preview');
  }

  function renderTreeNodes(nodes: FolderTreeNode[], depth = 0): React.ReactNode {
    return nodes.map((node) => {
      if (node.type === 'folder') {
        const isOpen = expandedFolders[node.path] !== false;
        return (
          <div key={node.path}>
            <div
              style={{ paddingLeft: `${depth * 12 + 8}px` }}
              className="group flex items-center justify-between gap-1 pr-1.5 py-1.5 text-xs hover:bg-slate-100 dark:hover:bg-slate-800/70 rounded-md"
            >
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() =>
                  setExpandedFolders((prev) => ({ ...prev, [node.path]: !isOpen }))
                }
                className="flex items-center gap-1.5 min-w-0 flex-1 text-left font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
              >
                {isOpen ? (
                  <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
                )}
                {isOpen ? (
                  <FolderOpen className="w-3.5 h-3.5 text-amber-500 shrink-0" aria-hidden="true" />
                ) : (
                  <Folder className="w-3.5 h-3.5 text-amber-500 shrink-0" aria-hidden="true" />
                )}
                <span className="truncate font-mono">{node.name}</span>
              </button>

              {project && (
                <div className="flex items-center gap-0.5 opacity-80 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 transition-opacity">
                  <button
                    type="button"
                    aria-label={`New file inside ${node.path}`}
                    title="New file"
                    onClick={() => {
                      setCreatingType('file');
                      setCreatePrefix(node.path);
                      setCreateValue('');
                    }}
                    className="p-1 text-slate-500 hover:text-slate-900 dark:hover:text-white rounded cursor-pointer"
                  >
                    <FilePlus className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Upload to ${node.path}`}
                    title="Upload file"
                    onClick={() => {
                      uploadTargetFolderRef.current = node.path;
                      uploadInputRef.current?.click();
                    }}
                    className="p-1 text-slate-500 hover:text-slate-900 dark:hover:text-white rounded cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete folder ${node.path}`}
                    title="Delete folder"
                    onClick={() => setConfirmDelete({ kind: 'folder', target: node.path })}
                    className="p-1 text-slate-500 hover:text-red-600 rounded cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
            {isOpen && <div>{renderTreeNodes(node.children, depth + 1)}</div>}
          </div>
        );
      }

      const f = mergedDisplayFiles.find((x) => normalizeRepoPath(x.path) === node.path);
      const liveInfo = liveStatusMap.get(node.path.toLowerCase());
      const status = liveInfo?.status ?? f?.status ?? 'done';
      const sizeBytes = liveInfo?.sizeBytes ?? f?.sizeBytes ?? (f ? f.content.length : 0);
      const isSelected = activeFile?.path === (f?.path ?? node.path);
      const isHtml =
        node.name.toLowerCase().endsWith('.html') || node.name.toLowerCase().endsWith('.htm');

      if (renamingPath === node.path) {
        return (
          <form
            key={node.path}
            style={{ paddingLeft: `${depth * 12 + 12}px` }}
            onSubmit={(e) => {
              e.preventDefault();
              void handleRenameSubmit(node.path);
            }}
            className="flex items-center gap-1 pr-2 py-1"
          >
            <input
              aria-label={`Rename ${node.name}`}
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              autoFocus
              className="flex-1 min-w-0 px-2 py-1 text-xs font-mono bg-white dark:bg-slate-950 border border-blue-500 rounded"
            />
            <button
              type="submit"
              className="px-2 py-1 text-[11px] font-medium bg-blue-600 text-white rounded cursor-pointer"
            >
              Save
            </button>
            <button
              type="button"
              onClick={() => setRenamingPath(null)}
              className="px-2 py-1 text-[11px] bg-slate-200 dark:bg-slate-800 rounded cursor-pointer"
            >
              Cancel
            </button>
          </form>
        );
      }

      return (
        <div
          key={node.path}
          style={{ paddingLeft: `${depth * 12 + 10}px` }}
          className={`group flex items-center justify-between gap-1.5 pr-1.5 py-1.5 text-xs rounded-md transition-colors ${
            isSelected
              ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-medium'
              : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/60'
          }`}
        >
          <button
            type="button"
            onClick={() => {
              setSelectedPath(f?.path ?? node.path);
              setNarrowExplorerOpen(false);
            }}
            className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
          >
            {status === 'writing' ? (
              <span
                title="Writing file"
                className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse shrink-0"
              />
            ) : status === 'error' ? (
              <span title="File error" className="w-1.5 h-1.5 rounded-full bg-red-500 shrink-0" />
            ) : null}
            {fileIcon(node.path)}
            <span className="truncate font-mono">{node.name}</span>
          </button>

          <div className="flex items-center gap-0.5 shrink-0">
            <span className="text-[11px] text-slate-400 tabular-nums mr-0.5 group-hover:hidden group-focus-within:hidden">
              {formatBytes(sizeBytes)}
            </span>
            <div className="flex md:hidden md:group-hover:flex md:group-focus-within:flex items-center gap-0.5">
              {isHtml && (
                <button
                  type="button"
                  aria-label={`Preview ${node.name}`}
                  title="Preview"
                  onClick={() => openInlinePreview(node.path)}
                  className="p-1 text-blue-600 dark:text-blue-400 hover:bg-blue-100 dark:hover:bg-blue-900/40 rounded cursor-pointer"
                >
                  <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
              {f && (
                <button
                  type="button"
                  aria-label={`Download ${node.name}`}
                  title="Download"
                  onClick={() => {
                    const bytes = decodeEntryToBytes(f);
                    const buf = new Uint8Array(bytes.byteLength);
                    buf.set(bytes);
                    triggerBlobDownload(
                      new Blob([buf], { type: f.mimeType || guessMimeType(f.path) }),
                      node.name,
                    );
                  }}
                  className="p-1 text-slate-500 hover:text-slate-900 dark:hover:text-white rounded cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
              {project && (
                <>
                  <button
                    type="button"
                    aria-label={`Rename ${node.name}`}
                    title="Rename"
                    onClick={() => {
                      setRenamingPath(node.path);
                      setRenameValue(node.path);
                    }}
                    className="p-1 text-slate-500 hover:text-slate-900 dark:hover:text-white rounded cursor-pointer"
                  >
                    <Edit2 className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Duplicate ${node.name}`}
                    title="Duplicate"
                    onClick={() => void handleDuplicateFile(node.path)}
                    className="p-1 text-slate-500 hover:text-slate-900 dark:hover:text-white rounded cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete ${node.name}`}
                    title="Delete"
                    onClick={() => {
                      const refs = findFileReferences(mergedDisplayFiles, node.path);
                      setConfirmDelete({ kind: 'file', target: node.path, refs });
                    }}
                    className="p-1 text-slate-500 hover:text-red-600 rounded cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      );
    });
  }

  const explorerPane = (
    <div className="flex flex-col h-full bg-slate-50/70 dark:bg-slate-950/70 overflow-hidden">
      {/* Crisp Explorer Header */}
      <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 shrink-0">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
          Explorer
        </span>
        {project && (
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              aria-label="New file"
              title="New file"
              onClick={() => {
                setCreatingType('file');
                setCreatePrefix('');
                setCreateValue('');
              }}
              className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-800 rounded-md cursor-pointer"
            >
              <FilePlus className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="New folder"
              title="New folder"
              onClick={() => {
                setCreatingType('folder');
                setCreatePrefix('');
                setCreateValue('');
              }}
              className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-800 rounded-md cursor-pointer"
            >
              <FolderPlus className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="Upload files"
              title="Upload files or images"
              onClick={() => {
                uploadTargetFolderRef.current = '';
                uploadInputRef.current?.click();
              }}
              className="p-1.5 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-800 rounded-md cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      {/* Inline Search */}
      <div className="px-2.5 py-2 border-b border-slate-200 dark:border-slate-800 shrink-0">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
          <input
            type="search"
            aria-label="Search files and contents"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search files & code..."
            className="w-full pl-8 pr-2.5 py-1.5 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
        </div>
      </div>

      {/* File Tree */}
      <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
        {searchQuery.trim() ? (
          <div className="space-y-1">
            {searchMatches.length === 0 ? (
              <div className="p-3 text-xs text-slate-500">No matches found.</div>
            ) : (
              searchMatches.map((m, idx) => (
                <button
                  key={`${m.path}_${idx}`}
                  type="button"
                  onClick={() => {
                    setSelectedPath(m.path);
                    setNarrowExplorerOpen(false);
                  }}
                  className="w-full text-left px-2.5 py-1.5 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 text-xs cursor-pointer"
                >
                  <div className="font-mono font-medium text-blue-600 dark:text-blue-400 truncate">
                    {m.path} (L{m.lineNum})
                  </div>
                  <div className="text-[11px] text-slate-500 truncate">{m.snippet}</div>
                </button>
              ))
            )}
          </div>
        ) : (
          renderTreeNodes(treeNodes)
        )}
      </div>
    </div>
  );

  const previewFrameWidth =
    previewViewport === 'mobile' ? '375px' : previewViewport === 'tablet' ? '768px' : '100%';

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={() => setDragActive(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        void handleFilesUpload(e.dataTransfer.files);
      }}
      className={`flex flex-col h-full bg-white dark:bg-slate-900 ${
        dragActive ? 'ring-2 ring-inset ring-blue-500 bg-blue-50/20 dark:bg-blue-950/20' : ''
      }`}
    >
      <input
        ref={uploadInputRef}
        type="file"
        multiple
        onChange={(e) => {
          void handleFilesUpload(e.target.files, uploadTargetFolderRef.current);
          uploadTargetFolderRef.current = '';
          e.target.value = '';
        }}
        className="hidden"
      />

      {/* Unified Single-Row Workbench Header */}
      <div className="px-2.5 sm:px-3.5 py-2 sm:py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-1.5 sm:gap-2 shrink-0">
        <div className="min-w-0 flex-1">
          <h3 className="text-xs sm:text-sm font-semibold text-slate-900 dark:text-white truncate">
            {project?.name ?? 'Building Workspace'}
          </h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums truncate">
            {mergedDisplayFiles.length} files
            <span className="hidden sm:inline"> · {totalLines.toLocaleString()} lines</span> ·{' '}
            {formatBytes(totalBytes)}
            {isBuilding ? ' · Live' : ''}
          </p>
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          {/* Inline Code | Preview Segmented Switch */}
          <div
            role="tablist"
            aria-label="Workspace mode"
            className="inline-flex items-center bg-slate-100 dark:bg-slate-800 p-0.5 rounded-lg"
          >
            <button
              type="button"
              role="tab"
              aria-selected={workbenchTab === 'code'}
              onClick={() => setWorkbenchTab('code')}
              className={`inline-flex items-center gap-1 px-2 sm:px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                workbenchTab === 'code'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Code2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Code</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={workbenchTab === 'preview'}
              disabled={mergedDisplayFiles.length === 0}
              onClick={() => openInlinePreview()}
              className={`inline-flex items-center gap-1 px-2 sm:px-2.5 py-1 text-xs font-medium rounded-md transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap ${
                workbenchTab === 'preview'
                  ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Eye className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Preview</span>
            </button>
          </div>

          <button
            type="button"
            disabled={!project || mergedDisplayFiles.length === 0}
            onClick={() => void handleDownloadZip()}
            className="inline-flex items-center gap-1 px-2 sm:px-2.5 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg cursor-pointer whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            <span>ZIP</span>
          </button>

          {onToggleExpand && (
            <button
              type="button"
              aria-label={expanded ? 'Dock workspace panel' : 'Expand workspace panel'}
              title={expanded ? 'Dock panel' : 'Expand workbench'}
              onClick={onToggleExpand}
              className="hidden lg:inline-flex p-1.5 text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg cursor-pointer"
            >
              {expanded ? (
                <Minimize2 className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
              )}
            </button>
          )}

          {project && (
            <div ref={moreMenuRef} className="relative">
              <button
                type="button"
                aria-label="Workspace actions menu"
                aria-expanded={moreMenuOpen}
                onClick={() => setMoreMenuOpen((v) => !v)}
                className="p-1.5 text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg cursor-pointer"
              >
                <MoreHorizontal className="w-4 h-4" aria-hidden="true" />
              </button>

              {moreMenuOpen && (
                <div className="absolute right-0 mt-1.5 w-48 z-50 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg shadow-lg py-1 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setWorkbenchTab('code');
                      setCreatingType('file');
                      setCreatePrefix('');
                      setCreateValue('');
                    }}
                    className="w-full px-3 py-2 text-left flex items-center gap-2 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <FilePlus className="w-3.5 h-3.5" aria-hidden="true" />
                    New file
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setWorkbenchTab('code');
                      setCreatingType('folder');
                      setCreatePrefix('');
                      setCreateValue('');
                    }}
                    className="w-full px-3 py-2 text-left flex items-center gap-2 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <FolderPlus className="w-3.5 h-3.5" aria-hidden="true" />
                    New folder
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      uploadTargetFolderRef.current = '';
                      uploadInputRef.current?.click();
                    }}
                    className="w-full px-3 py-2 text-left flex items-center gap-2 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                    Upload files / images
                  </button>
                  <div className="my-1 border-t border-slate-100 dark:border-slate-800" />
                  <button
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      handleExportSingleHtml();
                    }}
                    className="w-full px-3 py-2 text-left flex items-center gap-2 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <FileCode2 className="w-3.5 h-3.5" aria-hidden="true" />
                    Export single HTML
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleDownloadAllFilesSeparately();
                    }}
                    className="w-full px-3 py-2 text-left flex items-center gap-2 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" aria-hidden="true" />
                    Download all files
                  </button>
                  {onProjectDeleted && (
                    <>
                      <div className="my-1 border-t border-slate-100 dark:border-slate-800" />
                      <button
                        type="button"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          setConfirmDelete({ kind: 'project', target: project.name });
                        }}
                        className="w-full px-3 py-2 text-left flex items-center gap-2 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        Delete project
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {onClose && (
            <button
              type="button"
              aria-label="Close workspace panel"
              onClick={onClose}
              className="p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* Inline Create Form */}
      {creatingType && (
        <form
          onSubmit={(e) => void handleCreateSubmit(e)}
          className="px-3.5 py-2 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex items-center gap-1.5 shrink-0"
        >
          <input
            type="text"
            aria-label={creatingType === 'folder' ? 'New folder name' : 'New file path'}
            placeholder={
              creatingType === 'folder'
                ? 'e.g. assets'
                : createPrefix
                  ? `${createPrefix}/script.js`
                  : 'e.g. css/theme.css'
            }
            value={createValue}
            onChange={(e) => setCreateValue(e.target.value)}
            autoFocus
            className="flex-1 min-w-0 px-2.5 py-1 text-xs font-mono bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-md"
          />
          <button
            type="submit"
            className="px-3 py-1 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md cursor-pointer"
          >
            Create
          </button>
          <button
            type="button"
            onClick={() => setCreatingType(null)}
            className="px-2.5 py-1 text-xs text-slate-600 dark:text-slate-300 bg-slate-200 dark:bg-slate-800 rounded-md cursor-pointer"
          >
            Cancel
          </button>
        </form>
      )}

      {/* Confirmation Banner */}
      {confirmDelete && (
        <div
          role="alertdialog"
          aria-label="Confirm deletion"
          className="px-3.5 py-2.5 bg-red-50 dark:bg-red-950/60 border-b border-red-200 dark:border-red-900 text-xs space-y-1.5 shrink-0"
        >
          <p className="font-medium text-red-800 dark:text-red-300">
            Delete {confirmDelete.kind} "{confirmDelete.target}"?
          </p>
          {confirmDelete.refs && confirmDelete.refs.length > 0 && (
            <p className="text-red-700 dark:text-red-400">
              Referenced by: {confirmDelete.refs.join(', ')}
            </p>
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void executeConfirmedDelete()}
              className="px-2.5 py-1 font-medium text-white bg-red-600 hover:bg-red-700 rounded cursor-pointer"
            >
              Confirm Delete
            </button>
            <button
              type="button"
              onClick={() => setConfirmDelete(null)}
              className="px-2.5 py-1 text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {(busyMsg || errorMsg) && (
        <div className="px-3.5 py-1.5 text-xs bg-slate-100 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 shrink-0">
          {errorMsg ? <span className="text-red-600 dark:text-red-400">{errorMsg}</span> : busyMsg}
        </div>
      )}

      {/* Main Content Area: Code Split Workbench OR Inline Preview */}
      {workbenchTab === 'preview' ? (
        <div className="flex-1 min-h-0 flex flex-col bg-slate-100 dark:bg-slate-950">
          {/* Preview Sub-toolbar */}
          <div className="px-3 py-1.5 bg-slate-50 dark:bg-slate-900/90 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 text-xs shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              {htmlFiles.length > 1 ? (
                <select
                  aria-label="Inline preview entry HTML"
                  value={effectivePreviewEntry}
                  onChange={(e) => {
                    setInlineRuntimeErrors([]);
                    setPreviewEntry(e.target.value);
                  }}
                  className="px-2 py-1 text-xs font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded"
                >
                  {htmlFiles.map((hf) => (
                    <option key={hf.path} value={hf.path}>
                      {hf.path}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {effectivePreviewEntry}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <div className="inline-flex items-center bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-md p-0.5">
                <button
                  type="button"
                  aria-label="Mobile preview width"
                  onClick={() => setPreviewViewport('mobile')}
                  className={`p-1 rounded cursor-pointer ${
                    previewViewport === 'mobile'
                      ? 'bg-slate-900 dark:bg-blue-600 text-white'
                      : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <Smartphone className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label="Tablet preview width"
                  onClick={() => setPreviewViewport('tablet')}
                  className={`p-1 rounded cursor-pointer ${
                    previewViewport === 'tablet'
                      ? 'bg-slate-900 dark:bg-blue-600 text-white'
                      : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <Tablet className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label="Desktop preview width"
                  onClick={() => setPreviewViewport('desktop')}
                  className={`p-1 rounded cursor-pointer ${
                    previewViewport === 'desktop'
                      ? 'bg-slate-900 dark:bg-blue-600 text-white'
                      : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <Monitor className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>

              <button
                type="button"
                aria-label="Reload inline preview"
                onClick={() => {
                  setInlineRuntimeErrors([]);
                  setPreviewNonce((n) => n + 1);
                }}
                className="p-1.5 text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 rounded cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="Open full preview modal"
                title="Open preview window"
                onClick={() => setModalPreviewOpen(true)}
                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 rounded cursor-pointer"
              >
                <Maximize2 className="w-3 h-3" aria-hidden="true" />
                <span className="hidden sm:inline">Pop out</span>
              </button>
            </div>
          </div>

          <div className="flex-1 min-h-[380px] overflow-auto flex justify-center p-2 sm:p-3">
            <div
              style={{ width: previewFrameWidth, maxWidth: '100%' }}
              className="h-full min-h-[360px] bg-white rounded-lg border border-slate-200 dark:border-slate-800 overflow-hidden shadow-xs"
            >
              <iframe
                key={`inline_${effectivePreviewEntry}_${previewNonce}`}
                title={`Inline preview of ${project?.name ?? 'workspace'}`}
                srcDoc={inlineBundledHtml}
                sandbox="allow-scripts allow-forms allow-modals allow-pointer-lock"
                className="w-full h-full border-0 bg-white"
              />
            </div>
          </div>

          {inlineRuntimeErrors.length > 0 && (
            <div className="px-3.5 py-2 bg-red-50 dark:bg-red-950/70 border-t border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 flex items-start justify-between gap-2 max-h-24 overflow-y-auto shrink-0">
              <div className="font-mono space-y-0.5">
                <div className="font-sans font-semibold flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  Runtime Errors ({inlineRuntimeErrors.length})
                </div>
                {inlineRuntimeErrors.map((err) => (
                  <div key={err.id}>
                    {err.source ? `${err.source}:` : ''}
                    {err.line ? `L${err.line}: ` : ''}
                    {err.message}
                  </div>
                ))}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {onFixErrorsInChat && (
                  <button
                    type="button"
                    onClick={() => {
                      const errText = inlineRuntimeErrors
                        .map((e) => `- ${e.source ? `${e.source}:` : ''}${e.line ? `L${e.line}: ` : ''}${e.message}`)
                        .join('\n');
                      onFixErrorsInChat(
                        `Fix these runtime errors in "${project?.name ?? 'project'}" (${effectivePreviewEntry}):\n${errText}`,
                      );
                    }}
                    className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-white bg-red-700 hover:bg-red-800 rounded cursor-pointer"
                  >
                    <Sparkles className="w-3 h-3" />
                    Fix with AI
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setInlineRuntimeErrors([])}
                  className="underline cursor-pointer shrink-0"
                >
                  Clear
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {/* Desktop / Wide Left Explorer */}
          <div
            className={`${
              alwaysSplitHorizontal
                ? 'hidden md:flex md:w-56 lg:w-64'
                : 'hidden xl:flex xl:w-52'
            } flex-col shrink-0 border-r border-slate-200 dark:border-slate-800`}
          >
            {explorerPane}
          </div>

          {/* Narrow Viewport Explorer Overlay View (Mobile / Compact < xl) */}
          {narrowExplorerOpen && (
            <div
              className={`${
                alwaysSplitHorizontal ? 'md:hidden' : 'xl:hidden'
              } flex-1 min-w-0 flex flex-col`}
            >
              <div className="px-3 py-1.5 bg-slate-100 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs shrink-0">
                <span className="font-medium text-slate-700 dark:text-slate-200">
                  Select a file to view source
                </span>
                {activeFile && (
                  <button
                    type="button"
                    onClick={() => setNarrowExplorerOpen(false)}
                    className="px-2 py-0.5 text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                  >
                    Back to {activeFile.path.split('/').pop()}
                  </button>
                )}
              </div>
              <div className="flex-1 min-h-0 flex flex-col">{explorerPane}</div>
            </div>
          )}

          {/* Code Editor Right Pane */}
          <div
            className={`flex-1 min-w-0 flex flex-col ${
              narrowExplorerOpen
                ? alwaysSplitHorizontal
                  ? 'hidden md:flex'
                  : 'hidden xl:flex'
                : 'flex'
            }`}
          >
            {activeFile ? (
              <CodeViewerPane
                file={activeFile}
                highlightQuery={searchQuery}
                filesCount={mergedDisplayFiles.length}
                explorerVisible={narrowExplorerOpen}
                filesToggleClassName={alwaysSplitHorizontal ? 'md:hidden' : 'xl:hidden'}
                onToggleExplorer={() => setNarrowExplorerOpen((v) => !v)}
                onSaveEdit={project ? handleSaveFileEdit : undefined}
                onPreviewHtml={(fp) => openInlinePreview(fp)}
              />
            ) : (
              <div className="h-full flex items-center justify-center text-xs text-slate-400 bg-slate-950">
                Select a file to view source code.
              </div>
            )}
          </div>
        </div>
      )}

      {/* Optional Pop-out Modal Preview */}
      {project && (
        <PreviewModal
          isOpen={modalPreviewOpen}
          projectName={project.name}
          files={mergedDisplayFiles}
          initialEntryPath={effectivePreviewEntry}
          runtimeTests={project.runtimeTests}
          onFixErrorsInChat={onFixErrorsInChat}
          onClose={() => setModalPreviewOpen(false)}
        />
      )}
    </div>
  );
}
