import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getMasterKeyHex, initializeEncryptionKey } from './crypto.ts';

let dbInstance: DatabaseSync | null = null;

export function getDataDir(): string {
  const dir = path.resolve(process.cwd(), '.kaalz-data');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function getDb(customPath?: string): DatabaseSync {
  if (dbInstance) return dbInstance;

  const dbPath = customPath ?? path.join(getDataDir(), 'kaalz.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS system_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      theme TEXT NOT NULL DEFAULT 'light',
      notifications_enabled INTEGER NOT NULL DEFAULT 1,
      max_concurrency INTEGER NOT NULL DEFAULT 8,
      preferred_tier TEXT NOT NULL DEFAULT 'balanced',
      auto_verify INTEGER NOT NULL DEFAULT 1,
      auto_retry INTEGER NOT NULL DEFAULT 1,
      ollama_default_url TEXT NOT NULL DEFAULT 'http://127.0.0.1:11434',
      default_timeout_ms INTEGER NOT NULL DEFAULT 60000,
      project_export_format TEXT NOT NULL DEFAULT 'zip',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS api_connections (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      api_role TEXT,
      name TEXT NOT NULL,
      provider_type TEXT NOT NULL,
      base_url TEXT NOT NULL,
      api_key_enc TEXT NOT NULL DEFAULT '',
      key_last4 TEXT NOT NULL DEFAULT '',
      model_name TEXT NOT NULL,
      available_models_json TEXT NOT NULL DEFAULT '[]',
      capabilities_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'connected',
      health TEXT NOT NULL DEFAULT 'unknown',
      rate_limit_state TEXT NOT NULL DEFAULT 'ok',
      cooldown_until TEXT,
      quota_used INTEGER NOT NULL DEFAULT 0,
      quota_limit INTEGER NOT NULL DEFAULT 0,
      priority INTEGER NOT NULL DEFAULT 50,
      weight INTEGER NOT NULL DEFAULT 50,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      request_count INTEGER NOT NULL DEFAULT 0,
      last_success_at TEXT,
      last_failure_at TEXT,
      last_error TEXT,
      cost_per_1k_tokens REAL NOT NULL DEFAULT 0,
      is_system_managed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS managers (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      role_description TEXT NOT NULL,
      capabilities_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'idle',
      active_tasks INTEGER NOT NULL DEFAULT 0,
      completed_tasks INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      manager_id TEXT NOT NULL REFERENCES managers(id),
      specialty TEXT NOT NULL,
      capabilities_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'idle',
      current_task_id TEXT,
      current_task_title TEXT,
      current_api_id TEXT,
      current_api_name TEXT,
      current_model TEXT,
      progress INTEGER NOT NULL DEFAULT 0,
      tasks_completed INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      last_activity_at TEXT,
      is_dynamic INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      project_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      conversation_id TEXT,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PLANNING',
      progress INTEGER NOT NULL DEFAULT 0,
      requirements_json TEXT NOT NULL DEFAULT '[]',
      architecture_summary TEXT NOT NULL DEFAULT '',
      total_lines INTEGER NOT NULL DEFAULT 0,
      total_files INTEGER NOT NULL DEFAULT 0,
      verification_status TEXT NOT NULL DEFAULT 'pending',
      ceo_verdict TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      project_id TEXT,
      orchestration_summary_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS project_files (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      language TEXT NOT NULL,
      content TEXT NOT NULL,
      lines INTEGER NOT NULL DEFAULT 0,
      owner_agent_id TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      checksum TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(project_id, path)
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      parent_task_id TEXT,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      task_type TEXT NOT NULL,
      required_capability TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 50,
      status TEXT NOT NULL DEFAULT 'PENDING',
      manager_id TEXT NOT NULL,
      agent_id TEXT,
      api_connection_id TEXT,
      model_used TEXT,
      target_file TEXT,
      input_json TEXT NOT NULL DEFAULT '{}',
      output_text TEXT,
      error_message TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 3,
      verification_status TEXT NOT NULL DEFAULT 'pending',
      duration_ms INTEGER,
      created_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS task_dependencies (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      PRIMARY KEY (task_id, depends_on_task_id)
    );

    CREATE TABLE IF NOT EXISTS agent_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      task_id TEXT,
      agent_id TEXT NOT NULL,
      manager_id TEXT NOT NULL,
      api_connection_id TEXT,
      model_name TEXT,
      status TEXT NOT NULL,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id TEXT,
      conversation_id TEXT,
      level TEXT NOT NULL,
      category TEXT NOT NULL,
      actor TEXT NOT NULL,
      message TEXT NOT NULL,
      details_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS test_results (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      suite_name TEXT NOT NULL,
      target_file TEXT,
      passed INTEGER NOT NULL,
      total_checks INTEGER NOT NULL,
      passed_checks INTEGER NOT NULL,
      failed_checks INTEGER NOT NULL,
      output_log TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS verification_results (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      stage TEXT NOT NULL,
      reviewer TEXT NOT NULL,
      passed INTEGER NOT NULL,
      score INTEGER NOT NULL DEFAULT 0,
      findings_json TEXT NOT NULL DEFAULT '[]',
      summary TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS checkpoints (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, status);
    CREATE INDEX IF NOT EXISTS idx_activity_user ON activity_logs(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_api_user ON api_connections(user_id, enabled);
    CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);
  `);

  // Safe migration for existing databases lacking api_role column
  const apiCols = db.prepare('PRAGMA table_info(api_connections)').all() as Array<{ name: string }>;
  if (!apiCols.some((c) => c.name === 'api_role')) {
    db.exec('ALTER TABLE api_connections ADD COLUMN api_role TEXT;');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_api_user_role ON api_connections(user_id, api_role);');

  // Ensure persistent instance master key for AES-256-GCM encryption
  const row = db
    .prepare('SELECT value FROM system_config WHERE key = ?')
    .get('instance_master_key') as { value: string } | undefined;
  if (row?.value) {
    initializeEncryptionKey(row.value);
  } else {
    initializeEncryptionKey();
    db.prepare('INSERT OR REPLACE INTO system_config (key, value) VALUES (?, ?)').run(
      'instance_master_key',
      getMasterKeyHex(),
    );
  }

  dbInstance = db;
  return db;
}

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}
