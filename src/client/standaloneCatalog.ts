import type { AgentRecord, ApiRole, ManagerRecord } from '../shared/types';

export const STANDALONE_MANAGERS: Omit<ManagerRecord, 'activeTasks' | 'completedTasks'>[] = [
  {
    id: 'mgr_main',
    slug: 'manager',
    name: 'Manager',
    roleDescription:
      'Converts the CEO plan into tasks, assigns work to Worker 1, Worker 2, and Worker 3, and reviews worker output.',
    capabilities: ['task-planning', 'assignment', 'review'],
    status: 'idle',
  },
];

const ROLE_SPECS: Array<{
  id: string;
  code: ApiRole;
  name: string;
  specialty: string;
  capabilities: string[];
}> = [
  {
    id: 'role_ceo',
    code: 'ceo',
    name: 'CEO',
    specialty: 'Plans project, makes major decisions, and performs final review.',
    capabilities: ['planning', 'decisions', 'final-review'],
  },
  {
    id: 'role_manager',
    code: 'manager',
    name: 'Manager',
    specialty: 'Converts CEO plan into tasks, assigns tasks to workers, and reviews worker output.',
    capabilities: ['task-planning', 'assignment', 'review'],
  },
  {
    id: 'role_worker_1',
    code: 'worker_1',
    name: 'Worker 1',
    specialty: 'Performs assigned coding, design, research, tests, and fixes.',
    capabilities: ['coding', 'design', 'research', 'testing', 'fixes'],
  },
  {
    id: 'role_worker_2',
    code: 'worker_2',
    name: 'Worker 2',
    specialty: 'Performs assigned coding, design, research, tests, and fixes.',
    capabilities: ['coding', 'design', 'research', 'testing', 'fixes'],
  },
  {
    id: 'role_worker_3',
    code: 'worker_3',
    name: 'Worker 3',
    specialty: 'Performs assigned coding, design, research, tests, and fixes.',
    capabilities: ['coding', 'design', 'research', 'testing', 'fixes'],
  },
];

export function createInitialStandaloneAgents(): AgentRecord[] {
  return ROLE_SPECS.map((role) => ({
    id: role.id,
    code: role.code,
    name: role.name,
    managerId: 'mgr_main',
    managerName: 'Manager',
    specialty: role.specialty,
    capabilities: [...role.capabilities],
    status: 'idle',
    currentTaskId: null,
    currentTaskTitle: null,
    currentApiId: null,
    currentApiName: null,
    currentModel: null,
    progress: 0,
    tasksCompleted: 0,
    errorCount: 0,
    lastError: null,
    lastActivityAt: null,
    isDynamic: false,
  }));
}
