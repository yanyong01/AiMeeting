import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/main/store';
import { AppService } from '../src/main/service';

const codec = { encrypt: (value: string) => value, decrypt: (value: string) => value };

test('role and skill industries persist across restart and can be cleared', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'roundtable-industry-'));
  const file = join(directory, 'state.sqlite');
  let store = new Store(file, codec);
  let service = new AppService(store);
  try {
    const state = service.getState();
    const role = { ...state.roles[0], industry: '金融' };
    const skill = { ...state.skills[0], industry: '医疗' };
    await service.command({ type: 'role.save', role });
    await service.command({ type: 'skill.save', skill });
    service.dispose(); store.close();
    store = new Store(file, codec); service = new AppService(store);
    assert.equal(service.getState().roles.find(item => item.id === role.id)?.industry, '金融');
    assert.equal(service.getState().skills.find(item => item.id === skill.id)?.industry, '医疗');
    await service.command({ type: 'role.save', role: { ...role, industry: '' } });
    await service.command({ type: 'skill.save', skill: { ...skill, industry: '' } });
    assert.equal(service.getState().roles.find(item => item.id === role.id)?.industry, '');
    assert.equal(service.getState().skills.find(item => item.id === skill.id)?.industry, '');
  } finally { service.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('legacy builtins acquire software industry and custom items remain uncategorized', () => {
  const store = new Store(':memory:', codec);
  try {
    const state = store.getState();
    for (const item of [...state.roles, ...state.skills]) delete item.industry;
    state.roles.push({ ...state.roles[0], id: 'custom-role' });
    state.skills.push({ ...state.skills[0], id: 'custom-skill' });
    store.saveState(state);
    const restored = store.getState();
    assert.equal(restored.roles[0].industry, '软件开发');
    assert.equal(restored.skills[0].industry, '软件开发');
    assert.equal(restored.roles.find(item => item.id === 'custom-role')?.industry, '');
    assert.equal(restored.skills.find(item => item.id === 'custom-skill')?.industry, '');
  } finally { store.close(); }
});

test('invalid industries are rejected before modifying roles or skills', async () => {
  const store = new Store(':memory:', codec);
  const service = new AppService(store);
  try {
    const before = service.getState();
    for (const industry of [null, 42, 'x'.repeat(41), 'bad\u0000industry']) {
      await assert.rejects(service.command({ type: 'role.save', role: { ...before.roles[0], industry } } as never), /行业/);
      await assert.rejects(service.command({ type: 'skill.save', skill: { ...before.skills[0], industry } } as never), /行业/);
      assert.deepEqual(service.getState().roles, before.roles);
      assert.deepEqual(service.getState().skills, before.skills);
    }
  } finally { service.dispose(); store.close(); }
});
