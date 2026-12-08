import type { ActivityLogRecord } from '../../shared/types';

export interface ActivityFilterOptions {
  conversationId: string | null;
  scope: 'chat' | 'all';
  category?: string;
  search?: string;
}

/**
 * Strictly scopes activity logs to the active conversation when scope === 'chat'.
 * Never leaks other conversations' logs or unscoped global logs into a selected chat.
 */
export function filterActivityLogs(
  logs: readonly ActivityLogRecord[],
  opts: ActivityFilterOptions,
): ActivityLogRecord[] {
  const query = (opts.search ?? '').trim().toLowerCase();
  const cat = opts.category && opts.category !== 'all' ? opts.category : null;

  return logs.filter((entry) => {
    if (opts.scope === 'chat') {
      if (!opts.conversationId) return false;
      if (entry.conversationId !== opts.conversationId) return false;
    }
    if (cat && entry.category !== cat) return false;
    if (query) {
      const hit =
        entry.actor.toLowerCase().includes(query) ||
        entry.message.toLowerCase().includes(query) ||
        entry.category.toLowerCase().includes(query);
      if (!hit) return false;
    }
    return true;
  });
}

/**
 * Deduplicates live and persisted activity records and orders newest-first.
 */
export function mergeActivityLogs(
  liveLogs: readonly ActivityLogRecord[],
  persistedLogs: readonly ActivityLogRecord[],
): ActivityLogRecord[] {
  const seen = new Set<string>();
  const combined: ActivityLogRecord[] = [];
  for (const item of [...liveLogs, ...persistedLogs]) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    combined.push(item);
  }
  return combined.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}
