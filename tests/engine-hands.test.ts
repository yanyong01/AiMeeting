import test from 'node:test';
import assert from 'node:assert/strict';
import type { Meeting, RoleSnapshot } from '../src/shared/types';
import { DEFAULT_ROLES } from '../src/shared/defaults';
import { MeetingEngine, buildHandJudgeContext, type EngineOptions } from '../src/main/engine';
import { ProviderError } from '../src/main/provider';

function meeting(): Meeting {
  const roles: RoleSnapshot[] = DEFAULT_ROLES.slice(0, 3).map(role => ({ ...structuredClone(role), modelId: role.id, connection: 'online' }));
  return { id: 'hands', consensusThreshold: 1, title: '数据库升级', goal: '降低迁移风险', roleIds: roles.map(role => role.id), roleSnapshots: roles, attachments: [], messages: [], handQueue: [], clarification: null, decisions: [], summary: '', summaries: [], memory: '', status: 'running', mode: 'live', turn: 0, pointer: 0, version: 0, coveredRoleIds: [], maxTurns: 40, limitMinutes: 30, createdAt: Date.now(), updatedAt: Date.now(), startedAt: Date.now() };
}
function options(completion: NonNullable<EngineOptions['completion']>): EngineOptions {
  return { getModel: role => ({ id: role.id, name: role.name, baseUrl: 'https://unused.test/v1', model: 'mock', hasKey: true }), getKey: () => 'test-key', getSkills: () => [], onChange() {}, completion, timings: { handInterval: 0, countdown: 1 } };
}
function purpose(messages: { content: string }[]): string {
  const last = messages.at(-1)?.content ?? '';
  if (last.includes('正在发言的新段落')) return 'hand';
  if (last.includes('所有在线角色已回应')) return 'proposal';
  if (last.includes('逐一确认候选结论')) return 'vote';
  if (last.includes('请生成会议纪要')) return 'summary';
  return 'speech';
}
async function flush(): Promise<void> { for (let i = 0; i < 30; i++) await Promise.resolve(); }
async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('condition timed out'); await new Promise(resolve => setTimeout(resolve, 2)); }
}

test('long speeches bound each listener to two hand judgements while preserving the five-second interval', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const state = meeting(); const starts = new Map<string, number[]>(); let emit: ((text: string) => void) | undefined;
  const config = options(async (model, _key, messages, request) => {
    if (purpose(messages) === 'hand') {
      starts.set(model.id, [...(starts.get(model.id) ?? []), Date.now()]);
      return { content: '{"raise":false}', thinking: '' };
    }
    emit = request.onDelta;
    return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(new ProviderError('ABORTED')), { once: true }));
  });
  delete config.timings;
  const engine = new MeetingEngine(state, config);
  try {
    engine.start(); assert.ok(emit);
    for (let i = 0; i < 6; i++) { emit('新增证据段落' + i + '\n\n'); await flush(); t.mock.timers.tick(5_000); await flush(); }
    assert.equal([...starts.values()].flat().length, 4);
    for (const times of starts.values()) { assert.equal(times.length, 2); assert.ok(times[1] - times[0] >= 5_000); }
  } finally { engine.dispose(); }
});

for (const lateResult of ['raise', 'rate-limit'] as const) {
  test('an accepted hand cancels a slow listener and ignores its late ' + lateResult, async () => {
    const state = meeting(); let speeches = 0, secondStarted = false;
    let releaseSlow: (() => void) | undefined, releaseSpeech: (() => void) | undefined;
    let slowSignal: AbortSignal | undefined;
    const engine = new MeetingEngine(state, options(async (model, _key, messages, request) => {
      if (purpose(messages) === 'hand') {
        if (model.id === 'architect') return { content: '{"raise":true,"reason":"发现索引锁冲突风险"}', thinking: '' };
        if (!releaseSlow) {
          slowSignal = request.signal;
          return new Promise((resolve, reject) => { releaseSlow = () => lateResult === 'raise'
            ? resolve({ content: '{"raise":true,"reason":"迟到的补充证据"}', thinking: '' })
            : reject(new ProviderError('RATE_LIMIT')); });
        }
        return { content: '{"raise":false}', thinking: '' };
      }
      if (++speeches === 1) return { content: '讨论迁移准备工作。', thinking: '' };
      secondStarted = true;
      return new Promise(resolve => { releaseSpeech = () => resolve({ content: '架构风险说明。', thinking: '' }); });
    }));
    try {
      engine.start(); await until(() => secondStarted);
      assert.equal(slowSignal?.aborted, true);
      releaseSlow!(); await flush();
      assert.equal(state.handQueue.some(hand => hand.roleId === 'frontend'), false);
      assert.ok(state.roleSnapshots.every(role => role.connection === 'online'));
      assert.equal(state.messages.filter(message => message.kind === 'speech')[1].roleId, 'architect');
    } finally { engine.dispose(); releaseSlow?.(); releaseSpeech?.(); }
  });
}

test('no hand reply can delay base rotation by more than the three-second drain budget', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const state = meeting(); let speeches = 0; const signals: AbortSignal[] = [];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (purpose(messages) === 'hand') {
      signals.push(request.signal);
      return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(new ProviderError('ABORTED')), { once: true }));
    }
    if (++speeches === 1) return { content: '迁移准备情况。', thinking: '' };
    return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(new ProviderError('ABORTED')), { once: true }));
  }));
  try {
    engine.start(); await flush(); assert.equal(speeches, 1);
    t.mock.timers.tick(2_999); await flush(); assert.equal(speeches, 1);
    t.mock.timers.tick(1); await flush(); assert.equal(speeches, 2);
    assert.ok(signals.every(signal => signal.aborted));
    assert.ok(state.roleSnapshots.every(role => role.connection === 'online'));
  } finally { engine.dispose(); }
});

for (const reason of [
  '反对数据库迁移失败后自动回滚，需要人工审核。',
  '不建议数据库迁移失败后自动回滚，应先检查数据兼容性。',
  '建议数据库迁移失败后自动回滚，但新增的写入流量必须先冻结。',
  'I oppose automatic rollback after migration failure because it can lose new writes.'
]) {
  test('hand deduplication preserves a different claim: ' + reason, async () => {
    const state = meeting(); state.maxTurns = 1;
    const engine = new MeetingEngine(state, { ...options(async (_model, _key, messages) => purpose(messages) === 'hand'
      ? { content: JSON.stringify({ raise: true, reason }), thinking: '' }
      : { content: '建议数据库迁移失败后自动回滚。 I support automatic rollback after migration failure.', thinking: '' }), onChange() { if (state.status === 'running' && state.handQueue.length && state.turn === 1) engine.pause('测试观察点：模拟用户主动暂停'); } });
    try {
      engine.start(); await until(() => state.status === 'paused' || state.status === 'completed');
      assert.equal(state.handQueue.length, 1);
      assert.equal(state.handQueue[0].reason, reason);
    } finally { engine.dispose(); }
  });
}

test('a selected hand reason is passed to that formal speaker without leaking to the next speaker', async () => {
  const state = meeting(); state.maxTurns = 2;
  const reason = '新增证据：索引重建使峰值写入延迟增加80毫秒';
  state.handQueue = [{ roleId: 'architect', reason, sequence: 1 }];
  const contexts = new Map<string, string>();
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    if (purpose(messages) === 'hand') return { content: '{"raise":false}', thinking: '' };
    contexts.set(model.id, messages.at(-1)?.content ?? '');
    return { content: '正式评估迁移条件。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.ok(contexts.get('architect')?.includes(reason));
    assert.ok(contexts.get('architect')?.includes('本次举手理由'));
    assert.equal(contexts.get('product')?.includes(reason), false);
  } finally { engine.dispose(); }
});

test('hand context retains the full bounded global rules and explicitly names the active item', () => {
  const state = meeting();
  state.globalPrompt = '全局约束开始：' + '规则内容'.repeat(2_500) + '末尾约束：只能验证当前数据库迁移事项';
  state.discussionItems = [{ id: 'active', title: '数据库迁移', status: 'active' }, { id: 'next', title: '下季度预算', status: 'pending' }];
  const context = buildHandJudgeContext(state, state.roleSnapshots[1], []);
  assert.ok(context[0].content.includes(state.globalPrompt));
  assert.match(context[0].content, /当前唯一讨论事项：数据库迁移/);
  assert.doesNotMatch(context[0].content, /当前唯一讨论事项：下季度预算/);
});

for (const reason of [' \n\t ', '  验证新增索引锁风险  ']) {
  test('hand reasons are trimmed before validation and storage: ' + JSON.stringify(reason), async () => {
    const state = meeting(); state.maxTurns = 1;
    const engine = new MeetingEngine(state, { ...options(async (_model, _key, messages) => purpose(messages) === 'hand'
      ? { content: JSON.stringify({ raise: true, reason }), thinking: '' }
      : { content: '本次讨论迁移进度。', thinking: '' }), onChange() { if (state.status === 'running' && state.handQueue.length && state.turn === 1) engine.pause('测试观察点：模拟用户主动暂停'); } });
    try {
      engine.start(); await until(() => state.status === 'paused' || state.status === 'completed');
      assert.equal(state.handQueue.length, reason.trim() ? 1 : 0);
      if (reason.trim()) assert.equal(state.handQueue[0].reason, reason.trim());
    } finally { engine.dispose(); }
  });
}

test('advancing to the next agenda item releases the previous item hand-reason cache', async () => {
  const state = meeting(); state.maxTurns = 4;
  const reason = '核实跨区域故障演练的丢包数据';
  state.discussionItems = [{ id: 'first', title: '数据库迁移', status: 'active' }, { id: 'second', title: '缓存上线', status: 'pending' }];
  state.handQueue = [{ roleId: 'architect', reason, sequence: 1 }];
  const conclusion = '完成灰度数据核验后再执行数据库迁移。';
  const engine = new MeetingEngine(state, { ...options(async (_model, _key, messages) => {
    switch (purpose(messages)) {
      case 'hand': return { content: JSON.stringify({ raise: state.discussionItems?.some(item => item.id === 'second' && item.status === 'active'), reason }), thinking: '' };
      case 'proposal': return { content: JSON.stringify({ consensus: true, item: '数据库迁移', conclusion, hasNext: true, remainingItems: ['缓存上线'] }), thinking: '' };
      case 'vote': return { content: JSON.stringify({ agree: true, conclusion }), thinking: '' };
      default: return { content: '本轮只评估当前事项的交付要求。', thinking: '' };
    }
  }), onChange() { if (state.status === 'running' && state.handQueue.length && state.discussionItems?.some(item => item.id === 'second' && item.status === 'active')) engine.pause('测试观察点：模拟用户主动暂停'); } });
  try {
    engine.start(); await until(() => state.status === 'paused' || state.status === 'completed');
    assert.equal(state.discussionItems?.find(item => item.id === 'first')?.status, 'completed');
    assert.equal(state.handQueue.length, 1);
    assert.equal(state.handQueue[0].reason, reason);
  } finally { engine.dispose(); }
});

test('background rate limits keep roles online and skip retries for thirty seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const state = meeting(); let emit: ((text: string) => void) | undefined; const attempts = new Map<string, number>();
  const config = options(async (model, _key, messages, request) => {
    if (purpose(messages) === 'hand') { attempts.set(model.id, (attempts.get(model.id) ?? 0) + 1); throw new ProviderError('RATE_LIMIT'); }
    emit = request.onDelta;
    return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(new ProviderError('ABORTED')), { once: true }));
  });
  delete config.timings;
  const engine = new MeetingEngine(state, config);
  try {
    engine.start(); emit!('第一段证据\n\n'); await flush();
    assert.ok(state.roleSnapshots.every(role => role.connection === 'online'));
    assert.equal([...attempts.values()].flat().reduce((a,b) => a+b, 0), 2);
    t.mock.timers.tick(29_999); emit!('冷却期间新增证据\n\n'); await flush();
    assert.equal([...attempts.values()].reduce((a,b) => a+b, 0), 2);
    t.mock.timers.tick(1); emit!('冷却结束新增证据\n\n'); await flush();
    assert.equal([...attempts.values()].reduce((a,b) => a+b, 0), 4);
    assert.ok(state.roleSnapshots.every(role => role.connection === 'online'));
    assert.ok(state.messages.some(message => message.content.includes('举手判断遇到限流')));
  } finally { engine.dispose(); }
});

test('background authentication failures still disconnect the affected roles', async () => {
  const state = meeting(); state.maxTurns = 1;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'hand') throw new ProviderError('AUTH');
    if (purpose(messages) === 'proposal') return { content: '{"consensus":false}', thinking: '' };
    return { content: '本轮进行迁移评估。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(state.roleSnapshots.find(role => role.id === 'product')?.connection, 'online');
    assert.equal(state.roleSnapshots.find(role => role.id === 'architect')?.connection, 'offline');
  } finally { engine.dispose(); }
});

test('three failed candidates advance unresolved after focused supplements and explicit new evidence reopens discussion', async () => {
  const state = meeting(); let proposals = 0, ready = false; const laterContexts: string[] = [];
  state.discussionItems = [{ id: 'migration', title: state.title, status: 'active' }];
  const blocker = '缺少灰度流量与旧库延迟的对比数据'; const nextStep = '补齐灰度对比数据后给出迁移步骤';
  const conclusion = '灰度验证完成后执行迁移，异常立即回滚。';
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    switch (purpose(messages)) {
      case 'hand': return { content: '{"raise":false}', thinking: '' };
      case 'proposal': {
        proposals++;
        const active = state.discussionItems?.find(item => item.status === 'active');
        const candidate = { suggestion: conclusion, basis: '发起人补充的灰度对比数据', boundary: '只处理灰度迁移', acceptance: '偏差超过阈值即回滚' };
        return { content: JSON.stringify(ready ? { consensus: true, discussionItemId: active?.id, conclusion, candidate, artifacts: [{ name: '迁移方案.md', content: conclusion }] } : { consensus: false, reason: blocker, nextStep }), thinking: '' };
      }
      case 'vote': return { content: JSON.stringify({ agree: true, conclusion }), thinking: '' };
      case 'summary': return { content: conclusion, thinking: '' };
      default:
        if (proposals > 0) laterContexts.push(JSON.stringify(messages));
        return { content: '当前需要提供可验证的数据。', thinking: '' };
    }
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(state.turn, 6); assert.equal(proposals, 4);
    assert.match(state.summary, /连续 3 次共识检查/); assert.ok(state.summary.includes(blocker));
    assert.deepEqual(state.decisions, []);
    assert.ok(laterContexts.some(context => context.includes(blocker) && context.includes(nextStep)));
    ready = true; state.discussionItems![0].followUp!.change = '已补齐灰度对比数据，按新证据重新核验当前事项。';
    engine.continue(); await until(() => state.status === 'completed');
    assert.equal(proposals, 6); assert.equal(state.turn, 10); assert.match(state.decisions.join('\n'), /灰度验证完成后执行迁移/);
    assert.ok(state.discussionItems!.every(item => item.status === 'completed'));
    assert.ok(state.generatedAttachments?.length);
  } finally { engine.dispose(); }
});

test('repeated dissent finishes with the unresolved objection without falsely passing the vote', async () => {
  const state = meeting(); let proposals = 0, ballots = 0;
  state.discussionItems = [{ id: 'current', title: state.title, status: 'active' }];
  const conclusion = '直接迁移所有数据并开放写入。'; const objection = '迁移期间的新增写入尚未通过一致性校验';
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    switch (purpose(messages)) {
      case 'hand': return { content: '{"raise":false}', thinking: '' };
      case 'proposal': proposals++; return { content: JSON.stringify({ consensus: true, item: state.title, conclusion }), thinking: '' };
      case 'vote': ballots++; return { content: JSON.stringify({ agree: model.id !== 'architect', conclusion, reason: model.id === 'architect' ? objection : '' }), thinking: '' };
      default: return { content: '继续验证数据迁移条件。', thinking: '' };
    }
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(proposals, 2); assert.equal(ballots, 3); assert.equal(state.turn, 4);
    assert.match(state.summary, /未达成/); assert.ok(state.summary.includes(objection));
    assert.deepEqual(state.decisions, []);
    assert.equal(state.discussionItems?.find(item => item.voting)?.voting?.passed, false);
  } finally { engine.dispose(); }
});

test('advancing an item resets the stalled-round counter for the next item', async () => {
  const state = meeting(); const counts = new Map<string, number>();
  state.discussionItems = [{ id: 'first', title: '数据库迁移', status: 'active' }, { id: 'second', title: '缓存上线', status: 'pending' }];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    const title = state.discussionItems?.find(item => item.status === 'active')?.title ?? '';
    switch (purpose(messages)) {
      case 'hand': return { content: '{"raise":false}', thinking: '' };
      case 'proposal': {
        counts.set(title, (counts.get(title) ?? 0) + 1);
        return { content: JSON.stringify({ consensus: false, item: title, reason: '尚未形成可执行候选' }), thinking: '' };
      }
      case 'vote': assert.fail('无候选不得发起表决');
      case 'summary': return { content: '两个事项都尚未达成。', thinking: '' };
      default: return { content: '针对当前事项补充核验结果。', thinking: '' };
    }
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(state.status, 'completed'); assert.equal(state.turn, 12);
    assert.deepEqual([...counts.values()], [4, 4]); assert.equal(state.decisions.length, 0);
    assert.ok(state.discussionItems!.every(item => item.convergence?.failedRounds === 3 && item.convergence.focusedUsed));
  } finally { engine.dispose(); }
});
