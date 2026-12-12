import test from 'node:test';
import assert from 'node:assert/strict';
import { MeetingEngine, type EngineOptions } from '../src/main/engine';
import { Store } from '../src/main/store';
import { ProviderError } from '../src/main/provider';
import { ensureSynthesisItem } from '../src/main/meeting-deliverables';
import { discussionProgress } from '../src/renderer/discussion-items';
import { DEFAULT_ROLES } from '../src/shared/defaults';
import type { Meeting } from '../src/shared/types';

function state(): Meeting {
  const roles = DEFAULT_ROLES.slice(0, 3).map(r => ({ ...structuredClone(r), modelId: r.id, connection: 'online' as const }));
  return { id: 'auto', title: '方案评审', goal: '确定最小方案', roleIds: roles.map(r => r.id), roleSnapshots: roles, attachments: [], messages: [], handQueue: [], clarification: null, decisions: [], summary: '', summaries: [], memory: '', status: 'running', mode: 'live', turn: 0, pointer: 0, version: 0, coveredRoleIds: [], maxTurns: 100, limitMinutes: 30, startedAt: Date.now(), createdAt: Date.now(), updatedAt: Date.now(), discussionItems: [{ id: 'first', title: '首版范围', status: 'active' }, { id: 'next', title: '验收标准', status: 'pending' }] };
}
const result = (v: unknown) => ({ content: typeof v === 'string' ? v : JSON.stringify(v), thinking: '' });
const model = { id: 'host', name: '主持', baseUrl: 'https://unused.test', model: 'mock', hasKey: true };
function opts(s: Meeting, completion?: EngineOptions['completion']): EngineOptions {
  return { getModel: r => ({ ...model, id: r.id }), getKey: () => 'test', getSkills: () => [], onChange() { assert.notEqual(s.status, 'paused', '自动流程不应暂停'); }, timings: { handInterval: 0, countdown: 1, demoChunk: 0, reconnectDelay: 1 }, completion: completion ?? (async (_m, _k, messages) => {
    const last = messages.at(-1)?.content ?? '';
    const active = s.discussionItems?.find(i => i.status === 'active');
    if (last.includes('所有在线角色已回应')) return result({ consensus: false, discussionItemId: active?.id, reason: '缺少业务证据，不得编造授权', nextStep: '留待确认' });
    if (last.includes('正在发言的新段落')) return result({ raise: false });
    return result('核对现有证据，不扩大范围。');
  }) };
}
async function done(s: Meeting) { const end = Date.now() + 3000; while (s.status !== 'completed') { if (Date.now() > end) throw Error('未自动完成：' + s.status); await new Promise(r => setTimeout(r, 2)); } }

test('ordinary disagreements settle as unresolved and finish without clicks or fabricated votes', async () => {
  const s = state(); const engine = new MeetingEngine(s, opts(s));
  try { engine.start(); await done(s); assert.ok(s.discussionItems!.every(i => i.status === 'unresolved')); assert.equal(s.decisions.length, 0); assert.ok(s.turn <= 12); assert.match(s.summary, /待确认/); assert.match(s.summary, /缺少业务证据/); assert.ok(s.discussionItems!.every(i => !i.voting)); } finally { engine.dispose(); }
});

test('turn limit automatically closes with honest unfinished records', async () => {
  const s = state(); s.maxTurns = 1; const engine = new MeetingEngine(s, opts(s));
  try { engine.start(); await done(s); assert.equal(s.turn, 1); assert.equal(s.maxTurns, 1); assert.equal(s.decisions.length, 0); assert.ok(s.discussionItems!.every(i => i.status === 'unresolved')); assert.match(s.summary, /正式发言次数限制/); } finally { engine.dispose(); }
});

test('summary service failure falls back to local records and completes exactly once', async () => {
  const s = state(); s.maxTurns = 1; let completed = 0;
  const config = opts(s, async (_m, _k, messages) => { if (messages.at(-1)?.content.includes('请生成会议纪要')) throw Error('summary unavailable'); return result('具体方案'); });
  config.onCompleted = () => { completed++; };
  const engine = new MeetingEngine(s, config);
  try { engine.start(); await done(s); assert.equal(completed, 1); assert.match(s.summary, /本地记录/); assert.match(s.summary, /纪要生成失败/); assert.match(s.summary, /验收标准/); assert.equal(s.decisions.length, 0); } finally { engine.dispose(); }
});

for (const blocking of [false, true]) test('business clarification ' + (blocking ? 'blocks only when explicitly indispensable' : 'is deferred by default'), async () => {
  const s = state(); s.maxTurns = 1;
  const config = opts(s, async (_m, _k, messages) => messages.at(-1)?.content.includes('请生成会议纪要') ? result('纪要') : result('<clarification>' + JSON.stringify({ question: '预算上限是多少？', context: '支出与范围的业务取舍', options: ['100元', '200元'], businessDecision: true, ...(blocking ? { blocking: true, blockingReason: '所有候选均需用户新增付费授权，无法安全延后或继续其他事项' } : {}) }) + '</clarification>'));
  const engine = new MeetingEngine(s, config);
  try { engine.start(); if (blocking) { const end = Date.now() + 3000; while (s.status !== 'waiting') { if (Date.now() > end) throw Error('未等待必要授权'); await new Promise(r => setTimeout(r, 2)); } assert.equal(s.turn, 1); assert.equal(s.decisions.length, 0); } else { await done(s); assert.equal(s.clarification, null); assert.match(s.summary, /预算上限是多少/); assert.match(s.summary, /待确认/); } } finally { engine.dispose(); }
});

test('moderator failure degrades to local process guidance rather than pausing experts', async () => {
  const s = state(); s.maxTurns = 1; const config = opts(s, async (_m, _k, messages) => { if (messages[0]?.content.includes('你是代表会议发起人的 AI 主持人')) throw Error('host unavailable'); return result('保留证据'); }); config.getDefaultModel = () => model;
  const engine = new MeetingEngine(s, config);
  try { engine.start(); await done(s); assert.equal(s.turn, 1); assert.ok(s.messages.some(m => /主持.*失败/.test(m.content))); } finally { engine.dispose(); }
});


test('unresolved ordinary work advances but cannot pass final delivery without a successful re-review', async () => {
  const s = state(); ensureSynthesisItem(s); const blocker = '缺少原始需求证据，不能将推测写成确定范围';
  const finalConclusion = '汇总已确认验收标准，将首版范围保留待确认，不代表全部事项通过。';
  let finalVotes = 0;
  const engine = new MeetingEngine(s, opts(s, async (_m, _k, messages) => {
    const last = messages.at(-1)?.content ?? ''; const active = s.discussionItems!.find(i => i.status === 'active');
    const conclusion = active?.kind === 'synthesis' ? finalConclusion : '验收以现有证据为准。';
    if (last.includes('正在发言的新段落')) return result({ raise: false });
    if (last.includes('所有在线角色已回应')) {
      if (active?.id === 'first') return result({ consensus: false, discussionItemId: active.id, reason: blocker });
      if (active?.kind === 'synthesis') { assert.match(messages[0].content, /待确认原因/); assert.ok(messages[0].content.includes(blocker)); }
      return result({ consensus: true, discussionItemId: active?.id, item: active?.title, conclusion, ...(active?.kind === 'synthesis' ? { artifacts: [{ name: '评审记录.md', content: '# 评审结果\n首版范围待确认；验收以现有证据为准。' }] } : {}) });
    }
    if (last.includes('逐一确认候选结论')) { if (active?.kind === 'synthesis') finalVotes++; return result({ agree: true, conclusion }); }
    return result('仅核验现有证据；未知内容待确认。');
  }));
  try {
    engine.start(); await done(s);
    assert.deepEqual(s.discussionItems!.map(i => i.status), ['unresolved', 'completed', 'incomplete']);
    assert.equal(finalVotes, 0); assert.equal(s.generatedAttachments?.length ?? 0, 0);
    assert.equal(s.discussionItems![0].voting, undefined); assert.equal(s.discussionItems![0].result, undefined);
    assert.deepEqual(s.decisions, ['验收以现有证据为准。']); assert.ok(s.summary.includes(blocker));
    assert.equal(discussionProgress(s).percent, 67);
  } finally { engine.dispose(); }
});

test('all roles offline exhaust only three reconnect attempts and finish without later automatic requests', async () => {
  const s = state(); let tests = 0, completed = 0;
  const config = opts(s, async (_m, _k, messages) => { if (messages[0].content.includes('连接测试')) tests++; throw new ProviderError('AUTH'); });
  config.onCompleted = () => { completed++; };
  const engine = new MeetingEngine(s, config);
  try {
    engine.start(); await done(s); assert.equal(tests, s.roleIds.length * 3); assert.equal(completed, 1);
    assert.equal(s.turn, 0); assert.deepEqual(s.decisions, []); assert.match(s.summary, /全部角色掉线/);
    assert.ok(s.discussionItems!.every(i => i.status === 'unresolved' && !i.voting));
    await new Promise(r => setTimeout(r, 30)); assert.equal(tests, s.roleIds.length * 3); assert.equal(s.status, 'completed');
  } finally { engine.dispose(); }
});

test('time limit completes and rejects late speech after cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const s = state(); s.limitMinutes = 1; let oldSignal: AbortSignal | undefined, release!: () => void;
  const engine = new MeetingEngine(s, opts(s, async (_m, _k, messages, request) => {
    if (messages.at(-1)?.content.includes('请生成会议纪要')) return result('按真实记录自动收尾。');
    oldSignal = request.signal; request.onDelta('未完成的流式片段');
    return new Promise(resolve => { release = () => { request.onDelta('过期结论'); resolve(result('过期结论')); }; });
  }));
  try {
    engine.start(); t.mock.timers.tick(60_000); for (let i = 0; i < 30; i++) await Promise.resolve();
    assert.equal(s.status, 'completed'); assert.equal(oldSignal?.aborted, true); assert.match(s.summary, /时长限制/);
    const before = s.summary; release(); for (let i = 0; i < 30; i++) await Promise.resolve();
    assert.equal(s.summary, before); assert.doesNotMatch(s.summary, /过期结论/); assert.equal(s.summaries.length, 1);
  } finally { engine.dispose(); }
});

test('unresolved records and handled progress survive storage without being normalized to approved', async () => {
  const s = state(); s.maxTurns = 1; const engine = new MeetingEngine(s, opts(s));
  const store = new Store(':memory:', { encrypt: v => v, decrypt: v => v });
  try {
    engine.start(); await done(s); const persisted = store.getState(); persisted.meetings.push(s); store.saveState(persisted);
    const loaded = store.getState().meetings[0];
    assert.equal(loaded.status, 'completed'); assert.deepEqual(loaded.discussionItems, s.discussionItems);
    assert.match(loaded.summary, /待确认/); assert.deepEqual(loaded.decisions, []);
    assert.equal(discussionProgress(loaded).percent, 100); assert.ok(loaded.discussionItems!.every(i => i.status === 'unresolved'));
  } finally { engine.dispose(); store.close(); }
});
