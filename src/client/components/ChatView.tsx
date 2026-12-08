import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Archive,
  ArrowUp,
  Code2,
  Download,
  Eye,
  FileCode2,
  FolderTree,
  Menu,
  Paperclip,
  SlidersHorizontal,
  Square,
  X,
} from 'lucide-react';
import { apiFetch } from '../apiClient';
import { parseInlineMarkdown, parseMarkdownBlocks } from '../lib/markdownSafe';
import { bundleProjectToHtml, sanitizeProjectSlug } from '../lib/projectBundler';
import { PROJECT_TEMPLATES } from '../lib/projectTemplates';
import { downloadProjectZip, triggerBlobDownload } from '../lib/zipBuilder';
import type {
  ApiConnectionPublic,
  ChatAttachment,
  ChatMessage,
  LiveOrchestrationState,
  ProjectDetail,
  ProjectMode,
} from '../../shared/types';
import { BrandLogo } from './BrandLogo';
import { PreviewModal } from './PreviewModal';
import { WorkspacePanel } from './WorkspacePanel';

interface ChatViewProps {
  conversationId: string | null;
  conversationTitle?: string | null;
  liveState: LiveOrchestrationState | null;
  projectSignal?: number;
  apiSignal?: number;
  prefillPrompt?: { id: number; text: string } | null;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  onOpenMobileMenu?: () => void;
  onConversationCreated: (id: string) => void;
  onConversationUpdated?: () => void;
  onOpenProject: (projectId: string) => void;
  onOpenApis: () => void;
  onOpenActivity?: () => void;
}

function InlineFormatted({ text }: { text: string }) {
  const tokens = parseInlineMarkdown(text);
  return (
    <>
      {tokens.map((tok, i) => {
        if (tok.type === 'bold') {
          return (
            <strong key={i} className="font-semibold text-zinc-900 dark:text-white">
              {tok.value}
            </strong>
          );
        }
        if (tok.type === 'italic') {
          return <em key={i}>{tok.value}</em>;
        }
        if (tok.type === 'code') {
          return (
            <code
              key={i}
              className="px-1.5 py-0.5 text-[13px] font-mono bg-zinc-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200 rounded"
            >
              {tok.value}
            </code>
          );
        }
        if (tok.type === 'link') {
          return (
            <a
              key={i}
              href={tok.href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-zinc-900 dark:text-zinc-100 underline underline-offset-2 hover:opacity-80"
            >
              {tok.label}
            </a>
          );
        }
        return <React.Fragment key={i}>{tok.value}</React.Fragment>;
      })}
    </>
  );
}

function FormattedMessage({ content }: { content: string }) {
  const blocks = parseMarkdownBlocks(content);
  return (
    <div className="space-y-3 text-[15px] leading-7 text-zinc-800 dark:text-zinc-100">
      {blocks.map((block, idx) => {
        if (block.type === 'code') {
          return (
            <div
              key={idx}
              className="border border-zinc-200 dark:border-zinc-800 rounded-xl overflow-hidden bg-zinc-950 text-zinc-100 my-2"
            >
              <div className="px-3.5 py-1.5 text-xs font-mono text-zinc-400 border-b border-zinc-800 flex items-center justify-between">
                <span>{block.lang}</span>
              </div>
              <pre className="p-4 text-[13px] font-mono overflow-x-auto leading-5">
                {block.code}
              </pre>
            </div>
          );
        }
        if (block.type === 'heading') {
          if (block.level === 1) {
            return (
              <h2 key={idx} className="text-lg font-semibold text-zinc-900 dark:text-white pt-1">
                <InlineFormatted text={block.text} />
              </h2>
            );
          }
          if (block.level === 2) {
            return (
              <h3 key={idx} className="text-base font-semibold text-zinc-900 dark:text-white pt-1">
                <InlineFormatted text={block.text} />
              </h3>
            );
          }
          return (
            <h4 key={idx} className="text-[15px] font-semibold text-zinc-900 dark:text-white pt-1">
              <InlineFormatted text={block.text} />
            </h4>
          );
        }
        if (block.type === 'list') {
          const Tag = block.ordered ? 'ol' : 'ul';
          return (
            <Tag
              key={idx}
              className={`${block.ordered ? 'list-decimal' : 'list-disc'} pl-5 space-y-1.5`}
            >
              {block.items.map((item, j) => (
                <li key={j}>
                  <InlineFormatted text={item} />
                </li>
              ))}
            </Tag>
          );
        }
        return (
          <p key={idx} className="whitespace-pre-wrap">
            <InlineFormatted text={block.text} />
          </p>
        );
      })}
    </div>
  );
}

/**
 * Translates internal runtime phase text into calm, user-facing ChatGPT-like status copy
 * without exposing internal role orchestration.
 */
function toCalmStatusLabel(liveState: LiveOrchestrationState | null): string {
  if (!liveState) return 'Thinking…';
  if (liveState.currentFileWriting) {
    return `Writing ${liveState.currentFileWriting}…`;
  }
  const p = liveState.phase.toLowerCase();
  if (p.includes('review') || p.includes('verif') || p.includes('gate')) {
    return 'Reviewing result…';
  }
  if (p.includes('building') || p.includes('execut') || p.includes('file')) {
    return 'Building workspace…';
  }
  return 'Thinking…';
}

export function ChatView({
  conversationId,
  conversationTitle,
  liveState,
  projectSignal = 0,
  apiSignal = 0,
  prefillPrompt = null,
  sidebarCollapsed = false,
  onExpandSidebar,
  onOpenMobileMenu,
  onConversationCreated,
  onConversationUpdated,
  onOpenProject,
  onOpenApis,
  onOpenActivity,
}: ChatViewProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [input, setInput] = useState('');
  const [projectMode, setProjectMode] = useState<ProjectMode>('auto');
  const [showModePopover, setShowModePopover] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attachment, setAttachment] = useState<{ name: string; text: string } | null>(null);
  const [connectedCount, setConnectedCount] = useState<number>(5);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceExpanded, setWorkspaceExpanded] = useState(false);
  const [workspaceProject, setWorkspaceProject] = useState<ProjectDetail | null>(null);
  const [previewTarget, setPreviewTarget] = useState<{ project: ProjectDetail; entryPath?: string } | null>(null);
  const [elapsedTick, setElapsedTick] = useState(0);

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const activeProjectId = useMemo(() => {
    if (liveState?.projectId && (!conversationId || liveState.conversationId === conversationId)) {
      return liveState.projectId;
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].projectId) return messages[i].projectId;
    }
    return null;
  }, [liveState?.projectId, liveState?.conversationId, conversationId, messages]);

  useEffect(() => {
    let active = true;
    apiFetch<{ apis: ApiConnectionPublic[] }>('/api/apis')
      .then((res) => {
        if (active) {
          setConnectedCount(res.apis.filter((a) => a.enabled && a.apiRole).length);
        }
      })
      .catch(() => {
        // ignore check failure
      });
    return () => {
      active = false;
    };
  }, [conversationId, apiSignal]);

  useEffect(() => {
    setError(null);
    if (!conversationId) {
      setMessages([]);
      setWorkspaceProject(null);
      setWorkspaceOpen(false);
      return;
    }
    let active = true;
    setLoadingMessages(true);
    apiFetch<{ messages: ChatMessage[] }>(`/api/conversations/${conversationId}/messages`)
      .then((data) => {
        if (active) setMessages(data.messages);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Failed to load messages.');
      })
      .finally(() => {
        if (active) setLoadingMessages(false);
      });
    return () => {
      active = false;
    };
  }, [conversationId]);

  async function refreshWorkspaceProject(projId: string | null) {
    if (!projId) {
      setWorkspaceProject(null);
      return;
    }
    try {
      const data = await apiFetch<{ project: ProjectDetail }>(`/api/projects/${projId}`);
      setWorkspaceProject(data.project);
    } catch {
      // ignore transient load failure
    }
  }

  useEffect(() => {
    void refreshWorkspaceProject(activeProjectId);
  }, [activeProjectId, projectSignal]);

  useEffect(() => {
    if (activeProjectId && typeof window !== 'undefined' && window.innerWidth >= 1024) {
      setWorkspaceOpen(true);
    }
  }, [activeProjectId]);

  useEffect(() => {
    if (!sending) return;
    const t = setInterval(() => setElapsedTick((v) => v + 1), 1000);
    return () => clearInterval(t);
  }, [sending]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  // Auto-resize textarea smoothly like ChatGPT
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(180, Math.max(24, el.scrollHeight))}px`;
  }, [input]);

  useEffect(() => {
    if (!prefillPrompt) return;
    setInput(prefillPrompt.text);
    setProjectMode('always');
    setTimeout(() => textareaRef.current?.focus(), 0);
  }, [prefillPrompt?.id]);

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 250 * 1024) {
      setError('Attached file must be 250KB or smaller.');
      return;
    }
    const text = await file.text();
    setAttachment({ name: file.name, text });
    e.target.value = '';
  }

  function handleStop() {
    abortControllerRef.current?.abort();
  }

  async function submitPrompt(promptOverride?: string, forcedMode?: ProjectMode) {
    const trimmed = (promptOverride ?? input).trim();
    if ((!trimmed && !attachment) || sending) return;

    const effectiveMode = forcedMode ?? projectMode;
    setError(null);
    setSending(true);
    setElapsedTick(0);
    setShowModePopover(false);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    const optimisticUserMsg: ChatMessage = {
      id: `temp_${Date.now()}`,
      conversationId: conversationId ?? '',
      role: 'user',
      content: attachment ? `${trimmed}\n\n[Attached: ${attachment.name}]` : trimmed,
      projectId: null,
      orchestrationSummary: null,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticUserMsg]);
    if (!promptOverride) setInput('');
    const currentAttachment = attachment;
    setAttachment(null);

    try {
      const res = await apiFetch<{
        conversationId: string;
        userMessageId: string;
        assistantMessageId: string;
        content: string;
        projectId: string | null;
        orchestrationSummary: ChatMessage['orchestrationSummary'];
      }>('/api/chat/send', {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({
          conversationId: conversationId ?? undefined,
          message: trimmed,
          projectMode: effectiveMode,
          attachmentName: currentAttachment?.name,
          attachmentText: currentAttachment?.text,
        }),
      });

      if (!conversationId) {
        onConversationCreated(res.conversationId);
      }
      onConversationUpdated?.();

      const refreshed = await apiFetch<{ messages: ChatMessage[] }>(
        `/api/conversations/${res.conversationId}/messages`,
      );
      setMessages(refreshed.messages);
      if (res.projectId) {
        await refreshWorkspaceProject(res.projectId);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Failed to process request.';
      setError(errMsg);
      if (conversationId) {
        try {
          const refreshed = await apiFetch<{ messages: ChatMessage[] }>(
            `/api/conversations/${conversationId}/messages`,
          );
          setMessages(refreshed.messages);
        } catch {
          // keep current messages
        }
      }
    } finally {
      abortControllerRef.current = null;
      setSending(false);
    }
  }

  function handleSend(e: React.FormEvent) {
    e.preventDefault();
    void submitPrompt();
  }

  async function handleAttachmentPreview(att: ChatAttachment) {
    const data = await apiFetch<{ project: ProjectDetail }>(`/api/projects/${att.projectId}`);
    setPreviewTarget({ project: data.project, entryPath: att.filePath });
  }

  async function handleAttachmentDownload(att: ChatAttachment) {
    const data = await apiFetch<{ project: ProjectDetail }>(`/api/projects/${att.projectId}`);
    if (att.kind === 'single-html') {
      const html = bundleProjectToHtml(data.project.files, {
        entryPath: att.filePath || 'index.html',
        injectErrorBridge: false,
        titleFallback: data.project.name,
      });
      triggerBlobDownload(
        new Blob([html], { type: 'text/html;charset=utf-8' }),
        att.name || `${sanitizeProjectSlug(data.project.name)}.html`,
      );
    } else {
      await downloadProjectZip(data.project.name, data.project.files);
    }
  }

  async function handleProjectDirectPreview(projId: string) {
    const data =
      workspaceProject?.id === projId
        ? { project: workspaceProject }
        : await apiFetch<{ project: ProjectDetail }>(`/api/projects/${projId}`);
    setPreviewTarget({ project: data.project, entryPath: 'index.html' });
  }

  async function handleProjectDirectDownload(projId: string) {
    const data =
      workspaceProject?.id === projId
        ? { project: workspaceProject }
        : await apiFetch<{ project: ProjectDetail }>(`/api/projects/${projId}`);
    await downloadProjectZip(data.project.name, data.project.files);
  }

  const showLiveStatus =
    sending ||
    (Boolean(liveState?.isRunning) && !error && liveState?.conversationId === conversationId);

  const elapsedSeconds = liveState?.elapsedMs
    ? Math.max(elapsedTick, Math.floor(liveState.elapsedMs / 1000))
    : elapsedTick;

  return (
    <div className="flex h-full bg-white dark:bg-zinc-950 overflow-hidden">
      {/* Main Chat Column */}
      <div className="flex-1 flex flex-col min-w-0 h-full">
        {/* Minimal ChatGPT-style Top Bar */}
        <header className="h-13 px-4 flex items-center justify-between gap-3 border-b border-zinc-200/70 dark:border-zinc-800/80 bg-white dark:bg-zinc-950 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            {onOpenMobileMenu && (
              <button
                type="button"
                onClick={onOpenMobileMenu}
                aria-label="Open menu"
                className="md:hidden p-2 -ml-1 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-lg cursor-pointer"
              >
                <Menu className="w-5 h-5" />
              </button>
            )}
            {sidebarCollapsed && onExpandSidebar && (
              <button
                type="button"
                onClick={onExpandSidebar}
                aria-label="Open sidebar"
                className="hidden md:inline-flex p-2 -ml-1 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-lg cursor-pointer"
              >
                <Menu className="w-4 h-4" />
              </button>
            )}
            <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100 truncate">
              {conversationTitle || 'Kaal Z'}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {conversationId && onOpenActivity && (
              <button
                type="button"
                onClick={onOpenActivity}
                aria-label="Chat Activity"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
              >
                <Activity className="w-3.5 h-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Activity</span>
              </button>
            )}
            {(workspaceProject || workspaceOpen || showLiveStatus) && (
              <button
                type="button"
                aria-expanded={workspaceOpen}
                onClick={() => setWorkspaceOpen((v) => !v)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors cursor-pointer whitespace-nowrap ${
                  workspaceOpen
                    ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 border-transparent'
                    : 'bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-800'
                }`}
              >
                <FolderTree className="w-3.5 h-3.5" aria-hidden="true" />
                Workspace
                {workspaceProject && (
                  <span className="tabular-nums opacity-75">
                    ({workspaceProject.files.length})
                  </span>
                )}
              </button>
            )}
          </div>
        </header>

        {/* Scrollable Conversation Thread */}
        <div className="flex-1 overflow-y-auto px-4 sm:px-6">
          <div className="max-w-3xl mx-auto h-full flex flex-col">
            {!loadingMessages && messages.length === 0 && !showLiveStatus ? (
              <div className="flex-1 flex flex-col items-center justify-center py-12 text-center space-y-6">
                <div className="space-y-3 flex flex-col items-center">
                  <BrandLogo size="lg" />
                  <h1 className="text-2xl font-semibold tracking-tight text-zinc-900 dark:text-white">
                    What can I help with?
                  </h1>
                </div>

                {/* Clean ChatGPT-style Starter Prompts */}
                <div className="grid sm:grid-cols-2 gap-2.5 w-full max-w-xl text-left">
                  {PROJECT_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => {
                        setInput(tpl.prompt);
                        setProjectMode('always');
                        textareaRef.current?.focus();
                      }}
                      className="p-3.5 rounded-2xl bg-zinc-50/70 dark:bg-zinc-900/70 border border-zinc-200/80 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800/80 text-left transition-colors cursor-pointer"
                    >
                      <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                        {tpl.label}
                      </div>
                      <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1 line-clamp-2">
                        {tpl.description}
                      </p>
                    </button>
                  ))}
                </div>

                {connectedCount === 0 && (
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">
                    No API key connected yet.{' '}
                    <button
                      type="button"
                      onClick={onOpenApis}
                      className="font-medium text-zinc-900 dark:text-white underline underline-offset-2 cursor-pointer"
                    >
                      Add API keys
                    </button>
                  </p>
                )}
              </div>
            ) : (
              <div className="py-6 space-y-6">
                {loadingMessages && (
                  <div className="text-sm text-zinc-500 dark:text-zinc-400 py-8 text-center">
                    Loading conversation…
                  </div>
                )}

                {messages.map((msg) => (
                  <div
                    key={msg.id}
                    className={
                      msg.role === 'user'
                        ? 'flex justify-end'
                        : 'flex items-start gap-3.5'
                    }
                  >
                    {msg.role === 'user' ? (
                      <div className="max-w-[82%] sm:max-w-[75%] rounded-3xl px-4 py-2.5 bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 text-[15px] leading-relaxed whitespace-pre-wrap">
                        {msg.content}
                      </div>
                    ) : (
                      <>
                        <div className="pt-0.5 shrink-0">
                          <BrandLogo size="xs" />
                        </div>
                        <div className="flex-1 min-w-0 space-y-3">
                          {msg.isError ? (
                            <div className="text-sm text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-xl px-4 py-3">
                              {msg.content}
                            </div>
                          ) : (
                            <FormattedMessage content={msg.content} />
                          )}

                          {/* Clean Deliverable Cards when a project was built */}
                          {msg.attachments && msg.attachments.length > 0 && (
                            <div className="pt-1 space-y-2">
                              {msg.attachments.map((att, aIdx) => {
                                const isWarningDelivery =
                                  (att.projectId &&
                                    workspaceProject?.id === att.projectId &&
                                    workspaceProject.status === 'COMPLETED_WITH_WARNINGS') ||
                                  msg.orchestrationSummary?.phase === 'Completed (minor issues)';
                                return (
                                <div
                                  key={`${att.name}_${aIdx}`}
                                  className="p-3 bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs"
                                >
                                  <div className="flex items-center gap-2.5 min-w-0">
                                    {att.kind === 'zip-project' ? (
                                      <Archive className="w-4 h-4 text-zinc-600 dark:text-zinc-300 shrink-0" />
                                    ) : (
                                      <FileCode2 className="w-4 h-4 text-zinc-600 dark:text-zinc-300 shrink-0" />
                                    )}
                                    <div className="min-w-0">
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span className="font-mono font-medium text-zinc-900 dark:text-white truncate">
                                          {att.name}
                                        </span>
                                        {isWarningDelivery && (
                                          <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded-md bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                                            Completed (minor issues)
                                          </span>
                                        )}
                                      </div>
                                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                                        {att.fileCount} files
                                      </div>
                                    </div>
                                  </div>

                                  <div className="flex items-center gap-1.5 shrink-0">
                                    <button
                                      type="button"
                                      onClick={() => void handleAttachmentPreview(att)}
                                      className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white dark:text-zinc-900 bg-zinc-900 dark:bg-white hover:opacity-90 rounded-lg cursor-pointer"
                                    >
                                      <Eye className="w-3.5 h-3.5" />
                                      Preview
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void handleAttachmentDownload(att)}
                                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-700 rounded-lg cursor-pointer"
                                    >
                                      <Download className="w-3.5 h-3.5" />
                                      Download
                                    </button>
                                    {msg.projectId && (
                                      <button
                                        type="button"
                                        onClick={() => setWorkspaceOpen(true)}
                                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-700 rounded-lg cursor-pointer"
                                      >
                                        <Code2 className="w-3.5 h-3.5" />
                                        Code
                                      </button>
                                    )}
                                  </div>
                                </div>
                                );
                              })}
                            </div>
                          )}

                          {msg.projectId && (!msg.attachments || msg.attachments.length === 0) && (
                            <div className="flex flex-wrap items-center gap-2 pt-1">
                              <button
                                type="button"
                                onClick={() => void handleProjectDirectPreview(msg.projectId!)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white dark:text-zinc-900 bg-zinc-900 dark:bg-white hover:opacity-90 rounded-lg cursor-pointer"
                              >
                                <Eye className="w-3.5 h-3.5" />
                                Preview
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleProjectDirectDownload(msg.projectId!)}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-700 rounded-lg cursor-pointer"
                              >
                                <Download className="w-3.5 h-3.5" />
                                Download ZIP
                              </button>
                              <button
                                type="button"
                                onClick={() => setWorkspaceOpen(true)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 rounded-lg cursor-pointer"
                              >
                                <FolderTree className="w-3.5 h-3.5" />
                                Open Workspace
                              </button>
                              <button
                                type="button"
                                onClick={() => onOpenProject(msg.projectId!)}
                                className="text-xs text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white underline cursor-pointer"
                              >
                                Project Details
                              </button>
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                ))}

                {/* Subtle ChatGPT-style Thinking Indicator (No internal role clutter) */}
                {showLiveStatus && (
                  <div className="flex items-center gap-3.5">
                    <div className="shrink-0">
                      <BrandLogo size="xs" />
                    </div>
                    <div className="flex items-center gap-3 text-sm text-zinc-500 dark:text-zinc-400">
                      <span className="animate-pulse font-medium text-zinc-700 dark:text-zinc-200">
                        {toCalmStatusLabel(liveState)}
                      </span>
                      <span className="text-xs font-mono tabular-nums opacity-70">
                        {elapsedSeconds}s
                      </span>
                      {sending && (
                        <button
                          type="button"
                          onClick={handleStop}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-zinc-700 dark:text-zinc-200 bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 rounded-lg cursor-pointer"
                        >
                          <Square className="w-3 h-3 fill-current" />
                          Stop
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {error && (
                  <div
                    role="alert"
                    className="text-sm text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-xl px-4 py-3 flex items-center justify-between gap-3"
                  >
                    <span>{error}</span>
                    {error.toLowerCase().includes('api') && (
                      <button
                        type="button"
                        onClick={onOpenApis}
                        className="px-3 py-1.5 text-xs font-medium text-white dark:text-zinc-900 bg-zinc-900 dark:bg-white rounded-lg cursor-pointer whitespace-nowrap shrink-0"
                      >
                        Open APIs
                      </button>
                    )}
                  </div>
                )}

                <div ref={bottomRef} />
              </div>
            )}
          </div>
        </div>

        {/* Sleek Floating ChatGPT Composer */}
        <div className="px-4 sm:px-6 pb-4 pt-2 bg-white dark:bg-zinc-950 shrink-0">
          <form onSubmit={handleSend} className="max-w-3xl mx-auto">
            {attachment && (
              <div className="mb-2 inline-flex items-center gap-2 px-3 py-1 bg-zinc-100 dark:bg-zinc-800 rounded-lg text-xs text-zinc-700 dark:text-zinc-300">
                <span>{attachment.name}</span>
                <button
                  type="button"
                  aria-label="Remove attached file"
                  onClick={() => setAttachment(null)}
                  className="text-zinc-500 hover:text-zinc-900 dark:hover:text-white cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            <div className="relative rounded-3xl border border-zinc-200 dark:border-zinc-700/90 bg-white dark:bg-zinc-900 shadow-sm px-3.5 py-2.5 focus-within:border-zinc-400 dark:focus-within:border-zinc-500 transition-colors">
              <label htmlFor="chat-message-input" className="sr-only">
                Message Kaal Z
              </label>
              <textarea
                ref={textareaRef}
                id="chat-message-input"
                rows={1}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    (e.key === 'Enter' && !e.shiftKey) ||
                    (e.key === 'Enter' && (e.ctrlKey || e.metaKey))
                  ) {
                    e.preventDefault();
                    void submitPrompt();
                  }
                }}
                placeholder="Message Kaal Z..."
                className="w-full bg-transparent text-[15px] leading-6 min-h-[28px] max-h-[180px] text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none resize-none px-1"
              />

              <div className="flex items-center justify-between pt-1.5">
                <div className="flex items-center gap-1 relative">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".txt,.md,.json,.ts,.tsx,.js,.jsx,.py,.csv,.sql,.html,.css"
                    onChange={handleFileSelect}
                    className="hidden"
                  />
                  <button
                    type="button"
                    aria-label="Attach file"
                    onClick={() => fileInputRef.current?.click()}
                    className="p-2 text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-full transition-colors cursor-pointer"
                  >
                    <Paperclip className="w-4 h-4" />
                  </button>

                  <button
                    type="button"
                    aria-label="Mode options"
                    aria-expanded={showModePopover}
                    onClick={() => setShowModePopover((v) => !v)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-full transition-colors cursor-pointer ${
                      projectMode !== 'auto'
                        ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-medium'
                        : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-100 dark:hover:bg-zinc-800'
                    }`}
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    <span>
                      {projectMode === 'always'
                        ? 'App Builder'
                        : projectMode === 'never'
                          ? 'Chat Only'
                          : 'Auto'}
                    </span>
                  </button>

                  {showModePopover && (
                    <div className="absolute bottom-10 left-0 z-30 w-56 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl shadow-lg p-1.5 space-y-0.5 text-xs">
                      {(
                        [
                          ['auto', 'Auto', 'Chat or build files automatically'],
                          ['always', 'App Builder', 'Always create workspace files'],
                          ['never', 'Chat Only', 'Reply cleanly without creating files'],
                        ] as const
                      ).map(([mode, title, desc]) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => {
                            setProjectMode(mode);
                            setShowModePopover(false);
                          }}
                          className={`w-full text-left px-2.5 py-2 rounded-lg cursor-pointer ${
                            projectMode === mode
                              ? 'bg-zinc-100 dark:bg-zinc-800 font-medium text-zinc-900 dark:text-white'
                              : 'hover:bg-zinc-50 dark:hover:bg-zinc-800/60 text-zinc-700 dark:text-zinc-300'
                          }`}
                        >
                          <div>{title}</div>
                          <div className="text-[11px] text-zinc-500 dark:text-zinc-400">{desc}</div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {sending ? (
                  <button
                    type="button"
                    onClick={handleStop}
                    aria-label="Stop generation"
                    className="w-8 h-8 rounded-full bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 flex items-center justify-center hover:opacity-85 transition-opacity cursor-pointer shrink-0"
                  >
                    <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!input.trim() && !attachment}
                    aria-label="Send message"
                    className="w-8 h-8 rounded-full bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 disabled:opacity-25 flex items-center justify-center hover:opacity-85 transition-opacity cursor-pointer shrink-0"
                  >
                    <ArrowUp className="w-4 h-4" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
            <p className="text-[11px] text-center text-zinc-400 dark:text-zinc-500 mt-2">
              Kaal Z can answer questions and build interactive project files.
            </p>
          </form>
        </div>
      </div>

      {/* Collapsible Workspace Split Panel */}
      {workspaceOpen && (
        <>
          {workspaceExpanded && (
            <div
              aria-hidden="true"
              onClick={() => setWorkspaceExpanded(false)}
              className="hidden lg:block fixed inset-0 z-30 bg-zinc-950/50 backdrop-blur-xs"
            />
          )}
          <aside
            aria-label="Project Workspace Panel"
            className={
              workspaceExpanded
                ? 'fixed inset-0 sm:inset-3 lg:inset-6 z-40 rounded-none sm:rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 flex flex-col overflow-hidden shadow-2xl'
                : 'fixed inset-y-0 right-0 z-40 w-full sm:w-[440px] lg:static lg:w-[500px] xl:w-[660px] 2xl:w-[760px] border-l border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 flex flex-col shrink-0 shadow-xl lg:shadow-none overflow-hidden'
            }
          >
            <div className="flex-1 min-h-0 flex flex-col">
              <WorkspacePanel
                project={workspaceProject}
                liveFiles={
                  liveState?.conversationId === conversationId ? liveState?.liveFiles : []
                }
                isBuilding={showLiveStatus}
                compact
                expanded={workspaceExpanded}
                onToggleExpand={() => setWorkspaceExpanded((v) => !v)}
                onClose={() => {
                  setWorkspaceExpanded(false);
                  setWorkspaceOpen(false);
                }}
                onProjectMutated={() => refreshWorkspaceProject(activeProjectId)}
                onProjectDeleted={() => {
                  setWorkspaceProject(null);
                  setWorkspaceExpanded(false);
                  setWorkspaceOpen(false);
                }}
                onFixErrorsInChat={(fixText) => {
                  setInput(fixText);
                  setProjectMode('always');
                  textareaRef.current?.focus();
                }}
              />
            </div>
          </aside>
        </>
      )}

      {previewTarget && (
        <PreviewModal
          isOpen
          projectName={previewTarget.project.name}
          files={previewTarget.project.files}
          initialEntryPath={previewTarget.entryPath}
          runtimeTests={previewTarget.project.runtimeTests}
          onFixErrorsInChat={(fixText) => {
            setInput(fixText);
            setProjectMode('always');
            textareaRef.current?.focus();
          }}
          onClose={() => setPreviewTarget(null)}
        />
      )}
    </div>
  );
}
