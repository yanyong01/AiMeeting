import test from 'node:test';
import assert from 'node:assert/strict';
import { MeetingEngine, type EngineOptions } from '../src/main/engine';
import { DEFAULT_ROLES } from '../src/shared/defaults';
import type { Meeting } from '../src/shared/types';
import { Store } from '../src/main/store';
import { AppService } from '../src/main/service';

function meeting(turn = 0, maxTurns = 40): Meeting {
  const roleSnapshots = DEFAULT_ROLES.slice(0, 3).map(role => ({ ...structuredClone(role), modelId: role.id, connection: 'online' as const }));
  return { id: 'budget', title: '累计上限', goal: '验证限额', roleIds: roleSnapshots.map(role => role.id), roleSnapshots, attachments: [], messages: [], handQueue: [], clarification: null, decisions: [], discussionItems: [{ id: 'topic', title: '当前事项', status: 'active' }], summary: '', summaries: [], memory: '', status: 'running', mode: 'live', turn, maxTurns, pointer: 0, version: 0, coveredRoleIds: [], limitMinutes: 30, createdAt: Date.now(), updatedAt: Date.now(), startedAt: Date.now() };
}
function options(question = false): EngineOptions {
  let speech = 0;
  return { getModel: role => ({ id: role.id, name: role.name, baseUrl: 'https://unused.test/v1', model: 'mock', hasKey: true }), getKey: () => 'mock', getSkills: () => [], onChange() {}, timings: { handInterval: 0, countdown: 20 }, completion: async (_model, _key, messages, request) => {
    const last = messages.at(-1)?.content ?? '';
    if (last.includes('正在发言的新段落')) return { content: '{"raise":false}', thinking: '' };
    if (last.includes('所有在线角色已回应')) return { content: '{"consensus":false}', thinking: '' };
    const content = question && ++speech === 1 ? '<clarification>{"question":"是否保持范围？","businessDecision":true,"blocking":true,"blockingReason":"当前全部可行方案依赖用户范围授权，不能安全延后或继续其他事项"}</clarification>' : '当前事项的正式意见。';
    request.onDelta(content); return { content, thinking: '' };
  } };
}
async function until(predicate: () => boolean) {
  const end = Date.now() + 3000;
  while (!predicate()) { if (Date.now() > end) throw Error('condition timed out'); await new Promise(resolve => setTimeout(resolve, 2)); }
}

test('cumulative cap closes automatically without granting another increment', async () => {
  const state = meeting(39);
  state.roleSnapshots = Array.from({ length: 170 }, (_, index) => ({ ...structuredClone(state.roleSnapshots[0]), id: 'role-' + index, modelId: 'role-' + index }));
  state.roleIds = state.roleSnapshots.map(role => role.id);
  const engine = new MeetingEngine(state, options());
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(state.turn, 40); assert.equal(state.maxTurns, 40); assert.match(state.summary, /发言次数限制/);
    assert.equal(state.discussionItems![0].status, 'unresolved');
    assert.equal(state.turnIncrement, 40);
  } finally { engine.dispose(); }
});

test('manual pause and resume keep remaining turns including after engine recreation', async () => {
  const state = meeting(38); state.status = 'paused'; const engine = new MeetingEngine(state, options());
  try {
    engine.resume(); assert.equal(state.maxTurns, 40);
    await until(() => state.status === 'completed'); assert.equal(state.turn, 40);
  } finally { engine.dispose(); }
  const reloaded = structuredClone(state); reloaded.status = 'running';
  const recovered = new MeetingEngine(reloaded, options());
  try { recovered.start(); assert.equal(reloaded.status, 'concluding'); assert.equal(reloaded.turn, 40); assert.equal(reloaded.maxTurns, 40); }
  finally { recovered.dispose(); }
});

test('answering clarification preserves the cap and closes at the boundary', async () => {
  for (const before of [38, 39]) {
    const state = meeting(before); const engine = new MeetingEngine(state, options(true));
    try {
      engine.start(); await until(() => state.status === 'waiting'); assert.equal(state.turn, before + 1);
      engine.clarify('保持'); assert.equal(state.maxTurns, 40);
      await until(() => state.status === 'completed'); assert.equal(state.turn, 40); assert.match(state.summary, /发言次数限制/);
    } finally { engine.dispose(); }
  }
});

test('continuing before the cap preserves allowance and legacy over-limit meetings extend to the next boundary', () => {
  for (const [turn, expected] of [[12, 40], [40, 80], [68, 80], [120, 160]]) {
    const state = meeting(turn); state.status = 'completed'; const engine = new MeetingEngine(state, options());
    try { engine.continue(); assert.equal(state.maxTurns, expected); assert.equal(state.turnIncrement, 40); }
    finally { engine.dispose(); }
  }
});

test('restart restores the original allowance after multiple extensions', () => {
  const state = meeting(80, 120); state.turnIncrement = 40; state.status = 'paused'; state.mode = 'demo';
  const engine = new MeetingEngine(state, options());
  try { engine.restart(); assert.equal(state.turn, 0); assert.equal(state.maxTurns, 40); assert.equal(state.turnIncrement, 40); }
  finally { engine.dispose(); }
});

test('creation defaults to 100 and the original increment survives storage and service restart', async () => {
  const store = new Store(':memory:', { encrypt: value => value, decrypt: value => value }); let service = new AppService(store);
  try {
    const state = await service.command({ type: 'meeting.create', title: '默认100', goal: '验证默认上限', roleIds: ['product', 'architect'], attachments: [], limitMinutes: 30, mode: 'demo' });
    const created = state.meetings[0]; assert.equal(created.maxTurns, 100); assert.equal(created.turnIncrement, 100);
    service.dispose();
    const saved = store.getState(); saved.meetings[0].maxTurns = 200; saved.meetings[0].turn = 150; store.saveState(saved);
    service = new AppService(store); const recovered = service.getState().meetings[0];
    assert.equal(recovered.maxTurns, 200); assert.equal(recovered.turnIncrement, 100);
    const resumed = await service.command({ type: 'meeting.resume', id: recovered.id }); assert.equal(resumed.meetings[0].maxTurns, 200);
  } finally { service.dispose(); store.close(); }
});

test('repeated resume or continue while running does not grant another increment', () => {
  for (const action of ['resume', 'continue'] as const) {
    const state = meeting(40); state.status = 'paused'; const engine = new MeetingEngine(state, options());
    try {
      engine[action](); assert.equal(state.maxTurns, 80);
      engine[action](); assert.equal(state.maxTurns, 80); assert.equal(state.turnIncrement, 40);
    } finally { engine.dispose(); }
  }
});

test('host interruption at the boundary cannot start an extra formal speech', () => {
  const state = meeting(40); state.status = 'paused'; const engine = new MeetingEngine(state, options());
  try {
    engine.interrupt('补充业务范围');
    assert.equal(state.status, 'concluding'); assert.equal(state.maxTurns, 40); assert.equal(state.turn, 40);
    assert.equal(state.messages.filter(message => message.kind === 'speech').length, 0);
  } finally { engine.dispose(); }
});

test('service accepts the enlarged 1000 choice and keeps the initial increment', async () => {
  const store = new Store(':memory:', { encrypt: value => value, decrypt: value => value }); const service = new AppService(store);
  try {
    const state = await service.command({ type: 'meeting.create', title: '1000次', goal: '验证扩大选项', roleIds: ['product', 'architect'], attachments: [], maxTurns: 1000, limitMinutes: 30, mode: 'demo' });
    assert.equal(state.meetings[0].maxTurns, 1000); assert.equal(state.meetings[0].turnIncrement, 1000);
  } finally { service.dispose(); store.close(); }
});
