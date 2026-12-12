import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { AppState, ModelConfig } from '../src/shared/types';
import { AppService } from '../src/main/service';
import { Store } from '../src/main/store';

const codec = { encrypt: (value: string) => Buffer.from(value).toString('base64'), decrypt: (value: string) => Buffer.from(value, 'base64').toString() };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function reply(): Response {
  return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
}
function setup() {
  const store = new Store(':memory:', codec);
  const state = store.getState();
  state.models = ['first', 'second'].map(id => ({ id, name: id, baseUrl: `https://${id}.test/v1`, model: 'fixture', hasKey: true } satisfies ModelConfig));
  store.saveState(state); store.saveModelSettings(state.models, state.settings.defaultModelId, new Map(state.models.map(model => [model.id, 'fixture-key'])));
  return { store, service: new AppService(store) };
}
async function waitForPublish(snapshots: AppState[]): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!snapshots.length) {
    if (Date.now() >= deadline) throw new Error('state was not published');
    await delay(5);
  }
}
function noNotice(state: AppState): void {
  assert.equal(state.notice, undefined);
}

test('model.test notice appears only on its return snapshot, never in shared or subsequent state', async t => {
  const { store, service } = setup();
  t.mock.method(globalThis, 'fetch', async () => reply());
  const snapshots: AppState[] = []; service.subscribe(state => snapshots.push(state));
  const persisted: AppState[] = [];
  const save = store.saveState.bind(store);
  t.mock.method(store, 'saveState', (state: AppState) => { persisted.push(structuredClone(state)); save(state); });
  try {
    const result = await service.command({ type: 'model.test', id: 'first' });
    assert.equal(result.notice, 'first连接测试成功');
    noNotice(service.getState()); noNotice(store.getState());
    noNotice(await service.command({ type: 'settings.save', settings: result.settings }));
    noNotice(await service.command({ type: 'role.save', role: result.roles[0] }));
    noNotice(await service.command({ type: 'skill.save', skill: result.skills[0] }));
    await waitForPublish(snapshots);
    snapshots.forEach(noNotice); persisted.forEach(noNotice);
    result.notice = '局部修改'; noNotice(service.getState());
  } finally { service.dispose(); store.close(); }
});

test('distill.save success notice does not reappear on cancel, create or subscriptions', async () => {
  const { store, service } = setup();
  const snapshots: AppState[] = []; service.subscribe(state => snapshots.push(state));
  try {
    const created = await service.command({ type: 'distill.create', mode: 'boss' });
    const id = created.distillSessions[0].id;
    const result = await service.command({ type: 'distill.save', id,
      skill: { name: '技能', description: '', content: '# 规则' },
      role: { name: '角色', title: '职能', description: '', avatar: '角', color: 'sage', prompt: '遵循规则', skillIds: [], modelId: '' } });
    assert.equal(result.notice, '技能与角色已保存，可在新会议中使用');
    noNotice(service.getState()); noNotice(store.getState());
    noNotice(await service.command({ type: 'distill.cancel', id }));
    noNotice(await service.command({ type: 'distill.create', mode: 'colleague' }));
    await waitForPublish(snapshots); snapshots.forEach(noNotice);
  } finally { service.dispose(); store.close(); }
});

test('concurrent model tests completing in reverse order keep notices on their own commands', async t => {
  const { store, service } = setup();
  const responses = { first: deferred<Response>(), second: deferred<Response>() };
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const host = new URL(String(input)).hostname;
    return responses[host === 'first.test' ? 'first' : 'second'].promise;
  });
  const snapshots: AppState[] = []; service.subscribe(state => snapshots.push(state));
  const first = service.command({ type: 'model.test', id: 'first' });
  const second = service.command({ type: 'model.test', id: 'second' });
  try {
    noNotice(await service.command({ type: 'settings.save', settings: service.getState().settings }));
    responses.second.resolve(reply());
    assert.equal((await second).notice, 'second连接测试成功');
    noNotice(await service.command({ type: 'skill.save', skill: service.getState().skills[0] }));
    responses.first.resolve(reply());
    assert.equal((await first).notice, 'first连接测试成功');
    noNotice(await service.command({ type: 'role.save', role: service.getState().roles[0] }));
    noNotice(service.getState());
    await waitForPublish(snapshots); snapshots.forEach(noNotice);
  } finally {
    responses.first.resolve(reply()); responses.second.resolve(reply());
    await Promise.allSettled([first, second]); service.dispose(); store.close();
  }
});

test('a failed model test cannot replay an earlier success notice', async t => {
  const { store, service } = setup();
  let fail = false;
  t.mock.method(globalThis, 'fetch', async () => { if (fail) throw new Error('network failure'); return reply(); });
  const snapshots: AppState[] = []; service.subscribe(state => snapshots.push(state));
  try {
    assert.equal((await service.command({ type: 'model.test', id: 'first' })).notice, 'first连接测试成功');
    fail = true;
    await assert.rejects(service.command({ type: 'model.test', id: 'second' }));
    noNotice(service.getState());
    noNotice(await service.command({ type: 'settings.save', settings: service.getState().settings }));
    await waitForPublish(snapshots); snapshots.forEach(noNotice);
  } finally { service.dispose(); store.close(); }
});

test('disposing a pending model test suppresses its late success notice', async t => {
  const { store, service } = setup();
  const response = deferred<Response>();
  let signal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', (_input: unknown, init?: RequestInit) => { signal = init?.signal ?? undefined; return response.promise; });
  const pending = service.command({ type: 'model.test', id: 'first' });
  try {
    assert.ok(signal); service.dispose(); assert.equal(signal.aborted, true);
    response.resolve(reply()); noNotice(await pending); noNotice(service.getState());
  } finally { response.resolve(reply()); await Promise.allSettled([pending]); service.dispose(); store.close(); }
});
