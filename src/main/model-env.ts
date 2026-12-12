import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import type { ModelConfig } from '../shared/types';
import { parseModelUrl } from './provider';

export type StoredModel = Omit<ModelConfig, 'hasKey'> & { encryptedKey?: string };
interface ModelSettings { models: StoredModel[]; defaultModelId: string }
const VARIABLE = 'ROUNDTABLE_AI_CONFIG';
const ASSIGNMENT = /^[ \t]*(?:export[ \t]+)?ROUNDTABLE_AI_CONFIG[ \t]*=[^\r\n]*/gm;

function read(path: string): string | undefined {
  try { return readFileSync(path, 'utf8').replace(/^\uFEFF/, ''); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('无法读取 AI 配置 .env');
  }
}

function parse(content?: string): string | undefined {
  try { return content === undefined ? undefined : parseEnv(content)[VARIABLE]; }
  catch { throw new Error('无法解析 AI 配置 .env'); }
}

function decode(value: string): ModelSettings {
  try {
    const { models, defaultModelId } = JSON.parse(value) as ModelSettings;
    if (!Array.isArray(models) || models.length > 50 || typeof defaultModelId !== 'string') throw new Error();
    const ids = new Set<string>();
    const entries = models.map(({ id, name, baseUrl, model, encryptedKey }) => {
      if (typeof id !== 'string' || !id.trim() || id.length > 200 || ids.has(id) ||
          typeof name !== 'string' || name.length > 100 || typeof baseUrl !== 'string' || baseUrl.length > 2_000 ||
          typeof model !== 'string' || !model.trim() || model.length > 200 ||
          encryptedKey !== undefined && (typeof encryptedKey !== 'string' || !encryptedKey || encryptedKey.length > 65_536 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encryptedKey))) throw new Error();
      parseModelUrl(baseUrl);
      ids.add(id);
      return { id, name, baseUrl, model, encryptedKey };
    });
    if (defaultModelId && !ids.has(defaultModelId)) throw new Error();
    return { models: entries, defaultModelId };
  } catch { throw new Error('AI 配置 .env 中的 ROUNDTABLE_AI_CONFIG 无效'); }
}

/** Model configuration is file-backed in the desktop app, or in memory for isolated tests. */
export class ModelEnv {
  private raw?: string;
  private settings?: ModelSettings;

  constructor(private path?: string) {
    this.raw = path ? parse(read(path)) : undefined;
    this.settings = this.raw === undefined ? undefined : decode(this.raw);
  }

  get value(): ModelSettings | undefined { return this.settings; }

  save(settings: ModelSettings): void {
    const current = this.path ? read(this.path) : undefined;
    const currentRaw = parse(current);
    if (current !== undefined && currentRaw !== this.raw) throw new Error('AI 配置 .env 已被修改，请重启应用后再保存');
    const serialized = JSON.stringify(settings);
    // Recreate a missing file even when the model save does not change the loaded values.
    if ((!this.path || current !== undefined) && serialized === JSON.stringify(this.settings)) return;
    const raw = serialized.replaceAll("'", '\\u0027');
    const valid = decode(raw);
    if (this.path) {
      const contents = current ?? '';
      const matches = [...contents.matchAll(ASSIGNMENT)];
      const entry = `${VARIABLE}='${raw}'`;
      const match = matches[0];
      if (matches.length > 1 || (currentRaw !== undefined && (!match || parse(match[0]) !== currentRaw)) ||
          (currentRaw === undefined && match)) throw new Error('AI 配置 .env 必须使用唯一的单行 ROUNDTABLE_AI_CONFIG');
      const next = match
        ? `${contents.slice(0, match.index)}${entry}${contents.slice(match.index + match[0].length)}`
        : `${contents}${contents && !contents.endsWith('\n') ? '\n' : ''}${entry}\n`;
      if (parse(next) !== raw) throw new Error('无法更新 AI 配置 .env，请检查文件格式');
      const temp = `${this.path}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, next, { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: true });
        renameSync(temp, this.path);
      } catch {
        try { rmSync(temp, { force: true }); } catch { /* Keep the original configuration file. */ }
        throw new Error('无法写入 AI 配置 .env，请检查文件权限与所在目录');
      }
    }
    this.raw = raw;
    this.settings = valid;
  }
}
