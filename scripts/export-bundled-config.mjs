import { DatabaseSync } from 'node:sqlite';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const projectRoot = resolve(import.meta.dirname, '..');
const outputPath = join(projectRoot, 'dist', 'seed', 'bundled-config.json');
const dataDir = process.env.ROUNDTABLE_DATA_DIR
  ? resolve(process.env.ROUNDTABLE_DATA_DIR)
  : join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), '圆桌 AI');
const databasePath = join(dataDir, 'roundtable.sqlite');

const emptyConfig = { roles: [], skills: [], settings: {} };
let config = emptyConfig;
try {
  await access(databasePath);
  const db = new DatabaseSync(databasePath, { readOnly: true });
  const rows = (kind) => db.prepare('SELECT payload FROM entities WHERE kind = ? AND deleted_at IS NULL ORDER BY id').all(kind);
  const roles = rows('roles').map(({ payload }) => {
    const role = JSON.parse(payload);
    return {
      id: role.id,
      industry: role.industry,
      name: role.name,
      title: role.title,
      description: role.description,
      avatar: role.avatar,
      color: role.color,
      prompt: role.learningBase ?? role.prompt,
      skillIds: role.skillIds,
      modelId: '',
    };
  });
  const skills = rows('skills').map(({ payload }) => {
    const skill = JSON.parse(payload);
    return {
      id: skill.id,
      industry: skill.industry,
      name: skill.name,
      description: skill.description,
      content: skill.learningBase ?? skill.content,
      source: skill.source,
      version: skill.version,
      resources: skill.resources,
    };
  });
  const settingsRow = rows('settings')[0];
  const settings = settingsRow
    ? { defaultMeetingGlobalPrompt: JSON.parse(settingsRow.payload).defaultMeetingGlobalPrompt }
    : {};
  db.close();
  config = { roles, skills, settings };
} catch {
  // A clean build machine has no user database; the source defaults remain authoritative.
}

await mkdir(join(projectRoot, 'dist', 'seed'), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
console.log(`Bundled prompt seed: ${config.roles.length} roles, ${config.skills.length} skills`);
