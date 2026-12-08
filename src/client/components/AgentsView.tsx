import React, { useEffect, useState } from 'react';
import { apiFetch } from '../apiClient';
import type { AgentRecord, ApiRole, ManagerRecord } from '../../shared/types';

const ROLE_CARD_META: Record<
  ApiRole,
  {
    title: string;
    subtitle: string;
    responsibilities?: string[];
  }
> = {
  ceo: {
    title: 'CEO',
    subtitle: 'Executive Planner & Final Approver',
    responsibilities: ['Plans project', 'Makes major decisions', 'Final review'],
  },
  manager: {
    title: 'Manager',
    subtitle: 'Task Breakdown & Worker Coordinator',
    responsibilities: [
      'Converts CEO plan into tasks',
      'Assigns tasks to workers',
      'Reviews worker output',
    ],
  },
  worker_1: {
    title: 'Worker 1',
    subtitle: 'Assigned Execution Worker',
  },
  worker_2: {
    title: 'Worker 2',
    subtitle: 'Assigned Execution Worker',
  },
  worker_3: {
    title: 'Worker 3',
    subtitle: 'Assigned Execution Worker',
  },
};

export function AgentsView({
  liveSignal = 0,
  embedded = false,
}: {
  liveSignal?: number;
  embedded?: boolean;
}) {
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function loadAgents() {
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetch<{ managers: ManagerRecord[]; agents: AgentRecord[] }>(
        '/api/agents',
      );
      setAgents(data.agents);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load team roles.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadAgents();
  }, [liveSignal]);

  const orderedRoles: ApiRole[] = ['ceo', 'manager', 'worker_1', 'worker_2', 'worker_3'];
  const workingCount = agents.filter(
    (a) => a.status === 'working' || a.status === 'verifying',
  ).length;

  return (
    <div className={embedded ? 'space-y-5' : 'p-6 max-w-5xl mx-auto space-y-6'}>
      {!embedded && (
        <div>
          <h2 className="text-lg font-semibold text-zinc-900 dark:text-white">
            Role Status
          </h2>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 tabular-nums mt-0.5">
            {workingCount} Active
          </p>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="text-sm text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-lg px-4 py-3"
        >
          {error}
        </div>
      )}

      {loading ? (
        <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {orderedRoles.map((r) => (
            <div
              key={r}
              className="h-48 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl animate-pulse"
            />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {orderedRoles.map((roleCode) => {
            const roleData = agents.find((a) => a.code === roleCode);
            const meta = ROLE_CARD_META[roleCode];
            const status = roleData?.status ?? 'idle';
            const selectedModel = roleData?.currentModel ?? 'Not configured';
            const currentTask = roleData?.currentTaskTitle ?? 'Idle — awaiting task';
            const completedTasks = roleData?.tasksCompleted ?? 0;
            const errorCount = roleData?.errorCount ?? 0;
            const lastError = roleData?.lastError ?? null;

            return (
              <article
                key={roleCode}
                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-col justify-between space-y-4"
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="text-base font-semibold text-slate-900 dark:text-white">
                        {meta.title}
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">{meta.subtitle}</p>
                    </div>
                    <span
                      className={`text-xs font-medium capitalize shrink-0 ${
                        status === 'working' || status === 'verifying'
                          ? 'text-blue-600 dark:text-blue-400'
                          : status === 'error'
                            ? 'text-red-600 dark:text-red-400'
                            : 'text-emerald-600 dark:text-emerald-400'
                      }`}
                    >
                      {status}
                    </span>
                  </div>

                  {meta.responsibilities ? (
                    <ul className="list-disc pl-4 space-y-1 text-xs text-slate-700 dark:text-slate-300">
                      {meta.responsibilities.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  ) : null}

                  <dl className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800 text-xs">
                    <div>
                      <dt className="text-slate-500 dark:text-slate-400">Current Task</dt>
                      <dd className="text-slate-900 dark:text-slate-100 font-medium mt-0.5 break-words">
                        {currentTask}
                      </dd>
                    </div>

                    <div>
                      <dt className="text-slate-500 dark:text-slate-400">Selected Model</dt>
                      <dd className="font-mono text-slate-800 dark:text-slate-200 mt-0.5 truncate">
                        {selectedModel}
                      </dd>
                    </div>

                    <div className="grid grid-cols-2 gap-3 pt-1">
                      <div>
                        <dt className="text-slate-500 dark:text-slate-400">Completed Tasks</dt>
                        <dd className="font-mono tabular-nums font-semibold text-slate-900 dark:text-white mt-0.5">
                          {completedTasks}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-500 dark:text-slate-400">Errors</dt>
                        <dd
                          className={`font-mono tabular-nums font-semibold mt-0.5 ${
                            errorCount > 0
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-slate-900 dark:text-white'
                          }`}
                        >
                          {errorCount}
                        </dd>
                      </div>
                    </div>
                  </dl>
                </div>

                {lastError && (
                  <div className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2 break-words">
                    {lastError}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
