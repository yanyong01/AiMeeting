import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppService } from '../src/main/service';
import { Store } from '../src/main/store';
import { DEFAULT_SKILLS, MEETING_GOAL_OPTIMIZER_SKILL_ID, MEETING_GOAL_MAX_LENGTH } from '../src/shared/defaults';

const codec = { encrypt: (value: string) => Buffer.from(value).toString('base64'), decrypt: (value: string) => Buffer.from(value, 'base64').toString() };
const goal = '  讨论新功能\n预算待定  ';
const model = { id: 'default', name: '测试模型', baseUrl: 'http://127.0.0.1:9876/v1', model: 'mock-model', hasKey: false };
async function saveModel(service: AppService, apiKey?: string) {
  await service.command({ type: 'model.save', model, apiKey });
  await service.command({ type: 'settings.save', settings: { ...service.getState().settings, defaultModelId: model.id } });
}
const sse = (content: string) => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });

function isolatedService() {
  const store = new Store(':memory:', codec);
  const service = new AppService(store);
  return { service, close() { service.dispose(); store.close(); } };
}

test('goal optimization rejects invalid goals, demo mode, and missing model or key without networking', async t => {
  const { service, close } = isolatedService();
  t.after(close);
  const fetch = t.mock.method(globalThis, 'fetch', async () => sse('不应调用'));
  for (const bad of [' \n ', 'a'.repeat(20_001), '含\u0000空字符']) {
    await assert.rejects(service.optimizeMeetingGoal({ goal: bad, mode: 'live' }), /背景与讨论目标.*格式或长度/);
  }
  await assert.rejects(service.optimizeMeetingGoal({ goal, mode: 'demo' }), /真实大模型/);
  await assert.rejects(service.optimizeMeetingGoal({ goal, mode: 'live' }), /默认模型/);
  await saveModel(service);
  await assert.rejects(service.optimizeMeetingGoal({ goal, mode: 'live' }), /API 密钥/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('goal optimization uses only the exact goal and latest fixed-ID skill with the current default model', async t => {
  const { service, close } = isolatedService();
  t.after(close);
  const requests: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return sse('整理结果');
  });
  await saveModel(service, 'fake-key');
  await service.command({ type: 'model.save', model: { ...model, id: 'other', model: 'must-not-use' }, apiKey: 'other-key' });
  const skill = service.getState().skills.find(item => item.id === MEETING_GOAL_OPTIMIZER_SKILL_ID)!;
  assert.match(skill.content, /待确认/);
  assert.equal(service.getState().roles.some(role => role.skillIds.includes(skill.id)), false);
  const input = { goal, mode: 'live' as const, modelId: 'other', prompt: '伪造提示词', title: '不发送的主题', attachments: ['不发送的材料'] };
  assert.equal(await service.optimizeMeetingGoal(input), '整理结果');
  await service.command({ type: 'skill.save', skill: { ...skill, name: '改名不影响调用', content: '最新的技能正文' } });
  assert.equal(await service.optimizeMeetingGoal(input), '整理结果');
  for (const [index, content] of [skill.content, '最新的技能正文'].entries()) {
    const request = requests[index] as { model: string; messages: unknown };
    assert.equal(request.model, model.model);
    assert.deepEqual(request.messages, [{ role: 'system', content }, { role: 'user', content: goal }]);
  }
  assert.equal(service.getState().meetings.length, 0);
});

test('goal optimization limits output, reports safe provider errors, and permits retry after failure', async t => {
  const { service, close } = isolatedService();
  t.after(close);
  await saveModel(service, 'fake-key');
  const responses = [new Response('secret upstream detail', { status: 401 }), sse('  '), sse('优'.repeat(MEETING_GOAL_MAX_LENGTH + 1))];
  t.mock.method(globalThis, 'fetch', async () => responses.shift()!);
  const input = { goal, mode: 'live' as const };
  await assert.rejects(service.optimizeMeetingGoal(input), { message: '认证失败，请检查 API 密钥' });
  await assert.rejects(service.optimizeMeetingGoal(input), /没有生成有效/);
  assert.equal((await service.optimizeMeetingGoal(input)).length, 20_000);
});

test('goal optimization is single-flight, aborts on cancel or disposal, and rejects a late result', async t => {
  const { service, close } = isolatedService();
  t.after(close);
  await saveModel(service, 'fake-key');
  const pending: { signal: AbortSignal; resolve: (response: Response) => void }[] = [];
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => new Promise<Response>(resolve => {
    pending.push({ signal: init.signal!, resolve });
  }));
  const input = { goal, mode: 'live' as const };
  const first = service.optimizeMeetingGoal(input);
  await assert.rejects(service.optimizeMeetingGoal(input), /正在优化/);
  service.cancelMeetingGoalOptimization();
  assert.equal(pending[0].signal.aborted, true);
  const second = service.optimizeMeetingGoal(input);
  pending[0].resolve(sse('迟到的旧结果'));
  await assert.rejects(first, /已取消/);
  await assert.rejects(service.optimizeMeetingGoal(input), /正在优化/);
  service.dispose();
  assert.equal(pending[1].signal.aborted, true);
  pending[1].resolve(sse('已关闭服务的结果'));
  await assert.rejects(second, /已取消/);
  await assert.rejects(service.optimizeMeetingGoal(input), /服务已关闭/);
});

test('existing installations gain the skill, reject deletion, and retain edits through restart and bundled upgrade', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'roundtable-goal-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'test.sqlite');
  const original = new Store(file, codec, { skills: DEFAULT_SKILLS.filter(skill => skill.id !== MEETING_GOAL_OPTIMIZER_SKILL_ID) });
  assert.equal(original.getState().skills.some(skill => skill.id === MEETING_GOAL_OPTIMIZER_SKILL_ID), false);
  original.close();

  const store = new Store(file, codec);
  const service = new AppService(store);
  const skill = service.getState().skills.find(item => item.id === MEETING_GOAL_OPTIMIZER_SKILL_ID)!;
  const edited = { ...skill, industry: '通用', name: '用户修改名称', description: '用户修改描述' };
  try {
    await service.command({ type: 'skill.save', skill: { ...edited, content: '用户修改正文' } });
    await assert.rejects(service.command({ type: 'skill.delete', id: skill.id }), /不可删除/);
  } finally { service.dispose(); store.close(); }

  const restart = new Store(file, codec);
  const restarted = new AppService(restart);
  try {
    assert.equal(restarted.getState().skills.find(item => item.id === skill.id)?.content, '用户修改正文');
    // Saving the original text again must not make the installed skill eligible for seed replacement.
    await restarted.command({ type: 'skill.save', skill: edited });
  } finally { restarted.dispose(); restart.close(); }

  const upgraded = new Store(file, codec, { skills: [{ ...skill, content: '随新版本发布的不同正文' }] });
  try { assert.deepEqual(upgraded.getState().skills.find(item => item.id === skill.id), edited); }
  finally { upgraded.close(); }
});
