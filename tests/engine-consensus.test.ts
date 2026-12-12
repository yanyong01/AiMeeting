import test from 'node:test';
import assert from 'node:assert/strict';
import type { Meeting, RoleSnapshot } from '../src/shared/types';
import { DEFAULT_ROLES } from '../src/shared/defaults';
import { buildContext, MeetingEngine, type EngineOptions } from '../src/main/engine';
import { ProviderError } from '../src/main/provider';

const CONCLUSION = '先对 5% 流量灰度发布；错误率超过 1% 立即回滚，验证通过后再扩大范围。';
function meeting(): Meeting {
  const roleSnapshots: RoleSnapshot[] = DEFAULT_ROLES.slice(0, 3).map(role => ({ ...structuredClone(role), modelId: role.id, connection: 'online' }));
  return { id: 'consensus-test', consensusThreshold: 1, title: '发布方案', goal: '形成可执行的发布决定', roleIds: roleSnapshots.map(role => role.id), roleSnapshots, attachments: [], messages: [], handQueue: [], clarification: null, decisions: [], summary: '', summaries: [], memory: '', status: 'running', mode: 'live', turn: 0, pointer: 0, version: 0, coveredRoleIds: [], maxTurns: 7, limitMinutes: 30, createdAt: Date.now(), updatedAt: Date.now(), startedAt: Date.now() };
}
function participants(count: number): Meeting {
  const state = meeting();
  state.roleSnapshots = Array.from({ length: count }, (_, index) => {
    const base = DEFAULT_ROLES[index % DEFAULT_ROLES.length];
    return { ...structuredClone(base), id: `role-${index + 1}`, name: `角色${index + 1}`, modelId: `role-${index + 1}`, connection: 'online' as const };
  });
  state.roleIds = state.roleSnapshots.map(role => role.id);
  state.consensusThreshold = 2 / 3;
  state.maxTurns = count;
  return state;
}
function purpose(messages: { content: string }[]): 'agenda' | 'hand' | 'proposal' | 'vote' | 'summary' | 'speech' {
  const last = messages.at(-1)?.content ?? '';
  if (messages[0]?.content.includes('议程规划助手')) return 'agenda';
  if (last.includes('正在发言的新段落')) return 'hand';
  if (last.includes('逐一确认候选结论')) return 'vote';
  if (last.includes('所有在线角色已回应')) return 'proposal';
  if (last.includes('请生成会议纪要')) return 'summary';
  return 'speech';
}
function result(value: unknown) { return { content: typeof value === 'string' ? value : JSON.stringify(value), thinking: '' }; }
function options(completion: NonNullable<EngineOptions['completion']>): EngineOptions {
  return { getModel: role => ({ id: role.id, name: role.name, baseUrl: 'https://unused.test/v1', model: 'mock', hasKey: true }), getKey: () => 'test-key', getSkills: () => [], onChange() {}, completion, timings: { handInterval: 0, countdown: 5, demoChunk: 0 } };
}
async function checkBallot(engine: MeetingEngine, state: Meeting) {
  state.coveredRoleIds = [...state.roleIds];
  return (engine as unknown as { consensus(role: RoleSnapshot, version: number, signal: AbortSignal): Promise<unknown> }).consensus(state.roleSnapshots[0], state.version, new AbortController().signal);
}
async function until(predicate: () => boolean, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('condition timed out'); await new Promise(resolve => setTimeout(resolve, 2)); }
}
const ordinary = (messages: { content: string }[]) => purpose(messages) === 'agenda' ? result({ item: '明确首期交付范围', remainingItems: ['制定验收标准'] }) : purpose(messages) === 'hand' ? result({ raise: false }) : result(purpose(messages) === 'summary' ? '会议纪要：安排验证，负责人待确认。' : '提出风险和建议，等待具体方案确认。');

test('a single role reporting consensus without a concrete conclusion cannot end the meeting', async () => {
  const state = meeting();
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => purpose(messages) === 'proposal' ? result({ consensus: true }) : ordinary(messages)));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(state.status, 'completed'); assert.match(state.summary, /发言|掉线/);
    assert.equal(state.decisions.length, 0); assert.match(state.summary, /待确认/); assert.equal(state.autoEndAt, undefined);
  } finally { engine.dispose(); }
});

test('every participant explicitly confirms the identical concrete conclusion and minutes retain it', async () => {
  const state = meeting(), voters: string[] = [];
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') {
      voters.push(model.id); assert.ok(messages.at(-1)!.content.includes(CONCLUSION));
      return result({ agree: true, conclusion: CONCLUSION });
    }
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(voters, state.roleIds);
    assert.ok(state.summary.includes(CONCLUSION));
    assert.ok(state.decisions.some(value => value.includes(CONCLUSION)));
    assert.equal(state.messages.find(message => message.kind === 'summary')!.content, state.summary);
    assert.deepEqual(state.summaries, [state.summary]);
    for (const role of state.roleSnapshots) assert.ok(state.summary.includes(role.name));
  } finally { engine.dispose(); }
});

test('confirmed agenda items advance and later conflicts replace the prior decision', async () => {
  const state = meeting(); state.maxTurns = 20; state.discussionItems = [{ id: 'first', title: '灰度发布范围', status: 'active' }, { id: 'second', title: '回滚演练与验收', status: 'pending' }];
  const revised = '改为先完成回滚演练，再按 1% 流量灰度验证，异常立即停止。';
  let proposals = 0; const proposalContexts: string[] = [];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') {
      proposals++;
      proposalContexts.push(messages[0].content);
      return result({ consensus: true, conclusion: proposals === 1 ? CONCLUSION : revised, hasNext: proposals === 1, revisesDecision: proposals === 2 ? CONCLUSION : undefined });
    }
    if (purpose(messages) === 'vote') {
      const conclusion = proposals === 1 ? CONCLUSION : revised;
      return result({ agree: true, conclusion });
    }
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(proposals, 2);
    assert.ok(proposalContexts[1].includes(`已确认决策：${CONCLUSION}`));
    assert.deepEqual(state.decisions, [revised]);
    assert.ok(state.summary.includes(revised));
  } finally { engine.dispose(); }
});

test('discussion items persist numbered progress and results across agenda advancement', async () => {
  const state = meeting(); state.maxTurns = 20; state.discussionItems = [{ id: 'first', title: '灰度发布范围', status: 'active' }, { id: 'second', title: '回滚演练与验收', status: 'pending' }];
  const secondConclusion = '回滚演练通过后才允许扩大灰度范围，并保留异常立即停止条件。';
  let proposals = 0;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') {
      proposals++;
      return result(proposals === 1
        ? { consensus: true, item: '灰度发布范围', conclusion: CONCLUSION, hasNext: true, remainingItems: ['回滚演练与验收'] }
        : { consensus: true, item: '回滚演练与验收', conclusion: secondConclusion, hasNext: false, remainingItems: [] });
    }
    if (purpose(messages) === 'vote') return result({ agree: true, conclusion: proposals === 1 ? CONCLUSION : secondConclusion });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(state.discussionItems?.map(item => ({ title: item.title, status: item.status, result: item.result })), [
      { title: '灰度发布范围', status: 'completed', result: CONCLUSION },
      { title: '回滚演练与验收', status: 'completed', result: secondConclusion }
    ]);
  } finally { engine.dispose(); }
});

test('ordinary speech mentioning a later item does not change the initiator-controlled active item', async () => {
  const state = meeting(); state.maxTurns = 1; state.discussionItems = [
    { id: 'item-1', title: '事项 1：交付范围', status: 'active' },
    { id: 'item-4', title: '事项 4：接口设计', status: 'pending' },
  ];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'hand') return result({ raise: false });
    return result('当前先讨论事项 1；事项 4 的接口设计可以稍后再展开。');
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(state.discussionItems![0].status, 'unresolved');
    assert.equal(state.discussionItems![1].status, 'unresolved');
    assert.ok(state.messages.some(message => message.kind === 'system' && message.content.includes('请停止展开其他事项')));
  } finally { engine.dispose(); }
});

for (const consensus of [true, false]) {
  test(`a consensus response for a later item is rejected before agenda synchronization (consensus=${consensus})`, async () => {
    const state = meeting(); state.maxTurns = 10; state.discussionItems = [
      { id: 'item-1', title: '事项 1：交付范围', status: 'active' },
      { id: 'item-4', title: '事项 4：接口设计', status: 'pending' },
    ];
    let votes = 0;
    const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
      if (purpose(messages) === 'proposal') return result({ consensus, item: '事项 4：接口设计', conclusion: '不应执行', hasNext: true, remainingItems: [] });
      if (purpose(messages) === 'vote') { votes++; return result({ agree: true, conclusion: '不应执行' }); }
      return ordinary(messages);
    }));
    try {
      await checkBallot(engine, state);
      assert.equal(votes, 0);
      assert.equal(state.discussionItems![0].status, 'active');
      assert.equal(state.discussionItems![1].status, 'pending');
      assert.deepEqual(state.decisions, []);
      assert.ok(state.messages.some(message => message.kind === 'system' && message.content.includes('已拒绝模型切换事项')));
    } finally { engine.dispose(); }
  });
}

test('confirmed decisions stay separate from the discussion agenda', async () => {
  const state = meeting(); state.maxTurns = 20; state.decisions = ['历史已确认结论'];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, item: '当前待讨论事项', conclusion: CONCLUSION, hasNext: false, remainingItems: [] });
    if (purpose(messages) === 'vote') return result({ agree: true, conclusion: CONCLUSION });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(state.discussionItems?.map(item => item.title), ['当前待讨论事项']);
    assert.deepEqual(state.decisions, ['历史已确认结论', CONCLUSION]);
  } finally { engine.dispose(); }
});

test('new meetings generate the initial discussion agenda before the first formal speech', async () => {
  const state = meeting(); state.discussionItems = []; state.maxTurns = 6;
  const calls: string[] = [];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    const prompt = messages.at(-1)?.content ?? '';
    calls.push(purpose(messages) === 'speech' ? 'speech' : prompt);
    if (messages[0].content.includes('议程规划助手')) return result({ item: '确定首期交付范围', remainingItems: ['明确验收标准', '安排后续实施计划'] });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(state.discussionItems?.map(item => ({ title: item.title, status: item.status })), [
      { title: '确定首期交付范围', status: 'unresolved' },
      { title: '明确验收标准', status: 'unresolved' },
      { title: '安排后续实施计划', status: 'unresolved' },
      { title: '总结与成果交付：汇总以上所有事项，核对原始会议目标', status: 'incomplete' }
    ]);
    assert.ok(calls[0].includes('会议标题：发布方案'));
    assert.equal(calls[1], 'speech');
    assert.equal(state.messages.find(message => message.kind === 'speech')?.discussionItemId, state.discussionItems?.[0].id);
  } finally { engine.dispose(); }
});

test('initial agenda generation uses extended model timeouts for large meeting context', async () => {
  const state = meeting(); state.discussionItems = []; state.maxTurns = 6;
  let request: { timeoutMs?: number; firstTokenTimeoutMs?: number; idleTimeoutMs?: number } | undefined;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, input) => {
    if (purpose(messages) === 'agenda') {
      request = input;
      return result({ item: '明确首期交付范围', remainingItems: [] });
    }
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(
      {
        timeoutMs: request?.timeoutMs,
        firstTokenTimeoutMs: request?.firstTokenTimeoutMs,
        idleTimeoutMs: request?.idleTimeoutMs,
      },
      { timeoutMs: 180_000, firstTokenTimeoutMs: 90_000, idleTimeoutMs: 60_000 },
    );
    assert.match(state.summary, /发言/);
  } finally { engine.dispose(); }
});

test('turn budget closes before starting the next agenda item', async () => {
  const state = meeting(); state.maxTurns = 3; state.discussionItems = [
    { id: 'first', title: '明确交付范围', status: 'active' },
    { id: 'second', title: '制定验收标准', status: 'pending' }
  ];
  let proposals = 0;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') {
      proposals++;
      const active = state.discussionItems!.find(item => item.status === 'active')!;
      return result({ consensus: true, item: active.title, conclusion: `第${proposals}项交付范围和验收标准`, hasNext: true, remainingItems: ['制定验收标准'] });
    }
    if (purpose(messages) === 'vote') return result({ agree: true, conclusion: `第${proposals}项交付范围和验收标准` });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(state.turn, 3);
    assert.equal(proposals, 1);
    assert.equal(state.discussionItems![0].status, 'completed');
    assert.equal(state.discussionItems![1].status, 'unresolved');
    assert.equal(state.discussionItems![1].voting, undefined);
    assert.match(state.summary, /发言/);
  } finally { engine.dispose(); }
});

for (const outcome of ['dissent', 'different conclusion', 'missing response'] as const) {
  test(`${outcome} counts as dissent or abstention according to the response`, async () => {
    const state = meeting(); let rejectedAttempts = 0;
    const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
      if (purpose(messages) === 'proposal') return result({ consensus: true, conclusion: CONCLUSION });
      if (purpose(messages) === 'vote') {
        if (model.id === state.roleIds[1]) {
          rejectedAttempts++;
          if (outcome === 'missing response') throw new ProviderError('AUTH');
          return result({ agree: outcome !== 'dissent', conclusion: outcome === 'different conclusion' ? '直接全量发布。' : CONCLUSION, reason: '回滚条件需要验证' });
        }
        return result({ agree: true, conclusion: CONCLUSION });
      }
      return ordinary(messages);
    }));
    try {
      engine.start(); await until(() => state.status === 'paused' || state.status === 'completed');
      assert.equal(state.status, 'completed');
      if (outcome === 'missing response') assert.match(state.summary, /弃权：1/);
      else { assert.equal(state.decisions.length, 0); assert.match(state.summary, /待确认/); }
      assert.equal(state.autoEndAt, undefined); assert.ok(rejectedAttempts > 0);
      if (outcome === 'missing response') {
        assert.equal(rejectedAttempts, 1); assert.equal(state.roleSnapshots[1].connection, 'offline');
        assert.equal(state.roleSnapshots[2].connection, 'online');
      } else assert.ok(state.messages.some(message => /回滚条件需要验证|结论不一致/.test(message.content)));
    } finally { engine.dispose(); }
  });
}

test('an offline participant abstains while the valid votes can unanimously approve', async () => {
  const state = meeting(); state.roleSnapshots[1].connection = 'offline'; let votes = 0;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') { votes++; return result({ agree: true, conclusion: CONCLUSION }); }
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'paused' || state.status === 'completed');
    assert.equal(state.status, 'completed'); assert.equal(votes, 2);
    assert.match(state.summary, /2\/2（有效票）；弃权：1/);
  } finally { engine.dispose(); }
});

test('a vote requiring a host decision waits for clarification and repeats all confirmations afterwards', async () => {
  const state = meeting(); state.maxTurns = 20; let clarified = false; const voters: string[] = [];
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') {
      voters.push(model.id);
      if (!clarified) return result({ agree: false, conclusion: CONCLUSION, clarification: { blocking: true, blockingReason: '当前所有可行方案都依赖此业务授权，无法安全延后或继续其他事项', question: '是否接受灰度期间短暂停机？', context: '需要发起人确认业务窗口', options: ['不允许停机', '允许维护窗口'] } });
      return result({ agree: true, conclusion: CONCLUSION });
    }
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'waiting' || state.status === 'completed');
    assert.equal(state.status, 'waiting'); assert.match(state.clarification!.question, /停机/);
    assert.equal(state.autoEndAt, undefined); assert.equal(state.summary, '');
    voters.length = 0; clarified = true; engine.clarify('不允许停机');
    await until(() => state.status === 'completed');
    assert.deepEqual(voters, state.roleIds); assert.ok(state.summary.includes(CONCLUSION));
  } finally { engine.dispose(); }
});

test('a proposal may request a host decision instead of fabricating a conclusion', async () => {
  const state = meeting();
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: false, clarification: { blocking: true, blockingReason: '当前所有可行方案都依赖此业务授权，无法安全延后或继续其他事项', question: '灰度还是全量？', context: '成本与进度取舍', options: ['灰度', '全量'] } });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status !== 'running');
    assert.equal(state.status, 'waiting'); assert.equal(state.clarification!.question, '灰度还是全量？');
    assert.equal(state.autoEndAt, undefined);
  } finally { engine.dispose(); }
});

test('a non-business proposal decision stays with the professional roles', async () => {
  const state = meeting(); state.roleIds = [state.roleIds[0]]; state.roleSnapshots = [state.roleSnapshots[0]]; state.maxTurns = 1;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: false, clarification: { question: '采用哪种数据库索引实现？', context: '这是架构取舍，不是业务决策。', options: ['B-tree', 'Hash'], businessDecision: false } });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(state.clarification, null);
    assert.match(state.messages.map(message => message.content).join('\n'), /非业务决策请求/);
  } finally { engine.dispose(); }
});

test('role context explicitly limits host decisions to business tradeoffs', () => {
  const state = meeting();
  const context = JSON.stringify(buildContext(state, state.roleSnapshots[0], []));
  assert.match(context, /发起人只对业务目标、范围、优先级、预算/);
  assert.match(context, /非业务问题不得请求发起人代为决定/);
});

test('a persisted non-business clarification cannot be answered by the host', () => {
  const state = meeting();
  state.clarification = { id: 'technical', roleId: state.roleIds[0], question: '采用哪种缓存实现？', context: '架构决策', options: ['LRU'], businessDecision: false };
  const engine = new MeetingEngine(state, options(async () => ordinary([])));
  try { assert.throws(() => engine.clarify('使用 LRU'), /非业务事项由专业角色决定/); }
  finally { engine.dispose(); }
});

test('a late agreement after host interruption cannot approve the old conclusion', async () => {
  const state = meeting(); let release: (() => void) | undefined; let oldSignal: AbortSignal | undefined;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') {
      oldSignal = request.signal;
      await new Promise<void>(resolve => { release = resolve; });
      return result({ agree: true, conclusion: CONCLUSION });
    }
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => !!release || state.status === 'completed');
    assert.ok(release); engine.interrupt('停止灰度方案，重新讨论'); engine.pause();
    release!(); await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(oldSignal!.aborted, true); assert.equal(state.status, 'paused');
    assert.equal(state.summary, ''); assert.equal(state.autoEndAt, undefined);
    assert.ok(!state.decisions.some(value => value.includes(CONCLUSION)));
  } finally { engine.dispose(); }
});

test('losing a participant during the countdown triggers automatic revalidation before completion', async () => {
  const state = meeting();
  const config = options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') return result({ agree: true, conclusion: CONCLUSION });
    return ordinary(messages);
  });
  config.timings!.countdown = 50;
  const engine = new MeetingEngine(state, config);
  try {
    engine.start(); await until(() => state.status === 'concluding');
    state.roleSnapshots[1].connection = 'offline';
    await until(() => state.status === 'completed');
    assert.match(state.summary, /弃权：1/); assert.equal(state.decisions.length, 1); assert.equal(state.autoEndAt, undefined);
  } finally { engine.dispose(); }
});

test('the host can end without unanimity and minutes explicitly record the missing consensus', async () => {
  const state = meeting(); state.roleSnapshots[1].connection = 'offline';
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => ordinary(messages)));
  try {
    engine.end(); await until(() => state.status === 'completed');
    assert.match(state.summary, /未达成全体共识|尚未获得.*明确同意/);
    assert.ok(!state.decisions.some(value => value.includes(CONCLUSION)));
  } finally { engine.dispose(); }
});


test('changing a candidate after dissent requires fresh confirmations from every participant', async () => {
  const state = meeting(); state.maxTurns = 20;
  const revised = '先在隔离环境完成回滚演练，再对 1% 流量灰度验证，通过后扩大。';
  let proposals = 0; const votes: { id: string; conclusion: string }[] = [];
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, conclusion: ++proposals === 1 ? CONCLUSION : revised });
    if (purpose(messages) === 'vote') {
      const conclusion = proposals === 1 ? CONCLUSION : revised;
      votes.push({ id: model.id, conclusion });
      return result({ agree: proposals > 1 || model.id !== state.roleIds[1], conclusion, reason: '先验证回滚流程' });
    }
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(votes.filter(vote => vote.conclusion === revised).map(vote => vote.id), state.roleIds);
    assert.ok(state.summary.includes(revised)); assert.ok(!state.decisions.includes(CONCLUSION));
    const final = state.messages.filter(message => message.kind === 'system' && message.content.startsWith('所有参与角色明确同意的最终结论：'));
    assert.equal(final.length, 1); assert.ok(final[0].content.includes(revised));
  } finally { engine.dispose(); }
});

test('new host materials cancel the countdown and require all roles to confirm a revised conclusion', async () => {
  const state = meeting(); state.maxTurns = 20;
  const revised = '先根据新增回滚方案完成演练，验证通过后再灰度发布。';
  let added = false; const voters: string[] = [];
  const config = options(async (model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, conclusion: added ? revised : CONCLUSION });
    if (purpose(messages) === 'vote') {
      voters.push(model.id);
      if (added) assert.ok(messages[0].content.includes('必须先完成回滚演练'));
      return result({ agree: true, conclusion: added ? revised : CONCLUSION });
    }
    return ordinary(messages);
  });
  config.timings!.countdown = 30;
  const engine = new MeetingEngine(state, config);
  try {
    engine.start(); await until(() => state.status === 'concluding');
    const version = state.version;
    added = true;
    engine.interrupt('请结合新增材料继续讨论。', [{ id: 'rollback', name: '回滚.md', size: 24, kind: 'md', text: '必须先完成回滚演练' }]);
    assert.ok(state.version > version);
    assert.equal(state.messages.find(message => message.kind === 'host')!.content, '请结合新增材料继续讨论。');
    assert.equal(state.attachments[0].name, '回滚.md');
    await until(() => state.status === 'completed');
    assert.deepEqual(voters, [...state.roleIds, ...state.roleIds]);
    assert.deepEqual(state.decisions, [revised]); assert.ok(state.summary.includes(revised));
  } finally { engine.dispose(); }
});

test('an unanswered confirmation is aborted by the time budget without becoming consent', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const state = meeting(); state.limitMinutes = 1;
  let signal: AbortSignal | undefined;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') {
      signal = request.signal;
      assert.equal(request.timeoutMs, 90_000);
      return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(new ProviderError('ABORTED')), { once: true }));
    }
    return ordinary(messages);
  }));
  try {
    engine.start(); for (let i = 0; i < 60; i++) await Promise.resolve();
    assert.ok(signal); assert.equal(state.status, 'running');
    t.mock.timers.tick(60_000); for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(signal.aborted, true); assert.equal(state.status, 'completed'); assert.match(state.summary, /时长/);
    assert.equal(state.decisions.length, 0); assert.match(state.summary, /待确认/); assert.equal(state.autoEndAt, undefined);
    assert.ok(state.roleSnapshots.every(role => role.connection === 'online'));
  } finally { engine.dispose(); }
});

test('a malformed vote cannot count as agreement or disconnect an unrelated speaker', async () => {
  const state = meeting(); let attempts = 0;
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') {
      if (model.id === state.roleIds[1]) { attempts++; return result({ agree: 'true', conclusion: CONCLUSION }); }
      return result({ agree: true, conclusion: CONCLUSION });
    }
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(attempts, 1); assert.equal(state.roleSnapshots[1].connection, 'offline');
    assert.equal(state.roleSnapshots[2].connection, 'online'); assert.match(state.summary, /2\/2（有效票）；弃权：1/);
  } finally { engine.dispose(); }
});

test('a participant with a missing snapshot is retained as an abstention', async () => {
  const state = meeting(); state.roleSnapshots.pop(); let votes = 0;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') { votes++; return result({ agree: true, conclusion: CONCLUSION }); }
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(votes, 2); assert.match(state.summary, /角色掉线或缺失，视为弃权/);
  } finally { engine.dispose(); }
});

test('demo confirmation records and its concrete conclusion are explicitly labelled as simulated', async () => {
  const state = meeting(); state.mode = 'demo'; state.maxTurns = 20;
  const engine = new MeetingEngine(state, options(async () => { throw new Error('demo must not call a provider'); }));
  try {
    engine.start();
    await until(() => state.status === 'completed', 6_000);
    const confirmations = state.messages.filter(message => message.content.startsWith('【体验模式模拟确认】'));
    assert.deepEqual(confirmations.map(message => message.roleId), state.roleIds);
    assert.equal(state.discussionItems?.at(-1)?.status, 'completed');
    assert.equal(state.generatedAttachments?.length ?? 0, 0);
    assert.match(state.summary, /体验模式模拟结论/); assert.match(state.summary, /全体共识结论/);
  } finally { engine.dispose(); }
});


test('failed minutes retain the verified conclusion in local fallback without new votes', async () => {
  const state = meeting(); let summaries = 0, votes = 0;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages, request) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') { votes++; return result({ agree: true, conclusion: CONCLUSION }); }
    if (purpose(messages) === 'summary' && ++summaries === 1) { request.onDelta('纪要片段'); throw new ProviderError('AUTH'); }
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    const failed = state.messages.find(message => message.kind === 'summary')!;
    assert.equal(failed.failed, undefined); assert.match(failed.content, /本地记录/); assert.ok(failed.content.includes(CONCLUSION));
    assert.equal(summaries, 1);
    assert.ok(state.summary.includes(CONCLUSION)); assert.match(state.summary, /全体共识结论/);
    assert.deepEqual(state.decisions, [CONCLUSION]); assert.equal(votes, state.roleIds.length);
  } finally { engine.dispose(); }
});

for (const [count, agreeing, threshold, passed] of [[3, 2, undefined, true], [3, 1, undefined, false], [4, 2, undefined, false], [4, 3, undefined, true], [3, 2, 1, false], [4, 2, 0.5, false]] as const) {
  test(`ratio vote: ${agreeing}/${count} at ${threshold ?? 'default'} ${passed ? 'passes' : 'fails'} and retains dissent`, async () => {
    const state = meeting(); delete state.consensusThreshold;
    state.discussionItems = [{ id: 'ratio-item', title: state.title, status: 'active' }];
    if (threshold !== undefined) state.consensusThreshold = threshold;
    if (count === 4) {
      const extra = { ...structuredClone(DEFAULT_ROLES[3]), modelId: DEFAULT_ROLES[3].id, connection: 'online' as const };
      state.roleSnapshots.push(extra); state.roleIds.push(extra.id);
    }
    state.maxTurns = count;
    const voters: string[] = [];
    const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
      if (purpose(messages) === 'proposal') return result({ consensus: true, item: state.title, conclusion: CONCLUSION });
      if (purpose(messages) === 'vote') {
        voters.push(model.id);
        return result({ agree: state.roleIds.indexOf(model.id) < agreeing, conclusion: CONCLUSION, reason: '需要补充回滚演练证据' });
      }
      return ordinary(messages);
    }));
    try {
      engine.start(); await until(() => state.status === 'completed' || state.status === 'paused');
      assert.deepEqual(voters, state.roleIds);
      assert.equal(state.status, 'completed');
      const voting = state.discussionItems?.find(item => item.voting)?.voting;
      assert.equal(voting?.threshold, threshold === undefined ? 2 / 3 : Math.max(2 / 3, threshold));
      assert.equal(voting?.votes.filter(vote => vote.agree).length, agreeing);
      assert.ok(state.messages.some(message => message.content.includes('需要补充回滚演练证据')));
      if (passed) {
        assert.ok(state.decisions.includes(CONCLUSION));
        assert.match(state.summary, /不同意见/); assert.match(state.summary, /需要补充回滚演练证据/);
        assert.ok(state.summary.includes(state.roleSnapshots.at(-1)!.name));
      } else { assert.equal(state.decisions.length, 0); assert.equal(state.discussionItems?.some(item => item.status === 'completed'), false); }
    } finally { engine.dispose(); }
  });
}

test('ratio vote collects every vote after the first role dissents', async () => {
  const state = meeting(); state.consensusThreshold = 2 / 3;
  state.discussionItems = [{ id: 'ratio-item', title: state.title, status: 'active' }];
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, item: state.title, conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') return result({ agree: model.id !== state.roleIds[0], conclusion: CONCLUSION, reason: '首位角色保留反对意见' });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.match(state.summary, /首位角色保留反对意见/);
    assert.equal(state.discussionItems?.[0].voting?.votes.length, 3);
  } finally { engine.dispose(); }
});

for (const count of [3, 4]) {
  test(`offline participants abstain with two valid yes votes out of ${count} participants`, async () => {
    const state = meeting(); state.consensusThreshold = 2 / 3; state.maxTurns = 4;
    if (count === 4) {
      const extra = { ...structuredClone(DEFAULT_ROLES[3]), modelId: DEFAULT_ROLES[3].id, connection: 'offline' as const };
      state.roleSnapshots.push(extra); state.roleIds.push(extra.id);
    }
    state.roleSnapshots[2].connection = 'offline';
    state.discussionItems = [{ id: 'offline-item', title: state.title, status: 'active' }];
    const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
      if (purpose(messages) === 'proposal') return result({ consensus: true, item: state.title, conclusion: CONCLUSION });
      if (purpose(messages) === 'vote') return result({ agree: true, conclusion: CONCLUSION });
      return ordinary(messages);
    }));
    try {
      engine.start(); await until(() => state.status === 'completed' || state.status === 'paused');
      assert.equal(state.status, 'completed');
      {
        const voting = state.discussionItems![0].voting!;
        assert.equal(voting.votes.length, count); assert.equal(voting.votes.filter(vote => vote.agree).length, 2);
        assert.equal(voting.votes[2].agree, false); assert.equal(voting.votes[2].abstained, true); assert.match(state.summary, /角色掉线或缺失，视为弃权/);
      }
    } finally { engine.dispose(); }
  });
}

for (const response of ['malformed', 'different conclusion'] as const) {
  test(`a ${response} vote remains unconfirmed when the other two roles approve`, async () => {
    const state = meeting(); state.consensusThreshold = 2 / 3;
    state.discussionItems = [{ id: 'unconfirmed-item', title: state.title, status: 'active' }];
    const alternative = '立即全量上线，不保留回滚机制。';
    const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
      if (purpose(messages) === 'proposal') return result({ consensus: true, item: state.title, conclusion: CONCLUSION });
      if (purpose(messages) === 'vote') {
        if (model.id === state.roleIds[2]) return result({ agree: response === 'malformed' ? 'true' : true, conclusion: alternative });
        return result({ agree: true, conclusion: CONCLUSION });
      }
      return ordinary(messages);
    }));
    try {
      engine.start(); await until(() => state.status === 'completed');
      assert.deepEqual(state.discussionItems![0].voting!.votes.map(vote => vote.agree), [true, true, false]);
      if (response === 'malformed') { assert.match(state.summary, /2\/2（有效票）；弃权：1/); assert.equal(state.discussionItems![0].voting!.votes[2].abstained, true); }
      else assert.ok(state.summary.includes(alternative));
      assert.match(state.summary, /事项通过结论/);
    } finally { engine.dispose(); }
  });
}

test('all item dissent survives agenda advancement and failed minutes local fallback', async () => {
  const state = meeting(); state.consensusThreshold = 2 / 3; state.maxTurns = 9;
  state.discussionItems = [{ id: 'scope', title: '发布范围', status: 'active' }, { id: 'check', title: '验收安排', status: 'pending' }];
  const second = '由测试角色完成回滚演练并记录验收证据。';
  let summaries = 0, votes = 0;
  const engine = new MeetingEngine(state, options(async (model, _key, messages, request) => {
    const first = state.discussionItems![0].status === 'active';
    if (purpose(messages) === 'proposal') return result({ consensus: true, item: first ? '发布范围' : '验收安排', conclusion: first ? CONCLUSION : second, hasNext: first, remainingItems: first ? ['验收安排'] : [] });
    if (purpose(messages) === 'vote') {
      votes++;
      return result({ agree: model.id !== state.roleIds[0], conclusion: first ? CONCLUSION : second, reason: first ? '首项异议：先补齐观察窗口' : '次项异议：验收记录需要双人复核' });
    }
    if (purpose(messages) === 'summary' && ++summaries === 1) { request.onDelta('已整理部分'); throw new ProviderError('AUTH'); }
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(state.discussionItems!.map(item => item.status), ['completed', 'completed']);
    const failed = state.messages.find(message => message.kind === 'summary')!;
    assert.equal(failed.failed, undefined); assert.match(failed.content, /首项异议：先补齐观察窗口/); assert.match(failed.content, /次项异议：验收记录需要双人复核/);
    assert.equal(summaries, 1);
    assert.match(state.summary, /首项异议：先补齐观察窗口/); assert.match(state.summary, /次项异议：验收记录需要双人复核/);
    assert.deepEqual(state.decisions, [CONCLUSION, second]); assert.equal(votes, 6);
  } finally { engine.dispose(); }
});

for (const abstention of ['offline', 'malformed'] as const) {
  test(`${abstention} abstention excludes one vote but does not hide an explicit dissent`, async () => {
    const state = meeting(); state.consensusThreshold = 2 / 3; state.maxTurns = 3;
    state.discussionItems = [{ id: 'abstention', title: state.title, status: 'active' }];
    if (abstention === 'offline') state.roleSnapshots[2].connection = 'offline';
    const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
      if (purpose(messages) === 'proposal') return result({ consensus: true, item: state.title, conclusion: CONCLUSION });
      if (purpose(messages) === 'vote') return result({ agree: model.id === state.roleIds[2] ? 'invalid' : model.id === state.roleIds[0], conclusion: CONCLUSION, reason: '明确反对：回滚尚未演练' });
      return ordinary(messages);
    }));
    try {
      engine.start(); await until(() => state.status === 'completed');
      const voting = state.discussionItems![0].voting!;
      assert.equal(voting.passed, false); assert.equal(voting.votes.filter(vote => !vote.abstained).length, 2);
      assert.equal(voting.votes.filter(vote => vote.agree).length, 1); assert.equal(voting.votes[1].abstained, undefined);
      assert.equal(state.decisions.length, 0);
      engine.end(); await until(() => state.status === 'completed');
      assert.match(state.summary, /1\/2（有效票）；弃权：1/); assert.match(state.summary, /明确反对：回滚尚未演练/);
    } finally { engine.dispose(); }
  });
}

test('all malformed votes abstain and cannot approve a discussion item', async () => {
  const state = meeting(); state.consensusThreshold = 2 / 3;
  state.discussionItems = [{ id: 'all-abstain', title: state.title, status: 'active' }];
  let votes = 0;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, item: state.title, conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') { votes++; return result({ agree: 'invalid', conclusion: CONCLUSION }); }
    return ordinary(messages);
  }));
  try {
    await checkBallot(engine, state);
    assert.equal(votes, 3); assert.equal(state.decisions.length, 0); assert.equal(state.discussionItems![0].status, 'active');
    assert.equal(state.summary, ''); assert.equal(state.autoEndAt, undefined);
  } finally { engine.dispose(); }
});


test('ordinary failure below two-thirds keeps the current item and does not advance', async () => {
  const state = participants(4);
  state.discussionItems = [{ id: 'first', title: '当前事项', status: 'active' }, { id: 'second', title: '下一事项', status: 'pending' }];
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, item: '当前事项', conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') return result({ agree: state.roleIds.indexOf(model.id) < 2, conclusion: CONCLUSION, reason: '需要补充验证证据' });
    return ordinary(messages);
  }));
  try {
    await checkBallot(engine, state);
    assert.deepEqual(state.discussionItems!.map(item => item.status), ['active', 'pending']);
    assert.equal(state.discussionItems![0].voting?.passed, false);
    assert.equal(state.discussionItems![0].rejectionReason, undefined);
    assert.deepEqual(state.decisions, []);
  } finally { engine.dispose(); }
});

test('exactly 80 percent explicit dissent is not rejection and does not advance', async () => {
  const state = participants(5);
  state.discussionItems = [{ id: 'first', title: '当前事项', status: 'active' }, { id: 'second', title: '下一事项', status: 'pending' }];
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, item: '当前事项', conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') return result({ agree: model.id === state.roleIds[0], conclusion: CONCLUSION, reason: '明确反对当前方案' });
    return ordinary(messages);
  }));
  try {
    await checkBallot(engine, state);
    assert.deepEqual(state.discussionItems!.map(item => item.status), ['active', 'pending']);
    assert.equal(state.discussionItems![0].rejectionReason, undefined);
    assert.equal(state.discussionItems![0].voting?.passed, false);
    assert.deepEqual(state.decisions, []);
    assert.ok(state.messages.some(message => message.content.includes('当前事项未通过')));
    assert.ok(!state.messages.some(message => message.content.includes('当前事项被否决')));
  } finally { engine.dispose(); }
});

test('more than 80 percent explicit dissent rejects and advances without a decision or artifacts', async () => {
  const state = participants(6);
  state.discussionItems = [
    { id: 'first', title: '当前事项', status: 'active', convergence: { supplementalTurns: 0, supplementalBatches: 0, failedRounds: 0 } },
    { id: 'second', title: '下一事项', status: 'pending' },
    { id: 'final', title: '总结与成果交付', kind: 'synthesis', status: 'pending' }
  ];
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, item: '当前事项', conclusion: CONCLUSION, artifacts: [{ name: '候选.md', content: '否决时不得保存' }] });
    if (purpose(messages) === 'vote') return result({ agree: model.id === state.roleIds[0], conclusion: CONCLUSION, reason: `反对原因-${model.id}` });
    return ordinary(messages);
  }));
  try {
    await checkBallot(engine, state);
    assert.deepEqual(state.discussionItems!.map(item => item.status), ['rejected', 'active', 'pending']);
    assert.equal(state.discussionItems![0].voting?.passed, false);
    assert.match(state.discussionItems![0].rejectionReason!, /角色2：反对原因-role-2/);
    assert.match(state.discussionItems![0].rejectionReason!, /角色6：反对原因-role-6/);
    assert.equal(state.discussionItems![0].convergence?.failedRounds, 0);
    assert.deepEqual(state.decisions, []);
    assert.equal(state.generatedAttachments, undefined);
    assert.equal(state.status, 'running');
  } finally { engine.dispose(); }
});

test('rejecting the last ordinary item activates the fixed synthesis before pausing', async () => {
  const state = participants(3);
  state.discussionItems = [
    { id: 'ordinary', title: '最后普通事项', status: 'active' },
    { id: 'final', title: '总结与成果交付', kind: 'synthesis', status: 'pending' }
  ];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, item: '最后普通事项', conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') return result({ agree: false, conclusion: CONCLUSION, reason: '普通事项被明确否决' });
    return ordinary(messages);
  }));
  try {
    await checkBallot(engine, state);
    assert.deepEqual(state.discussionItems!.map(item => item.status), ['rejected', 'active']);
    assert.equal(state.discussionItems![1].kind, 'synthesis');
    assert.deepEqual(state.decisions, []);
  } finally { engine.dispose(); }
});

test('a single explicit dissent is 100 percent and rejects the item', async () => {
  const state = participants(1);
  state.discussionItems = [{ id: 'only', title: '唯一事项', status: 'active' }];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, item: '唯一事项', conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') return result({ agree: false, conclusion: CONCLUSION, reason: '唯一角色明确反对' });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(state.discussionItems![0].status, 'rejected');
    assert.match(state.discussionItems![0].rejectionReason!, /唯一角色明确反对/);
    assert.deepEqual(state.decisions, []);
    assert.match(state.summary, /否决原因/);
  } finally { engine.dispose(); }
});

test('all explicit abstentions neither pass nor reject and keep the agenda active', async () => {
  const state = participants(3);
  state.discussionItems = [{ id: 'first', title: '当前事项', status: 'active' }, { id: 'second', title: '下一事项', status: 'pending' }];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, item: '当前事项', conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') return result({ agree: false, abstained: true, conclusion: CONCLUSION, reason: '材料不足，选择弃权' });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.deepEqual(state.discussionItems!.map(item => item.status), ['unresolved', 'unresolved']);
    assert.equal(state.discussionItems![0].voting?.passed, false);
    assert.ok(state.discussionItems![0].voting?.votes.every(vote => vote.abstained));
    assert.equal(state.discussionItems![0].rejectionReason, undefined);
    assert.deepEqual(state.decisions, []);
  } finally { engine.dispose(); }
});

test('a persistently rejected final revises until the hard stop and continue retains rejection history', async () => {
  const state = participants(3);
  state.decisions = ['已通过的前序结论'];
  state.discussionItems = [
    { id: 'ordinary', title: '前序事项', status: 'completed', result: '已通过的前序结论' },
    { id: 'final', title: '总结与成果交付', kind: 'synthesis', status: 'active' }
  ];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, item: '总结与成果交付', conclusion: '被否决的总结候选', hasNext: false, remainingItems: [], artifacts: [{ name: '总结候选.md', content: '否决时不得保存' }] });
    if (purpose(messages) === 'vote') return result({ agree: false, conclusion: '被否决的总结候选', reason: '总结遗漏关键风险' });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    const final = state.discussionItems![1];
    assert.equal(final.status, 'incomplete');
    assert.ok(final.mergedItems?.some(record => record.status === 'rejected' && /总结遗漏关键风险/.test(record.rejectionReason ?? '')));
    assert.equal(state.generatedAttachments, undefined);
    assert.deepEqual(state.decisions, ['已通过的前序结论']);
    assert.match(state.summary, /交付未完成/);
    engine.continue();
    assert.equal(final.status, 'active');
    assert.equal(final.result, undefined);
    assert.equal(final.rejectionReason, undefined);
    assert.equal(final.mergedItems?.[0].status, 'rejected');
    assert.equal(final.mergedItems?.[0].voting?.passed, false);
    assert.match(final.mergedItems?.[0].rejectionReason!, /总结遗漏关键风险/);
    engine.pause();
  } finally { engine.dispose(); }
});

test('approval messages do not repeat the candidate conclusion', async () => {
  const state = meeting();
  state.discussionItems = [{ id: 'concise', title: state.title, status: 'active' }];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, item: state.title, conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') return result({ agree: true, conclusion: CONCLUSION, reason: CONCLUSION });
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    for (const role of state.roleSnapshots) {
      const messages = state.messages.filter(message => message.kind === 'system' && message.roleId === role.id);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].content, role.name + '：同意');
    }
    assert.ok(state.messages.some(message => message.content.startsWith('候选结论（') && message.content.includes(CONCLUSION)));
    assert.ok(state.summary.includes(CONCLUSION));
    assert.ok(state.discussionItems[0].voting!.votes.every(vote => vote.agree));
  } finally { engine.dispose(); }
});

for (const abstained of [false, true]) {
  for (const reason of ['缺少回滚演练证据', '  ']) {
    test(`${abstained ? 'abstention' : 'dissent'} keeps its reason or marks it missing: ${JSON.stringify(reason)}`, async () => {
      const state = meeting(); state.consensusThreshold = 2 / 3;
      state.discussionItems = [{ id: 'reason', title: state.title, status: 'active' }];
      const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
        if (purpose(messages) === 'proposal') return result({ consensus: true, item: state.title, conclusion: CONCLUSION });
        if (purpose(messages) === 'vote') {
          assert.match(messages.at(-1)!.content, /不同意.*弃权.*原因/);
          return result({ agree: model.id !== state.roleIds[2], abstained: model.id === state.roleIds[2] && abstained, conclusion: CONCLUSION, reason });
        }
        return ordinary(messages);
      }));
      try {
        engine.start(); await until(() => state.status === 'completed');
        const voting = state.discussionItems[0].voting!;
        const vote = voting.votes.find(value => value.roleId === state.roleIds[2])!;
        const expected = reason.trim() || (abstained ? '未提供弃权原因' : '未提供不同意原因');
        assert.equal(vote.agree, false); assert.equal(!!vote.abstained, abstained); assert.equal(vote.reason, expected);
        assert.ok(state.messages.some(message => message.content.includes(expected)));
        assert.ok(state.summary.includes(expected));
        assert.ok(state.summary.includes(abstained ? '2/2（有效票）；弃权：1' : '2/3（有效票）；弃权：0'));
        assert.ok(state.roleSnapshots.every(role => role.connection === 'online'));
      } finally { engine.dispose(); }
    });
  }
}

for (const dissentCount of [6, 7]) {
  test(dissentCount + ' of seven dissenters automatically advance through the next item and synthesis without pausing', async () => {
    const state = participants(7), observed: string[] = [], contexts: string[] = [], moderation: string[] = [];
    state.maxTurns = 100;
    state.discussionItems = [
      { id: 'first', title: '架构方案', status: 'active' },
      { id: 'second', title: '验收标准', status: 'pending' },
      { id: 'final', title: '总结与成果交付', kind: 'synthesis', status: 'pending' }
    ];
    const engine = new MeetingEngine(state, { ...options(async (model, _key, messages) => {
      if (messages[0]?.content.includes('你是代表会议发起人的 AI 主持人')) {
        moderation.push(messages.map(message => message.content).join('\n'));
        return result('依据真实表决结果继续当前议程。<speaker_order>{"roleIds":[]}</speaker_order>');
      }
      const active = state.discussionItems!.find(item => item.status === 'active');
      if (purpose(messages) === 'proposal') {
        contexts.push(messages.map(message => message.content).join('\n'));
        return result({ consensus: true, discussionItemId: active!.id, item: active!.title, conclusion: active!.title + '的候选结论', hasNext: active!.id !== 'final', remainingItems: [], artifacts: [{ name: active!.id + '.md', content: active!.title + '的完整文档；待办需在执行前验收。' }] });
      }
      if (purpose(messages) === 'vote') {
        contexts.push(messages.map(message => message.content).join('\n'));
        return result({ agree: active!.id !== 'first' || state.roleIds.indexOf(model.id) >= dissentCount, conclusion: active!.title + '的候选结论', reason: '缺少本阶段必要的风险控制-' + model.id });
      }
      return ordinary(messages);
    }), getDefaultModel: () => ({ id: 'moderator', name: '主持人', baseUrl: 'https://unused.test/v1', model: 'mock', hasKey: true }), onChange() { observed.push(state.status); } });
    try {
      engine.start(); await until(() => state.status === 'completed');
      assert.deepEqual(state.discussionItems!.map(item => item.status), ['rejected', 'completed', 'completed']);
      const rejected = state.discussionItems![0];
      assert.equal(rejected.voting!.votes.length, 7);
      assert.equal(rejected.voting!.votes.filter(vote => !vote.agree && !vote.abstained).length, dissentCount);
      assert.match(rejected.rejectionReason!, /缺少本阶段必要的风险控制/);
      assert.equal(rejected.result, '架构方案的候选结论');
      assert.equal(observed.includes('paused'), false);
      assert.ok(moderation.some(context => context.includes('主持阶段：转场') && context.includes('上一事项已被否决：架构方案') && context.includes('当前唯一事项：验收标准') && context.includes('缺少本阶段必要的风险控制')));
      assert.ok(!state.decisions.includes('架构方案的候选结论'));
      assert.ok(state.decisions.includes('验收标准的候选结论'));
      assert.ok(state.generatedAttachments?.some(file => file.name === 'final.md'));
      assert.ok(!state.generatedAttachments?.some(file => file.name === 'first.md'));
      assert.ok(state.messages.some(message => message.content.includes('严格超过80%')));
      assert.ok(contexts.length > 0);
      for (const context of contexts) {
        assert.match(context, /区分方案评审、实现验收与实际发布/);
        assert.match(context, /不得编造实名、完成证据或授权/);
      }
    } finally { engine.dispose(); }
  });
}

test('abstentions are excluded from the strict 80 percent rejection denominator', async () => {
  const state = participants(8);
  state.discussionItems = [{ id: 'first', title: '当前事项', status: 'active' }, { id: 'second', title: '下一事项', status: 'pending' }];
  const engine = new MeetingEngine(state, options(async (model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: true, item: '当前事项', conclusion: CONCLUSION });
    if (purpose(messages) === 'vote') return result({ agree: model.id === 'role-1', abstained: ['role-7', 'role-8'].includes(model.id), conclusion: CONCLUSION, reason: '明确说明意见' });
    return ordinary(messages);
  }));
  try {
    await checkBallot(engine, state);
    assert.deepEqual(state.discussionItems!.map(item => item.status), ['rejected', 'active']);
    assert.equal(state.discussionItems![0].voting!.votes.length, 8);
    assert.equal(state.discussionItems![0].voting!.votes.filter(vote => vote.abstained).length, 2);
    assert.ok(!state.discussionItems![0].rejectionReason!.includes('角色7：'));
    assert.ok(!state.discussionItems![0].rejectionReason!.includes('角色8：'));
    assert.deepEqual(state.decisions, []);
  } finally { engine.dispose(); }
});

test('scope blockers without a formal ballot never become unanimous dissent', async () => {
  const state = participants(7); let voteCalls = 0;
  state.discussionItems = [{ id: 'scope', title: '模块边界', status: 'active' }, { id: 'next', title: '本地存储', status: 'pending' }];
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    if (purpose(messages) === 'proposal') return result({ consensus: false, item: '模块边界', reason: '用户明确限定本轮只评审架构，尚未授权本事项。', nextStep: '确认本轮讨论范围' });
    if (purpose(messages) === 'vote') { voteCalls++; return result({ agree: false, conclusion: CONCLUSION, reason: '不应发起本次表决' }); }
    return ordinary(messages);
  }));
  try {
    engine.start(); await until(() => state.status === 'completed');
    assert.equal(voteCalls, 0);
    assert.deepEqual(state.discussionItems!.map(item => item.status), ['unresolved', 'unresolved']);
    assert.equal(state.discussionItems![0].voting, undefined);
    assert.equal(state.discussionItems![0].rejectionReason, undefined);
    assert.deepEqual(state.decisions, []);
  } finally { engine.dispose(); }
});
