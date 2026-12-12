import test from 'node:test';
import assert from 'node:assert/strict';
import { MeetingEngine, type EngineOptions } from '../src/main/engine';
import { DEFAULT_ROLES } from '../src/shared/defaults';
import type { Meeting, RoleSnapshot } from '../src/shared/types';

function state(): Meeting {
  const roles = DEFAULT_ROLES.slice(0, 3).map(r => ({ ...structuredClone(r), modelId: r.id, connection: 'online' as const }));
  return { id: 'convergence', title: '发布', goal: '决定交付范围', roleIds: roles.map(r => r.id), roleSnapshots: roles, attachments: [], messages: [], handQueue: [], clarification: null, decisions: [], summary: '', summaries: [], memory: '', status: 'running', mode: 'live', turn: 0, pointer: 0, version: 0, coveredRoleIds: [], maxTurns: 100, limitMinutes: 30, startedAt: Date.now(), createdAt: Date.now(), updatedAt: Date.now(), discussionItems: [{ id: 'scope', title: '首版范围', status: 'active' }, { id: 'acceptance', title: '验收标准', status: 'pending' }] };
}
type ConsensusEngine = { consensus: (role: RoleSnapshot, version: number, signal: AbortSignal) => Promise<boolean> };
const result = (v: unknown) => ({ content: typeof v === 'string' ? v : JSON.stringify(v), thinking: '' });
function opts(s: Meeting, extra?: EngineOptions['completion']): EngineOptions {
  return { getModel: r => ({ id: r.id, name: r.name, baseUrl: 'https://unused.test/v1', model: 'test', hasKey: true }), getKey: () => 'test', getSkills: () => [], onChange() {}, timings: { handInterval: 0, countdown: 1, demoChunk: 0 }, completion: extra ?? (async (_m, _k, messages) => {
    const last = messages.at(-1)?.content ?? '';
    if (last.includes('所有在线角色已回应')) return result({ consensus: false, discussionItemId: 'scope', item: '首版范围', reason: '缺少验收证据', nextStep: '由相关角色补证' });
    if (last.includes('正在发言的新段落')) return result({ raise: false });
    return result('针对当前范围补充验收证据。');
  }) };
}
async function until(f: () => boolean) { const end = Date.now() + 3000; while (!f()) { if (Date.now() > end) throw Error('timeout'); await new Promise(r => setTimeout(r, 2)); } }

test('clarification preserves completed coverage and invalidates pending voting', () => {
  const s = state(); s.status = 'waiting'; s.coveredRoleIds = [...s.roleIds];
  s.discussionItems![0].voting = { threshold: 1, votes: [], passed: false };
  s.clarification = { id: 'q', roleId: s.roleIds[0], question: '预算上限？', context: '成本影响', options: ['100元'], businessDecision: true };
  const engine = new MeetingEngine(s, opts(s));
  try { engine.clarify('100元'); assert.deepEqual(s.coveredRoleIds, s.roleIds); assert.equal(s.discussionItems![0].voting, undefined); } finally { engine.dispose(); }
});

test('proposal ID binds voting without renaming or injecting agenda items', async () => {
  const s = state(); s.coveredRoleIds = [...s.roleIds];
  const engine = new MeetingEngine(s, opts(s, async (_m, _k, messages) => {
    const last = messages.at(-1)?.content ?? '';
    if (last.includes('所有在线角色已回应')) return result({ consensus: true, discussionItemId: 'scope', item: '验收标准', conclusion: '首版按最小闭环交付。', remainingItems: ['新编造事项'] });
    return result({ agree: true, conclusion: '首版按最小闭环交付。' });
  }));
  try {
    const passed = await (engine as unknown as ConsensusEngine).consensus(s.roleSnapshots[0], s.version, new AbortController().signal);
    assert.equal(passed, 'passed'); assert.deepEqual(s.discussionItems!.map(i => [i.id, i.title, i.status]), [['scope', '首版范围', 'completed'], ['acceptance', '验收标准', 'active']]);
  } finally { engine.dispose(); }
});

test('wrong proposal ID cannot vote on a different pending item', async () => {
  const s = state(); s.coveredRoleIds = [...s.roleIds]; let votes = 0; let proposals = 0;
  const engine = new MeetingEngine(s, opts(s, async (_m, _k, messages) => {
    if (messages.at(-1)?.content.includes('所有在线角色已回应')) { proposals++; return result({ consensus: true, discussionItemId: 'acceptance', item: '首版范围', conclusion: '错误事项结论。' }); }
    votes++; return result({ agree: true, conclusion: '错误事项结论。' });
  }));
  try { const passed = await (engine as unknown as ConsensusEngine).consensus(s.roleSnapshots[0], s.version, new AbortController().signal); assert.equal(passed, false); assert.equal(votes, 0); assert.ok(proposals <= 2); assert.equal(s.discussionItems![0].status, 'active'); } finally { engine.dispose(); }
});

test('three failed candidates do not replay every role and survive engine recreation', async () => {
  const s = state(); s.discussionItems!.pop(); const engine = new MeetingEngine(s, opts(s));
  try { engine.start(); await until(() => s.status === 'completed'); assert.ok(s.turn <= s.roleIds.length * 2); assert.match(s.discussionItems![0].convergence!.blocker!, /连续 3 次共识检查/); assert.deepEqual(new Set(s.coveredRoleIds), new Set(s.roleIds)); } finally { engine.dispose(); }
  const before = s.turn; const restored = new MeetingEngine(s, opts(s));
  try { restored.start(); await until(() => s.status === 'completed'); assert.equal(s.turn, before); } finally { restored.dispose(); }
});

test('technical clarification cannot bypass routing with businessDecision true', async () => {
  const s = state(); s.maxTurns = 1;
  const engine = new MeetingEngine(s, opts(s, async () => result('<clarification>{"question":"摘要长度和 token 估算公式采用哪个？","context":"请确定算法与数据库字段实现","options":["字符数除以3","字符数除以4"],"businessDecision":true}</clarification>')));
  try { engine.start(); await until(() => s.status === 'completed'); assert.equal(s.status, 'completed'); assert.equal(s.clarification, null); } finally { engine.dispose(); }
});


test('an endlessly nominating moderator is bounded before the first vote', async () => {
  const s = state(); s.discussionItems!.pop(); let proposals = 0; let nominations = 0;
  const configuration = opts(s, async (_m, _k, messages) => {
    const last = messages.at(-1)?.content ?? '';
    if (messages[0]?.content.includes('你是代表会议发起人的 AI 主持人')) {
      if (last.includes('主持阶段：收敛')) { nominations++; return result('缺少回滚证据，请各角色补充。<speaker_order>' + JSON.stringify({ roleIds: s.roleIds }) + '</speaker_order>'); }
      return result('请继续。<speaker_order>{"roleIds":[]}</speaker_order>');
    }
    if (last.includes('所有在线角色已回应')) { proposals++; return result({ consensus: false, discussionItemId: 'scope', reason: '缺少必须的回滚材料', nextStep: '请提供验收报告', followUp: { kind: 'evidence' } }); }
    if (last.includes('正在发言的新段落')) return result({ raise: false });
    return result('补充回滚的验收证据。');
  });
  configuration.getDefaultModel = () => ({ id: 'host', name: '主持', baseUrl: 'https://unused.test', model: 'mock', hasKey: true });
  const engine = new MeetingEngine(s, configuration);
  try {
    engine.start(); await until(() => s.status === 'completed');
    assert.equal(proposals, 1); assert.ok(nominations >= 2); assert.equal(s.turn, 6);
    assert.equal(s.discussionItems![0].convergence?.supplementalTurns, 3);
    assert.ok(s.discussionItems![0].convergence!.supplementalBatches <= 2);
    assert.ok(s.messages.filter(m => m.kind === 'speech').every(m => m.discussionItemId === 'scope'));
  } finally { engine.dispose(); }
  const restoredState = JSON.parse(JSON.stringify(s)) as Meeting;
  const restored = new MeetingEngine(restoredState, configuration);
  try { restored.resume(); await until(() => restoredState.status === 'completed'); assert.equal(restoredState.turn, 6); } finally { restored.dispose(); }
});

test('current-item budget advances unresolved before meeting limits after two one-role batches', async () => {
  const s = state(); s.discussionItems!.pop(); let nominations = 0;
  const configuration = opts(s, async (_m, _k, messages) => {
    const last = messages.at(-1)?.content ?? '';
    if (messages[0]?.content.includes('你是代表会议发起人的 AI 主持人')) {
      if (last.includes('主持阶段：收敛')) { nominations++; return result('缺少证据，请补充。<speaker_order>' + JSON.stringify({ roleIds: [s.roleIds[0]] }) + '</speaker_order>'); }
      return result('请继续当前事项。');
    }
    if (last.includes('所有在线角色已回应')) return result({ consensus: false, discussionItemId: 'scope', reason: '仍缺少证据', nextStep: '提供材料', followUp: { kind: 'evidence' } });
    if (last.includes('正在发言的新段落')) return result({ raise: false });
    return result('给出证据与修改。');
  });
  configuration.getDefaultModel = () => ({ id: 'host', name: '主持', baseUrl: 'https://unused.test', model: 'mock', hasKey: true });
  const engine = new MeetingEngine(s, configuration);
  try {
    engine.start(); await until(() => s.status === 'completed');
    assert.equal(s.turn, 5);
    assert.ok(s.turn < s.maxTurns);
    assert.ok(Date.now() - s.startedAt < s.limitMinutes * 60_000);
    assert.equal(s.discussionItems![0].convergence?.supplementalBatches, 2);
    assert.equal(s.discussionItems![0].convergence?.supplementalTurns, 2);
    assert.equal(s.discussionItems![0].convergence?.failedRounds, 1);
    assert.ok(nominations >= 3);
    assert.match(s.discussionItems![0].convergence!.blocker!, /「首版范围」待确认/);
    assert.match(s.discussionItems![0].convergence!.blocker!, /补充发言预算已用完（2\/2 批，2\/3 人次）/);
    assert.match(s.discussionItems![0].convergence!.blocker!, /自动推进/);
    assert.doesNotMatch(s.discussionItems![0].convergence!.blocker!, /已达到整场正式发言次数限制|已达到会议时长限制/);
  } finally { engine.dispose(); }
});

test('an identity correction uses collected speeches without replaying the round', async () => {
  const s = state(); s.discussionItems!.pop(); let attempts = 0;
  const engine = new MeetingEngine(s, opts(s, async (_m, _k, messages) => {
    const last = messages.at(-1)?.content ?? '';
    if (last.includes('所有在线角色已回应')) { attempts++; return result({ consensus: true, discussionItemId: attempts === 1 ? 'wrong' : 'scope', item: '首版范围', conclusion: '首版最小闭环。' }); }
    if (last.includes('逐一确认候选结论')) return result({ agree: true, discussionItemId: 'scope', conclusion: '首版最小闭环。' });
    if (last.includes('正在发言的新段落')) return result({ raise: false });
    return result('当前事项的具体方案。');
  }));
  try { engine.start(); await until(() => s.status === 'completed'); assert.equal(attempts, 2); assert.equal(s.turn, 3); assert.equal(s.discussionItems![0].voting?.discussionItemId, 'scope'); } finally { engine.dispose(); }
});

test('a pure business budget decision remains available to the user', async () => {
  const s = state(); s.maxTurns = 1;
  const engine = new MeetingEngine(s, opts(s, async () => result('<clarification>{"question":"每月预算上限选择多少？","context":"低额度限制使用量，高额度增加开支","options":["100元","200元"],"businessDecision":true,"blocking":true,"blockingReason":"全部可行方案均需用户新增付费授权，不能安全延后或继续其他事项","businessTradeoff":"支出与可用额度的业务取舍","optionImpacts":["100元支持低频使用","200元支持更高频使用"]}</clarification>')));
  try { engine.start(); await until(() => s.status !== 'running'); assert.equal(s.status, 'waiting'); assert.match(s.clarification!.question, /预算/); } finally { engine.dispose(); }
});

test('stale hands for covered roles cannot bypass the supplemental budget', async () => {
  const s = state(); s.discussionItems!.pop(); s.coveredRoleIds = [...s.roleIds]; s.handQueue = [{ roleId: s.roleIds[0], reason: '过期请求', sequence: 1 }];
  s.discussionItems![0].convergence = { supplementalTurns: 3, supplementalBatches: 2, failedRounds: 0, focusedUsed: true };
  const engine = new MeetingEngine(s, opts(s));
  try {
    engine.start(); await until(() => s.status === 'completed');
    assert.equal(s.turn, 0);
    assert.match(s.discussionItems![0].convergence!.blocker!, /补充发言预算已用完（2\/2 批，3\/3 人次）/);
  } finally { engine.dispose(); }
});


test('an answered business decision is reused without another user wait', async () => {
  const s = state(); s.maxTurns = 1;
  s.messages.push({ id: 'answer', kind: 'host', content: '回答「预算上限？」：100元', createdAt: Date.now() });
  const engine = new MeetingEngine(s, opts(s, async () => result('<clarification>{"question":"预算上限？","context":"确认预算","options":["100元","200元"],"businessDecision":true}</clarification>')));
  try { engine.start(); await until(() => s.status === 'completed'); assert.equal(s.status, 'completed'); assert.equal(s.clarification, null); assert.ok(s.messages.some(m => m.content.includes('沿用发起人已回答'))); } finally { engine.dispose(); }
});
test('continuing a paused convergence keeps coverage while reopening a completed meeting resets it', () => {
  const paused = state(); paused.mode = 'demo'; paused.status = 'paused'; paused.coveredRoleIds = [paused.roleIds[0]];
  const pausedEngine = new MeetingEngine(paused, opts(paused));
  try { pausedEngine.continue(); assert.deepEqual(paused.coveredRoleIds, [paused.roleIds[0]]); } finally { pausedEngine.dispose(); }

  const completed = state(); completed.mode = 'demo'; completed.status = 'completed'; completed.coveredRoleIds = [...completed.roleIds];
  const completedEngine = new MeetingEngine(completed, opts(completed));
  try { completedEngine.continue(); assert.deepEqual(completed.coveredRoleIds, []); } finally { completedEngine.dispose(); }
});
