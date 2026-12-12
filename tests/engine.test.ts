import test from 'node:test';
import assert from 'node:assert/strict';
import type { Meeting, RoleSnapshot } from '../src/shared/types';
import { DEFAULT_ROLES } from '../src/shared/defaults';
import { MeetingEngine, buildContext, buildHandJudgeContext, type EngineOptions } from '../src/main/engine';
import { ProviderError } from '../src/main/provider';

const CONCLUSION = '先对 5% 流量灰度迁移，校验失败立即回滚，通过后再扩容。';
const proposal = () => ({ content: JSON.stringify({ consensus: true, conclusion: CONCLUSION }), thinking: '' });
const vote = () => ({ content: JSON.stringify({ agree: true, conclusion: CONCLUSION }), thinking: '' });
const roles = (): RoleSnapshot[] => DEFAULT_ROLES.slice(0, 3).map(role => ({ ...structuredClone(role), modelId: role.id, connection: 'online' }));
function meeting(): Meeting {
  const snapshots = roles();
  return { id: 'meeting', consensusThreshold: 1, title: '数据库升级', goal: '降低迁移风险', roleIds: snapshots.map(role => role.id), roleSnapshots: snapshots, attachments: [], messages: [], handQueue: [], clarification: null, decisions: [], summary: '', summaries: [], memory: '', status: 'running', mode: 'live', turn: 0, pointer: 0, version: 0, coveredRoleIds: [], maxTurns: 40, limitMinutes: 30, createdAt: Date.now(), updatedAt: Date.now(), startedAt: Date.now() };
}
async function until(predicate: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!predicate()) { if (Date.now() > end) throw new Error('condition timed out'); await new Promise(resolve => setTimeout(resolve, 2)); }
}
function options(completion: NonNullable<EngineOptions['completion']>): EngineOptions {
  return { getModel: role => ({ id: role.id, name: role.name, baseUrl: 'https://unused.test/v1', model: 'mock', hasKey: true }), getKey: () => 'test-key', getSkills: () => [], onChange() {}, completion, timings: { handInterval: 2, countdown: 40, demoChunk: 1 } };
}
function judgement(messages: { content: string }[]): 'hand' | 'consensus' | 'vote' | 'speech' | 'summary' {
  const last = messages.at(-1)?.content ?? '';
  if (last.includes('正在发言的新段落')) return 'hand';
  if (last.includes('逐一确认候选结论')) return 'vote';
  if (last.includes('所有在线角色已回应')) return 'consensus';
  if (last.includes('请生成会议纪要')) return 'summary';
  return 'speech';
}

test('restart reinitializes the current meeting configuration before starting a fresh discussion', async () => {
  const state = meeting();
  state.mode = 'demo'; state.status = 'paused'; state.maxTurns = 6;
  state.messages = [{ id: 'old', kind: 'speech', roleId: 'product', content: '旧发言', createdAt: Date.now() }];
  state.decisions = ['旧决策']; state.discussionItems = [{ id: 'old-item', title: '旧事项', status: 'completed', result: '旧结果' }];
  state.summary = '旧纪要'; state.summaries = ['旧纪要']; state.memory = '旧记忆'; state.turn = 7; state.pointer = 2; state.coveredRoleIds = ['product'];
  const config = options(async () => ({ content: '', thinking: '' }));
  // 模拟用户在首次正式发言完成时主动暂停，避免与到限自动收尾竞争。
  config.onChange = () => { if (state.status === 'running' && state.turn === 1) engine.pause(); };
  const engine = new MeetingEngine(state, config);
  try {
    engine.restart();
    await until(() => state.status === 'paused');
    assert.equal(state.title, '数据库升级');
    assert.equal(state.goal, '降低迁移风险');
    assert.equal(state.turn, 1);
    assert.equal(state.pointer, 1);
    assert.deepEqual(state.decisions, []);
    assert.deepEqual(state.summaries, []);
    assert.equal(state.summary, '');
    assert.doesNotMatch(state.memory, /旧记忆/);
    assert.equal(state.messages.some(message => message.content === '旧发言'), false);
    assert.equal(state.discussionItems?.[0].title, '数据库升级');
    assert.equal(state.discussionItems?.[0].status, 'active');
  } finally { engine.dispose(); }
});

test('selected order rotates, hands use FIFO, duplicate raises are coalesced, listeners cap at two', async () => {
  const state = meeting(); const spoken: string[] = []; let concurrent = 0, peak = 0;
  const engine = new MeetingEngine(state, options(async (model, _key, messages, request) => {
    if (judgement(messages) === 'hand') {
      concurrent++; peak = Math.max(peak, concurrent);
      await new Promise(resolve => setTimeout(resolve, model.id === 'architect' ? 3 : 7));
      concurrent--;
      return { content: JSON.stringify({ raise: spoken.length === 1, reason: model.id }), thinking: '' };
    }
    if (judgement(messages) === 'consensus') return { content: '{"consensus":false}', thinking: '' };
    spoken.push(model.id);
    request.onDelta('第一段\n\n第二段\n\n第三段');
    if (spoken.length === 4) queueMicrotask(() => engine.pause());
    return { content: '第一段\n\n第二段\n\n第三段', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'paused');
    assert.deepEqual(spoken.slice(0, 3), ['product', 'architect', 'frontend']);
    assert.ok(peak <= 2); assert.equal(new Set(state.handQueue.map(hand => hand.roleId)).size, state.handQueue.length);
  } finally { engine.dispose(); }
});

for (const threshold of [1, 2 / 3]) {
  test(`continuous fresh hand requests reach a vote after one speech per role at threshold ${threshold}`, async () => {
    const state = meeting(); state.consensusThreshold = threshold; state.maxTurns = 9;
    const spoken: string[] = []; const judgedAfterSpeaking: string[] = []; let hands = 0, proposals = 0, votes = 0;
    const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
      const purpose = judgement(messages);
      if (purpose === 'hand') {
        if (state.coveredRoleIds.includes(model.id)) judgedAfterSpeaking.push(model.id);
        return { content: JSON.stringify({ raise: true, reason: `unique${++hands}` }), thinking: '' };
      }
      if (purpose === 'consensus') { proposals++; return proposal(); }
      if (purpose === 'vote') {
        votes++;
        return threshold < 1 && model.id === 'frontend'
          ? { content: JSON.stringify({ agree: false, conclusion: CONCLUSION, reason: '需要补充界面验收证据' }), thinking: '' }
          : vote();
      }
      if (purpose === 'summary') return { content: CONCLUSION, thinking: '' };
      spoken.push(model.id);
      return { content: '本轮提供专业判断。', thinking: '' };
    }));
    try {
      engine.start(); await until(() => state.status === 'completed' || state.status === 'paused');
      assert.equal(state.status, 'completed');
      assert.equal(state.turn, 3); assert.equal(proposals, 1); assert.equal(votes, 3);
      assert.equal(new Set(spoken).size, 3); assert.deepEqual(judgedAfterSpeaking, []);
      assert.ok(hands > 0 && hands <= 3); assert.equal(state.handQueue.length, 0);
      assert.deepEqual(state.decisions, [CONCLUSION]);
      if (threshold < 1) assert.match(state.summary, /需要补充界面验收证据/);
    } finally { engine.dispose(); }
  });
}

test('excessive hands stay bounded while only the dissenting role supplements an insufficient vote', async () => {
  const state = meeting(); state.maxTurns = 9;
  const spoken: string[] = []; let hands = 0, proposals = 0, votes = 0;
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    const purpose = judgement(messages);
    if (purpose === 'hand') return { content: JSON.stringify({ raise: true, reason: `newissue${++hands}` }), thinking: '' };
    if (purpose === 'consensus') { proposals++; return proposal(); }
    if (purpose === 'vote') {
      votes++;
      return proposals === 1 && model.id === 'frontend'
        ? { content: JSON.stringify({ agree: false, conclusion: CONCLUSION, reason: '回滚演练证据尚未完成' }), thinking: '' }
        : vote();
    }
    if (purpose === 'summary') return { content: CONCLUSION, thinking: '' };
    spoken.push(model.id);
    return { content: '围绕当前事项补充验证证据。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed' || state.status === 'paused');
    assert.equal(state.status, 'completed'); assert.equal(state.turn, 4);
    assert.equal(proposals, 2); assert.equal(votes, 6);
    assert.deepEqual([...spoken.slice(0, 3)].sort(), [...state.roleIds].sort());
    assert.deepEqual(spoken.slice(3), ['frontend']);
    assert.ok(hands > 0 && hands <= 6);
    assert.ok(state.messages.some(message => message.content.includes('回滚演练证据尚未完成')));
  } finally { engine.dispose(); }
});

test('an early hand speaker is skipped by rotation until the remaining roles have spoken', async () => {
  const state = meeting(); state.maxTurns = 3;
  state.handQueue = [{ roleId: 'architect', reason: '优先说明架构风险', sequence: 1 }];
  const spoken: string[] = [];
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    const purpose = judgement(messages);
    if (purpose === 'hand') return { content: '{"raise":false}', thinking: '' };
    if (purpose === 'consensus') return proposal();
    if (purpose === 'vote') return vote();
    if (purpose === 'summary') return { content: CONCLUSION, thinking: '' };
    spoken.push(model.id);
    return { content: '本轮专业判断。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed' || state.status === 'paused');
    assert.equal(state.status, 'completed');
    assert.deepEqual(spoken, ['architect', 'product', 'frontend']);
  } finally { engine.dispose(); }
});

test('resuming skips persisted hands from roles already covered in the current cycle', async () => {
  const state = meeting(); state.coveredRoleIds = ['product', 'architect']; state.maxTurns = 1;
  state.handQueue = [{ roleId: 'product', reason: '旧队列补充', sequence: 1 }, { roleId: 'architect', reason: '旧队列异议', sequence: 2 }];
  const spoken: string[] = [];
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    const purpose = judgement(messages);
    if (purpose === 'hand') return { content: '{"raise":false}', thinking: '' };
    if (purpose === 'consensus') return proposal();
    if (purpose === 'vote') return vote();
    if (purpose === 'summary') return { content: CONCLUSION, thinking: '' };
    spoken.push(model.id);
    return { content: '剩余角色完成本轮判断。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed' || state.status === 'paused');
    assert.equal(state.status, 'completed'); assert.deepEqual(spoken, ['frontend']);
    assert.equal(state.handQueue.length, 0);
  } finally { engine.dispose(); }
});

test('hand-judge timeout does not disconnect the role', async () => {
  const state = meeting(); state.maxTurns = 1;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (judgement(messages) === 'hand') throw new ProviderError('TIMEOUT');
    request.onDelta('本轮正式发言。');
    return { content: '本轮正式发言。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.ok(state.roleSnapshots.every(role => role.connection === 'online'));
    assert.equal(state.messages.some(message => message.content.includes('掉线：模型响应超时')), false);
  } finally { engine.dispose(); }
});

test('later hands repeating a complete point already stated by the current speaker are cancelled', async () => {
  const state = meeting(); state.maxTurns = 1;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (judgement(messages) === 'hand') return { content: JSON.stringify({ raise: true, reason: '补充数据库迁移回滚步骤' }), thinking: '' };
    request.onDelta('数据库迁移回滚步骤。');
    return { content: '数据库迁移回滚步骤。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(state.messages.filter(message => message.kind === 'speech').map(message => message.roleId), ['product']);
    assert.equal(state.handQueue.length, 0);
  } finally { engine.dispose(); }
});

test('a hand topic remains suppressed after its first queued speaker has finished', async () => {
  const state = meeting(); state.maxTurns = 2;
  state.handQueue = [{ roleId: 'architect', reason: '补充数据库迁移回滚步骤', sequence: 1 }];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (judgement(messages) === 'hand') return { content: JSON.stringify({ raise: true, reason: '需要补充数据库迁移回滚步骤' }), thinking: '' };
    request.onDelta('我补充其他范围的评估。');
    return { content: '我补充其他范围的评估。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(state.messages.filter(message => message.kind === 'speech').map(message => message.roleId), ['architect', 'product']);
    assert.equal(state.handQueue.length, 0);
  } finally { engine.dispose(); }
});

test('late old delta and completion cannot cross an interrupt or mark intentional abort offline', async () => {
  const state = meeting(); let oldDelta: ((text: string) => void) | undefined; let release: (() => void) | undefined; let calls = 0;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (judgement(messages) === 'hand') return { content: '{"raise":false}', thinking: '' };
    calls++;
    if (calls === 1) {
      oldDelta = request.onDelta; request.onDelta('保留的半句话');
      await new Promise<void>(resolve => { release = resolve; });
      request.onDelta('过期内容'); return { content: '过期内容', thinking: '' };
    }
    request.onDelta('新的指令'); queueMicrotask(() => engine.pause());
    return { content: '新的指令', thinking: '' };
  }));
  try {
    engine.start(); await until(() => !!release);
    engine.interrupt('只讨论回滚');
    oldDelta?.('旧回调'); release!();
    await until(() => state.status === 'paused');
    const transcript = state.messages.map(message => message.content).join('\n');
    assert.ok(transcript.includes('保留的半句话')); assert.ok(!/过期内容|旧回调/.test(transcript));
    assert.ok(state.roleSnapshots.every(role => role.connection === 'online'));
    assert.ok(state.messages[0].interrupted); assert.ok(state.messages.every(message => !message.streaming));
  } finally { engine.dispose(); }
});

for (const phase of ['first-token', 'idle', 'overall'] as const) {
  test(phase + ' timeout disconnects the speaker and continues with the next online role', async () => {
    const state = meeting(); const spoken: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const engine = new MeetingEngine(state, options(async (model, _key, messages, request) => {
      if (judgement(messages) === 'hand') return { content: '{"raise":false}', thinking: '' };
      spoken.push(model.id);
      if (model.id === 'product') {
        if (phase === 'idle') request.onDelta('保留的部分发言');
        throw new ProviderError('TIMEOUT', phase);
      }
      await gate;
      return { content: '继续讨论。', thinking: '' };
    }));
    try {
      engine.start(); await until(() => spoken.length === 2 || state.status === 'paused');
      assert.equal(state.roleSnapshots[0].connection, 'offline');
      assert.equal(state.status, 'running');
      assert.deepEqual(spoken, ['product', 'architect']);
      assert.equal(state.turn, 0);
      assert.deepEqual(state.coveredRoleIds, []);
      const failed = state.messages.find(message => message.kind === 'speech');
      assert.equal(failed?.failed, true); assert.equal(failed?.streaming, false);
      assert.equal(failed?.content, phase === 'idle' ? '保留的部分发言' : '');
      assert.ok(state.messages.some(message => /将在 10 秒内自动重连/.test(message.content)));
      assert.equal(state.messages.some(message => /保持在线并暂停会议/.test(message.content)), false);
    } finally { engine.dispose(); release(); }
  });
}

test('consensus timeout disconnects the proposing role and continues with an extended request budget', async () => {
  const state = meeting(); let timedOut = false, resumed = false, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const requests: { purpose: string; timeoutMs?: number; firstTokenTimeoutMs?: number; idleTimeoutMs?: number }[] = [];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    const purpose = judgement(messages); requests.push({ purpose, timeoutMs: request.timeoutMs, firstTokenTimeoutMs: request.firstTokenTimeoutMs, idleTimeoutMs: request.idleTimeoutMs });
    if (purpose === 'hand') return { content: '{"raise":false}', thinking: '' };
    if (purpose === 'consensus') { timedOut = true; throw new ProviderError('TIMEOUT'); }
    if (timedOut) { resumed = true; await gate; }
    request.onDelta('明确同意。'); return { content: '明确同意。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => resumed || state.status === 'paused');
    const consensusRequests = requests.filter(request => request.purpose === 'consensus');
    assert.equal(consensusRequests.length, 1);
    assert.ok(consensusRequests.every(request => request.timeoutMs === 90_000 && request.firstTokenTimeoutMs === 30_000 && request.idleTimeoutMs === 20_000));
    assert.equal(state.roleSnapshots.find(role => role.id === 'frontend')?.connection, 'offline');
    assert.equal(state.status, 'running'); assert.equal(resumed, true);
    assert.ok(state.roleSnapshots.filter(role => role.id !== 'frontend').every(role => role.connection === 'online'));
    assert.ok(state.messages.some(message => /将在 10 秒内自动重连/.test(message.content)));
  } finally { engine.dispose(); release(); }
});

test('vote timeout disconnects the voter, schedules reconnection and keeps abstention counting', async () => {
  const state = meeting();
  const requests: { purpose: string; timeoutMs?: number; firstTokenTimeoutMs?: number; idleTimeoutMs?: number }[] = [];
  const engine = new MeetingEngine(state, options(async (model, _key, messages, request) => {
    const purpose = judgement(messages); requests.push({ purpose, timeoutMs: request.timeoutMs, firstTokenTimeoutMs: request.firstTokenTimeoutMs, idleTimeoutMs: request.idleTimeoutMs });
    if (purpose === 'hand') return { content: '{"raise":false}', thinking: '' };
    if (purpose === 'consensus') return proposal();
    if (purpose === 'vote' && model.id === 'product') throw new ProviderError('TIMEOUT');
    return purpose === 'vote' ? vote() : { content: '明确同意。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    const voteRequests = requests.filter(request => request.purpose === 'vote');
    assert.ok(voteRequests.length >= 1);
    assert.ok(voteRequests.every(request => request.timeoutMs === 90_000 && request.firstTokenTimeoutMs === 30_000 && request.idleTimeoutMs === 20_000));
    assert.equal(state.roleSnapshots.find(role => role.id === 'product')?.connection, 'offline');
    assert.match(state.summary, /弃权：1/);
    assert.ok(state.messages.some(message => /将在 10 秒内自动重连/.test(message.content)));
  } finally { engine.dispose(); }
});

test('real failures skip roles and all-offline finishes without false consensus', async () => {
  const state = meeting(); const attempts: string[] = []; let consensus = 0;
  const engine = new MeetingEngine(state, { ...options(async (model, _key, messages) => {
    if (judgement(messages) === 'consensus') consensus++;
    attempts.push(model.id); throw new ProviderError('AUTH');
  }), timings: { handInterval: 0, reconnectDelay: 1 } });
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(attempts.slice(0, 3), state.roleIds); assert.equal(attempts.length, 12);
    assert.ok(state.roleSnapshots.every(role => role.connection === 'offline' && role.error?.includes('认证')));
    assert.equal(consensus, 0); assert.equal(state.turn, 0); assert.equal(state.handQueue.length, 0);
  } finally { engine.dispose(); }
});

for (const errorCode of ['AUTH', 'TIMEOUT'] as const) {
  test(errorCode + ' failures retry automatically at most three times, then finish with optional manual reconnect', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const state = meeting(); state.roleIds = ['product']; state.roleSnapshots = state.roleSnapshots.filter(role => role.id === 'product');
    let connectionTests = 0;
    const config = options(async (_model, _key, messages) => {
      if (messages[0].content.includes('连接测试')) {
        connectionTests++;
        if (connectionTests <= 3) throw new ProviderError(errorCode);
        return { content: 'OK', thinking: '' };
      }
      throw new ProviderError(errorCode);
    });
    config.timings!.reconnectDelay = 10;
    const engine = new MeetingEngine(state, config);
    try {
      engine.start();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      assert.equal(state.roleSnapshots[0].connection, 'offline');
      assert.equal(state.status, 'running');
      assert.equal(state.turn, 0);
      assert.match(state.messages.at(-1)?.content ?? '', /第 1\/3 次/);
      for (let attempt = 1; attempt <= 3; attempt++) {
        t.mock.timers.tick(10);
        for (let i = 0; i < 30; i++) await Promise.resolve();
        if (attempt < 3) assert.match(state.messages.at(-1)?.content ?? '', new RegExp(`第 ${attempt + 1}\\/3 次`));
      }
      assert.equal(connectionTests, 3);
      assert.equal(state.roleSnapshots[0].connection, 'offline');
      assert.ok(state.messages.some(m => /自动重连已失败 3 次/.test(m.content)));
      t.mock.timers.tick(10); for (let i = 0; i < 30; i++) await Promise.resolve();
      assert.equal(state.status, 'completed');
      assert.match(state.summary, /全部角色掉线/);
      assert.equal(state.decisions.length, 0);
      await engine.reconnect('product');
      assert.equal(connectionTests, 4);
      assert.equal(state.roleSnapshots[0].connection, 'online');
      assert.match(state.messages.at(-1)?.content ?? '', /连接成功/);
      assert.doesNotMatch(state.messages.at(-1)?.content ?? '', /连接测试成功/);
    } finally { engine.dispose(); }
  });
}

test('clarification pauses until answer; consensus requires coverage and can be cancelled', async () => {
  const state = meeting(); let speeches = 0, consensus = 0;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    const purpose = judgement(messages);
    if (purpose === 'hand') return { content: '{"raise":false}', thinking: '' };
    if (purpose === 'consensus') { consensus++; return proposal(); }
    if (purpose === 'vote') return vote();
    const content = ++speeches === 1 ? '请确认\n<clarification>{"question":"是否停机？","context":"迁移","options":["否"],"businessDecision":true,"blocking":true,"blockingReason":"全部方案依赖当前业务停机授权，无法延后或继续其他事项"}</clarification>' : '按不停止服务的方案推进。';
    request.onDelta(content); return { content, thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'waiting');
    assert.equal(consensus, 0); assert.ok(state.clarification);
    engine.clarify('不能停机'); await until(() => state.status === 'concluding');
    assert.equal(consensus, 1); assert.ok(state.roleIds.every(id => state.coveredRoleIds.includes(id)));
    assert.ok(state.autoEndAt); assert.deepEqual(state.decisions, ['不能停机']);
    engine.cancelEnd(); engine.pause();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(state.status, 'paused'); assert.equal(state.summary, '');
  } finally { engine.dispose(); }
});

test('reconnection tests the model and preserves pointer and FIFO without stealing speech', async () => {
  const state = meeting(); state.status = 'paused'; state.roleSnapshots[1].connection = 'offline'; state.pointer = 2;
  state.handQueue = [{ roleId: 'frontend', reason: 'first', sequence: 1 }];
  let tested = false;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => { tested = messages[0].content.includes('连接测试'); return { content: 'OK', thinking: '' }; }));
  try {
    await engine.reconnect('architect'); assert.ok(tested);
    assert.equal(state.roleSnapshots[1].connection, 'online'); assert.equal(state.pointer, 2);
    assert.deepEqual(state.handQueue.map(hand => hand.roleId), ['frontend']); assert.equal(state.status, 'paused');
  } finally { engine.dispose(); }
});

test('meeting contexts isolate material, memory and latest host input while retaining originals', () => {
  const first = meeting(); const second = meeting(); second.id = 'second';
  const original = 'FIRST-PRIVATE'.repeat(10_000);
  first.attachments = [{ id: 'a', name: 'secret.md', size: original.length, kind: 'md', text: original }]; first.memory = 'FIRST-MEMORY';
  second.messages.push({ id: 'h', kind: 'host', content: 'SECOND-INPUT', createdAt: 1 });
  const a = JSON.stringify(buildContext(first, first.roleSnapshots[0], [])); const b = JSON.stringify(buildContext(second, second.roleSnapshots[0], []));
  assert.ok(a.includes('FIRST-PRIVATE')); assert.ok(a.includes('FIRST-MEMORY')); assert.ok(!a.includes('SECOND-INPUT'));
  assert.ok(b.includes('SECOND-INPUT')); assert.ok(!b.includes('FIRST-PRIVATE')); assert.ok(!b.includes('FIRST-MEMORY'));
  assert.ok(a.length < 75_000); assert.equal(first.attachments[0].text, original);
});

test('meeting context declares the single active discussion item and initiator-controlled progression', () => {
  const state = meeting();
  state.discussionItems = [
    { id: 'item-1', title: '确定交付范围', status: 'active' },
    { id: 'item-4', title: '接口与数据设计', status: 'pending' },
  ];
  const context = JSON.stringify(buildContext(state, state.roleSnapshots[0], []));
  assert.match(context, /当前唯一讨论事项：第 1 项「确定交付范围」/);
  assert.match(context, /发起人控制事项推进/);
  assert.match(context, /普通发言中的事项编号、标题或模型判断不代表议题已切换/);
  assert.match(context, /不得自行把其他事项变成 active/);
});

test('meeting context keeps a complete medium XLSX feature list instead of sampling its middle rows', () => {
  const state = meeting();
  const rows = Array.from({ length: 194 }, (_, index) => `${index + 1}\t功能项 ${index + 1}\t${'需求说明'.repeat(30)}`).join('\n');
  assert.ok(rows.length > 24_000 && rows.length < 48_000);
  state.attachments = [{ id: 'features', name: '功能清单.xlsx', size: rows.length, kind: 'xlsx', text: rows }];

  const context = JSON.stringify(buildContext(state, state.roleSnapshots[0], []));

  assert.match(context, /51\\t功能项 51/);
  assert.match(context, /100\\t功能项 100/);
  assert.match(context, /194\\t功能项 194/);
  assert.doesNotMatch(context, /分块片段/);
});

test('hand-judge context omits large attachments and keeps recent discussion', () => {
  const state = meeting();
  state.attachments = [{ id: 'features', name: '功能清单.xlsx', size: 40_000, kind: 'xlsx', text: '附件正文'.repeat(10_000) }];
  state.memory = '当前记忆'.repeat(4_000);
  state.messages.push({ id: 'speech', kind: 'speech', roleId: state.roleIds[0], content: '当前发言内容', createdAt: 1 });
  const context = JSON.stringify(buildHandJudgeContext(state, state.roleSnapshots[0], []));
  assert.ok(context.length < 25_000);
  assert.match(context, /当前发言内容/);
  assert.doesNotMatch(context, /附件正文附件正文附件正文/);
});

test('attachments are parsed by the initiator before the first role speaks and shared in context', async () => {
  const state = meeting(); state.maxTurns = 1; state.attachments = [{ id: 'brief', name: '需求.md', size: 12, kind: 'md', text: '必须支持离线导出。' }];
  const calls: string[] = [];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    calls.push(messages[0].content);
    if (messages[0].content.includes('材料解析助手')) {
      request.onDelta('事实：材料要求支持离线导出。');
      return { content: '事实：材料要求支持离线导出。', thinking: '摘要' };
    }
    request.onDelta('基于会议基础信息，我建议先实现离线导出。');
    return { content: '基于会议基础信息，我建议先实现离线导出。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(state.briefingStatus, 'completed');
    assert.match(state.briefing!, /离线导出/);
    assert.equal(calls.length >= 2, true);
    assert.ok(calls[0].includes('材料解析助手'));
    assert.ok(calls[1].includes('发起人解析后的附件/图片内容'));
    assert.ok(calls[1].includes('离线导出'));
  } finally { engine.dispose(); }
});

test('attachment briefing keeps per-file progress for the解析详情 tabs', async () => {
  const state = meeting(); state.maxTurns = 1;
  state.attachments = [
    { id: 'brief-a', name: '需求.md', size: 8, kind: 'md', text: '需要支持导出。' },
    { id: 'brief-b', name: '风险.md', size: 8, kind: 'md', text: '需要支持回滚。' }
  ];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (messages[0].content.includes('材料解析助手')) {
      request.onDelta('已完成附件材料解析。');
      return { content: '已完成附件材料解析。', thinking: '' };
    }
    if (judgement(messages) === 'hand') return { content: '{"raise":false}', thinking: '' };
    request.onDelta('开始讨论。'); return { content: '开始讨论。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(state.briefingFiles?.map(file => [file.name, file.status]), [['需求.md', 'completed'], ['风险.md', 'completed']]);
    assert.ok(state.briefingFiles?.every(file => file.content));
  } finally { engine.dispose(); }
});

test('stopping attachment briefing marks it cancelled and pauses the meeting', async () => {
  const state = meeting(); state.attachments = [{ id: 'brief-stop', name: '需求.md', size: 8, kind: 'md', text: '需要支持导出。' }];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (messages[0].content.includes('材料解析助手')) { await blocked; return { content: '解析结果', thinking: '' }; }
    return { content: '不会进入正式讨论', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.briefingStatus === 'streaming');
    engine.stopBriefing();
    assert.equal(state.briefingStatus, 'cancelled');
    assert.equal(state.briefingFiles?.[0]?.status, 'cancelled');
    assert.equal(state.status, 'paused');
    assert.match(state.statusReason ?? '', /附件解析已停止/);
  } finally { release(); engine.dispose(); }
});

test('ending a meeting while briefing is active does not leave a streaming status', async () => {
  const state = meeting(); state.attachments = [{ id: 'brief-end', name: '需求.md', size: 8, kind: 'md', text: '需要支持导出。' }];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (messages[0].content.includes('材料解析助手')) { await blocked; return { content: '解析结果', thinking: '' }; }
    return { content: '纪要', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.briefingStatus === 'streaming');
    engine.end();
    assert.equal(state.briefingStatus, 'cancelled');
    assert.equal(state.briefingFiles?.[0]?.status, 'cancelled');
    assert.notEqual(state.briefingStatus, 'streaming');
  } finally { release(); engine.dispose(); }
});

test('starting briefing for one file preserves completed files and only parses the selected attachment', async () => {
  const state = meeting(); state.maxTurns = 1; state.status = 'paused';
  state.attachments = [
    { id: 'brief-done', name: '已完成.md', size: 8, kind: 'md', text: '已完成材料。' },
    { id: 'brief-retry', name: '待重试.md', size: 8, kind: 'md', text: '待重试材料。' }
  ];
  state.briefing = '## 已完成.md\n已完成解析结果'; state.briefingStatus = 'cancelled';
  state.briefingFiles = [
    { attachmentId: 'brief-done', name: '已完成.md', status: 'completed', content: '已完成解析结果' },
    { attachmentId: 'brief-retry', name: '待重试.md', status: 'cancelled', content: '', error: '上次停止' }
  ];
  let briefingInput = '';
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (messages[0].content.includes('材料解析助手')) {
      briefingInput = messages[1].content;
      request.onDelta('待重试材料解析结果。');
      return { content: '待重试材料解析结果。', thinking: '' };
    }
    return { content: '不会进入正式讨论', thinking: '' };
  }));
  try {
    engine.startBriefing(['brief-retry']);
    await until(() => state.briefingStatus === 'completed');
    assert.match(briefingInput, /待重试材料/);
    assert.doesNotMatch(briefingInput, /已完成材料/);
    assert.equal(state.briefingFiles?.find(file => file.attachmentId === 'brief-done')?.content, '已完成解析结果');
    assert.equal(state.briefingFiles?.find(file => file.attachmentId === 'brief-done')?.status, 'completed');
    assert.equal(state.briefingFiles?.find(file => file.attachmentId === 'brief-retry')?.status, 'completed');
  } finally { engine.dispose(); }
});

test('oversized attachments are parsed in complete ordered chunks and restart from chunk one on model failure', async () => {
  const state = meeting(); state.maxTurns = 6;
  const source = Array.from({ length: 360 }, (_, index) => `ROW-${String(index + 1).padStart(3, '0')}\t${'说明'.repeat(80)}`).join('\n');
  assert.ok(source.length > 48_000);
  state.attachments = [{ id: 'large-briefing', name: '完整清单.xlsx', size: source.length, kind: 'xlsx', text: source }];
  const parsed = new Map<string, { index: number; body: string }[]>();
  const events: string[] = [];
  const engine = new MeetingEngine(state, options(async (model, _key, messages, request) => {
    if (messages[0].content.includes('材料解析助手')) {
      const progress = messages[1].content.match(/解析进度：第 (\d+)\/(\d+) 块/);
      const marker = '分块正文：\n';
      assert.ok(progress && messages[1].content.includes(marker));
      const index = Number(progress[1]);
      const body = messages[1].content.slice(messages[1].content.indexOf(marker) + marker.length);
      const calls = parsed.get(model.id) ?? [];
      calls.push({ index, body }); parsed.set(model.id, calls);
      events.push(`${model.id}-${index}`);
      if (model.id === 'product' && index === 2) throw new ProviderError('TIMEOUT');
      request.onDelta(`${model.id} 已完成第 ${index}/${progress[2]} 块。`);
      return { content: `${model.id} 已完成第 ${index}/${progress[2]} 块。`, thinking: '' };
    }
    if (judgement(messages) === 'hand') return { content: '{"raise":false}', thinking: '' };
    if (judgement(messages) !== 'summary') events.push('speech'); request.onDelta('分块解析完成后开始讨论。');
    return { content: '分块解析完成后开始讨论。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(parsed.get('product')?.map(chunk => chunk.index), [1, 2]);
    assert.deepEqual(parsed.get('architect')?.map(chunk => chunk.index), [1, 2, 3]);
    assert.equal(parsed.get('architect')?.map(chunk => chunk.body).join(''), source);
    assert.deepEqual(events.slice(2, 6), ['architect-1', 'architect-2', 'architect-3', 'speech']);
    assert.equal(state.briefingStatus, 'completed');
    assert.doesNotMatch(state.briefing!, /product 已完成/);
    assert.match(state.briefing!, /完整清单\.xlsx 第 1\/3 块/);
    assert.match(state.briefing!, /完整清单\.xlsx 第 3\/3 块/);
  } finally { engine.dispose(); }
});

test('attachment briefing reports an explicit limit instead of silently dropping content beyond twenty chunks', async () => {
  const state = meeting(); state.maxTurns = 1;
  state.attachments = Array.from({ length: 5 }, (_, index) => ({
    id: `huge-${index}`, name: `超大材料-${index}.txt`, size: 120_000, kind: 'txt', text: String(index).repeat(120_000)
  }));
  let briefingCalls = 0;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (messages[0].content.includes('材料解析助手')) { briefingCalls++; return { content: '不应调用', thinking: '' }; }
    if (judgement(messages) === 'hand') return { content: '{"raise":false}', thinking: '' };
    request.onDelta('材料过大，先等待拆分。'); return { content: '材料过大，先等待拆分。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(briefingCalls, 0);
    assert.equal(state.briefingStatus, 'failed');
    assert.match(state.briefingError!, /超过单场最多 20 块/);
    assert.match(state.briefing!, /请拆分材料后重试/);
  } finally { engine.dispose(); }
});

test('attachment briefing retries another configured model after a timeout', async () => {
  const state = meeting(); state.maxTurns = 1; state.attachments = [{ id: 'brief-retry', name: '需求.xlsx', size: 50_000, kind: 'xlsx', text: '功能清单'.repeat(4_000) }];
  const briefingModels: string[] = [];
  const engine = new MeetingEngine(state, options(async (model, _key, messages, request) => {
    if (messages[0].content.includes('材料解析助手')) {
      briefingModels.push(model.id);
      if (briefingModels.length === 1) throw new ProviderError('TIMEOUT');
      assert.equal((request as { timeoutMs?: number }).timeoutMs, 300_000);
      assert.equal((request as { firstTokenTimeoutMs?: number }).firstTokenTimeoutMs, 90_000);
      assert.equal((request as { idleTimeoutMs?: number }).idleTimeoutMs, 60_000);
      request.onDelta('第二个模型完成附件解析。');
      return { content: '第二个模型完成附件解析。', thinking: '' };
    }
    if (judgement(messages) === 'hand') return { content: '{"raise":false}', thinking: '' };
    request.onDelta('根据解析结果继续讨论。');
    return { content: '根据解析结果继续讨论。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(briefingModels, ['product', 'architect']);
    assert.equal(state.briefingStatus, 'completed');
    assert.equal(state.briefingError, undefined);
    assert.match(state.briefing!, /第二个模型完成附件解析/);
  } finally { engine.dispose(); }
});

test('meeting context treats the briefing as shared evidence that roles may verify', () => {
  const state = meeting(); state.briefing = `待核实数据：转化率为 20%。${'解析内容'.repeat(7_000)}末块结论：需要逐项验收。`; state.briefingStatus = 'completed';
  const context = JSON.stringify(buildContext(state, state.roleSnapshots[0], []));
  assert.match(context, /会议全局提示词/);
  assert.match(context, /转化率为 20%/);
  assert.match(context, /末块结论：需要逐项验收/);
  assert.match(context, /质疑解析结果/);
  assert.match(context, /外部资料验证/);
});

test('turn budget closes automatically, and demo completes with explicit labels and material-specific stream', async () => {
  const state = meeting(); state.maxTurns = 1;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (judgement(messages) === 'hand') return { content: '{"raise":false}', thinking: '' };
    request.onDelta('done'); return { content: 'done', thinking: '' };
  }));
  try { engine.start(); await until(() => state.status === 'completed'); assert.equal(state.turn, 1); assert.match(state.summary, /发言/); }
  finally { engine.dispose(); }
  const demo = meeting(); demo.mode = 'demo'; demo.attachments = [{ id: 'a', name: '方案.md', size: 5, kind: 'md', text: '灰度发布' }];
  const demoEngine = new MeetingEngine(demo, options(async () => { throw new Error('demo must not call external provider'); }));
  try {
    demoEngine.start(); await until(() => demo.status === 'completed');
    assert.match(demo.messages[0].content, /体验模式/); assert.match(demo.messages[0].content, /数据库升级/); assert.match(demo.messages[0].content, /灰度发布/);
  } finally { demoEngine.dispose(); }
});

test('layered briefing keeps bounded layers and injects only the active topic detail', async () => {
  const state = meeting(); state.mode = 'demo';
  state.discussionItems = [];
  state.attachments = [{ id: 'layered', name: '议题.md', size: 80, kind: 'md', text: '范围与目标：先明确本次交付边界。\n\n风险与验收：列出回滚条件和验收口径。' }];
  const engine = new MeetingEngine(state, { ...options(async () => { throw new Error('demo must not call external provider'); }), onChange() { if (state.status === 'running' && state.turn === 1) engine.pause('测试观察点：模拟用户主动暂停'); } });
  try {
    engine.start(); await until(() => state.status === 'paused');
    const briefing = state.layeredBriefing;
    assert.ok(briefing);
    assert.ok(briefing.l0.length <= 50);
    assert.ok(briefing.l1.length >= 800 && briefing.l1.length <= 1500);
    assert.equal(briefing.topics.length, 2);
    const items = state.discussionItems ?? [];
    assert.deepEqual(items.map(item => item.status), ['active', 'pending', 'pending']);
    const activeTopic = briefing.topics.find(topic => topic.id === items[0]?.briefingTopicId);
    const pendingTopic = briefing.topics.find(topic => topic.id === items[1]?.briefingTopicId);
    assert.ok(activeTopic?.detail);
    assert.ok(activeTopic!.detail!.length >= 200 && activeTopic!.detail!.length <= 300);
    assert.equal(pendingTopic?.detail, undefined);
    const context = JSON.stringify(buildContext(state, state.roleSnapshots[0], []));
    assert.match(context, /L0 一句话摘要/);
    assert.match(context, /L1 会议简报/);
    assert.match(context, new RegExp(activeTopic!.detail!.slice(0, 24).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally { engine.dispose(); }
});

test('demo briefing keeps each attachment tab scoped to its own file', async () => {
  const state = meeting(); state.mode = 'demo';
  state.discussionItems = [];
  state.attachments = [
    { id: 'layered-a', name: '范围.md', size: 20, kind: 'md', text: '范围文件唯一内容：只讨论交付边界。' },
    { id: 'layered-b', name: '风险.md', size: 20, kind: 'md', text: '风险文件唯一内容：只讨论回滚条件。' }
  ];
  const engine = new MeetingEngine(state, options(async () => { throw new Error('demo must not call external provider'); }));
  try {
    engine.start(); await until(() => state.briefingStatus === 'completed');
    const files = state.briefingFiles ?? [];
    assert.equal(files.length, 2);
    assert.match(files[0].content, /范围文件唯一内容/);
    assert.doesNotMatch(files[0].content, /风险文件唯一内容/);
    assert.match(files[1].content, /风险文件唯一内容/);
    assert.doesNotMatch(files[1].content, /范围文件唯一内容/);
  } finally { engine.dispose(); }
});

test('formal turns remain cumulative with an extended cap and exclude failed speech records', async () => {
  const state = meeting(); state.maxTurns = 1; let failed = false;
  state.discussionItems = [{ id: 'final', title: '总结与成果交付', kind: 'synthesis', status: 'active' }];
  const engine = new MeetingEngine(state, options(async (model, _key, messages, request) => {
    if (judgement(messages) === 'consensus') return { content: '{"consensus":false}', thinking: '' };
    if (judgement(messages) === 'hand') return { content: '{"raise":false}', thinking: '' };
    if (model.id === 'product' && !failed) { failed = true; throw new ProviderError('BALANCE'); }
    request.onDelta('正式发言'); return { content: '正式发言', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(state.turn, 1);
    assert.equal(state.messages.filter(message => message.kind === 'speech').length, 2);
    engine.continue(); await until(() => state.status === 'completed' && state.turn === 2);
    assert.equal(state.turn, 2); assert.equal(state.maxTurns, 2); assert.equal(state.turnIncrement, 1);
    assert.equal(state.messages.filter(message => message.kind === 'speech').length, 3);
    assert.equal(state.messages.filter(message => message.kind === 'speech' && message.failed).length, 1);
  } finally { engine.dispose(); }
});

test('one failing role is skipped while the other roles continue until automatic resource closure', async () => {
  const state = meeting(); state.maxTurns = 2; const speakers: string[] = [];
  const engine = new MeetingEngine(state, options(async (model, _key, messages, request) => {
    if (judgement(messages) === 'consensus') return { content: '{"consensus":false}', thinking: '' };
    if (judgement(messages) === 'hand') return { content: '{"raise":false}', thinking: '' };
    if (judgement(messages) !== 'summary') speakers.push(model.id);
    if (model.id === 'product') throw new ProviderError('BALANCE');
    request.onDelta('仍可继续'); return { content: '仍可继续', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(speakers, ['product', 'architect', 'frontend']);
    assert.equal(state.roleSnapshots[0].connection, 'offline'); assert.ok(state.roleSnapshots.slice(1).every(role => role.connection === 'online'));
    assert.equal(state.turn, 2); assert.ok(state.messages.some(message => message.kind === 'system' && /余额/.test(message.content)));
  } finally { engine.dispose(); }
});

test('all explicit agreeing roles end at the turn limit even when vote wording differs', async () => {
  const state = meeting(); state.maxTurns = 3;
  const spoken: string[] = [];
  const engine = new MeetingEngine(state, options(async (model, _key, messages, request) => {
    const purpose = judgement(messages);
    if (purpose === 'hand') return { content: '{"raise":false}', thinking: '' };
    if (purpose === 'consensus') return proposal();
    if (purpose === 'vote') return { content: JSON.stringify({ agree: true, conclusion: '同意先灰度迁移，失败立即回滚，验证后扩容（' + model.id + '）', reason: '无新增异议' }), thinking: '' };
    if (purpose === 'summary') return { content: '所有角色支持灰度方案。', thinking: '' };
    spoken.push(model.id);
    request.onDelta('同意按候选方案推进。');
    return { content: '同意按候选方案推进。', thinking: '' };
  }));
  try {
    engine.start();
    await until(() => state.status === 'completed');
    assert.deepEqual(spoken, ['product', 'architect', 'frontend']);
    assert.equal(state.status, 'completed');
    assert.ok(state.summary.includes(CONCLUSION));
  } finally { engine.dispose(); }
});

test('consensus countdown produces minutes, retains history and supports continuing', async () => {
  const state = meeting();
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    const purpose = judgement(messages);
    if (purpose === 'hand') return { content: '{"raise":false}', thinking: '' };
    if (purpose === 'consensus') return proposal();
    if (purpose === 'vote') return vote();
    const content = purpose === 'summary' ? '决策：先灰度；分歧：未定时间；待办：负责人待确认。' : '同意灰度方案。';
    request.onDelta(content); return { content, thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.match(state.summary, /决策/); assert.equal(state.summaries.length, 1); assert.ok(state.endedAt);
    const count = state.messages.length; engine.continue(); engine.pause();
    assert.equal(state.status, 'paused'); assert.equal(state.endedAt, undefined); assert.ok(state.messages.length > count);
    assert.equal(state.summaries.length, 1);
  } finally { engine.dispose(); }
});

test('a cancelled minutes request cannot end a continued meeting', async () => {
  const state = meeting(); let release: (() => void) | undefined;
  let oldDelta: ((content: string) => void) | undefined; let oldSignal: AbortSignal | undefined;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (judgement(messages) === 'summary') {
      oldDelta = request.onDelta; oldSignal = request.signal; request.onDelta('保留的纪要片段');
      await new Promise<void>(resolve => { release = resolve; });
    }
    return { content: '过期纪要', thinking: '' };
  }));
  try {
    engine.end(); await until(() => !!release);
    const message = state.messages.find(item => item.kind === 'summary')!;
    engine.continue(); engine.pause(); oldDelta!('过期增量'); release!();
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(state.status, 'paused'); assert.equal(state.summary, ''); assert.equal(state.summaries.length, 0);
    assert.equal(oldSignal!.aborted, true); assert.equal(message.content, '保留的纪要片段');
    assert.equal(message.interrupted, true); assert.equal(message.streaming, false);
  } finally { engine.dispose(); }
});

test('time limit aborts active speech and completes without disconnecting models', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const state = meeting(); state.limitMinutes = 1;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (judgement(messages) === 'summary') return { content: '自动收尾', thinking: '' };
    request.onDelta('进行中');
    return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(new ProviderError('ABORTED')), { once: true }));
  }));
  try {
    engine.start(); t.mock.timers.tick(59_999); assert.equal(state.status, 'running');
    t.mock.timers.tick(1); for (let i = 0; i < 30; i++) await Promise.resolve();
    assert.equal(state.status, 'completed'); assert.match(state.summary, /时长/);
    assert.ok(state.roleSnapshots.every(role => role.connection === 'online')); assert.ok(!state.messages[0].streaming);
  } finally { engine.dispose(); }
});

test('production paragraph listeners enforce a five-second per-role minimum', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const state = meeting(); let emit: ((content: string) => void) | undefined;
  const judged = new Map<string, number[]>();
  const config = options(async (model, _key, messages, request) => {
    if (judgement(messages) === 'hand') {
      judged.set(model.id, [...(judged.get(model.id) ?? []), Date.now()]);
      return { content: '{"raise":false}', thinking: '' };
    }
    emit = request.onDelta;
    return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(new ProviderError('ABORTED')), { once: true }));
  });
  delete config.timings;
  const engine = new MeetingEngine(state, config);
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  try {
    engine.start(); assert.ok(emit); emit('第一段\n\n'); await flush();
    assert.equal([...judged.values()].flat().length, 2);
    emit('第二段\n\n'); await flush();
    t.mock.timers.tick(4_999); await flush(); assert.equal([...judged.values()].flat().length, 2);
    t.mock.timers.tick(1); await flush();
    assert.equal([...judged.values()].flat().length, 4);
    for (const times of judged.values()) assert.equal(times[1] - times[0], 5_000);
  } finally { engine.dispose(); }
});

test('a role reconnecting during consensus must speak before the meeting can conclude', async () => {
  const state = meeting(); state.roleSnapshots[2].connection = 'offline';
  let release: (() => void) | undefined; const spoken: string[] = [];
  const engine = new MeetingEngine(state, options(async (model, _key, messages, request) => {
    if (messages[0].content.includes('连接测试')) return { content: 'OK', thinking: '' };
    const purpose = judgement(messages);
    if (purpose === 'hand') return { content: '{"raise":false}', thinking: '' };
    if (purpose === 'consensus') {
      await new Promise<void>(resolve => { release = resolve; });
      return proposal();
    }
    spoken.push(model.id); request.onDelta('发言');
    if (model.id === 'frontend' && release) queueMicrotask(() => engine.pause());
    return { content: '发言', thinking: '' };
  }));
  try {
    engine.start(); await until(() => !!release);
    await engine.reconnect('frontend'); release!();
    await until(() => state.status === 'paused');
    assert.deepEqual(spoken, ['product', 'architect', 'frontend']); assert.equal(state.summary, '');
  } finally { engine.dispose(); }
});


test('live minutes stream into one message and persist only lifecycle changes', async () => {
  const state = meeting(); const changes: boolean[] = [];
  let emit: ((content: string, thinking?: string) => void) | undefined;
  let finish: ((result: { content: string; thinking: string }) => void) | undefined;
  const config = options(async (_model, _key, messages, request) => {
    assert.equal(judgement(messages), 'summary');
    emit = request.onDelta;
    return new Promise(resolve => { finish = resolve; });
  });
  config.onChange = persist => changes.push(persist);
  const engine = new MeetingEngine(state, config);
  try {
    engine.end();
    const summary = state.messages.find(message => message.kind === 'summary');
    assert.ok(summary); assert.equal(summary.streaming, true); assert.equal(summary.content, '');
    assert.equal(state.status, 'concluding'); assert.ok(emit); assert.ok(finish);
    const baseline = changes.length;
    emit('决策：'); emit('灰度发布。', '公开说明');
    assert.equal(summary.content, '决策：灰度发布。'); assert.equal(summary.thinking, '公开说明');
    assert.deepEqual(changes.slice(baseline), [false, false]);
    finish({ content: '决策：灰度发布。', thinking: '公开说明' });
    await until(() => state.status === 'completed');
    assert.equal(state.messages.filter(message => message.kind === 'summary').length, 1);
    assert.equal(state.messages.find(message => message.id === summary.id), summary);
    assert.equal(summary.streaming, false); assert.equal(summary.content, state.summary);
    assert.deepEqual(state.summaries, [summary.content]); assert.equal(changes.at(-1), true);
  } finally { engine.dispose(); }
});

test('cancelled minutes retain partial text and late callbacks cannot overwrite a retried summary', async () => {
  const state = meeting();
  const requests: { onDelta: (content: string) => void; signal: AbortSignal; finish: (result: { content: string; thinking: string }) => void }[] = [];
  const engine = new MeetingEngine(state, options(async (_model, _key, _messages, request) => {
    return new Promise(resolve => { requests.push({ ...request, finish: resolve }); });
  }));
  try {
    engine.end(); requests[0].onDelta('旧片段');
    const old = state.messages.find(message => message.kind === 'summary')!;
    engine.pause(); assert.equal(requests[0].signal.aborted, true);
    assert.equal(old.streaming, false); assert.equal(old.interrupted, true); assert.equal(old.content, '旧片段');
    engine.end(); requests[1].onDelta('新纪要');
    requests[0].onDelta('过期增量'); requests[0].finish({ content: '过期结果', thinking: '' });
    await Promise.resolve();
    assert.equal(old.content, '旧片段'); assert.equal(state.summary, ''); assert.equal(state.summaries.length, 0);
    requests[1].finish({ content: '新纪要', thinking: '' });
    await until(() => state.status === 'completed');
    assert.ok(state.summary.startsWith('## 参会成员及身份')); assert.ok(state.summary.includes('\n\n新纪要\n\n')); assert.match(state.summary, /尚未获得达到配置比例的明确同意/); assert.deepEqual(state.summaries, [state.summary]);
    assert.ok(state.roleSnapshots.every(role => role.connection === 'online'));
  } finally { engine.dispose(); }
});

test('failed live minutes replace unverified partial output with an honest local summary', async () => {
  const state = meeting();
  const engine = new MeetingEngine(state, options(async (_model, _key, _messages, request) => {
    request.onDelta('已整理的决策'); throw new ProviderError('AUTH');
  }));
  try {
    engine.end(); await until(() => state.status === 'completed');
    const summary = state.messages.find(message => message.kind === 'summary');
    assert.ok(summary); assert.doesNotMatch(summary.content, /已整理的决策/);
    assert.equal(summary.failed, undefined); assert.equal(summary.streaming, false);
    assert.match(summary.content, /纪要生成失败/); assert.match(state.summary, /纪要生成失败/);
    assert.match(state.summary, /本地记录/); assert.deepEqual(state.summaries, [state.summary]);
    assert.ok(state.roleSnapshots.every(role => role.connection === 'online'));
  } finally { engine.dispose(); }
});

test('the meeting time budget remains active during the consensus countdown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const state = meeting(); state.limitMinutes = 1; state.startedAt -= 59_000;
  const config = options(async (_model, _key, messages, request) => {
    if (judgement(messages) === 'hand') return { content: '{"raise":false}', thinking: '' };
    if (judgement(messages) === 'consensus') return proposal();
    if (judgement(messages) === 'vote') return vote();
    request.onDelta('同意。'); return { content: '同意。', thinking: '' };
  });
  config.timings = { handInterval: 0, countdown: 15_000 };
  const engine = new MeetingEngine(state, config);
  const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
  try {
    engine.start(); await flush(); assert.equal(state.status, 'concluding'); assert.ok(state.autoEndAt);
    t.mock.timers.tick(1_000); await flush();
    assert.equal(state.status, 'completed'); assert.match(state.summary, /时长/);
    assert.equal(state.autoEndAt, undefined);
    t.mock.timers.tick(15_000); await flush(); assert.equal(state.status, 'completed'); assert.match(state.summary, /时长/);
  } finally { engine.dispose(); }
});


test('live minutes persist the participant names and identities even when the model omits them', async () => {
  const state = meeting();
  state.roleSnapshots[0].name = 'PM'; state.roleSnapshots[0].title = '项目经理';
  state.roleSnapshots[1].name = '周序'; state.roleSnapshots[1].title = '架构师';
  state.roleSnapshots[1].connection = 'offline';
  const engine = new MeetingEngine(state, options(async () => ({ content: '决策：灰度发布。', thinking: '' })));
  try {
    engine.end(); await until(() => state.status === 'completed');
    assert.match(state.summary, /^## 参会成员及身份/);
    assert.ok(state.summary.includes('PM（项目经理）'));
    assert.ok(state.summary.includes('周序（架构师）'));
    assert.ok(state.summary.includes('发起人（用户）'));
    assert.equal(state.messages.find(message => message.kind === 'summary')?.content, state.summary);
    assert.deepEqual(state.summaries, [state.summary]);
  } finally { engine.dispose(); }
});

for (const mode of ['demo', 'live'] as const) {
  test(`${mode} local minutes include the participant roster without a model`, async () => {
    const state = meeting(); state.mode = mode;
    state.roleSnapshots[0].name = 'PM'; state.roleSnapshots[0].title = '项目经理';
    state.roleSnapshots.forEach(role => { role.connection = 'offline'; });
    const engine = new MeetingEngine(state, options(async () => { throw new Error('must not call model'); }));
    try {
      engine.end(); await until(() => state.status === 'completed');
      assert.match(state.summary, /^## 参会成员及身份/);
      assert.ok(state.summary.includes('PM（项目经理）'));
      assert.ok(state.summary.includes(mode === 'demo' ? '【体验模式纪要】' : '【本地记录汇总：未决事项不代表已通过】'));
    } finally { engine.dispose(); }
  });
}
