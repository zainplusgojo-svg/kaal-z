import React, { useEffect, useState } from 'react';
import { apiFetch } from '../apiClient';
import type { UserProfile, UserSettings } from '../../shared/types';

interface SettingsViewProps {
  user: UserProfile;
  settings: UserSettings | null;
  onSettingsUpdated: (next: UserSettings) => void;
}

export function SettingsView({
  user,
  settings,
  onSettingsUpdated,
}: SettingsViewProps) {
  const [theme, setTheme] = useState<'light' | 'dark'>(settings?.theme ?? 'light');
  const [notificationsEnabled, setNotificationsEnabled] = useState(
    settings?.notificationsEnabled ?? true,
  );
  const [maxConcurrency, setMaxConcurrency] = useState(
    Math.min(3, Math.max(1, settings?.maxConcurrency ?? 3)),
  );
  const [preferredTier, setPreferredTier] = useState<UserSettings['preferredTier']>(
    settings?.preferredTier ?? 'balanced',
  );
  const [autoVerify, setAutoVerify] = useState(settings?.autoVerify ?? true);
  const [autoRetry, setAutoRetry] = useState(settings?.autoRetry ?? true);
  const [ollamaDefaultUrl, setOllamaDefaultUrl] = useState(
    settings?.ollamaDefaultUrl ?? 'http://127.0.0.1:11434',
  );
  const [defaultTimeoutMs, setDefaultTimeoutMs] = useState(
    settings?.defaultTimeoutMs ?? 60000,
  );
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!settings) return;
    setTheme(settings.theme);
    setNotificationsEnabled(settings.notificationsEnabled);
    setMaxConcurrency(Math.min(3, Math.max(1, settings.maxConcurrency)));
    setPreferredTier(settings.preferredTier);
    setAutoVerify(settings.autoVerify);
    setAutoRetry(settings.autoRetry);
    setOllamaDefaultUrl(settings.ollamaDefaultUrl);
    setDefaultTimeoutMs(settings.defaultTimeoutMs);
  }, [settings]);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setSavedMsg(null);
    setError(null);

    try {
      const res = await apiFetch<{ settings: UserSettings }>('/api/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          theme,
          notificationsEnabled,
          maxConcurrency: Math.min(3, Math.max(1, Number(maxConcurrency))),
          preferredTier,
          autoVerify,
          autoRetry,
          ollamaDefaultUrl,
          defaultTimeoutMs: Number(defaultTimeoutMs),
        }),
      });
      onSettingsUpdated(res.settings);
      setSavedMsg('Settings saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save settings.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-zinc-900 dark:text-white">Settings</h2>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Manage appearance, execution preferences, and workspace defaults.
        </p>
      </div>

      {/* Workspace Card */}
      <section className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl p-6">
        <h3 className="text-sm font-semibold text-zinc-900 dark:text-white">Workspace</h3>
        <p className="text-sm text-zinc-700 dark:text-zinc-300 mt-1">{user.name}</p>
        <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
          Local workspace storage enabled
        </p>
      </section>

      <form onSubmit={handleSave} className="space-y-6">
        {/* Appearance & Notifications */}
        <section className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl p-6 space-y-4">
          <h3 className="text-sm font-semibold text-zinc-900 dark:text-white">
            Appearance &amp; Notifications
          </h3>
          <div className="grid sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="set-theme" className="block text-xs font-medium mb-1.5">
                Interface Theme
              </label>
              <select
                id="set-theme"
                value={theme}
                onChange={(e) => setTheme(e.target.value as 'light' | 'dark')}
                className="w-full px-3 py-2 text-sm bg-white dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-lg"
              >
                <option value="light">Light Mode</option>
                <option value="dark">Dark Mode</option>
              </select>
            </div>
            <div className="flex items-center justify-between pt-4 sm:pt-6">
              <label htmlFor="set-notif" className="text-sm text-zinc-700 dark:text-zinc-300">
                Real-time completion notifications
              </label>
              <input
                id="set-notif"
                type="checkbox"
                checked={notificationsEnabled}
                onChange={(e) => setNotificationsEnabled(e.target.checked)}
                className="w-4 h-4"
              />
            </div>
          </div>
        </section>

        {/* Execution & Worker Concurrency */}
        <section className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl p-6 space-y-4">
          <h3 className="text-sm font-semibold text-zinc-900 dark:text-white">
            Execution &amp; Role API Defaults
          </h3>
          <div className="grid sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="set-tier" className="block text-xs font-medium mb-1.5">
                Execution Strategy
              </label>
              <select
                id="set-tier"
                value={preferredTier}
                onChange={(e) =>
                  setPreferredTier(e.target.value as UserSettings['preferredTier'])
                }
                className="w-full px-3 py-2 text-sm bg-white dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-lg"
              >
                <option value="balanced">Balanced (CEO, Manager &amp; Parallel Workers)</option>
                <option value="quality">Quality First (Strict Verification)</option>
                <option value="speed">Speed First (Concurrent Worker 1-3 Execution)</option>
                <option value="local-first">Local First (Ollama Role Endpoints)</option>
              </select>
            </div>
            <div>
              <label htmlFor="set-conc" className="block text-xs font-medium mb-1.5">
                Max Parallel Workers (1-3)
              </label>
              <input
                id="set-conc"
                type="number"
                min={1}
                max={3}
                value={maxConcurrency}
                onChange={(e) => setMaxConcurrency(Number(e.target.value))}
                className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-lg"
              />
            </div>
            <div>
              <label htmlFor="set-ollama" className="block text-xs font-medium mb-1.5">
                Default Ollama Endpoint
              </label>
              <input
                id="set-ollama"
                type="url"
                value={ollamaDefaultUrl}
                onChange={(e) => setOllamaDefaultUrl(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-lg"
              />
            </div>
            <div>
              <label htmlFor="set-timeout" className="block text-xs font-medium mb-1.5">
                Request Timeout (ms)
              </label>
              <input
                id="set-timeout"
                type="number"
                min={5000}
                max={300000}
                step={1000}
                value={defaultTimeoutMs}
                onChange={(e) => setDefaultTimeoutMs(Number(e.target.value))}
                className="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-lg"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-6 pt-2">
            <label className="inline-flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={autoVerify}
                onChange={(e) => setAutoVerify(e.target.checked)}
              />
              Mandatory QA &amp; syntax verification before CEO sign-off
            </label>
            <label className="inline-flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={autoRetry}
                onChange={(e) => setAutoRetry(e.target.checked)}
              />
              Automatic transient retry on the assigned role API
            </label>
          </div>
        </section>

        {/* Security & Project Workspace Defaults */}
        <section className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl p-6 space-y-2">
          <h3 className="text-sm font-semibold text-zinc-900 dark:text-white">
            Security &amp; Strict Role Isolation
          </h3>
          <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
            Provider API credentials for the CEO, Manager, Worker 1, Worker 2, and Worker 3 are
            encrypted on the server with AES-256-GCM and are never transmitted back to the browser
            or injected into generated files. Each role calls only its own configured API.
          </p>
        </section>

        {error && (
          <div
            role="alert"
            className="text-sm text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 rounded-lg px-4 py-3"
          >
            {error}
          </div>
        )}
        {savedMsg && (
          <div className="text-sm text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 rounded-lg px-4 py-3">
            {savedMsg}
          </div>
        )}

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={saving}
            className="px-5 py-2.5 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-lg cursor-pointer whitespace-nowrap"
          >
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
        </div>
      </form>
    </div>
  );
}
