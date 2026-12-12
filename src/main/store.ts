import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { DEFAULT_ROLES, DEFAULT_SETTINGS, DEFAULT_SKILLS, MEETING_GOAL_OPTIMIZER_SKILL_ID } from '../shared/defaults';
import type { AppState, ModelConfig, Role, Settings, Skill } from '../shared/types';
import { ModelEnv, type StoredModel } from './model-env';

export interface KeyCodec { encrypt(value: string): string; decrypt(value: string): string }
export interface BundledConfig { roles?: Role[]; skills?: Skill[]; settings?: Partial<Settings> }
const COLLECTIONS = ['roles', 'skills', 'meetings', 'distillSessions'] as const;
const ROLE_INDUSTRIES = new Map(DEFAULT_ROLES.map(role => [role.id, role.industry]));
const SKILL_INDUSTRIES = new Map(DEFAULT_SKILLS.map(skill => [skill.id, skill.industry]));

/** All entity reads are paged; secrets live outside the renderer state. */
export class Store {
  private db: DatabaseSync;
  private closed = false;
  private modelEnv: ModelEnv;

  constructor(filePath: string, private codec: KeyCodec, bundledConfig?: BundledConfig,
    envPath = filePath === ':memory:' ? undefined : join(dirname(filePath), '.env')) {
    if (!codec || typeof codec.encrypt !== 'function' || typeof codec.decrypt !== 'function') {
      throw new Error('必须提供 API 密钥加解密方法');
    }
    this.modelEnv = new ModelEnv(envPath);
    this.db = new DatabaseSync(filePath);
    try {
      this.db.exec(`PRAGMA busy_timeout = 3000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS entities (
          id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER,
          PRIMARY KEY (kind, id)
        );
        CREATE INDEX IF NOT EXISTS entities_active ON entities(kind, deleted_at, id);`);
      const existing = this.read('settings', 'app');
      this.migrateModelSettings(existing);
      if (!existing) {
        this.saveState({
          roles: structuredClone(bundledConfig?.roles?.length ? bundledConfig.roles : DEFAULT_ROLES),
          skills: structuredClone(bundledConfig?.skills?.length ? bundledConfig.skills : DEFAULT_SKILLS),
          models: [], meetings: [], settings: { ...DEFAULT_SETTINGS, ...bundledConfig?.settings }, distillSessions: [],
        });
      } else if (bundledConfig) {
        this.syncBundledPrompts(bundledConfig);
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private migrateModelSettings(payload: string | undefined): void {
    const settings = JSON.parse(payload ?? '{}') as Partial<Settings>;
    const { defaultModelId, ...appSettings } = settings;
    const hasModelRows = this.db.prepare('SELECT 1 FROM entities WHERE kind IN (?, ?) LIMIT 1').get('models', 'model_key');
    if (defaultModelId === undefined && !hasModelRows) return;
    const existing = this.modelEnv.value;
    const models = new Map(existing?.models.map(model => [model.id, model]));
    for (const row of this.rows('models')) {
      if (models.has(row.id)) continue;
      const { name, baseUrl, model } = JSON.parse(row.payload) as ModelConfig;
      const key = this.read('model_key', row.id);
      models.set(row.id, { id: row.id, name, baseUrl, model, encryptedKey: key ? JSON.parse(key) as string : undefined });
    }
    // Commit the new configuration before clearing legacy rows, so retrying is safe after a failure.
    this.modelEnv.save({ models: [...models.values()], defaultModelId: existing?.defaultModelId ?? (defaultModelId && models.has(defaultModelId) ? defaultModelId : '') });
    this.db.exec('PRAGMA secure_delete = ON; BEGIN IMMEDIATE');
    try {
      if (defaultModelId !== undefined) this.put('settings', 'app', JSON.stringify(appSettings));
      if (hasModelRows) this.db.prepare('DELETE FROM entities WHERE kind IN (?, ?)').run('models', 'model_key');
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally { this.db.exec('PRAGMA secure_delete = OFF'); }
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  private syncBundledPrompts(bundledConfig: BundledConfig): void {
    const bundledRoles = bundledConfig.roles ?? [];
    const bundledSkills = bundledConfig.skills ?? [];
    if (!bundledRoles.length && !bundledSkills.length && !bundledConfig.settings?.defaultMeetingGlobalPrompt) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRoles = new Map(this.rows('roles').map(row => [row.id, JSON.parse(row.payload) as Role]));
      for (const bundled of bundledRoles) {
        const existing = existingRoles.get(bundled.id);
        if (!existing) {
          this.put('roles', bundled.id, JSON.stringify(bundled));
          continue;
        }
        const builtIn = DEFAULT_ROLES.find(role => role.id === bundled.id);
        if ((!existing.prompt || existing.prompt === builtIn?.prompt) && existing.prompt !== bundled.prompt) {
          this.put('roles', bundled.id, JSON.stringify({ ...existing, prompt: bundled.prompt }));
        }
      }
      const existingSkills = new Map(this.rows('skills').map(row => [row.id, JSON.parse(row.payload) as Skill]));
      for (const bundled of bundledSkills) {
        const existing = existingSkills.get(bundled.id);
        if (!existing) {
          this.put('skills', bundled.id, JSON.stringify(bundled));
          continue;
        }
        // The installed goal optimizer is user-editable even when its saved text matches the default.
        if (bundled.id === MEETING_GOAL_OPTIMIZER_SKILL_ID) continue;
        const builtIn = DEFAULT_SKILLS.find(skill => skill.id === bundled.id);
        if ((!existing.content || existing.content === builtIn?.content) && existing.content !== bundled.content) {
          this.put('skills', bundled.id, JSON.stringify({ ...existing, content: bundled.content }));
        }
      }
      const bundledPrompt = bundledConfig.settings?.defaultMeetingGlobalPrompt;
      const currentSettings = JSON.parse(this.read('settings', 'app')!) as Settings;
      if (bundledPrompt && (!currentSettings.defaultMeetingGlobalPrompt || currentSettings.defaultMeetingGlobalPrompt === DEFAULT_SETTINGS.defaultMeetingGlobalPrompt)) {
        this.put('settings', 'app', JSON.stringify({ ...currentSettings, defaultMeetingGlobalPrompt: bundledPrompt }));
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private read(kind: string, id: string): string | undefined {
    return (this.db.prepare('SELECT payload FROM entities WHERE kind = ? AND id = ? AND deleted_at IS NULL LIMIT 1')
      .get(kind, id) as { payload: string } | undefined)?.payload;
  }

  private put(kind: string, id: string, payload: string): void {
    const now = Date.now();
    this.db.prepare(`INSERT INTO entities (kind, id, payload, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, NULL) ON CONFLICT(kind, id) DO UPDATE
      SET payload = excluded.payload, updated_at = excluded.updated_at, deleted_at = NULL
      WHERE entities.payload <> excluded.payload OR entities.deleted_at IS NOT NULL`)
      .run(kind, id, payload, now, now);
  }

  private rows(kind: string): { id: string; payload: string }[] {
    const result: { id: string; payload: string }[] = [];
    const query = this.db.prepare(`SELECT id, payload FROM entities
      WHERE kind = ? AND deleted_at IS NULL AND id > ? ORDER BY id LIMIT ?`);
    let after = '';
    for (;;) {
      const page = query.all(kind, after, 128) as { id: string; payload: string }[];
      result.push(...page);
      if (page.length < 128) return result;
      after = page[page.length - 1].id;
    }
  }

  private getModels(): ModelConfig[] {
    return this.modelEnv.value?.models.map(({ id, name, baseUrl, model, encryptedKey }) => ({ id, name, baseUrl, model, hasKey: !!encryptedKey })) ?? [];
  }

  getState(): AppState {
    const state = { settings: { ...DEFAULT_SETTINGS, ...JSON.parse(this.read('settings', 'app')!), defaultModelId: this.modelEnv.value?.defaultModelId ?? '' },
      models: this.getModels(), notice: undefined } as AppState;
    for (const kind of COLLECTIONS) {
      (state[kind] as unknown[]) = this.rows(kind).map(row => JSON.parse(row.payload));
    }
    for (const role of state.roles) role.industry ??= ROLE_INDUSTRIES.get(role.id) ?? '';
    for (const skill of state.skills) skill.industry ??= SKILL_INDUSTRIES.get(skill.id) ?? '';
    return state;
  }

  saveState(state: AppState): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const kind of COLLECTIONS) {
        const values = state[kind];
        const retained = new Set(values.map(value => value.id));
        for (const value of values) this.put(kind, value.id, JSON.stringify(value));
        const remove = this.db.prepare('UPDATE entities SET deleted_at = ?, updated_at = ? WHERE kind = ? AND id = ? AND deleted_at IS NULL');
        for (const old of this.rows(kind)) {
          if (!retained.has(old.id)) remove.run(Date.now(), Date.now(), kind, old.id);
        }
      }
      const { defaultModelId: _defaultModelId, ...settings } = state.settings;
      this.put('settings', 'app', JSON.stringify(settings));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  saveModelSettings(models: ModelConfig[], defaultModelId: string, keys?: ReadonlyMap<string, string>): ModelConfig[] {
    const existing = new Map(this.modelEnv.value?.models.map(model => [model.id, model.encryptedKey]));
    const entries: StoredModel[] = models.map(({ id, name, baseUrl, model }) => {
      const key = keys?.get(id);
      return { id, name, baseUrl, model, encryptedKey: key === undefined ? existing.get(id) : key ? this.codec.encrypt(key) : undefined };
    });
    this.modelEnv.save({ models: entries, defaultModelId });
    return this.getModels();
  }

  getKey(modelId: string): string {
    const encryptedKey = this.modelEnv.value?.models.find(model => model.id === modelId)?.encryptedKey;
    if (!encryptedKey) return '';
    try { return this.codec.decrypt(encryptedKey); }
    catch { throw new Error('无法解密该模型的 API 密钥，请重新保存'); }
  }

  close(): void {
    if (!this.closed) { this.closed = true; this.db.close(); }
  }
}
