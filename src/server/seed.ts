import type { DatabaseSync } from 'node:sqlite';
import type { ApiRole } from '../shared/types.ts';

export const TEAM_ROLE_IDS: Record<ApiRole, string> = {
  ceo: 'role_ceo',
  manager: 'role_manager',
  worker_1: 'role_worker_1',
  worker_2: 'role_worker_2',
  worker_3: 'role_worker_3',
};

const TEAM_ROLES: Array<{
  id: string;
  code: ApiRole;
  name: string;
  specialty: string;
  capabilities: string[];
}> = [
  {
    id: TEAM_ROLE_IDS.ceo,
    code: 'ceo',
    name: 'CEO',
    specialty: 'Plans project, makes major decisions, and performs final review.',
    capabilities: ['planning', 'decisions', 'final-review'],
  },
  {
    id: TEAM_ROLE_IDS.manager,
    code: 'manager',
    name: 'Manager',
    specialty: 'Converts CEO plan into tasks, assigns tasks to workers, and reviews worker output.',
    capabilities: ['task-planning', 'assignment', 'review'],
  },
  {
    id: TEAM_ROLE_IDS.worker_1,
    code: 'worker_1',
    name: 'Worker 1',
    specialty: 'Performs assigned coding, design, research, tests, and fixes.',
    capabilities: ['coding', 'design', 'research', 'testing', 'fixes'],
  },
  {
    id: TEAM_ROLE_IDS.worker_2,
    code: 'worker_2',
    name: 'Worker 2',
    specialty: 'Performs assigned coding, design, research, tests, and fixes.',
    capabilities: ['coding', 'design', 'research', 'testing', 'fixes'],
  },
  {
    id: TEAM_ROLE_IDS.worker_3,
    code: 'worker_3',
    name: 'Worker 3',
    specialty: 'Performs assigned coding, design, research, tests, and fixes.',
    capabilities: ['coding', 'design', 'research', 'testing', 'fixes'],
  },
];

export function seedSystemCatalog(db: DatabaseSync): void {
  // Remove legacy multi-manager / 50+ agent rows from older databases safely
  const keepIds = TEAM_ROLES.map((r) => `'${r.id}'`).join(', ');
  db.exec(`DELETE FROM agents WHERE id NOT IN (${keepIds});`);
  db.exec(`DELETE FROM managers WHERE id != 'mgr_main';`);

  db.prepare(`
    INSERT INTO managers (id, slug, name, role_description, capabilities_json, status)
    VALUES ('mgr_main', 'manager', 'Manager', 'Converts CEO plan into tasks, assigns tasks to Worker 1, Worker 2, and Worker 3, and reviews worker output.', ?, 'idle')
    ON CONFLICT(id) DO UPDATE SET
      slug = excluded.slug,
      name = excluded.name,
      role_description = excluded.role_description,
      capabilities_json = excluded.capabilities_json
  `).run(JSON.stringify(['task-planning', 'assignment', 'review']));

  const upsertRole = db.prepare(`
    INSERT INTO agents (id, code, name, manager_id, specialty, capabilities_json, status, is_dynamic)
    VALUES (?, ?, ?, 'mgr_main', ?, ?, 'idle', 0)
    ON CONFLICT(id) DO UPDATE SET
      code = excluded.code,
      name = excluded.name,
      manager_id = 'mgr_main',
      specialty = excluded.specialty,
      capabilities_json = excluded.capabilities_json
  `);

  for (const r of TEAM_ROLES) {
    upsertRole.run(r.id, r.code, r.name, r.specialty, JSON.stringify(r.capabilities));
  }
}

export function ensureUserDefaults(db: DatabaseSync, userId: string): void {
  const now = new Date().toISOString();

  db.prepare(`
    INSERT OR IGNORE INTO user_settings (user_id, max_concurrency, updated_at)
    VALUES (?, 3, ?)
  `).run(userId, now);

  // Clean up any legacy un-roled system-managed connections so each of the 5 roles uses its own API explicitly
  db.prepare(`
    DELETE FROM api_connections
    WHERE user_id = ? AND is_system_managed = 1 AND (api_role IS NULL OR api_role = '')
  `).run(userId);
}
