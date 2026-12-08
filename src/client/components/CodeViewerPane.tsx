import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Edit3,
  Eye,
  FolderTree,
  History,
  Save,
  WrapText,
  X,
} from 'lucide-react';
import type { ProjectFileRecord } from '../../shared/types';
import { computeLineDiff, guessMimeType } from '../lib/projectBundler';
import { decodeEntryToBytes, triggerBlobDownload } from '../lib/zipBuilder';

interface CodeViewerPaneProps {
  file: ProjectFileRecord;
  highlightQuery?: string;
  filesCount?: number;
  explorerVisible?: boolean;
  filesToggleClassName?: string;
  onToggleExplorer?: () => void;
  onSaveEdit?: (filePath: string, nextContent: string) => Promise<void>;
  onPreviewHtml?: (filePath: string) => void;
}

function isImageFile(file: ProjectFileRecord): boolean {
  const ext = file.path.split('.').pop()?.toLowerCase() ?? '';
  return (
    file.isBinary === true ||
    file.content.startsWith('data:image/') ||
    ['png', 'jpg', 'jpeg', 'webp', 'gif', 'ico'].includes(ext)
  );
}

function renderHighlightedLine(line: string, lang: string, searchQuery?: string): React.ReactNode {
  if (!line) return '\u00A0';
  if (searchQuery && searchQuery.trim()) {
    const q = searchQuery.trim();
    const idx = line.toLowerCase().indexOf(q.toLowerCase());
    if (idx !== -1) {
      return (
        <>
          {line.slice(0, idx)}
          <mark className="bg-amber-400/30 text-amber-200 rounded-xs px-0.5">
            {line.slice(idx, idx + q.length)}
          </mark>
          {line.slice(idx + q.length)}
        </>
      );
    }
  }

  const trimmed = line.trim();
  if (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('<!--')
  ) {
    return <span className="text-slate-500">{line}</span>;
  }

  if (lang === 'html' || lang === 'htm' || lang === 'svg') {
    const parts = line.split(/(<\/?[a-zA-Z0-9-]+|\b[a-zA-Z-]+=(?="[^"]*"|'[^']*'))/g);
    return parts.map((p, i) => {
      if (p.startsWith('<')) return <span key={i} className="text-sky-400">{p}</span>;
      if (/^[a-zA-Z-]+=/.test(p)) return <span key={i} className="text-emerald-300">{p}</span>;
      return <React.Fragment key={i}>{p}</React.Fragment>;
    });
  }

  if (lang === 'css') {
    const parts = line.split(/(--[a-zA-Z0-9-]+|#[0-9a-fA-F]{3,8}\b|[a-z-]+(?=\s*:))/g);
    return parts.map((p, i) => {
      if (p.startsWith('--')) return <span key={i} className="text-amber-300">{p}</span>;
      if (p.startsWith('#')) return <span key={i} className="text-violet-300">{p}</span>;
      if (/^[a-z-]+$/.test(p) && line.includes(`${p}:`)) {
        return <span key={i} className="text-sky-300">{p}</span>;
      }
      return <React.Fragment key={i}>{p}</React.Fragment>;
    });
  }

  if (lang === 'json') {
    const parts = line.split(/("[^"]+"\s*:|"[^"]*"|\b(?:true|false|null|\d+(?:\.\d+)?)\b)/g);
    return parts.map((p, i) => {
      if (/^"[^"]+"\s*:$/.test(p)) return <span key={i} className="text-sky-300">{p}</span>;
      if (p.startsWith('"')) return <span key={i} className="text-amber-300">{p}</span>;
      if (/^(true|false|null|\d+(?:\.\d+)?)$/.test(p)) {
        return <span key={i} className="text-violet-300">{p}</span>;
      }
      return <React.Fragment key={i}>{p}</React.Fragment>;
    });
  }

  if (lang === 'js' || lang === 'ts' || lang === 'tsx' || lang === 'jsx') {
    const parts = line.split(
      /(\b(?:const|let|var|function|return|if|else|for|while|async|await|import|export|class|new|try|catch|throw|true|false|null)\b|'[^']*'|"[^"]*")/g,
    );
    return parts.map((p, i) => {
      if (
        /^(const|let|var|function|return|if|else|for|while|async|await|import|export|class|new|try|catch|throw|true|false|null)$/.test(
          p,
        )
      ) {
        return (
          <span key={i} className="text-violet-300 font-medium">
            {p}
          </span>
        );
      }
      if ((p.startsWith("'") && p.endsWith("'")) || (p.startsWith('"') && p.endsWith('"'))) {
        return (
          <span key={i} className="text-amber-300">
            {p}
          </span>
        );
      }
      return <React.Fragment key={i}>{p}</React.Fragment>;
    });
  }
  return line;
}

export function CodeViewerPane({
  file,
  highlightQuery,
  filesCount,
  explorerVisible,
  filesToggleClassName = '',
  onToggleExplorer,
  onSaveEdit,
  onPreviewHtml,
}: CodeViewerPaneProps) {
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(file.content);
  const [saving, setSaving] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  const [selectedHistIdx, setSelectedHistIdx] = useState(0);
  const [wrapLines, setWrapLines] = useState(true);

  useEffect(() => {
    setDraft(file.content);
    setEditing(false);
    setShowDiff(false);
    setSelectedHistIdx(0);
  }, [file.id, file.path, file.version]);

  const isImg = isImageFile(file);
  const isHtml = file.path.toLowerCase().endsWith('.html') || file.path.toLowerCase().endsWith('.htm');
  const historyList = file.history ?? [];
  const selectedOldEntry = historyList[selectedHistIdx];

  const diffLines = useMemo(() => {
    if (!showDiff || !selectedOldEntry) return [];
    return computeLineDiff(selectedOldEntry.content, file.content);
  }, [showDiff, selectedOldEntry, file.content]);

  async function handleCopy() {
    await navigator.clipboard.writeText(file.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  function handleDownloadSingle() {
    const bytes = decodeEntryToBytes({
      path: file.path,
      content: file.content,
      isBinary: file.isBinary,
      mimeType: file.mimeType,
    });
    const buf = new Uint8Array(bytes.byteLength);
    buf.set(bytes);
    const blob = new Blob([buf], { type: file.mimeType || guessMimeType(file.path) });
    const baseName = file.path.split('/').pop() || 'file.txt';
    triggerBlobDownload(blob, baseName);
  }

  async function handleSave() {
    if (!onSaveEdit) return;
    setSaving(true);
    try {
      await onSaveEdit(file.path, draft);
      setEditing(false);
    } finally {
      setSaving(false);
    }
  }

  const lines = useMemo(() => (isImg ? [] : file.content.split('\n')), [file.content, isImg]);

  return (
    <div className="flex flex-col h-full bg-slate-950 text-slate-100 overflow-hidden">
      {/* Crisp Single-Row File Header Toolbar */}
      <div className="px-2.5 sm:px-3 py-2 border-b border-slate-800/90 flex items-center justify-between gap-2 text-xs bg-slate-900 shrink-0">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {onToggleExplorer && (
            <button
              type="button"
              onClick={onToggleExplorer}
              aria-label={explorerVisible ? 'Hide file explorer' : 'Show file explorer'}
              className={`${filesToggleClassName} inline-flex items-center gap-1.5 px-2 py-1 text-[11px] font-medium rounded border transition-colors cursor-pointer shrink-0 ${
                explorerVisible
                  ? 'bg-slate-800 text-white border-slate-700'
                  : 'bg-slate-950 text-slate-300 border-slate-800 hover:bg-slate-800'
              }`}
            >
              <FolderTree className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Files{typeof filesCount === 'number' ? ` (${filesCount})` : ''}</span>
            </button>
          )}
          <span className="font-mono text-slate-100 truncate min-w-0">{file.path}</span>
          <span className="hidden sm:inline font-mono text-[11px] text-slate-500 tabular-nums shrink-0">
            v{file.version}
            <span className="hidden 2xl:inline"> · {isImg ? 'asset' : `${file.lines}L`}</span>
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {isHtml && onPreviewHtml && (
            <button
              type="button"
              onClick={() => onPreviewHtml(file.path)}
              aria-label={`Preview ${file.path}`}
              title={`Preview ${file.path}`}
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-sky-300 bg-slate-800 hover:bg-slate-700 hover:text-white rounded cursor-pointer whitespace-nowrap"
            >
              <Eye className="w-3.5 h-3.5" aria-hidden="true" />
              <span className="hidden 2xl:inline">Preview</span>
            </button>
          )}
          {historyList.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setEditing(false);
                setShowDiff((v) => !v);
              }}
              aria-label={`Compare versions (${historyList.length})`}
              title="Compare version history"
              className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded cursor-pointer whitespace-nowrap ${
                showDiff
                  ? 'bg-amber-600 text-white'
                  : 'text-slate-300 bg-slate-800 hover:text-white'
              }`}
            >
              <History className="w-3.5 h-3.5" aria-hidden="true" />
              <span className="tabular-nums">({historyList.length})</span>
            </button>
          )}
          {!isImg && !editing && !showDiff && (
            <button
              type="button"
              onClick={() => setWrapLines((v) => !v)}
              aria-pressed={wrapLines}
              aria-label={wrapLines ? 'Disable line wrap' : 'Enable line wrap'}
              title={wrapLines ? 'Line wrap on' : 'Line wrap off'}
              className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded cursor-pointer whitespace-nowrap ${
                wrapLines
                  ? 'bg-slate-800 text-sky-300'
                  : 'text-slate-400 hover:text-white bg-slate-800/70'
              }`}
            >
              <WrapText className="w-3.5 h-3.5" aria-hidden="true" />
              <span className="hidden 2xl:inline">Wrap</span>
            </button>
          )}
          {!isImg && onSaveEdit && !editing && (
            <button
              type="button"
              onClick={() => {
                setShowDiff(false);
                setDraft(file.content);
                setEditing(true);
              }}
              aria-label={`Edit ${file.path}`}
              title="Edit file"
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] text-slate-300 hover:text-white bg-slate-800 rounded cursor-pointer whitespace-nowrap"
            >
              <Edit3 className="w-3.5 h-3.5" aria-hidden="true" />
              <span className="hidden 2xl:inline">Edit</span>
            </button>
          )}
          {!isImg && (
            <button
              type="button"
              onClick={handleCopy}
              aria-label={`Copy ${file.path}`}
              title="Copy file source"
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] text-slate-300 hover:text-white bg-slate-800 rounded cursor-pointer whitespace-nowrap"
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  <span className="hidden 2xl:inline">Copy</span>
                </>
              )}
            </button>
          )}
          <button
            type="button"
            onClick={handleDownloadSingle}
            aria-label={`Download ${file.path}`}
            title="Download file"
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] text-slate-300 hover:text-white bg-slate-800 rounded cursor-pointer whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden 2xl:inline">Download</span>
          </button>
        </div>
      </div>

      {/* Body */}
      {isImg ? (
        <div className="flex-1 flex flex-col items-center justify-center p-6 bg-slate-950 min-h-[240px]">
          <img
            src={
              file.content.startsWith('data:')
                ? file.content
                : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(file.content)}`
            }
            alt={file.path}
            className="max-w-full max-h-80 rounded border border-slate-800 object-contain bg-white/5 p-2"
          />
          <div className="text-xs text-slate-400 mt-3 font-mono">{file.path}</div>
        </div>
      ) : editing ? (
        <div className="flex-1 flex flex-col min-h-0">
          <textarea
            aria-label={`Edit ${file.path}`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            className="flex-1 w-full p-4 bg-slate-950 text-slate-100 font-mono text-xs leading-5 focus:outline-none resize-none"
          />
          <div className="px-3.5 py-2 border-t border-slate-800 bg-slate-900 flex items-center justify-end gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs text-slate-300 bg-slate-800 hover:bg-slate-700 rounded cursor-pointer"
            >
              <X className="w-3.5 h-3.5" /> Cancel
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" /> {saving ? 'Saving...' : 'Save Version'}
            </button>
          </div>
        </div>
      ) : showDiff && selectedOldEntry ? (
        <div className="flex-1 flex flex-col overflow-hidden min-h-0">
          <div className="px-3.5 py-2 bg-slate-900 border-b border-slate-800 flex items-center justify-between gap-2 text-xs shrink-0">
            <span>
              Comparing <strong>v{selectedOldEntry.version}</strong> ({selectedOldEntry.actor ?? 'Prev'} —{' '}
              {selectedOldEntry.note ?? 'snapshot'}) to <strong>v{file.version}</strong>
            </span>
            {historyList.length > 1 && (
              <select
                aria-label="Select history version"
                value={selectedHistIdx}
                onChange={(e) => setSelectedHistIdx(Number(e.target.value))}
                className="px-2 py-1 bg-slate-800 border border-slate-700 rounded text-xs"
              >
                {historyList.map((h, i) => (
                  <option key={h.version} value={i}>
                    v{h.version} · {h.note ?? 'Snapshot'}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div className="flex-1 overflow-auto font-mono text-xs leading-5">
            {diffLines.map((dl, idx) => (
              <div
                key={idx}
                className={`flex px-3 ${
                  dl.type === 'add'
                    ? 'bg-emerald-950/60 text-emerald-200'
                    : dl.type === 'del'
                      ? 'bg-red-950/60 text-red-200'
                      : 'text-slate-300'
                }`}
              >
                <span className="w-9 shrink-0 select-none text-slate-500 text-right pr-2">
                  {dl.lineOld ?? ''}
                </span>
                <span className="w-9 shrink-0 select-none text-slate-500 text-right pr-2">
                  {dl.lineNew ?? ''}
                </span>
                <span className="w-4 shrink-0 select-none font-bold">
                  {dl.type === 'add' ? '+' : dl.type === 'del' ? '-' : ' '}
                </span>
                <span className="whitespace-pre">{dl.text || '\u00A0'}</span>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="flex-1 overflow-auto font-mono text-xs leading-5 py-2 px-1">
          <table className={`w-full border-collapse ${wrapLines ? 'table-fixed' : ''}`}>
            <tbody>
              {lines.map((line, idx) => (
                <tr key={idx} className="hover:bg-slate-900/60">
                  <td className="select-none text-right pr-3 pl-2 text-slate-500 w-10 align-top tabular-nums">
                    {idx + 1}
                  </td>
                  <td
                    className={`text-slate-100 pr-3 ${
                      wrapLines ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
                    }`}
                  >
                    {renderHighlightedLine(line, file.language, highlightQuery)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
