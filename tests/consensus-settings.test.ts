import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/main/store';
import { AppService } from '../src/main/service';
import type { Command } from '../src/shared/types';

const codec = { encrypt: (value: string) => value, decrypt: (value: string) => value };
const create = { type: 'meeting.create', title: '比例配置', goal: '确认表决规则', roleIds: ['product', 'architect', 'frontend'], attachments: [], maxTurns: 1, limitMinutes: 30, mode: 'demo' } as const;
const meetingCommand = () => ({ ...create, roleIds: [...create.roleIds], attachments: [] });

test('old settings acquire the exact two-thirds default and meetings freeze their chosen threshold', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'roundtable-consensus-'));
  const file = join(directory, 'state.sqlite');
  let store = new Store(file, codec);
  const legacy = store.getState();
  delete (legacy.settings as Partial<typeof legacy.settings>).consensusThreshold;
  store.saveState(legacy);
  let service = new AppService(store);
  try {
    assert.equal(service.getState().settings.consensusThreshold, 2 / 3);
    const first = (await service.command(meetingCommand())).meetings[0];
    assert.equal(first.consensusThreshold, 2 / 3);
    await service.command({ type: 'settings.save', settings: { ...service.getState().settings, consensusThreshold: 0.75 } });
    assert.equal(service.getState().meetings[0].consensusThreshold, 2 / 3);
    const second = (await service.command({ ...meetingCommand(), consensusThreshold: 1 })).meetings[0];
    assert.equal(second.consensusThreshold, 1);
    service.dispose(); store.close();
    store = new Store(file, codec); service = new AppService(store);
    assert.equal(service.getState().settings.consensusThreshold, 0.75);
    assert.equal(service.getState().meetings.find(meeting => meeting.id === first.id)?.consensusThreshold, 2 / 3);
    assert.equal(service.getState().meetings.find(meeting => meeting.id === second.id)?.consensusThreshold, 1);
    const settings = service.getState().settings;
    delete (settings as Partial<typeof settings>).consensusThreshold;
    await service.command({ type: 'settings.save', settings });
    assert.equal(service.getState().settings.consensusThreshold, 0.75);
    assert.equal((await service.command(meetingCommand())).meetings[0].consensusThreshold, 0.75);
  } finally { service.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('legacy fifty-percent settings and meetings are raised to two-thirds on startup', () => {
  const store = new Store(':memory:', codec);
  const legacy = store.getState();
  legacy.settings.consensusThreshold = 0.5;
  const now = Date.now();
  legacy.meetings.push({ id: 'legacy-50', title: '旧比例会议', goal: '', roleIds: [], roleSnapshots: [], attachments: [], messages: [], handQueue: [], clarification: null, decisions: [], summary: '', summaries: [], memory: '', status: 'completed', mode: 'demo', turn: 0, pointer: 0, version: 0, coveredRoleIds: [], maxTurns: 40, limitMinutes: 30, createdAt: now, updatedAt: now, startedAt: now, consensusThreshold: 0.5 });
  store.saveState(legacy);
  const service = new AppService(store);
  try {
    assert.equal(service.getState().settings.consensusThreshold, 2 / 3);
    assert.equal(service.getState().meetings[0].consensusThreshold, 2 / 3);
  } finally { service.dispose(); store.close(); }
});

test('invalid thresholds reject settings and meeting creation atomically', async () => {
  const store = new Store(':memory:', codec); const service = new AppService(store);
  try {
    const before = service.getState();
    for (const value of [0, -1, 0.5, 1.01, NaN, Infinity, -Infinity, '2/3', null, true, {}]) {
      await assert.rejects(service.command({ type: 'settings.save', settings: { ...before.settings, consensusThreshold: value } } as unknown as Command), /通过比例/);
      await assert.rejects(service.command({ ...meetingCommand(), consensusThreshold: value } as unknown as Command), /通过比例/);
      assert.deepEqual(service.getState().settings, before.settings);
      assert.equal(service.getState().meetings.length, 0);
    }
  } finally { service.dispose(); store.close(); }
});

test('stored item votes and dissent survive database reload', () => {
  const store = new Store(':memory:', codec);
  try {
    const state = store.getState();
    const now = Date.now();
    state.meetings.push({ id: 'voting', title: '议题', goal: '', roleIds: ['product', 'architect', 'frontend'], roleSnapshots: [], attachments: [], messages: [], handQueue: [], clarification: null, decisions: ['先灰度'], summary: '', summaries: [], memory: '', status: 'completed', mode: 'demo', turn: 3, pointer: 0, version: 0, coveredRoleIds: [], maxTurns: 40, limitMinutes: 30, createdAt: now, updatedAt: now, startedAt: now, consensusThreshold: 2 / 3, discussionItems: [{ id: 'one', title: '交付', status: 'completed', result: '先灰度', voting: { threshold: 2 / 3, passed: true, votes: [{ roleId: 'product', agree: true, reason: '' }, { roleId: 'architect', agree: true, reason: '' }, { roleId: 'frontend', agree: false, reason: '缺少回滚演练' }] } }] });
    store.saveState(state);
    assert.deepEqual(store.getState().meetings[0].discussionItems, state.meetings[0].discussionItems);
  } finally { store.close(); }
});
