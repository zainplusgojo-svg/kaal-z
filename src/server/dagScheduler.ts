import type { TaskStatus } from '../shared/types.ts';

export interface SchedulableTask {
  id: string;
  status: TaskStatus;
  priority: number;
  dependencies: string[];
  targetFile: string | null;
}

export function detectCycle(tasks: SchedulableTask[]): boolean {
  const byId = new Map<string, SchedulableTask>();
  for (const t of tasks) byId.set(t.id, t);

  const state = new Map<string, 'visiting' | 'visited'>();

  function dfs(id: string): boolean {
    const s = state.get(id);
    if (s === 'visiting') return true;
    if (s === 'visited') return false;
    state.set(id, 'visiting');
    const task = byId.get(id);
    if (task) {
      for (const depId of task.dependencies) {
        if (byId.has(depId) && dfs(depId)) return true;
      }
    }
    state.set(id, 'visited');
    return false;
  }

  for (const t of tasks) {
    if (dfs(t.id)) return true;
  }
  return false;
}

export function getReadyTasks<T extends SchedulableTask>(
  tasks: T[],
  activeFileLocks: ReadonlySet<string> = new Set(),
): T[] {
  const statusById = new Map<string, TaskStatus>();
  for (const t of tasks) {
    statusById.set(t.id, t.status);
  }

  const ready: T[] = [];
  for (const task of tasks) {
    if (
      task.status !== 'PENDING' &&
      task.status !== 'QUEUED' &&
      task.status !== 'RETRYING'
    ) {
      continue;
    }

    const allDepsSatisfied = task.dependencies.every((depId) => {
      const depStatus = statusById.get(depId);
      return depStatus === 'COMPLETED' || depStatus === 'VERIFIED';
    });

    if (!allDepsSatisfied) continue;

    if (task.targetFile && activeFileLocks.has(task.targetFile)) {
      continue;
    }

    ready.push(task);
  }

  ready.sort((a, b) => b.priority - a.priority);
  return ready;
}

export function topologicalSort<T extends SchedulableTask>(tasks: T[]): T[] {
  if (detectCycle(tasks)) {
    throw new Error('Cycle detected in task dependency graph.');
  }

  const byId = new Map<string, T>();
  for (const t of tasks) byId.set(t.id, t);

  const visited = new Set<string>();
  const ordered: T[] = [];

  function visit(id: string) {
    if (visited.has(id)) return;
    visited.add(id);
    const task = byId.get(id);
    if (!task) return;
    for (const depId of task.dependencies) {
      if (byId.has(depId)) visit(depId);
    }
    ordered.push(task);
  }

  const sortedByPriority = [...tasks].sort((a, b) => b.priority - a.priority);
  for (const t of sortedByPriority) {
    visit(t.id);
  }

  return ordered;
}

export function computeProjectProgress(tasks: ReadonlyArray<{ status: TaskStatus }>): number {
  if (tasks.length === 0) return 0;
  let score = 0;
  for (const t of tasks) {
    if (t.status === 'VERIFIED' || t.status === 'COMPLETED') score += 1;
    else if (t.status === 'RUNNING') score += 0.45;
    else if (t.status === 'RETRYING') score += 0.2;
  }
  return Math.min(100, Math.round((score / tasks.length) * 100));
}

export class FileLockRegistry {
  private readonly locks = new Map<string, string>();

  acquire(filePath: string, agentId: string): boolean {
    const holder = this.locks.get(filePath);
    if (holder && holder !== agentId) {
      return false;
    }
    this.locks.set(filePath, agentId);
    return true;
  }

  release(filePath: string, agentId: string): void {
    const holder = this.locks.get(filePath);
    if (holder === agentId) {
      this.locks.delete(filePath);
    }
  }

  getLockedPaths(): Set<string> {
    return new Set(this.locks.keys());
  }
}
