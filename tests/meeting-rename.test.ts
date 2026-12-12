import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Command, Meeting } from '../src/shared/types';
import { AppService } from '../src/main/service';
import { Store } from '../src/main/store';

const codec = { encrypt: (value: string) => value, decrypt: (value: string) => value };

function seedMeeting(store: Store, status: 'paused' | 'completed' = 'paused'): void {
  const state = store.getState();
  const roleSnapshots = state.roles.slice(0, 2).map(role => ({ ...structuredClone(role), connection: 'online' as const }));
  const meeting: Meeting = {
    id: 'meeting', title: '原会议题目', goal: '保留会议目标', roleIds: roleSnapshots.map(role => role.id), roleSnapshots,
    attachments: [{ id: 'material', name: '材料.txt', size: 6, kind: 'txt', text: '原始材料' }],
    messages: [{ id: 'speech', kind: 'speech', roleId: roleSnapshots[0].id, content: '原有发言', thinking: '简短理由', createdAt: 1_100, round: 1 },
      { id: 'host', kind: 'host', content: '发起人约束', createdAt: 1_200 }],
    handQueue: [{ roleId: roleSnapshots[1].id, reason: '补充风险', sequence: 3 }],
    clarification: { id: 'question', roleId: roleSnapshots[0].id, question: '选择范围？', context: '已有上下文', options: ['最小方案'] },
    decisions: ['既有决策'], summary: '已有纪要', summaries: ['历史纪要'], memory: '已有会议记忆',
    status, statusReason: '原状态说明', mode: 'demo', turn: 2, pointer: 1, version: 7,
    coveredRoleIds: [roleSnapshots[0].id], maxTurns: 40, limitMinutes: 30,
    createdAt: 1_000, updatedAt: 2_000, startedAt: 1_050, lastSpeakerId: roleSnapshots[0].id,
    ...(status === 'completed' ? { endedAt: 1_900 } : {}),
  };
  state.meetings = [meeting, { ...structuredClone(meeting), id: 'other-meeting', title: '其他会议' }];
  store.saveState(state);
}

async function createRunning(service: AppService): Promise<void> {
  await service.command({ type: 'meeting.create', title: '运行中的会议', goal: '验证发言继续生成',
    roleIds: service.getState().roles.slice(0, 2).map(role => role.id), attachments: [], maxTurns: 40, limitMinutes: 30, mode: 'demo' });
}

test('rename trims the title, accepts the create limit and changes only title and updatedAt', async t => {
  const store = new Store(':memory:', codec); seedMeeting(store);
  const service = new AppService(store);
  t.mock.method(Date, 'now', () => 4_000);
  try {
    for (const title of [' \t重命名后的会议\n ', '题'.repeat(200)]) {
      const before = service.getState();
      const after = await service.command({ type: 'meeting.rename', id: 'meeting', title });
      const expected = structuredClone(before);
      expected.meetings[0].title = title.trim(); expected.meetings[0].updatedAt = 4_000;
      assert.deepEqual(after, expected);
      assert.deepEqual(service.getState(), expected);
      assert.deepEqual(store.getState().meetings, expected.meetings);
    }
  } finally { service.dispose(); store.close(); }
});

test('invalid rename titles reject atomically in memory and storage without saving', async t => {
  const store = new Store(':memory:', codec); seedMeeting(store);
  const service = new AppService(store);
  const save = t.mock.method(store, 'saveState');
  try {
    const before = service.getState(); const persisted = store.getState();
    for (const title of [undefined, null, 42, false, {}, [], '', ' \t\r\n\u3000', '题'.repeat(201), ' '.repeat(200) + '题', '无效\u0000题目']) {
      await assert.rejects(service.command({ type: 'meeting.rename', id: 'meeting', title } as Command), /会议题目格式或长度无效/);
      assert.deepEqual(service.getState(), before);
      assert.deepEqual(store.getState(), persisted);
    }
    assert.equal(save.mock.callCount(), 0);
  } finally { service.dispose(); store.close(); }
});

test('missing meetings and malformed IDs reject without changing any meeting', async () => {
  const store = new Store(':memory:', codec); seedMeeting(store);
  const service = new AppService(store);
  try {
    const before = service.getState(); const persisted = store.getState();
    await assert.rejects(service.command({ type: 'meeting.rename', id: 'missing', title: '有效题目' } as Command), /会议不存在/);
    for (const id of [undefined, null, 42, '', ' \t', 'x'.repeat(201), 'meeting\u0000']) {
      await assert.rejects(service.command({ type: 'meeting.rename', id, title: '有效题目' } as Command), /会议标识格式或长度无效/);
    }
    assert.deepEqual(service.getState(), before);
    assert.deepEqual(store.getState(), persisted);
  } finally { service.dispose(); store.close(); }
});

test('completed meeting rename is committed immediately and survives a service restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'roundtable-meeting-rename-'));
  const file = join(directory, 'state.sqlite');
  let store = new Store(file, codec); seedMeeting(store, 'completed');
  let service = new AppService(store);
  try {
    const before = service.getState();
    const after = await service.command({ type: 'meeting.rename', id: 'meeting', title: '  已归档的新题目  ' });
    assert.equal(after.meetings[0].title, '已归档的新题目');
    assert.ok(after.meetings[0].updatedAt > before.meetings[0].updatedAt);
    const expected = structuredClone(before);
    expected.meetings[0].title = after.meetings[0].title; expected.meetings[0].updatedAt = after.meetings[0].updatedAt;
    assert.deepEqual(after, expected);
    // A separate connection proves the command saved before dispose can flush state.
    const reader = new Store(file, codec);
    try { assert.deepEqual(reader.getState().meetings, expected.meetings); } finally { reader.close(); }
    service.dispose(); store.close();
    store = new Store(file, codec); service = new AppService(store);
    assert.deepEqual(service.getState(), expected);
  } finally { service.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('rename preserves an active generation and its next streamed delta', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const store = new Store(':memory:', codec); const service = new AppService(store);
  try {
    await createRunning(service);
    const before = service.getState(); const meeting = before.meetings[0];
    assert.equal(meeting.status, 'running'); assert.equal(meeting.messages[0].streaming, true);
    t.mock.timers.setTime(1_000_010);
    const after = await service.command({ type: 'meeting.rename', id: meeting.id, title: '  新运行题目  ' });
    const expected = structuredClone(before);
    expected.meetings[0].title = '新运行题目'; expected.meetings[0].updatedAt = 1_000_010;
    assert.deepEqual(after, expected);
    assert.deepEqual(store.getState().meetings, expected.meetings);
    t.mock.timers.tick(40);
    await Promise.resolve();
    const continued = service.getState().meetings[0];
    assert.equal(continued.status, 'running'); assert.equal(continued.version, meeting.version);
    assert.equal(continued.title, '新运行题目'); assert.equal(continued.messages.length, meeting.messages.length);
    assert.equal(continued.messages[0].id, meeting.messages[0].id);
    assert.equal(continued.messages[0].streaming, true); assert.equal(continued.messages[0].interrupted, undefined);
    assert.ok(continued.messages[0].content.length > meeting.messages[0].content.length);
  } finally { service.dispose(); store.close(); }
});
