import test from 'node:test';
import assert from 'node:assert/strict';
import { MeetingEngine, type EngineOptions } from '../src/main/engine';
import { DEFAULT_ROLES } from '../src/shared/defaults';
import { ProviderError } from '../src/main/provider';
import type { Meeting } from '../src/shared/types';

const CONCLUSION = '先灰度发布，验收通过后扩大范围，失败立即回滚。';
const result = (value: unknown) => ({ content: typeof value === 'string' ? value : JSON.stringify(value), thinking: '' });
const proposal = () => result({ consensus: true, item: '灰度范围', conclusion: CONCLUSION, hasNext: false });
const vote = () => result({ agree: true, conclusion: CONCLUSION });
function meeting(): Meeting {
  const roles = DEFAULT_ROLES.slice(0, 3).map(role => ({ ...structuredClone(role), modelId: role.id, connection: 'online' as const }));
  return { id: 'reconnect', title: '灰度范围', goal: '确认发布范围', consensusThreshold: 1, roleIds: roles.map(role => role.id), roleSnapshots: roles, attachments: [], messages: [], handQueue: [], clarification: null, decisions: [], summary: '', summaries: [], memory: '', status: 'running', mode: 'live', turn: 0, pointer: 0, version: 0, coveredRoleIds: [], maxTurns: 40, limitMinutes: 30, discussionItems: [{ id: 'item', title: '灰度范围', status: 'active' }], createdAt: Date.now(), updatedAt: Date.now(), startedAt: Date.now() };
}
function options(completion: NonNullable<EngineOptions['completion']>): EngineOptions {
  return { getModel: role => ({ id: role.id, name: role.name, baseUrl: 'https://unused.test/v1', model: 'mock', hasKey: true }), getKey: () => 'test-key', getSkills: () => [], onChange() {}, completion, timings: { handInterval: 1, countdown: 60, reconnectDelay: 10_000 } };
}
function purpose(messages: { content: string }[]): string {
  const last = messages.at(-1)?.content ?? '';
  if (last.includes('连接测试')) return 'reconnect';
  if (last.includes('正在发言的新段落')) return 'hand';
  if (last.includes('逐一确认候选结论')) return 'vote';
  if (last.includes('所有在线角色已回应')) return 'proposal';
  if (last.includes('请生成会议纪要')) return 'summary';
  return 'speech';
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition timed out');
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}
function ordinary(kind: string) {
  if (kind === 'hand') return result({ raise: false });
  if (kind === 'proposal') return proposal();
  if (kind === 'vote') return vote();
  return result(kind === 'summary' ? '会议纪要' : '发言');
}

for (const phase of ['proposal', 'vote']) {
  test('a missed speaker reconnecting during ' + phase + ' catches up without replaying covered speakers or counting a failed round', async () => {
    const state = meeting(); state.roleSnapshots[2].connection = 'offline';
    const gate = deferred<void>(); const spoken: string[] = []; let blocked = false, checks = 0;
    const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
      const kind = purpose(messages);
      if (kind === 'reconnect') return result('OK');
      if (kind === 'speech') spoken.push(model.id);
      if (kind === 'proposal') checks++;
      if (kind === phase && !blocked) { blocked = true; await gate.promise; }
      return ordinary(kind);
    }));
    try {
      engine.start(); await until(() => blocked);
      await engine.reconnect('frontend');
      assert.deepEqual(state.coveredRoleIds, ['product', 'architect']);
      gate.resolve(); await until(() => state.status === 'completed');
      assert.deepEqual(spoken, ['product', 'architect', 'frontend']);
      assert.equal(checks, 2);
      assert.equal(state.messages.some(message => /第\d+轮未通过/.test(message.content)), false);
      assert.deepEqual(state.discussionItems?.[0].voting?.votes.map(value => value.roleId), state.roleIds);
    } finally { gate.resolve(); engine.dispose(); }
  });
}

test('formal speech cleanup does not cancel a reconnect, and the recovered speaker waits for the current speech', async () => {
  const state = meeting(); state.roleSnapshots[2].connection = 'offline';
  const connection = deferred<void>(), speech = deferred<void>();
  const spoken: string[] = []; let connectionSignal: AbortSignal | undefined;
  const engine = new MeetingEngine(state, options(async (model, _key, messages, request) => {
    const kind = purpose(messages);
    if (kind === 'reconnect') { connectionSignal = request.signal; await connection.promise; return result('OK'); }
    if (kind === 'speech') {
      spoken.push(model.id);
      if (model.id === 'product') await speech.promise;
    }
    return ordinary(kind);
  }));
  try {
    const reconnect = engine.reconnect('frontend');
    engine.start(); await until(() => spoken.length === 1);
    assert.equal(connectionSignal?.aborted, false);
    connection.resolve(); await reconnect;
    assert.deepEqual(spoken, ['product']);
    speech.resolve(); await until(() => state.status === 'completed');
    assert.deepEqual(spoken, ['product', 'architect', 'frontend']);
  } finally { connection.resolve(); speech.resolve(); engine.dispose(); }
});

test('reconnecting a missed speaker during countdown reopens only the final item and waits for catch-up before a fresh vote', async () => {
  const state = meeting(); state.roleSnapshots[2].connection = 'offline';
  const spoken: string[] = []; const catchUp = deferred<void>(); let checks = 0;
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    const kind = purpose(messages);
    if (kind === 'reconnect') return result('OK');
    if (kind === 'proposal') checks++;
    if (kind === 'speech') { spoken.push(model.id); if (model.id === 'frontend') await catchUp.promise; }
    return ordinary(kind);
  }));
  try {
    engine.start(); await until(() => state.autoEndAt !== undefined);
    await engine.reconnect('frontend');
    await until(() => spoken.includes('frontend'));
    assert.equal(state.status, 'running'); assert.equal(state.autoEndAt, undefined);
    assert.equal(state.discussionItems?.[0].status, 'active');
    assert.equal(state.discussionItems?.[0].result, undefined);
    const reopenedItem = structuredClone(state.discussionItems?.[0]);
    assert.equal(reopenedItem?.voting, undefined);
    await new Promise(resolve => setTimeout(resolve, 85));
    assert.equal(state.status, 'running'); assert.equal(state.summary, ''); assert.equal(checks, 1);
    catchUp.resolve(); await until(() => state.status === 'completed');
    assert.deepEqual(spoken, ['product', 'architect', 'frontend']); assert.equal(checks, 2);
    assert.equal(state.discussionItems?.length, 1);
    assert.deepEqual(state.discussionItems?.[0].voting?.votes.map(value => value.roleId), state.roleIds);
  } finally { catchUp.resolve(); engine.dispose(); }
});

test('reconnecting an already covered speaker preserves coverage and does not replay the round', async () => {
  const state = meeting(); const gate = deferred<void>(); const spoken: string[] = []; let blocked = false;
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    const kind = purpose(messages);
    if (kind === 'reconnect') return result('OK');
    if (kind === 'speech') spoken.push(model.id);
    if (kind === 'proposal' && !blocked) { blocked = true; await gate.promise; }
    return ordinary(kind);
  }));
  try {
    engine.start(); await until(() => blocked);
    state.roleSnapshots[2].connection = 'offline'; await engine.reconnect('frontend');
    assert.deepEqual(state.coveredRoleIds, state.roleIds);
    gate.resolve(); await until(() => state.status === 'completed');
    assert.deepEqual(spoken, state.roleIds);
  } finally { gate.resolve(); engine.dispose(); }
});

for (const action of ['pause', 'dispose'] as const) {
  test(action + ' aborts reconnect and ignores a late successful transport response', async () => {
    const state = meeting(); state.roleSnapshots[2].connection = 'offline';
    const gate = deferred<void>(); let signal: AbortSignal | undefined;
    const engine = new MeetingEngine(state, options(async (_model, _key, _messages, request) => {
      signal = request.signal; await gate.promise; return result('OK');
    }));
    try {
      const reconnect = engine.reconnect('frontend');
      engine[action](); assert.equal(signal?.aborted, true);
      gate.resolve(); await reconnect;
      assert.equal(state.roleSnapshots[2].connection, 'offline');
      assert.equal(state.messages.some(message => message.content.includes('连接成功')), false);
    } finally { gate.resolve(); engine.dispose(); }
  });
}

for (const errorCode of ['NETWORK', 'TIMEOUT'] as const) {
  test(errorCode + ': an automatic reconnect catches up a failed formal speech after the current speaker finishes', async () => {
    const state = meeting(); const currentSpeech = deferred<void>();
    const completed: string[] = []; let productAttempts = 0, reconnects = 0;
    const config = options(async (model, _key, messages) => {
      const kind = purpose(messages);
      if (kind === 'reconnect') { reconnects++; return result('OK'); }
      if (kind === 'speech') {
        if (model.id === 'product' && ++productAttempts === 1) throw new ProviderError(errorCode);
        if (model.id === 'architect') await currentSpeech.promise;
        completed.push(model.id);
      }
      return ordinary(kind);
    });
    config.timings!.reconnectDelay = 5;
    const engine = new MeetingEngine(state, config);
    try {
      engine.start(); await until(() => reconnects === 1 && state.roleSnapshots[0].connection === 'online');
      assert.deepEqual(completed, []); assert.equal(state.coveredRoleIds.includes('product'), false);
      currentSpeech.resolve(); await until(() => state.status === 'completed');
      assert.deepEqual(completed, ['architect', 'frontend', 'product']);
      assert.equal(productAttempts, 2); assert.equal(state.turn, 3);
      assert.equal(state.messages.filter(message => message.kind === 'speech' && message.failed).length, 1);
      assert.equal(state.messages.some(message => message.content.includes('补充发言')), true);
    } finally { currentSpeech.resolve(); engine.dispose(); }
  });
}

test('a missed speaker reconnecting during moderator closing catches up instead of leaving the meeting running without a task', async () => {
  const state = meeting(); state.roleSnapshots[2].connection = 'offline';
  const closing = deferred<void>(); const spoken: string[] = []; let blocked = false;
  const config = options(async (model, _key, messages) => {
    if (model.id === 'moderator') {
      if (messages.at(-1)?.content.includes('主持阶段：收尾') && !blocked) { blocked = true; await closing.promise; }
      return result('主持发言');
    }
    const kind = purpose(messages);
    if (kind === 'reconnect') return result('OK');
    if (kind === 'speech') spoken.push(model.id);
    return ordinary(kind);
  });
  config.getDefaultModel = () => ({ id: 'moderator', name: '主持模型', baseUrl: 'https://unused.test/v1', model: 'mock', hasKey: true });
  const engine = new MeetingEngine(state, config);
  try {
    engine.start(); await until(() => blocked);
    await engine.reconnect('frontend');
    assert.equal(state.discussionItems?.[0].status, 'active');
    closing.resolve(); await until(() => state.status === 'completed');
    assert.deepEqual(spoken, state.roleIds); assert.equal(state.discussionItems?.length, 1);
    assert.equal(state.messages.some(message => /第\d+轮未通过/.test(message.content)), false);
  } finally { closing.resolve(); engine.dispose(); }
});

test('one recovery cancelling countdown does not cancel another missed role reconnecting at the same time', async () => {
  const state = meeting(); state.roleSnapshots[1].connection = 'offline'; state.roleSnapshots[2].connection = 'offline';
  const connection = deferred<void>(), catchUp = deferred<void>(); const spoken: string[] = []; let otherSignal: AbortSignal | undefined;
  const engine = new MeetingEngine(state, options(async (model, _key, messages, request) => {
    const kind = purpose(messages);
    if (kind === 'reconnect') {
      if (model.id === 'architect') { otherSignal = request.signal; await connection.promise; }
      return result('OK');
    }
    if (kind === 'speech') { spoken.push(model.id); if (model.id === 'frontend') await catchUp.promise; }
    return ordinary(kind);
  }));
  try {
    engine.start(); await until(() => state.autoEndAt !== undefined);
    const otherReconnect = engine.reconnect('architect');
    await engine.reconnect('frontend');
    assert.equal(otherSignal?.aborted, false);
    connection.resolve(); await otherReconnect;
    assert.equal(state.roleSnapshots[1].connection, 'online');
    catchUp.resolve(); await until(() => state.status === 'completed');
    assert.deepEqual(spoken, ['product', 'frontend', 'architect']);
    assert.equal(state.discussionItems?.length, 1);
  } finally { connection.resolve(); catchUp.resolve(); engine.dispose(); }
});

test('a role reconnecting before voting completes may submit a supplemental vote without repeating speech', async () => {
  const state = meeting();
  const frontendVote = deferred<void>();
  let frontendVoting = false;
  let architectVotes = 0;
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    const kind = purpose(messages);
    if (kind === 'reconnect') return result('OK');
    if (kind === 'proposal') return proposal();
    if (kind === 'vote') {
      if (model.id === 'architect') {
        architectVotes++;
        if (architectVotes === 1) throw new ProviderError('NETWORK');
        return vote();
      }
      if (model.id === 'frontend') {
        frontendVoting = true;
        await frontendVote.promise;
      }
      return vote();
    }
    return ordinary(kind);
  }));
  try {
    engine.start(); await until(() => frontendVoting);
    await engine.reconnect('architect');
    assert.equal(state.roleSnapshots.find(role => role.id === 'architect')?.connection, 'online');
    frontendVote.resolve();
    await until(() => state.status === 'completed');
    assert.equal(architectVotes, 2);
    assert.deepEqual(state.discussionItems?.[0].voting?.votes.map(value => value.roleId), state.roleIds);
    assert.equal(state.discussionItems?.[0].voting?.votes.some(value => value.abstained), false);
    assert.equal(state.messages.some(message => message.content.includes('补充表决')), true);
  } finally { frontendVote.resolve(); engine.dispose(); }
});
