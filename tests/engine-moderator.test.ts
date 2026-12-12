import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ROLES } from '../src/shared/defaults';
import type { Meeting, ModelConfig } from '../src/shared/types';
import { buildContext, MeetingEngine, type EngineOptions } from '../src/main/engine';
import { ProviderError } from '../src/main/provider';

const MODEL: ModelConfig = { id: 'default-host', name: '默认主持模型', baseUrl: 'https://unused.test/v1', model: 'host-model', hasKey: true };
const CONCLUSION = '先完成范围清单并按清单逐项验收。';
function meeting(): Meeting {
  const roles = DEFAULT_ROLES.slice(0, 2).map(role => ({ ...structuredClone(role), modelId: 'expert-' + role.id, connection: 'online' as const }));
  return { id: 'moderator-test', title: '交付评审', goal: '明确首期范围和验收', roleIds: roles.map(role => role.id), roleSnapshots: roles, attachments: [], messages: [], handQueue: [], clarification: null, decisions: [], discussionItems: [{ id: 'scope', title: '首期范围', status: 'active' }, { id: 'acceptance', title: '验收标准', status: 'pending' }], summary: '', summaries: [], memory: '', status: 'running', mode: 'live', turn: 0, pointer: 0, version: 0, coveredRoleIds: [], maxTurns: 1, limitMinutes: 30, createdAt: Date.now(), updatedAt: Date.now(), startedAt: Date.now(), consensusThreshold: 1 };
}
const result = (value: unknown) => ({ content: typeof value === 'string' ? value : JSON.stringify(value), thinking: '' });
const hosting = (messages: { content: string }[]) => messages[0]?.content.includes('你是代表会议发起人的 AI 主持人');
function ordinary(messages: { content: string }[]) {
  const last = messages.at(-1)?.content ?? '';
  if (messages[0]?.content.includes('议程规划助手')) return result({ item: '首期范围', remainingItems: ['验收标准'] });
  if (last.includes('正在发言的新段落')) return result({ raise: false });
  return result(last.includes('请生成会议纪要') ? '会议纪要：按已通过结论落实。' : '我建议依据材料明确边界及验证方式。');
}
function options(completion: NonNullable<EngineOptions['completion']>, extra: Partial<EngineOptions> = {}): EngineOptions {
  return { getModel: role => ({ ...MODEL, id: role.modelId }), getDefaultModel: () => MODEL, getKey: id => 'key-' + id, getSkills: () => [], onChange() {}, completion, timings: { handInterval: 0, countdown: 1, demoChunk: 0 }, ...extra };
}
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3_000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('condition timed out'); await new Promise(resolve => setTimeout(resolve, 2)); }
}
const hosts = (state: Meeting) => state.messages.filter(message => message.kind === 'moderator');

test('initiator streams with default model before experts without consuming formal turns', async () => {
  const state = meeting(); state.messages.push({ id: 'user', kind: 'host', content: '预算上限两万元', createdAt: Date.now() });
  const observed: string[] = [], calls: string[] = [];
  const engine = new MeetingEngine(state, options(async (model, key, messages, request) => {
    if (hosting(messages)) {
      calls.push('host'); assert.equal(model.id, MODEL.id); assert.equal(key, 'key-' + MODEL.id);
      const context = messages.map(message => message.content).join('\n');
      assert.match(context, /首期范围/); assert.match(context, /预算上限两万元/); assert.match(context, /专业判断/);
      request.onDelta('现在讨论'); await new Promise(resolve => setTimeout(resolve, 4)); request.onDelta('首期范围。');
      return result('现在讨论首期范围。');
    }
    if (!messages.at(-1)?.content.includes('正在发言的新段落')) {
      calls.push('expert'); assert.notEqual(model.id, MODEL.id);
      assert.ok(messages.some(message => message.content.includes('现在讨论首期范围。')));
    }
    return ordinary(messages);
  }, { onChange() { const m = hosts(state).at(-1); if (m?.streaming && state.turn === 0) observed.push(m.content); } }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(calls[0], 'host'); assert.ok(calls.includes('expert')); assert.ok(observed.includes('现在讨论'));
    assert.equal(hosts(state)[0].content, '现在讨论首期范围。'); assert.equal(hosts(state)[0].streaming, false); assert.equal(state.turn, 1);
    assert.equal(state.messages.filter(m => m.kind === 'host').length, 1);
    assert.match(buildContext(state, state.roleSnapshots[0], [])[0].content, /预算上限两万元/);
  } finally { engine.dispose(); }
});

test('hosting announces transitions after valid expert votes and closes after final item', async () => {
  const state = meeting(); state.maxTurns = 12; const phases: string[] = []; let proposal = 0;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (hosting(messages)) {
      const context = messages.at(-1)!.content; phases.push(context);
      if (context.includes('主持阶段：转场')) {
        assert.equal(state.discussionItems?.[0].status, 'completed'); assert.equal(state.discussionItems?.[1].status, 'active');
        assert.ok(state.discussionItems?.[0].voting?.passed); assert.deepEqual(state.decisions, [CONCLUSION]);
      }
      return result('请围绕当前事项提出证据，专业判断由对应角色负责。');
    }
    const last = messages.at(-1)?.content ?? '';
    if (last.includes('所有在线角色已回应')) { proposal++; return result({ consensus: true, item: proposal === 1 ? '首期范围' : '验收标准', conclusion: CONCLUSION, hasNext: proposal === 1, remainingItems: proposal === 1 ? ['验收标准'] : [] }); }
    if (last.includes('逐一确认候选结论')) return result({ agree: true, conclusion: CONCLUSION });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    for (const phase of ['开场', '收敛', '转场', '收尾']) assert.ok(phases.some(value => value.includes('主持阶段：' + phase)), phase);
    assert.equal(phases.filter(value => value.includes('主持阶段：转场')).length, 1);
    assert.equal(state.turn, 4); assert.ok(state.discussionItems?.every(item => item.status === 'completed'));
    assert.equal(state.roleIds.length, 2); assert.equal(state.discussionItems?.[0].voting?.votes.length, 2);
  } finally { engine.dispose(); }
});

test('failed voting gives moderator actual dissent and cannot advance agenda', async () => {
  const state = meeting(); state.maxTurns = 2; let dissentContext = '';
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    if (hosting(messages)) { if (messages.at(-1)!.content.includes('主持阶段：分歧')) dissentContext = messages.at(-1)!.content; return result('请补充验收样本依据。'); }
    const last = messages.at(-1)?.content ?? '';
    if (last.includes('所有在线角色已回应')) return result({ consensus: true, item: '首期范围', conclusion: CONCLUSION, hasNext: true, remainingItems: ['验收标准'] });
    if (last.includes('逐一确认候选结论')) return result({ agree: model.id === 'expert-product', conclusion: CONCLUSION, reason: '缺少验收样本依据' });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed'); assert.match(dissentContext, /缺少验收样本依据/);
    assert.equal(state.discussionItems?.[0].status, 'unresolved'); assert.equal(state.discussionItems?.[1].status, 'unresolved');
    assert.deepEqual(state.decisions, []); assert.equal(state.discussionItems?.[0].voting?.passed, false);
  } finally { engine.dispose(); }
});

test('off-topic speech triggers streamed hosting without changing active item', async () => {
  const state = meeting(); let redirected = false;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (hosting(messages)) { if (messages.at(-1)!.content.includes('主持阶段：纠偏')) { redirected = true; request.onDelta('请回到首期范围。'); } return result('请回到首期范围。'); }
    return result('我们先展开事项 2 验收标准。');
  }));
  try {
    engine.start(); await until(() => state.status === 'completed'); assert.ok(redirected);
    assert.equal(state.discussionItems?.[0].status, 'unresolved'); assert.equal(state.turn, 1);
    assert.ok(hosts(state).some(m => m.content === '请回到首期范围。'));
  } finally { engine.dispose(); }
});

test('pausing hosting aborts request and rejects late deltas and final content', async () => {
  const state = meeting(); let release!: () => void, stream!: (text: string) => void, signal!: AbortSignal;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (!hosting(messages)) return ordinary(messages);
    stream = request.onDelta; signal = request.signal; request.onDelta('开场');
    await new Promise<void>(resolve => { release = resolve; }); return result('迟到的主持结论');
  }));
  try {
    engine.start(); await until(() => !!release); engine.pause(); const before = structuredClone(state);
    stream('迟到增量'); release(); await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(signal.aborted); assert.deepEqual(state, before); assert.ok(hosts(state)[0].interrupted); assert.equal(state.turn, 0);
  } finally { release?.(); engine.dispose(); }
});

test('hosting errors fall back to local guidance and leave experts online', async () => {
  const state = meeting();
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (hosting(messages)) { request.onDelta('部分主持内容'); throw new ProviderError('TIMEOUT'); } return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed'); assert.match(state.messages.map(m => m.content).join('\n'), /主持.*超时/);
    assert.ok(hosts(state)[0].failed); assert.ok(state.roleSnapshots.every(role => role.connection === 'online')); assert.equal(state.turn, 1);
  } finally { engine.dispose(); }
});

test('missing default model falls back locally without borrowing expert model', async () => {
  const state = meeting(); let called = false;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => { called = true; return ordinary(messages); }, { getDefaultModel: () => undefined }));
  try {
    engine.start(); await until(() => state.status === 'completed'); assert.match(state.messages.map(m => m.content).join('\n'), /主持.*默认模型/);
    assert.equal(called, true); assert.equal(state.turn, 1); assert.ok(state.roleSnapshots.every(role => role.connection === 'online'));
  } finally { engine.dispose(); }
});

test('initial agenda uses same default model as visible hosting', async () => {
  const state = meeting(); state.discussionItems = []; const models: string[] = [];
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    if (messages[0]?.content.includes('议程规划助手')) models.push(model.id);
    return hosting(messages) ? result('当前唯一议题为首期范围。') : ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed'); assert.deepEqual(models, [MODEL.id]);
    assert.equal(hosts(state).length, 1); assert.equal(state.discussionItems?.[0].title, '首期范围');
  } finally { engine.dispose(); }
});

test('demo hosting streams locally and defers business clarification without waiting', async () => {
  const state = meeting(); state.mode = 'demo';
  const engine = new MeetingEngine(state, options(async () => { throw new Error('demo must not call provider'); }, { getDefaultModel: () => undefined }));
  try {
    engine.start(); await until(() => state.status === 'waiting' || state.status === 'completed');
    assert.ok(hosts(state).length); assert.match(hosts(state)[0].content, /体验模式/); assert.equal(state.status, 'completed');
    assert.equal(state.clarification, null); assert.equal(state.turn, 1); assert.equal(state.messages.filter(m => m.kind === 'host').length, 0);
  } finally { engine.dispose(); }
});

test('user interruption cancels old hosting and starts a new stream with the real instruction', async () => {
  const state = meeting(); let release!: () => void, lateDelta!: (text: string) => void, signal!: AbortSignal;
  const contexts: string[] = [];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (!hosting(messages)) return ordinary(messages);
    contexts.push(messages.at(-1)!.content);
    if (contexts.length === 1) {
      signal = request.signal; lateDelta = request.onDelta; request.onDelta('旧主持');
      await new Promise<void>(resolve => { release = resolve; }); return result('已取消的旧主持');
    }
    request.onDelta('根据新预算继续明确首期范围。'); return result('根据新预算继续明确首期范围。');
  }));
  try {
    engine.start(); await until(() => !!release); engine.interrupt('预算调整为一万元');
    await until(() => state.status === 'completed'); const before = structuredClone(state);
    lateDelta('迟到内容'); release(); await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(signal.aborted); assert.deepEqual(state, before); assert.equal(hosts(state).length, 2);
    assert.equal(hosts(state)[0].content, '旧主持'); assert.ok(hosts(state)[0].interrupted);
    assert.match(contexts[1], /预算调整为一万元/); assert.doesNotMatch(contexts[1], /旧主持/);
    assert.equal(state.messages.filter(message => message.kind === 'host').length, 1);
    const context = buildContext(state, state.roleSnapshots[0], []).map(message => message.content).join('\n');
    assert.match(context, /预算调整为一万元/); assert.doesNotMatch(context, /旧主持/);
  } finally { release?.(); engine.dispose(); }
});

test('missing default model during agenda preparation uses a minimal local agenda', async () => {
  const state = meeting(); state.discussionItems = []; let called = false;
  const engine = new MeetingEngine(state, options(async () => { called = true; return result('unexpected'); }, { getDefaultModel: () => undefined }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.match(state.messages.map(m => m.content).join('\n'), /主持.*默认模型/); assert.equal(called, true); assert.equal(state.discussionItems?.length, 2);
  } finally { engine.dispose(); }
});

test('moderator nomination takes priority over the rotating pointer and hand queue', async () => {
  const state = meeting();
  const [pm, security] = state.roleSnapshots;
  pm.name = 'PM'; pm.title = '项目经理';
  security.name = '顾慎'; security.title = '安全工程师';
  state.pointer = 1;
  state.handQueue.push({ roleId: security.id, reason: '补充安全风险', sequence: 1 });
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) =>
    hosting(messages) ? result('请PM先提交拆解草案，各专业角色核对依赖与遗漏。') : ordinary(messages)));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(state.messages.find(message => message.kind === 'speech')?.roleId, pm.id);
  } finally { engine.dispose(); }
});


test('moderator specifies a sequence once, then uncovered roles resume normal rotation', async () => {
  const state = meeting();
  const third = { ...structuredClone(DEFAULT_ROLES[2]), modelId: 'expert-third', connection: 'online' as const };
  state.roleSnapshots.push(third); state.roleIds.push(third.id);
  state.maxTurns = 3; state.pointer = 0;
  const [first, second] = state.roleSnapshots;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (hosting(messages)) return result(messages.at(-1)!.content.includes('主持阶段：开场')
      ? `请按专业分工展开。<speaker_order>{"roleIds":["${third.id}","${second.id}","${third.id}","unknown"]}</speaker_order>` : '请继续核对当前事项。');
    if (messages.at(-1)?.content.includes('所有在线角色已回应')) return result({ consensus: false, item: '首期范围', reason: '需要补充验证', remainingItems: ['验收标准'] });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(state.messages.filter(message => message.kind === 'speech').map(message => message.roleId), [third.id, second.id, first.id]);
    assert.ok(hosts(state).every(message => !message.content.includes('speaker_order')));
  } finally { engine.dispose(); }
});

test('offline nominations are skipped explicitly and remaining nominated roles retain order', async () => {
  const state = meeting(); const [offline, online] = state.roleSnapshots;
  offline.connection = 'offline';
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => hosting(messages)
    ? result(`请按专业分工展开。<speaker_order>{"roleIds":["${offline.id}","${online.id}"]}</speaker_order>`)
    : ordinary(messages)));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(state.messages.find(message => message.kind === 'speech')?.roleId, online.id);
    assert.ok(state.messages.some(message => message.kind === 'system' && message.content.includes('点名') && message.content.includes('掉线')));
  } finally { engine.dispose(); }
});

test('nominated covered roles speak before consensus and empty orders do not create speech loops', async () => {
  const state = meeting(); state.maxTurns = 1;
  state.coveredRoleIds = [...state.roleIds]; state.pointer = 1;
  let voted = false;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (hosting(messages)) return result(messages.at(-1)!.content.includes('主持阶段：开场')
      ? `请按专业分工展开。<speaker_order>{"roleIds":["${state.roleIds[0]}"]}</speaker_order>` : '请进入本阶段。<speaker_order>{"roleIds":[]}</speaker_order>');
    if (messages.at(-1)?.content.includes('所有在线角色已回应')) { voted = true; return result({ consensus: false, item: '首期范围', reason: '需要补充验证', remainingItems: ['验收标准'] }); }
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(state.messages.find(message => message.kind === 'speech')?.roleId, state.roleIds[0]);
    assert.equal(state.turn, 1); assert.ok(voted);
  } finally { engine.dispose(); }
});

test('off-topic correction can call an already covered role before moving to votes', async () => {
  const state = meeting(); state.maxTurns = 2;
  const [pm, other] = state.roleSnapshots;
  pm.name = 'PM'; pm.title = '项目经理';
  let speeches = 0, voted = false;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (hosting(messages)) return result(messages.at(-1)!.content.includes('主持阶段：纠偏') ? '请PM先补充当前事项的证据。' : '请围绕当前事项讨论。');
    const last = messages.at(-1)!.content;
    if (last.includes('正在发言的新段落')) return result({ raise: false });
    if (last.includes('所有在线角色已回应')) { voted = true; return result({ consensus: false, item: '首期范围', reason: '需要补充验证', remainingItems: ['验收标准'] }); }
    speeches++; return result(speeches === 1 ? '我们先展开事项 2 验收标准。' : '当前事项需要验证样本。');
  }));
  // 原有覆盖已包含另一角色，纠偏后必须再次让PM补证，再进行候选结论生成。
  state.coveredRoleIds = [other.id];
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(state.messages.filter(message => message.kind === 'speech').map(message => message.roleId), [pm.id, pm.id]);
    assert.ok(voted);
  } finally { engine.dispose(); }
});

test('new agenda item uses its own moderator order instead of the previous pointer', async () => {
  const state = meeting(); state.maxTurns = 3; let proposal = 0;
  const [first, second] = state.roleSnapshots;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    const last = messages.at(-1)!.content;
    if (hosting(messages)) return result(last.includes('主持阶段：转场')
      ? `下一项按安排展开。<speaker_order>{"roleIds":["${second.id}"]}</speaker_order>` : '请围绕当前事项讨论。');
    if (last.includes('所有在线角色已回应')) { proposal++; return result({ consensus: true, item: '首期范围', conclusion: CONCLUSION, hasNext: true, remainingItems: ['验收标准'] }); }
    if (last.includes('逐一确认候选结论')) return result({ agree: true, conclusion: CONCLUSION });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(proposal, 1);
    assert.deepEqual(state.messages.filter(message => message.kind === 'speech').map(message => message.roleId), [first.id, second.id, second.id]);
  } finally { engine.dispose(); }
});

test('interrupted moderator streams never commit late speaker orders or expose control tags', async () => {
  const state = meeting(); state.pointer = 0;
  let release!: () => void, stream!: (text: string) => void;
  let count = 0;
  const observed: string[] = [];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (!hosting(messages)) return ordinary(messages);
    count++;
    if (count === 1) {
      stream = request.onDelta;
      request.onDelta('旧主持安排。<speaker_');
      await new Promise<void>(resolve => { release = resolve; });
      return result(`旧主持安排。<speaker_order>{"roleIds":["${state.roleIds[1]}"]}</speaker_order>`);
    }
    const text = `新主持安排。<speaker_order>{"roleIds":["${state.roleIds[0]}"]}</speaker_order>`;
    for (const char of text) request.onDelta(char);
    return result(text);
  }, { onChange() { for (const message of hosts(state)) observed.push(message.content); } }));
  try {
    engine.start(); await until(() => !!release);
    engine.interrupt('按照最新范围继续');
    await until(() => state.status === 'completed');
    const snapshot = structuredClone(state);
    stream('order>{"roleIds":["unknown"]}</speaker_order>'); release();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(state, snapshot);
    assert.equal(state.messages.find(message => message.kind === 'speech')?.roleId, state.roleIds[0]);
    assert.ok(observed.every(text => !text.includes('<')));
  } finally { release?.(); engine.dispose(); }
});


test('convergence nomination is fulfilled before proposing a conclusion', async () => {
  const state = meeting(); state.maxTurns = 3;
  const [pm, other] = state.roleSnapshots;
  pm.name = 'PM'; pm.title = '项目经理';
  state.coveredRoleIds = [other.id];
  let convergence = 0, proposedAfter = 0;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    const last = messages.at(-1)!.content;
    if (hosting(messages)) {
      if (last.includes('主持阶段：收敛') && ++convergence === 1) return result('请PM先补充验收证据，再由安全工程师评审。');
      return result('请继续本阶段。<speaker_order>{"roleIds":[]}</speaker_order>');
    }
    if (last.includes('所有在线角色已回应')) {
      proposedAfter = state.turn;
      return result({ consensus: false, item: '首期范围', reason: '需继续核对', remainingItems: ['验收标准'] });
    }
    return ordinary(messages);
  }));
  other.title = '安全工程师';
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(state.messages.filter(message => message.kind === 'speech').map(message => message.roleId), [pm.id, pm.id, other.id]);
    assert.equal(proposedAfter, 3);
  } finally { engine.dispose(); }
});


for (const priority of ['hand', 'moderator'] as const) test(`${priority} priority preserves the configured order; failed rounds repeat only the blocker role`, async () => {
  const state = meeting(); state.maxTurns = 9;
  const third = { ...structuredClone(DEFAULT_ROLES[2]), modelId: 'expert-third', connection: 'online' as const };
  state.roleSnapshots.push(third); state.roleIds.push(third.id);
  const [first, second] = state.roleSnapshots;
  const originalOrder = [...state.roleIds];
  if (priority === 'hand') state.handQueue.push({ roleId: third.id, reason: '优先补充依赖', sequence: 1 });
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    const last = messages.at(-1)!.content;
    if (hosting(messages)) return result(priority === 'moderator' && last.includes('主持阶段：开场')
      ? `请按专业分工展开。<speaker_order>{"roleIds":["${third.id}","${second.id}"]}</speaker_order>` : '请继续当前事项。');
    if (last.includes('所有在线角色已回应')) return result({ consensus: false, item: '首期范围', reason: '需要补充验证', remainingItems: ['验收标准'] });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    const firstRound = priority === 'hand' ? [third.id, first.id, second.id] : [third.id, second.id, first.id];
    assert.deepEqual(state.messages.filter(message => message.kind === 'speech' && message.discussionItemId === 'scope').map(message => message.roleId), [...firstRound, firstRound.at(-1)!, firstRound.at(-1)!]);
    assert.deepEqual(state.roleIds, originalOrder);
    assert.equal(state.discussionItems?.[0].convergence?.focusedUsed, true);
    assert.ok(state.messages.some(message => message.kind === 'speech' && message.discussionItemId === 'acceptance'));
  } finally { engine.dispose(); }
});

test('after a hand-prioritized topic the next topic starts with the original first participant', async () => {
  const state = meeting(); state.maxTurns = 4;
  const third = { ...structuredClone(DEFAULT_ROLES[2]), modelId: 'expert-third', connection: 'online' as const };
  state.roleSnapshots.push(third); state.roleIds.push(third.id);
  state.handQueue.push({ roleId: third.id, reason: '优先补充依赖', sequence: 1 });
  const [first, second] = state.roleSnapshots;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    const last = messages.at(-1)!.content;
    if (hosting(messages)) return result('请继续当前事项。');
    if (last.includes('所有在线角色已回应')) return result({ consensus: true, item: '首期范围', conclusion: CONCLUSION, hasNext: true, remainingItems: ['验收标准'] });
    if (last.includes('逐一确认候选结论')) return result({ agree: true, conclusion: CONCLUSION });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(state.messages.filter(message => message.kind === 'speech').map(message => message.roleId), [third.id, first.id, second.id, first.id]);
  } finally { engine.dispose(); }
});

test('moderator keeps review stage boundaries and strict 80 percent rejection rule', async () => {
  const state = meeting(), contexts: string[] = [];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (hosting(messages)) { contexts.push(messages.map(message => message.content).join('\n')); return result('当前只评审本阶段方案，不把后续执行当作已经完成。'); }
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.ok(contexts.length > 0);
    for (const context of contexts) {
      assert.match(context, /区分方案评审、实现验收与实际发布/);
      assert.match(context, /不得编造实名、完成证据或授权/);
      assert.match(context, /严格超过80%/);
      assert.match(context, /恰好80%不否决/);
    }
  } finally { engine.dispose(); }
});
