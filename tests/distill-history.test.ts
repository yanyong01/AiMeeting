import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import type { Command, DistillSession } from '../src/shared/types';
import { AppService } from '../src/main/service';
import { Store } from '../src/main/store';

const codec = { encrypt: (value: string) => Buffer.from(value).toString('base64'), decrypt: (value: string) => Buffer.from(value, 'base64').toString() };
const generated = {
  skill: { name: '发布技能', description: '发布规范', content: '# 发布流程\n先验证再发布' },
  role: { name: '发布同事', title: '工程师', description: '负责发布', avatar: '同', color: 'sage', prompt: '遵循发布规范', skillIds: [], modelId: '' },
};
function session(id: string): DistillSession {
  return { id, mode: 'colleague', messages: [], attachments: [], working: false };
}
async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('distillation did not reach expected state');
    await delay(5);
  }
}
function packet(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
}

test('deleting idle, completed and cancelled history persists soft deletion across restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'roundtable-distill-delete-'));
  const file = join(directory, 'state.sqlite');
  let store = new Store(file, codec);
  const state = store.getState();
  const completed = { ...session('completed'), result: generated };
  const cancelled = { ...session('cancelled'), error: '已取消', messages: [{ id: 'partial', role: 'assistant' as const, content: '部分输出', streaming: false }] };
  state.distillSessions = [session('idle'), completed, cancelled, session('retained')];
  store.saveState(state);
  let service = new AppService(store);
  try {
    for (const id of ['idle', 'completed', 'cancelled']) {
      const result = await service.command({ type: 'distill.delete', id });
      assert.ok(!result.distillSessions.some(item => item.id === id));
      assert.deepEqual(store.getState().distillSessions, result.distillSessions);
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const row = db.prepare('SELECT payload, deleted_at FROM entities WHERE kind = ? AND id = ? LIMIT 1')
          .get('distillSessions', id) as { payload: string; deleted_at: number | null };
        assert.equal(JSON.parse(row.payload).id, id);
        assert.equal(typeof row.deleted_at, 'number');
      } finally { db.close(); }
    }
    service.dispose(); store.close();
    store = new Store(file, codec); service = new AppService(store);
    assert.deepEqual(service.getState().distillSessions, [session('retained')]);
  } finally { service.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('missing and malformed distill.delete IDs reject without mutating or saving state', async t => {
  const store = new Store(':memory:', codec);
  const state = store.getState(); state.distillSessions = [session('retained')]; store.saveState(state);
  const service = new AppService(store);
  const save = t.mock.method(store, 'saveState');
  try {
    const before = service.getState(); const persisted = store.getState();
    for (const id of ['missing', undefined, null, 42, '', ' \t', 'x'.repeat(201), 'bad\u0000id']) {
      await assert.rejects(service.command({ type: 'distill.delete', id } as Command),
        id === 'missing' ? /蒸馏会话不存在/ : /蒸馏会话标识格式或长度无效/);
      assert.deepEqual(service.getState(), before);
      assert.deepEqual(store.getState(), persisted);
    }
    assert.equal(save.mock.callCount(), 0);
    await service.command({ type: 'distill.delete', id: 'retained' });
    await assert.rejects(service.command({ type: 'distill.delete', id: 'retained' }), /蒸馏会话不存在/);
    assert.equal(save.mock.callCount(), 1);
  } finally { service.dispose(); store.close(); }
});

test('deleting saved history preserves generated roles, skills and their relationship', async () => {
  const store = new Store(':memory:', codec); let service = new AppService(store);
  try {
    const created = await service.command({ type: 'distill.create', mode: 'colleague' });
    const id = created.distillSessions[0].id;
    const saved = await service.command({ type: 'distill.save', id, ...generated });
    const role = saved.roles.find(item => !created.roles.some(old => old.id === item.id))!;
    const skill = saved.skills.find(item => !created.skills.some(old => old.id === item.id))!;
    assert.ok(role.skillIds.includes(skill.id));
    const persisted = store.getState();
    const deleted = await service.command({ type: 'distill.delete', id });
    assert.deepEqual(deleted.roles, saved.roles); assert.deepEqual(deleted.skills, saved.skills);
    service.dispose(); service = new AppService(store);
    assert.deepEqual(service.getState().roles, persisted.roles); assert.deepEqual(service.getState().skills, persisted.skills);
    assert.equal(service.getState().distillSessions.length, 0);
    await assert.rejects(service.command({ type: 'distill.save', id, ...generated }), /蒸馏会话不存在/);
  } finally { service.dispose(); store.close(); }
});

test('deleting immediately after send cancels pending startup and releases only its job slot', async () => {
  const store = new Store(':memory:', codec);
  const state = store.getState(); state.settings.demoMode = true;
  state.distillSessions = [session('first'), session('second'), session('third')]; store.saveState(state);
  const service = new AppService(store);
  try {
    await service.command({ type: 'distill.send', id: 'first', content: '现在生成技能', attachments: [] });
    await service.command({ type: 'distill.send', id: 'second', content: '现在生成技能', attachments: [] });
    await assert.rejects(service.command({ type: 'distill.send', id: 'third', content: '现在生成技能', attachments: [] }), /繁忙/);
    await service.command({ type: 'distill.delete', id: 'first' });
    await service.command({ type: 'distill.send', id: 'third', content: '现在生成技能', attachments: [] });
    await waitFor(() => service.getState().distillSessions.every(item => !item.working));
    const remaining = service.getState().distillSessions;
    assert.deepEqual(remaining.map(item => item.id), ['second', 'third']);
    assert.ok(remaining.every(item => item.result && item.messages.every(message => !message.streaming)));
    assert.deepEqual(store.getState().distillSessions, JSON.parse(JSON.stringify(remaining)));
    await assert.rejects(service.command({ type: 'distill.send', id: 'first', content: '重新发送', attachments: [] }), /蒸馏会话不存在/);
  } finally { service.dispose(); store.close(); }
});

for (const outcome of ['result', 'error'] as const) {
  test(`deleting an active stream aborts its request and discards late ${outcome}`, async t => {
    const store = new Store(':memory:', codec);
    const state = store.getState();
    state.models = [{ id: 'model', name: '受控模型', baseUrl: 'https://delete.test/v1', model: 'fixture', hasKey: true }];
    state.settings.defaultModelId = 'model'; state.settings.demoMode = false;
    state.distillSessions = [{ ...session('active'), source: 'https://github.com/titanwings/distilly', version: 'd'.repeat(40) }, session('retained')];
    store.saveState(state); store.saveModelSettings(state.models, state.settings.defaultModelId, new Map([['model', 'fixture-key']]));
    const service = new AppService(store);
    const content = JSON.stringify(generated), encoder = new TextEncoder();
    let output!: ReadableStreamDefaultController<Uint8Array>;
    let finished = false;
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      output = controller; output.enqueue(encoder.encode(packet(content.slice(0, 20))));
    } });
    let modelSignal: AbortSignal | undefined;
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://raw.githubusercontent.com/')) return new Response('Collect evidence and confirm generation.');
      assert.ok(url.startsWith('https://delete.test/'));
      modelSignal = init?.signal ?? undefined;
      // This controlled stream deliberately continues producing chunks after abort.
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const snapshots: DistillSession[][] = [];
    service.subscribe(value => snapshots.push(value.distillSessions));
    try {
      await service.command({ type: 'distill.send', id: 'active', content: '现在生成技能', attachments: [] });
      await waitFor(() => service.getState().distillSessions.find(item => item.id === 'active')?.messages.some(message => message.content === content.slice(0, 20)) ?? false);
      assert.ok(service.getState().distillSessions.find(item => item.id === 'active')?.messages.some(message => message.streaming));
      await service.command({ type: 'distill.delete', id: 'active' });
      assert.equal(modelSignal!.aborted, true);
      snapshots.length = 0;
      if (outcome === 'result') {
        output.enqueue(encoder.encode(packet(content.slice(20)) + 'data: [DONE]\n\n')); output.close();
      } else output.error(new Error('late network failure'));
      finished = true;
      await nextTurn();
      await service.command({ type: 'settings.save', settings: service.getState().settings });
      await waitFor(() => snapshots.length > 0);
      assert.deepEqual(service.getState().distillSessions, [session('retained')]);
      assert.deepEqual(store.getState().distillSessions, [session('retained')]);
      assert.ok(snapshots.every(items => items.every(item => item.id !== 'active')));
      service.dispose();
      assert.deepEqual(store.getState().distillSessions, [session('retained')]);
    } finally {
      if (!finished) output.error(new DOMException('test cleanup', 'AbortError'));
      service.dispose(); await nextTurn(); store.close();
    }
  });
}
