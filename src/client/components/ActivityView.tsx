import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, RefreshCw, Search } from 'lucide-react';
import { apiFetch } from '../apiClient';
import { filterActivityLogs, mergeActivityLogs } from '../lib/activityFilter';
import type { ActivityLogRecord } from '../../shared/types';

interface ActivityViewProps {
  liveLogs: ActivityLogRecord[];
  activeConversationId: string | null;
  activeConversationTitle: string | null;
  onBackToChat?: () => void;
}

export function ActivityView({
  liveLogs,
  activeConversationId,
  activeConversationTitle,
  onBackToChat,
}: ActivityViewProps) {
  const [logs, setLogs] = useState<ActivityLogRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [scope, setScope] = useState<'chat' | 'all'>(activeConversationId ? 'chat' : 'all');
  const [category, setCategory] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);

  // Whenever the user selects a chat from the sidebar, strictly scope Activity to that chat.
  useEffect(() => {
    setScope(activeConversationId ? 'chat' : 'all');
  }, [activeConversationId]);

  async function loadActivity(currentScope = scope, convId = activeConversationId) {
    if (currentScope === 'chat' && !convId) {
      setLogs([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const qs =
        currentScope === 'chat' && convId
          ? `?limit=150&conversationId=${encodeURIComponent(convId)}`
          : '?limit=150';
      const data = await apiFetch<{ logs: ActivityLogRecord[] }>(`/api/activity${qs}`);
      setLogs(data.logs);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load activity.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadActivity(scope, activeConversationId);
  }, [scope, activeConversationId]);

  const mergedLogs = useMemo(() => mergeActivityLogs(liveLogs, logs), [liveLogs, logs]);

  const filtered = useMemo(
    () =>
      filterActivityLogs(mergedLogs, {
        conversationId: activeConversationId,
        scope,
        category,
        search,
      }),
    [mergedLogs, activeConversationId, scope, category, search],
  );

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            {onBackToChat && (
              <button
                type="button"
                onClick={onBackToChat}
                aria-label="Back to chat"
                className="p-1.5 -ml-1.5 text-zinc-500 hover:text-zinc-900 dark:hover:text-white rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
            )}
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-white truncate">
              {scope === 'chat' && activeConversationTitle
                ? `Activity · ${activeConversationTitle}`
                : 'Activity'}
            </h2>
          </div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            {scope === 'chat'
              ? activeConversationId
                ? 'Showing timeline events strictly for the selected conversation.'
                : 'Select or start a conversation to view chat-specific activity.'
              : 'Showing recent workspace and system events across all chats.'}
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto shrink-0">
          <div
            role="group"
            aria-label="Activity scope"
            className="inline-flex items-center p-0.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-xs"
          >
            <button
              type="button"
              disabled={!activeConversationId}
              onClick={() => setScope('chat')}
              className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                scope === 'chat'
                  ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-white shadow-xs'
                  : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
              }`}
            >
              This Chat
            </button>
            <button
              type="button"
              onClick={() => setScope('all')}
              className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                scope === 'all'
                  ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-white shadow-xs'
                  : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
              }`}
            >
              All Chats
            </button>
          </div>

          <button
            type="button"
            onClick={() => void loadActivity(scope, activeConversationId)}
            aria-label="Refresh activity"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-800 rounded-lg cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            Refresh
          </button>
        </div>
      </div>

      {/* Compact Filter Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
        <div className="relative flex-1">
          <Search
            className="w-4 h-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2"
            aria-hidden="true"
          />
          <label htmlFor="activity-search" className="sr-only">
            Search activity
          </label>
          <input
            id="activity-search"
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search events..."
            className="w-full pl-9 pr-3 py-2 text-sm bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-zinc-400 dark:focus:ring-zinc-600"
          />
        </div>

        <label htmlFor="activity-category" className="sr-only">
          Filter by category
        </label>
        <select
          id="activity-category"
          value={category}
          onChange={(e) => setCategory(e.target.value)}
          className="px-3 py-2 text-sm bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg text-zinc-700 dark:text-zinc-200"
        >
          <option value="all">All events</option>
          <option value="project">Workspace &amp; Files</option>
          <option value="test">Checks &amp; Tests</option>
          <option value="verification">Final Review</option>
          <option value="retry">Retries</option>
          <option value="api">API Calls</option>
          <option value="system">System</option>
        </select>
      </div>

      {error && (
        <div
          role="alert"
          className="text-sm text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-lg px-4 py-3"
        >
          {error}
        </div>
      )}

      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl divide-y divide-zinc-100 dark:divide-zinc-800/80">
        {loading ? (
          <div className="p-8 text-center text-xs text-zinc-500">Loading activity...</div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center text-sm text-zinc-500 dark:text-zinc-400">
            {scope === 'chat'
              ? 'No activity recorded for this chat yet.'
              : 'No activity recorded yet.'}
          </div>
        ) : (
          filtered.map((entry) => (
            <div
              key={entry.id}
              className="px-4 py-3 flex items-start justify-between gap-3 text-xs"
            >
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-2">
                  <span
                    className={`font-medium ${
                      entry.level === 'success'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : entry.level === 'error'
                          ? 'text-red-600 dark:text-red-400'
                          : entry.level === 'warn'
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-zinc-600 dark:text-zinc-300'
                    }`}
                  >
                    {entry.actor}
                  </span>
                  {entry.actor.toLowerCase() !== entry.category.toLowerCase() && (
                    <>
                      <span className="text-zinc-400 dark:text-zinc-600">·</span>
                      <span className="text-zinc-500 dark:text-zinc-400 capitalize">
                        {entry.category}
                      </span>
                    </>
                  )}
                </div>
                <p className="text-sm text-zinc-800 dark:text-zinc-200 break-words leading-snug">
                  {entry.message}
                </p>
              </div>
              <time className="text-[11px] font-mono tabular-nums text-zinc-400 shrink-0 pt-0.5">
                {new Date(entry.createdAt).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </time>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
