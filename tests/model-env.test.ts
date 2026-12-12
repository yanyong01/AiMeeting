import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseEnv } from 'node:util';
import { AppService } from '../src/main/service';
import { Store } from '../src/main/store';

const codec = { encrypt: (key: string) => Buffer.from(key).toString('base64'), decrypt: (key: string) => Buffer.from(key, 'base64').toString() };
const model = { id: 'model', name: "模型 O'Reilly #1", baseUrl: 'https://example.test/v1', model: 'fixture', hasKey: false };
const key = 'fixture-never-write-as-plaintext';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'roundtable-model-env-'));
  t.after(() => { rmSync(directory, { recursive: true, force: true }); });
  return { file: join(directory, 'state.sqlite'), env: join(directory, '.env') };
}

function legacyDatabase(file: string) {
  new Store(file, codec).close();
  const db = new DatabaseSync(file);
  try {
    db.prepare('UPDATE entities SET payload = json_set(payload, ?, ?) WHERE kind = ? AND id = ?').run('$.defaultModelId', model.id, 'settings', 'app');
    const insert = db.prepare('INSERT INTO entities (id, kind, payload, created_at, updated_at, deleted_at) VALUES (?, ?, ?, 0, 0, ?)');
    insert.run(model.id, 'models', JSON.stringify(model), null);
    insert.run(model.id, 'model_key', JSON.stringify(codec.encrypt(key)), null);
    insert.run('deleted-model', 'models', JSON.stringify({ ...model, id: 'deleted-model' }), 1);
    insert.run('deleted-model', 'model_key', JSON.stringify(codec.encrypt('deleted-key')), 1);
  } finally { db.close(); }
}

function assertNoSqliteModels(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM entities WHERE kind IN (?, ?)').get('models', 'model_key')?.total, 0);
    assert.equal(db.prepare('SELECT json_type(payload, ?) AS type FROM entities WHERE kind = ? AND id = ?').get('$.defaultModelId', 'settings', 'app')?.type, null);
  } finally { db.close(); }
}

test('legacy models, encrypted keys and the default move from SQLite to .env and remain available after reopening', t => {
  const { file, env } = fixture(t);
  legacyDatabase(file);
  writeFileSync(env, '# keep this comment\nUNRELATED="keep me"\n', 'utf8');
  for (let i = 0; i < 2; i++) {
    const store = new Store(file, codec, undefined, env);
    try {
      assert.deepEqual(store.getState().models, [{ ...model, hasKey: true }]);
      assert.equal(store.getState().settings.defaultModelId, model.id);
      assert.equal(store.getKey(model.id), key);
      assertNoSqliteModels(file);
    } finally { store.close(); }
  }
  const contents = readFileSync(env, 'utf8');
  assert.ok(contents.startsWith('# keep this comment\nUNRELATED="keep me"\n'));
  assert.ok(!contents.includes(key) && !contents.includes('deleted-model'));
  assert.ok(parseEnv(contents).ROUNDTABLE_AI_CONFIG);
});

test('the first model save creates a missing .env and subsequent saves stay out of SQLite', async t => {
  const { file, env } = fixture(t);
  const store = new Store(file, codec, undefined, env);
  const service = new AppService(store);
  try {
    assert.equal(existsSync(env), false);
    await service.command({ type: 'model.save', model, apiKey: key });
    assert.equal(existsSync(env), true);
    await service.command({ type: 'settings.save', settings: { ...service.getState().settings, defaultModelId: model.id } });
    const reader = new Store(':memory:', codec, undefined, env);
    try {
      assert.equal(reader.getKey(model.id), key);
      assert.equal(reader.getState().settings.defaultModelId, model.id);
      assert.deepEqual(reader.getState().models, [{ ...model, hasKey: true }]);
    } finally { reader.close(); }
    assertNoSqliteModels(file);
    await service.command({ type: 'model.delete', id: model.id });
    const contents = readFileSync(env, 'utf8');
    const value = parseEnv(contents).ROUNDTABLE_AI_CONFIG;
    assert.ok(value);
    assert.deepEqual(JSON.parse(value), { models: [], defaultModelId: '' });
    assertNoSqliteModels(file);
  } finally { service.dispose(); store.close(); }
});

test('a failed .env write does not clear the database or publish an unsaved model', async t => {
  const { file, env } = fixture(t);
  legacyDatabase(file);
  mkdirSync(env);
  assert.throws(() => new Store(file, codec, undefined, env), /\.env/);
  const db = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(db.prepare('SELECT COUNT(*) AS total FROM entities WHERE kind = ?').get('model_key')?.total, 2); }
  finally { db.close(); }

  const store = new Store(':memory:', codec, undefined, join(env, 'missing', '.env'));
  const service = new AppService(store);
  try {
    await assert.rejects(service.command({ type: 'model.save', model, apiKey: key }), /\.env/);
    assert.deepEqual(service.getState().models, []);
    assert.equal(store.getKey(model.id), '');
  } finally { service.dispose(); store.close(); }
});

test('existing .env settings win over duplicate legacy IDs without importing a key for another origin', t => {
  const { file, env } = fixture(t);
  legacyDatabase(file);
  const configured = { ...model, baseUrl: 'https://different.test/v1' };
  const initial = new Store(':memory:', codec, undefined, env);
  try { initial.saveModelSettings([configured], ''); }
  finally { initial.close(); }
  const store = new Store(file, codec, undefined, env);
  try {
    assert.deepEqual(store.getState().models, [configured]);
    assert.equal(store.getState().settings.defaultModelId, '');
    assert.equal(store.getKey(model.id), '');
    assertNoSqliteModels(file);
  } finally { store.close(); }
});

test('model editing does not overwrite externally changed .env configuration', async t => {
  const { file, env } = fixture(t);
  const store = new Store(file, codec, undefined, env);
  const service = new AppService(store);
  try {
    await service.command({ type: 'model.save', model, apiKey: key });
    const editor = new Store(':memory:', codec, undefined, env);
    try { editor.saveModelSettings([model], model.id); }
    finally { editor.close(); }
    await assert.rejects(service.command({ type: 'model.delete', id: model.id }), /已被修改/);
    assert.equal(service.getState().models[0].id, model.id);
    const reader = new Store(':memory:', codec, undefined, env);
    try { assert.equal(reader.getState().settings.defaultModelId, model.id); }
    finally { reader.close(); }
  } finally { service.dispose(); store.close(); }
});

test('saving a model recreates a removed .env and preserves the loaded configuration', async t => {
  const { file, env } = fixture(t);
  const store = new Store(file, codec, undefined, env);
  const service = new AppService(store);
  try {
    await service.command({ type: 'model.save', model, apiKey: key });
    await service.command({ type: 'settings.save', settings: { ...service.getState().settings, defaultModelId: model.id } });
    for (const next of [model, { ...model, id: 'second', model: 'second' }]) {
      rmSync(env);
      await service.command({ type: 'model.save', model: next });
      const contents = readFileSync(env, 'utf8');
      assert.ok(!contents.includes(key));
      const reader = new Store(':memory:', codec, undefined, env);
      try {
        assert.deepEqual(reader.getState().models.map(item => item.id), [...new Set([model.id, next.id])]);
        assert.equal(reader.getState().settings.defaultModelId, model.id);
        assert.equal(reader.getKey(model.id), key);
      } finally { reader.close(); }
    }
    assertNoSqliteModels(file);
  } finally { service.dispose(); store.close(); }
});
