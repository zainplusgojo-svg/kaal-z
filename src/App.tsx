import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Download,
  FolderGit2,
  KeyRound,
  Menu,
  MessageSquare,
  Moon,
  PanelLeftClose,
  Plus,
  RefreshCw,
  Settings,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import { apiFetch, isStandaloneMode, setAuthToken } from './client/apiClient';
import { downloadProjectZip } from './client/lib/zipBuilder';
import { subscribeStandaloneEvents } from './client/standaloneRuntime';
import { ActivityView } from './client/components/ActivityView';
import { ApisView } from './client/components/ApisView';
import { BrandLogo } from './client/components/BrandLogo';
import { ChatView } from './client/components/ChatView';
import { ProjectsView } from './client/components/ProjectsView';
import { SettingsView } from './client/components/SettingsView';
import type {
  ActivityLogRecord,
  ConversationRecord,
  LiveOrchestrationState,
  NavSection,
  ProjectDetail,
  UserProfile,
  UserSettings,
} from './shared/types';

class SectionErrorBoundary extends React.Component<
  { sectionKey: string; children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prevProps: { sectionKey: string }) {
    if (prevProps.sectionKey !== this.props.sectionKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="p-8 max-w-lg mx-auto my-12 bg-white dark:bg-zinc-900 border border-red-200 dark:border-red-900 rounded-xl space-y-4">
          <div className="flex items-center gap-2 text-red-600 dark:text-red-400 font-semibold text-sm">
            <AlertTriangle className="w-4 h-4" />
            Section Render Error
          </div>
          <p className="text-xs text-zinc-600 dark:text-zinc-300">{this.state.error.message}</p>
          <button
            type="button"
            onClick={() => this.setState({ error: null })}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white dark:text-zinc-900 bg-zinc-900 dark:bg-white rounded-lg cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const UTILITY_NAV: Array<{
  id: Exclude<NavSection, 'chat'>;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'projects', label: 'Projects', icon: FolderGit2 },
  { id: 'apis', label: 'APIs', icon: KeyRound },
  { id: 'activity', label: 'Activity', icon: Activity },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export default function App() {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [sessionLoading, setSessionLoading] = useState(true);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [activeNav, setActiveNav] = useState<NavSection>('chat');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  const [conversations, setConversations] = useState<ConversationRecord[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [liveState, setLiveState] = useState<LiveOrchestrationState | null>(null);
  const [liveLogs, setLiveLogs] = useState<ActivityLogRecord[]>([]);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [agentSignal, setAgentSignal] = useState(0);
  const [apiSignal, setApiSignal] = useState(0);
  const [projectSignal, setProjectSignal] = useState(0);
  const [conversationSignal, setConversationSignal] = useState(0);
  const [pendingFixPrompt, setPendingFixPrompt] = useState<{ id: number; text: string } | null>(null);

  const wsRef = useRef<WebSocket | null>(null);

  const initWorkspaceSession = useCallback(async () => {
    setSessionLoading(true);
    setSessionError(null);
    try {
      const res = await apiFetch<{ token: string; user: UserProfile }>(
        '/api/auth/workspace-session',
        { method: 'POST' },
      );
      setAuthToken(res.token);
      setUser(res.user);
      setToken(res.token);
    } catch (err) {
      setSessionError(
        err instanceof Error
          ? err.message
          : 'Unable to connect to the Kaal Z backend server.',
      );
    } finally {
      setSessionLoading(false);
    }
  }, []);

  useEffect(() => {
    void initWorkspaceSession();
  }, [initWorkspaceSession]);

  useEffect(() => {
    const isDark = settings?.theme === 'dark';
    document.documentElement.classList.toggle('dark', isDark);
  }, [settings?.theme]);

  useEffect(() => {
    if (!user || !token) return;
    let active = true;
    apiFetch<{ settings: UserSettings }>('/api/settings')
      .then((data) => {
        if (active) setSettings(data.settings);
      })
      .catch(() => {
        // fallback handled gracefully
      });
    return () => {
      active = false;
    };
  }, [user, token]);

  const loadConversations = useCallback(async () => {
    if (!token) return;
    try {
      const data = await apiFetch<{ conversations: ConversationRecord[] }>('/api/conversations');
      setConversations(data.conversations);
    } catch {
      // ignore transient error
    }
  }, [token]);

  useEffect(() => {
    void loadConversations();
  }, [loadConversations, conversationSignal, activeConversationId]);

  useEffect(() => {
    if (!token) return;

    if (isStandaloneMode()) {
      return subscribeStandaloneEvents((msg) => {
        if (msg.type === 'orchestration:state') {
          setLiveState(msg.payload);
        } else if (msg.type === 'activity:log') {
          setLiveLogs((prev) => [msg.payload, ...prev].slice(0, 150));
        } else if (msg.type === 'agent:update') {
          setAgentSignal((n) => n + 1);
        } else if (msg.type === 'api:update') {
          setApiSignal((n) => n + 1);
        } else if (msg.type === 'project:update') {
          setProjectSignal((n) => n + 1);
        } else if (msg.type === 'conversation:update') {
          setConversationSignal((n) => n + 1);
        } else if (msg.type === 'storage:error') {
          setStorageWarning(msg.payload.message);
        }
      });
    }

    let closedByUser = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    function connect() {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws?token=${encodeURIComponent(token!)}`);
      wsRef.current = ws;

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as { type: string; payload: unknown };
          if (msg.type === 'orchestration:state') {
            setLiveState(msg.payload as LiveOrchestrationState);
          } else if (msg.type === 'activity:log') {
            setLiveLogs((prev) => [msg.payload as ActivityLogRecord, ...prev].slice(0, 150));
          } else if (msg.type === 'agent:update') {
            setAgentSignal((n) => n + 1);
          } else if (msg.type === 'api:update') {
            setApiSignal((n) => n + 1);
          } else if (msg.type === 'project:update') {
            setProjectSignal((n) => n + 1);
          }
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = () => {
        if (!closedByUser) {
          reconnectTimer = setTimeout(connect, 2500);
        }
      };
    }

    connect();
    return () => {
      closedByUser = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [token]);

  const exportTargetProjectId = selectedProjectId || liveState?.projectId || null;

  const handleExportActiveZip = useCallback(async () => {
    try {
      let targetId = exportTargetProjectId;
      if (!targetId) {
        const list = await apiFetch<{ projects: ProjectDetail[] }>('/api/projects');
        targetId = list.projects[0]?.id ?? null;
      }
      if (!targetId) return;
      const data = await apiFetch<{ project: ProjectDetail }>(`/api/projects/${targetId}`);
      await downloadProjectZip(data.project.name, data.project.files);
    } catch {
      // ignore if nothing to export
    }
  }, [exportTargetProjectId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleExportActiveZip();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleExportActiveZip]);

  function navigateTo(section: NavSection) {
    setActiveNav(section);
    setMobileMenuOpen(false);
  }

  function handleSelectConversation(id: string) {
    setActiveConversationId(id);
    setActiveNav('chat');
    setMobileMenuOpen(false);
  }

  function handleNewChat() {
    setActiveConversationId(null);
    setActiveNav('chat');
    setMobileMenuOpen(false);
  }

  async function handleDeleteConversation(id: string) {
    try {
      await apiFetch(`/api/conversations/${id}`, { method: 'DELETE' });
      setConversations((prev) => prev.filter((c) => c.id !== id));
      setLiveLogs((prev) => prev.filter((l) => l.conversationId !== id));
      if (activeConversationId === id) {
        setActiveConversationId(null);
      }
    } catch {
      // ignore delete error
    }
  }

  async function handleToggleTheme() {
    const nextTheme = settings?.theme === 'dark' ? 'light' : 'dark';
    setSettings((prev) =>
      prev
        ? { ...prev, theme: nextTheme }
        : {
            userId: user?.id ?? 'usr_local',
            theme: nextTheme,
            notificationsEnabled: true,
            maxConcurrency: 3,
            preferredTier: 'balanced',
            autoVerify: true,
            autoRetry: true,
            ollamaDefaultUrl: 'http://127.0.0.1:11434',
            defaultTimeoutMs: 60000,
            updatedAt: new Date().toISOString(),
          },
    );
    try {
      const res = await apiFetch<{ settings: UserSettings }>('/api/settings', {
        method: 'PATCH',
        body: JSON.stringify({ theme: nextTheme }),
      });
      setSettings(res.settings);
    } catch {
      // local state already toggled
    }
  }

  const activeConversation = conversations.find((c) => c.id === activeConversationId) ?? null;

  function renderSidebarContent(isMobile: boolean) {
    return (
      <div className="flex flex-col h-full justify-between">
        {/* Brand + New Chat */}
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="px-3.5 h-13 flex items-center justify-between gap-2 shrink-0">
            <button
              type="button"
              onClick={handleNewChat}
              className="flex items-center gap-2.5 min-w-0 cursor-pointer"
            >
              <BrandLogo size="sm" />
              <span className="text-[15px] font-semibold tracking-tight text-zinc-900 dark:text-white truncate">
                Kaal Z
              </span>
            </button>

            {isMobile ? (
              <button
                type="button"
                aria-label="Close sidebar"
                onClick={() => setMobileMenuOpen(false)}
                className="p-2 text-zinc-500 hover:text-zinc-900 dark:hover:text-white rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            ) : (
              <button
                type="button"
                aria-label="Collapse sidebar"
                onClick={() => setSidebarCollapsed(true)}
                className="p-1.5 text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-200/60 dark:hover:bg-zinc-800 rounded-lg cursor-pointer"
              >
                <PanelLeftClose className="w-4 h-4" />
              </button>
            )}
          </div>

          <div className="px-3 pb-2 shrink-0">
            <button
              type="button"
              onClick={handleNewChat}
              className="w-full flex items-center gap-2 px-3 py-2 text-sm font-medium text-zinc-800 dark:text-zinc-100 bg-white dark:bg-zinc-800/80 border border-zinc-200/80 dark:border-zinc-700/80 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-xl transition-colors cursor-pointer"
            >
              <Plus className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>New chat</span>
            </button>
          </div>

          {/* ChatGPT-Style Inline Chat History */}
          <div className="flex-1 overflow-y-auto px-2 py-2 space-y-0.5">
            <div className="px-2.5 pb-1 text-[11px] font-medium text-zinc-400 dark:text-zinc-500">
              Chats
            </div>
            {conversations.length === 0 ? (
              <div className="px-2.5 py-2 text-xs text-zinc-400 dark:text-zinc-500">
                No recent chats
              </div>
            ) : (
              conversations.map((conv) => {
                const isSelected = activeConversationId === conv.id && activeNav === 'chat';
                return (
                  <div
                    key={conv.id}
                    className={`group flex items-center gap-1 rounded-lg transition-colors ${
                      isSelected
                        ? 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-900 dark:text-white'
                        : 'text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200/50 dark:hover:bg-zinc-800/60'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => handleSelectConversation(conv.id)}
                      className="flex-1 min-w-0 flex items-center gap-2 px-2.5 py-2 text-left text-xs font-medium cursor-pointer"
                    >
                      <MessageSquare className="w-3.5 h-3.5 shrink-0 opacity-60" aria-hidden="true" />
                      <span className="truncate">{conv.title}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete conversation "${conv.title}"`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteConversation(conv.id);
                      }}
                      className="p-1.5 mr-1 text-zinc-400 hover:text-red-600 dark:hover:text-red-400 opacity-70 sm:opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity cursor-pointer shrink-0 rounded"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Bottom Clean Utility Nav & Theme Switch */}
        <div className="border-t border-zinc-200/80 dark:border-zinc-800 p-2 space-y-0.5 shrink-0">
          {UTILITY_NAV.map((item) => {
            const Icon = item.icon;
            const active = activeNav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigateTo(item.id)}
                className={`w-full flex items-center gap-2.5 px-3 py-2 text-xs font-medium rounded-lg cursor-pointer transition-colors ${
                  active
                    ? 'bg-zinc-200/90 dark:bg-zinc-800 text-zinc-900 dark:text-white'
                    : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-200/50 dark:hover:bg-zinc-800/60'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}

          <div className="pt-1.5 mt-1.5 border-t border-zinc-200/60 dark:border-zinc-800/80 flex items-center justify-between px-2.5 py-1">
            <span className="text-xs text-zinc-500 dark:text-zinc-400 truncate">
              {user?.name ?? 'Kaal Z'}
            </span>
            <button
              type="button"
              aria-label={settings?.theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              onClick={() => void handleToggleTheme()}
              className="p-1.5 text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-200/60 dark:hover:bg-zinc-800 rounded-lg cursor-pointer"
            >
              {settings?.theme === 'dark' ? (
                <Sun className="w-4 h-4" />
              ) : (
                <Moon className="w-4 h-4" />
              )}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen flex flex-col md:flex-row bg-white dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 overflow-hidden">
      {/* Compact Header on non-chat views for mobile */}
      {activeNav !== 'chat' && (
        <header className="md:hidden flex items-center justify-between px-4 h-13 bg-white dark:bg-zinc-950 border-b border-zinc-200 dark:border-zinc-800 shrink-0">
          <div className="flex items-center gap-2.5">
            <BrandLogo size="sm" />
            <span className="text-sm font-semibold text-zinc-900 dark:text-white">Kaal Z</span>
          </div>
          <button
            type="button"
            aria-label="Open menu"
            onClick={() => setMobileMenuOpen(true)}
            className="p-2 text-zinc-600 dark:text-zinc-300 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
          >
            <Menu className="w-5 h-5" />
          </button>
        </header>
      )}

      {/* Mobile Drawer Overlay */}
      {mobileMenuOpen && (
        <div className="md:hidden fixed inset-0 z-50 flex">
          <div
            aria-hidden="true"
            onClick={() => setMobileMenuOpen(false)}
            className="fixed inset-0 bg-zinc-950/40 backdrop-blur-xs"
          />
          <aside className="relative z-10 w-72 max-w-[85vw] h-full bg-zinc-50 dark:bg-zinc-900 border-r border-zinc-200 dark:border-zinc-800">
            {renderSidebarContent(true)}
          </aside>
        </div>
      )}

      {/* Desktop Left Sidebar */}
      {!sidebarCollapsed && (
        <aside className="hidden md:flex md:w-[260px] flex-col bg-zinc-50 dark:bg-zinc-900 border-r border-zinc-200/80 dark:border-zinc-800 shrink-0">
          {renderSidebarContent(false)}
        </aside>
      )}

      {/* Main Content Area */}
      <main className="flex-1 overflow-y-auto flex flex-col min-w-0 bg-white dark:bg-zinc-950">
        {sidebarCollapsed && activeNav !== 'chat' && (
          <div className="hidden md:flex items-center gap-2 px-4 h-12 border-b border-zinc-200/80 dark:border-zinc-800 shrink-0">
            <button
              type="button"
              onClick={() => setSidebarCollapsed(false)}
              aria-label="Open sidebar"
              className="p-1.5 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-lg cursor-pointer"
            >
              <Menu className="w-4 h-4" />
            </button>
            <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
              {UTILITY_NAV.find((n) => n.id === activeNav)?.label ?? 'Kaal Z'}
            </span>
          </div>
        )}

        {storageWarning && (
          <div
            role="alert"
            className="px-4 py-2.5 bg-amber-50 dark:bg-amber-950/60 border-b border-amber-200 dark:border-amber-900 text-xs text-amber-800 dark:text-amber-300 flex flex-wrap items-center justify-between gap-2 shrink-0"
          >
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{storageWarning}</span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleExportActiveZip()}
                className="inline-flex items-center gap-1 px-2.5 py-1 font-medium text-white bg-amber-700 hover:bg-amber-800 rounded cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                Export ZIP
              </button>
              <button
                type="button"
                onClick={() => setStorageWarning(null)}
                className="underline cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto">
          {sessionLoading ? (
            <div className="h-full flex items-center justify-center p-6">
              <div className="text-sm text-zinc-500 dark:text-zinc-400">Starting Kaal Z…</div>
            </div>
          ) : sessionError || !user || !token ? (
            <div className="h-full flex items-center justify-center p-6">
              <div className="max-w-md w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl p-6 space-y-4">
                <h2 className="text-base font-semibold text-zinc-900 dark:text-white">
                  Backend Server Not Reachable
                </h2>
                <p className="text-sm text-zinc-600 dark:text-zinc-400 leading-relaxed">
                  {sessionError ?? 'Could not connect to the Kaal Z API server.'}
                </p>
                <div className="text-xs font-mono bg-zinc-100 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg p-3 text-zinc-700 dark:text-zinc-300">
                  npm install && npm run dev
                </div>
                <button
                  type="button"
                  onClick={() => void initWorkspaceSession()}
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white dark:text-zinc-900 bg-zinc-900 dark:bg-white rounded-lg cursor-pointer"
                >
                  <RefreshCw className="w-4 h-4" />
                  Retry Connection
                </button>
              </div>
            </div>
          ) : (
            <SectionErrorBoundary sectionKey={activeNav}>
              {activeNav === 'chat' && (
                <ChatView
                  conversationId={activeConversationId}
                  conversationTitle={activeConversation?.title ?? null}
                  liveState={liveState}
                  projectSignal={projectSignal}
                  apiSignal={apiSignal}
                  prefillPrompt={pendingFixPrompt}
                  sidebarCollapsed={sidebarCollapsed}
                  onExpandSidebar={() => setSidebarCollapsed(false)}
                  onOpenMobileMenu={() => setMobileMenuOpen(true)}
                  onConversationCreated={(id) => {
                    setActiveConversationId(id);
                    setConversationSignal((n) => n + 1);
                  }}
                  onConversationUpdated={() => setConversationSignal((n) => n + 1)}
                  onOpenProject={(projectId) => {
                    setSelectedProjectId(projectId);
                    setActiveNav('projects');
                  }}
                  onOpenApis={() => navigateTo('apis')}
                  onOpenActivity={() => navigateTo('activity')}
                />
              )}

              {activeNav === 'projects' && (
                <ProjectsView
                  selectedProjectId={selectedProjectId}
                  onSelectProject={setSelectedProjectId}
                  liveSignal={projectSignal}
                  onFixProjectErrorsInChat={(project, fixPrompt) => {
                    if (project.conversationId) {
                      setActiveConversationId(project.conversationId);
                    }
                    setPendingFixPrompt({ id: Date.now(), text: fixPrompt });
                    navigateTo('chat');
                  }}
                />
              )}

              {activeNav === 'apis' && (
                <ApisView liveSignal={apiSignal} agentSignal={agentSignal} />
              )}

              {activeNav === 'activity' && (
                <ActivityView
                  liveLogs={liveLogs}
                  activeConversationId={activeConversationId}
                  activeConversationTitle={activeConversation?.title ?? null}
                  onBackToChat={() => navigateTo('chat')}
                />
              )}

              {activeNav === 'settings' && (
                <SettingsView
                  user={user}
                  settings={settings}
                  onSettingsUpdated={setSettings}
                />
              )}
            </SectionErrorBoundary>
          )}
        </div>
      </main>
    </div>
  );
}
