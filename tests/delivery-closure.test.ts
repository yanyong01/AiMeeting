import test from 'node:test';
import assert from 'node:assert/strict';
import { MeetingEngine, type EngineOptions, buildContext } from '../src/main/engine';
import { ensureSynthesisItem } from '../src/main/meeting-deliverables';
import { DEFAULT_ROLES } from '../src/shared/defaults';
import { discussionProgress, convergenceBudgetText } from '../src/renderer/discussion-items';
import { Store } from '../src/main/store';
import type { Meeting } from '../src/shared/types';

const response = (v: unknown) => ({ content: typeof v === 'string' ? v : JSON.stringify(v), thinking: '' });
function meeting(): Meeting {
  const roles = DEFAULT_ROLES.slice(0, 3).map(r => ({ ...structuredClone(r), modelId: r.id, connection: 'online' as const }));
  const s: Meeting = { id: 'closure', title: '开发评审', goal: '交付需求文档和功能清单', roleIds: roles.map(r => r.id), roleSnapshots: roles, attachments: [], messages: [], handQueue: [], clarification: null, decisions: ['前项已确认'], discussionItems: [{ id: 'done', title: '确认范围', status: 'completed', result: '前项已确认' }], summary: '', summaries: [], memory: '', status: 'running', mode: 'live', turn: 0, pointer: 0, version: 0, coveredRoleIds: [], maxTurns: 100, limitMinutes: 30, startedAt: Date.now(), createdAt: Date.now(), updatedAt: Date.now() };
  ensureSynthesisItem(s); s.discussionItems!.at(-1)!.status = 'active'; return s;
}
const model = { id: 'mock', name: '模拟', baseUrl: 'https://unused.test', model: 'mock', hasKey: true };
const recoveryAcceptance = 'T03 断电后禁止重放，只读取已确认存档';
const artifacts = (version: number) => [{ name: '需求.md', content: '# 开发需求 第' + version + '版\n明确范围、恢复行为及验收。' + (version > 1 ? '\n' + recoveryAcceptance : '') }, { name: '功能.csv', content: '功能,验收\n恢复,只恢复已保存记录' }];
function options(s: Meeting, hook?: (last: string, active: NonNullable<Meeting['discussionItems']>[number] | undefined, messages: Parameters<NonNullable<EngineOptions['completion']>>[2]) => unknown): EngineOptions {
  return { getModel: () => model, getKey: () => 'test', getSkills: () => [], onChange() { assert.notEqual(s.status, 'paused'); }, timings: { handInterval: 0, countdown: 1, reconnectDelay: 1 }, completion: async (_m, _k, messages) => {
    const last = messages.at(-1)?.content ?? ''; const active = s.discussionItems!.find(i => i.status === 'active');
    const handled = hook?.(last, active, messages); if (handled !== undefined) return response(handled);
    if (last.includes('正在发言的新段落')) return response({ raise: false });
    if (last.includes('核验实质修订')) {
      assert.match(last, /T03/); assert.match(last, new RegExp(recoveryAcceptance));
      const { objections } = JSON.parse(last.slice(last.lastIndexOf('\n') + 1));
      return response({ material: true, objection: objections[0], reason: '补齐 T03 恢复验收', evidence: recoveryAcceptance });
    }
    const conclusion = active?.kind === 'synthesis' ? '已整合全部结论及完整成果文件' : '修订后的具体可执行方案';
    if (last.includes('所有在线角色已回应')) return response({ consensus: true, discussionItemId: active?.id, item: active?.title, conclusion, ...(active?.kind === 'synthesis' ? { artifacts: artifacts(2), revisionChanges: recoveryAcceptance } : {}) });
    if (last.includes('逐一确认候选结论')) return response({ agree: true, conclusion });
    return response('已按职责修订并核对方案与文档。');
  } };
}
async function finished(s: Meeting) { const end = Date.now() + 4000; while (s.status !== 'completed') { if (Date.now() > end) throw Error('收口未结束：' + s.status); await new Promise(r => setTimeout(r, 2)); } }

test('final delivery leaves unchanged required blockers unresolved without replaying the agenda', async () => {
  const s = meeting(); const final = s.discussionItems!.at(-1)!;
  const item = { id: 'open', title: '恢复规则', status: 'unresolved' as const, result: '旧候选不可当已通过', convergence: { supplementalTurns: 2, supplementalBatches: 2, failedRounds: 3, blocker: '旧异议：补齐恢复验收' } };
  s.discussionItems!.splice(1, 0, item);
  let checks = 0;
  const engine = new MeetingEngine(s, options(s, last => { if (last.includes('所有在线角色已回应')) checks++; }));
  try { engine.start(); await finished(s); assert.equal(checks, 0); assert.equal(item.status, 'unresolved'); assert.equal(item.convergence.failedRounds, 3); assert.match(s.summary, /旧异议/); assert.equal(final.status, 'incomplete'); assert.equal(s.generatedAttachments?.length ?? 0, 0); assert.deepEqual(s.decisions, ['前项已确认']); } finally { engine.dispose(); }
});

for (const rejectAll of [false, true]) test('failed final vote automatically revises and revotes without publishing rejected artifacts ' + rejectAll, async () => {
  const s = meeting(); let candidates = 0, votes = 0; const observed: number[] = [];
  const config = options(s, (last, active, messages) => {
    if (last.includes('所有在线角色已回应')) { candidates++; observed.push(s.generatedAttachments?.length ?? 0); if (candidates > 1) { assert.ok(messages[0].content.includes('第1版')); assert.ok(messages[0].content.includes('修复T03分支')); } return { consensus: true, discussionItemId: active!.id, item: active!.title, conclusion: '最终完整交付方案第' + candidates + '版', artifacts: artifacts(candidates), revisionChanges: candidates > 1 ? recoveryAcceptance : undefined }; }
    if (last.includes('逐一确认候选结论')) { votes++; return { agree: candidates > 1 || (!rejectAll && votes === 1), conclusion: '最终完整交付方案第' + candidates + '版', reason: candidates > 1 ? '' : '修复T03分支' }; }
  });
  const engine = new MeetingEngine(s, config);
  try { engine.start(); await finished(s); const final = s.discussionItems!.at(-1)!; assert.equal(candidates, 2); assert.equal(votes, 6); assert.deepEqual(observed, [0, 0]); assert.equal(final.status, 'completed'); assert.equal(final.voting?.votes.filter(v => v.agree).length, 3); assert.equal(final.mergedItems?.[0].voting?.passed, false); assert.equal(s.generatedAttachments?.length, 2); assert.ok(s.generatedAttachments!.every(a => !a.text.includes('第1版'))); assert.deepEqual(s.decisions, ['前项已确认', '最终完整交付方案第2版']); } finally { engine.dispose(); }
});

test('missing documents cause revision, not unresolved or a vote on an empty delivery', async () => {
  const s = meeting(); let candidates = 0, votes = 0;
  const engine = new MeetingEngine(s, options(s, (last, active) => {
    if (last.includes('所有在线角色已回应')) { candidates++; if (candidates === 1) return { consensus: true, discussionItemId: active!.id, conclusion: '无文件的候选不能通过' }; }
    if (last.includes('逐一确认候选结论')) votes++;
  }));
  try { engine.start(); await finished(s); assert.equal(s.discussionItems!.at(-1)!.status, 'completed'); assert.equal(candidates, 2); assert.equal(votes, 3); assert.equal(s.generatedAttachments?.length, 2); } finally { engine.dispose(); }
});

test('a changed condition is consumed once and does not reset the original agenda budget', async () => {
  const s = meeting();
  const item = ordinaryItem(s, 'required'); item.status = 'unresolved'; s.discussionItems!.at(-1)!.status = 'active';
  item.convergence = { supplementalTurns: 2, supplementalBatches: 2, failedRounds: 3, focusedUsed: true };
  item.followUp = { ...evidenceGap, kind: 'evidence', change: '已补记录 R1，但还缺 R2' }; let checks = 0;
  const engine = new MeetingEngine(s, options(s, (last, active) => {
    if (last.includes('所有在线角色已回应') && active === item) { checks++; assert.match(last, /已补记录 R1/); return { consensus: false, discussionItemId: active.id, followUp: { ...evidenceGap, reason: 'R1 已收到，仍缺 R2' } }; }
  }));
  try { engine.start(); await finished(s); assert.equal(checks, 1); assert.equal(item.status, 'unresolved'); assert.equal(item.convergence.failedRounds, 3); assert.equal(item.followUp?.change, undefined); assert.match(s.summary, /仍缺 R2/); assert.equal(s.discussionItems!.at(-1)!.status, 'incomplete'); } finally { engine.dispose(); }
});

test('hard stop preserves an explicit incomplete delivery, never fabricates completion or documents', async () => {
  const s = meeting(); s.maxTurns = 6; let checks = 0;
  const engine = new MeetingEngine(s, options(s, (last, active) => { if (last.includes('所有在线角色已回应')) { checks++; return { consensus: false, discussionItemId: active!.id, reason: '模型未产出完整候选' }; } }));
  try { engine.start(); await finished(s); assert.ok(checks > 0); assert.equal(s.turn, 6); assert.equal(s.maxTurns, 6); assert.equal(s.discussionItems!.at(-1)!.status, 'incomplete'); assert.match(s.statusReason!, /交付未完成/); assert.equal(s.generatedAttachments?.length ?? 0, 0); assert.equal(discussionProgress(s).percent, 50); assert.match(s.summary, /交付未完成/); assert.deepEqual(s.decisions, ['前项已确认']); } finally { engine.dispose(); }
});

test('manual end and restart persistence cannot turn unfinished final delivery into approved work', async () => {
  const s = meeting(); const engine = new MeetingEngine(s, options(s)); const store = new Store(':memory:', { encrypt: v => v, decrypt: v => v });
  try { engine.end(); await finished(s); assert.equal(s.discussionItems!.at(-1)!.status, 'incomplete'); const state = store.getState(); state.meetings.push(s); store.saveState(state); const loaded = store.getState().meetings[0]; assert.equal(loaded.discussionItems!.at(-1)!.status, 'incomplete'); assert.match(loaded.statusReason!, /交付未完成/); const context = buildContext(loaded, loaded.roleSnapshots[0], []); assert.ok(context[0].content.includes('未完成')); } finally { engine.dispose(); store.close(); }
});


test('an unchanged failed delivery is not voted on again until the content is actually revised', async () => {
  const s = meeting(); let candidates = 0, votes = 0;
  const engine = new MeetingEngine(s, options(s, (last, active, messages) => {
    if (last.includes('所有在线角色已回应')) { candidates++; const n = candidates < 3 ? 1 : 2; if (candidates > 1) assert.ok(messages[0].content.includes('第1版')); return { consensus: true, discussionItemId: active!.id, conclusion: '最终完整交付方案第' + n + '版', artifacts: artifacts(n), revisionChanges: n > 1 ? recoveryAcceptance : undefined }; }
    if (last.includes('逐一确认候选结论')) { votes++; const n = candidates < 3 ? 1 : 2; return { agree: n > 1, conclusion: '最终完整交付方案第' + n + '版', reason: n === 1 ? '修复T03分支' : '' }; }
  }));
  try {
    engine.start(); await finished(s);
    assert.equal(candidates, 2); assert.equal(votes, 3); assert.equal(s.discussionItems!.at(-1)!.status, 'incomplete');
    engine.continue(); await finished(s);
    assert.equal(candidates, 3); assert.equal(votes, 6); assert.equal(s.discussionItems!.at(-1)!.status, 'completed'); assert.equal(s.generatedAttachments?.length, 2);
  } finally { engine.dispose(); }
});

test('a paused revision resumes from persisted history without reusing votes or repeating approved topics', async () => {
  const s = meeting(); let candidates = 0; let paused = false;
  const config = options(s, (last, active) => {
    if (last.includes('所有在线角色已回应')) { candidates++; return { consensus: true, discussionItemId: active!.id, conclusion: '最终完整交付方案第' + candidates + '版', artifacts: artifacts(candidates), revisionChanges: candidates > 1 ? recoveryAcceptance : undefined }; }
    if (last.includes('逐一确认候选结论')) return { agree: false, conclusion: '最终完整交付方案第1版', reason: '修复T03分支' };
  });
  config.onChange = () => { if (!paused && s.discussionItems!.at(-1)!.revision === 2) { paused = true; first.pause(); } };
  const first = new MeetingEngine(s, config); const store = new Store(':memory:', { encrypt: v => v, decrypt: v => v });
  try {
    first.start(); const end = Date.now() + 3000; while (!paused) { if (Date.now() > end) throw Error('未进入修订'); await new Promise(r => setTimeout(r, 2)); }
    assert.equal(s.status, 'paused'); first.dispose(); const state = store.getState(); state.meetings.push(s); store.saveState(state); const loaded = store.getState().meetings[0];
    assert.equal(loaded.discussionItems!.at(-1)!.revision, 2); assert.equal(loaded.discussionItems!.at(-1)!.voting, undefined);
    const resumed = new MeetingEngine(loaded, options(loaded));
    try { resumed.resume(); await finished(loaded); assert.ok(loaded.discussionItems!.every(item => item.status === 'completed')); assert.ok(loaded.discussionItems!.at(-1)!.mergedItems?.[0].voting?.votes.every(v => !v.agree)); assert.ok(loaded.discussionItems!.at(-1)!.voting?.votes.every(v => v.agree)); assert.equal(loaded.messages.filter(m => m.kind === 'speech' && m.discussionItemId === 'done').length, 0); } finally { resumed.dispose(); }
  } finally { first.dispose(); store.close(); }
});

test('final delivery remains incomplete when every model and bounded reconnect attempt fails', async () => {
  const s = meeting(); let calls = 0;
  const config = options(s); config.completion = async () => { calls++; throw new Error('service unavailable'); };
  const engine = new MeetingEngine(s, config);
  try { engine.start(); await finished(s); assert.equal(s.discussionItems!.at(-1)!.status, 'incomplete'); assert.match(s.statusReason!, /交付未完成/); assert.match(s.summary, /交付未完成/); assert.equal(s.generatedAttachments?.length ?? 0, 0); assert.ok(calls <= 13); } finally { engine.dispose(); }
});

test('delivery time limit cancels an in-flight proposal and rejects late files', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const s = meeting(); s.limitMinutes = 1; let release!: () => void, proposalSignal: AbortSignal | undefined;
  const config = options(s); config.completion = async (_m, _k, messages, request) => {
    const last = messages.at(-1)?.content ?? '';
    if (last.includes('所有在线角色已回应')) { proposalSignal = request.signal; return new Promise(resolve => { release = () => resolve(response({ consensus: true, discussionItemId: s.discussionItems!.at(-1)!.id, conclusion: '迟到的方案', artifacts: artifacts(9) })); }); }
    return response(last.includes('请生成会议纪要') ? '运行到限，交付未完成。' : '核对成果。');
  };
  const engine = new MeetingEngine(s, config);
  try {
    engine.start(); for (let i = 0; i < 100 && !release; i++) await Promise.resolve(); assert.ok(release);
    t.mock.timers.tick(60_000); for (let i = 0; i < 80; i++) await Promise.resolve(); assert.equal(s.status, 'completed'); assert.equal(proposalSignal?.aborted, true); const summary = s.summary;
    release(); for (let i = 0; i < 80; i++) await Promise.resolve(); assert.equal(s.discussionItems!.at(-1)!.status, 'incomplete'); assert.equal(s.generatedAttachments?.length ?? 0, 0); assert.equal(s.summary, summary); assert.equal(s.summaries.length, 1);
  } finally { engine.dispose(); }
});


test('a minutes model failure does not revoke already approved final documents', async () => {
  const s = meeting(); let completed = 0; const config = options(s, last => { if (last.includes('请生成会议纪要')) throw Error('minutes unavailable'); }); config.onCompleted = () => { completed++; };
  const engine = new MeetingEngine(s, config);
  try { engine.start(); await finished(s); assert.equal(s.discussionItems!.at(-1)!.status, 'completed'); assert.equal(s.generatedAttachments?.length, 2); assert.equal(s.statusReason, undefined); assert.match(s.summary, /本地记录/); assert.equal(completed, 1); } finally { engine.dispose(); }
});


test('delivery UI reports revision budgets and never counts an incomplete final as processed', () => {
  const s = meeting(); const final = s.discussionItems!.at(-1)!; final.deliveryReview = true; final.revision = 2; final.convergence = { supplementalTurns: 0, supplementalBatches: 0, failedRounds: 0 };
  const budget = convergenceBudgetText(s); assert.match(budget!.summary, /最终收口.*第 2 版/); assert.match(budget!.detail, /不跳过/);
  final.status = 'incomplete'; const progress = discussionProgress(s); assert.equal(progress.current, 2); assert.equal(progress.completed, 1); assert.equal(progress.percent, 50);
});


test('re-review contextualizes earlier local user instructions without deleting explicit meeting-wide limits', () => {
  const s = meeting(); const message = '本轮只决策架构选型；整场预算不得超过100元。';
  s.messages.push({ id: 'old-speech', kind: 'speech', roleId: s.roleIds[0], content: '评审架构', createdAt: Date.now(), discussionItemId: 'done' }, { id: 'old-host', kind: 'host', content: message, createdAt: Date.now() });
  const context = buildContext(s, s.roleSnapshots[0], [])[0].content;
  assert.ok(context.includes('这条历史插话之前最近的已标记发言属于事项「确认范围」')); assert.ok(context.includes(message)); assert.ok(context.includes('用户明确的整场范围、预算和禁止项仍然生效')); assert.equal(s.messages[1].discussionItemId, undefined);
});


test('continuing a legacy unresolved final uses its old objection to produce a new approved delivery', async () => {
  const s = meeting(); s.status = 'completed'; const final = s.discussionItems!.at(-1)!;
  final.status = 'unresolved'; final.result = '旧的最终候选'; final.convergence = { supplementalTurns: 2, supplementalBatches: 2, failedRounds: 1, blocker: '旧版缺少T03异常分支复核' };
  final.voting = { threshold: 2 / 3, passed: false, votes: s.roleIds.map(roleId => ({ roleId, agree: false, reason: '补齐T03异常分支' })) }; let checked = false;
  const engine = new MeetingEngine(s, options(s, (last, active, messages) => { if (last.includes('所有在线角色已回应')) { checked = true; assert.ok(messages[0].content.includes('旧版缺少T03异常分支复核')); assert.ok(messages[0].content.includes('旧的最终候选')); assert.equal(active?.revision, 2); } }));
  try { engine.continue(); await finished(s); assert.ok(checked); assert.equal(final.status, 'completed'); assert.equal(final.mergedItems?.[0].status, 'unresolved'); assert.equal(final.voting?.passed, true); assert.equal(s.generatedAttachments?.length, 2); } finally { engine.dispose(); }
});


test('passive agenda normalization after an early stop keeps incomplete delivery until explicit continue', async () => {
  const s = meeting(); s.discussionItems!.splice(1, 0, { id: 'unfinished', title: '尚未完成的前序讨论', status: 'active' }); s.discussionItems!.at(-1)!.status = 'pending';
  const engine = new MeetingEngine(s, options(s));
  try { engine.end(); await finished(s); const final = s.discussionItems!.at(-1)!; assert.equal(final.status, 'incomplete'); const before = JSON.stringify(final); ensureSynthesisItem(s); assert.equal(final.status, 'incomplete'); assert.equal(JSON.stringify(final), before); assert.match(s.statusReason!, /交付未完成/); } finally { engine.dispose(); }
});

function ordinaryItem(s: Meeting, deliveryRequirement?: 'optional' | 'required') {
  const item: NonNullable<Meeting['discussionItems']>[number] = { id: 'limited', title: '独立恢复方案', status: 'active', deliveryRequirement };
  s.discussionItems!.at(-1)!.status = 'pending';
  s.discussionItems!.splice(1, 0, item);
  return item;
}

const evidenceGap = { kind: 'evidence', reason: '缺少离线恢复验证记录', nextStep: '补齐断电重启验证记录', reopenWhen: '收到可追溯的断电测试报告' };

test('missing evidence has an actionable record and does not reopen unchanged at closure', async () => {
  const s = meeting(); const item = ordinaryItem(s); let checks = 0;
  const engine = new MeetingEngine(s, options(s, (last, active) => {
    if (last.includes('所有在线角色已回应') && active === item) { checks++; return { consensus: false, discussionItemId: item.id, reason: evidenceGap.reason, followUp: evidenceGap }; }
  }));
  try {
    engine.start(); await finished(s);
    assert.equal(item.status, 'unresolved'); assert.equal(item.followUp?.kind, 'evidence');
    assert.equal(item.followUp?.nextStep, evidenceGap.nextStep); assert.equal(item.followUp?.reopenWhen, evidenceGap.reopenWhen);
    assert.equal(checks, 1); assert.equal(s.discussionItems!.at(-1)!.status, 'incomplete');
    assert.equal(s.generatedAttachments?.length ?? 0, 0); assert.match(s.summary, /收到可追溯的断电测试报告/);
  } finally { engine.dispose(); }
});

test('an unchanged ordinary candidate is voted only once, including after the limit', async () => {
  const s = meeting(); const item = ordinaryItem(s); s.maxTurns = 18; let votes = 0;
  const engine = new MeetingEngine(s, options(s, (last, active) => {
    if (active !== item) return;
    if (last.includes('所有在线角色已回应')) return { consensus: true, discussionItemId: item.id, conclusion: '仅恢复已落盘数据' };
    if (last.includes('逐一确认候选结论')) return { agree: ++votes % 3 === 1, conclusion: '仅恢复已落盘数据', reason: '未说明损坏校验的验收边界' };
  }));
  try { engine.start(); await finished(s); assert.equal(votes, 3); assert.equal(item.status, 'unresolved'); assert.equal(item.voting?.votes.length, 3); assert.equal(item.followUp?.kind, 'stalled'); } finally { engine.dispose(); }
});

test('an explicitly optional item is excluded without approval and the remaining documents still require a vote', async () => {
  const s = meeting(); const item = ordinaryItem(s, 'optional'); let checks = 0, finalVotes = 0;
  const engine = new MeetingEngine(s, options(s, (last, active, messages) => {
    if (active === item && last.includes('所有在线角色已回应')) { checks++; return { consensus: false, discussionItemId: item.id, reason: evidenceGap.reason, followUp: evidenceGap }; }
    if (active?.kind === 'synthesis' && last.includes('逐一确认候选结论')) { finalVotes++; assert.match(messages[0].content, /排除/); }
  }));
  try {
    engine.start(); await finished(s);
    assert.equal(checks, 1); assert.equal(finalVotes, 3); assert.equal(item.status, 'unresolved'); assert.equal(item.voting, undefined);
    assert.equal(s.discussionItems!.at(-1)!.status, 'completed'); assert.equal(s.generatedAttachments?.length, 2); assert.match(s.summary, /排除/);
  } finally { engine.dispose(); }
});
const structuredCandidate = { suggestion: '断电恢复时只加载已经确认的存档', basis: '回归记录 R1', boundary: '仅限当前版本且不自动重放写入', acceptance: '断电后只读取已确认存档' };
const structuredConclusion = '建议：' + structuredCandidate.suggestion + '\n依据：' + structuredCandidate.basis + '\n边界：' + structuredCandidate.boundary + '\n验收：' + structuredCandidate.acceptance;

test('one directed round calls the prior proposer and one dissenter, keeps old votes and votes independently on the revision', async () => {
  const s = meeting(); const item = ordinaryItem(s, 'required');
  item.result = '旧方案允许自动重放写入';
  item.convergence = { supplementalTurns: 3, supplementalBatches: 2, failedRounds: 3, proposerRoleId: s.roleIds[0] };
  item.voting = { threshold: 2 / 3, votes: s.roleIds.map((roleId, index) => ({ roleId, agree: index === 0, reason: index === 0 ? '' : '自动重放有重复写入风险' })), passed: false };
  const focusedRoles: string[] = []; let votes = 0; let freeSpeeches = 0;
  const config = options(s, (last, active) => {
    if (active !== item) return;
    if (last.includes('仅回应当前事项的关键异议')) return '取消重放并使用断电验收。';
    if (last.includes('仅进行本次定向处理')) { assert.match(last, /取消重放并使用断电验收/); return { consensus: true, discussionItemId: item.id, candidate: structuredCandidate, revisionChanges: '取消自动重放，增加断电恢复验收' }; }
    if (last.includes('核验实质修订')) return { material: true, objection: '自动重放有重复写入风险', reason: '取消旧方案的自动重放，补断电验收', evidence: '断电后只读取已确认存档' };
    if (last.includes('逐一确认候选结论')) { votes++; assert.match(last, /验收：断电后只读取已确认存档/); return { agree: true, conclusion: structuredConclusion }; }
    freeSpeeches++; return '不应再开启自由讨论';
  });
  config.getModel = role => ({ ...model, id: role.id });
  const complete = config.completion!;
  config.completion = (...args) => {
    if (/仅回应当前事项的关键异议|仅进行本次定向处理/.test(args[2].at(-1)?.content ?? '')) focusedRoles.push(args[0].id);
    return complete(...args);
  };
  const engine = new MeetingEngine(s, config);
  try { engine.start(); await finished(s); assert.deepEqual(focusedRoles, [s.roleIds[1], s.roleIds[0]]); assert.equal(freeSpeeches, 0); assert.equal(votes, 3); assert.equal(item.voting?.votes.filter(vote => vote.agree).length, 3); assert.equal(item.mergedItems?.[0].voting?.votes.filter(vote => vote.agree).length, 1); assert.equal(item.convergence.focusedUsed, true); assert.equal(item.result, structuredConclusion); } finally { engine.dispose(); }
});

test('pausing during the directed request does not grant another automatic round', async () => {
  const s = meeting(); const item = ordinaryItem(s, 'required');
  item.convergence = { supplementalTurns: 3, supplementalBatches: 2, failedRounds: 3 };
  let focusedCalls = 0, votes = 0;
  let signalStarted!: () => void, release!: (value: ReturnType<typeof response>) => void;
  const started = new Promise<void>(resolve => { signalStarted = resolve; });
  const request = new Promise<ReturnType<typeof response>>(resolve => { release = resolve; });
  const config = options(s); config.onChange = () => {};
  const complete = config.completion!;
  config.completion = (...args) => {
    const last = args[2].at(-1)?.content ?? '';
    if (last.includes('逐一确认候选结论')) votes++;
    if (!last.includes('仅进行本次定向处理')) return complete(...args);
    focusedCalls++; signalStarted(); return request;
  };
  const engine = new MeetingEngine(s, config);
  const late = response({ consensus: true, discussionItemId: item.id, candidate: structuredCandidate });
  try {
    engine.start(); await started;
    assert.equal(item.convergence.focusedUsed, true);
    engine.pause(); engine.resume(); release(late);
    await finished(s);
    assert.equal(focusedCalls, 1); assert.equal(votes, 0);
    assert.equal(item.status, 'unresolved'); assert.equal(item.followUp?.kind, 'stalled');
    assert.equal(item.result, undefined); assert.equal(s.discussionItems!.at(-1)!.status, 'incomplete');
  } finally { release(late); engine.dispose(); }
});

test('item-scoped authorization waits only after independent work, then rechecks the authorized item once', async () => {
  const s = meeting(); const item = ordinaryItem(s, 'required');
  s.discussionItems!.splice(2, 0, { id: 'independent', title: '独立日志设计', status: 'pending' });
  let affectedChecks = 0;
  const config = options(s, (last, active) => {
    if (active !== item || !last.includes('所有在线角色已回应')) return;
    affectedChecks++;
    if (affectedChecks === 1) return { consensus: false, discussionItemId: item.id, clarification: { question: '恢复演练的额外预算能否使用？', businessDecision: true, blocking: true, blockingScope: 'item', blockingReason: '没有额外预算授权无法决定恢复演练是否开展' } };
    assert.match(last, /批准恢复演练预算 300 元/);
    return { consensus: true, discussionItemId: item.id, candidate: structuredCandidate };
  });
  const complete = config.completion!;
  config.completion = (...args) => s.discussionItems!.find(value => value.status === 'active') === item && args[2].at(-1)?.content.includes('逐一确认候选结论') ? Promise.resolve(response({ agree: true, conclusion: structuredConclusion })) : complete(...args);
  const engine = new MeetingEngine(s, config);
  try {
    engine.start();
    const deadline = Date.now() + 2_000;
    while (!s.clarification && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(s.status, 'waiting'); assert.equal(s.discussionItems!.find(value => value.id === 'independent')?.status, 'completed'); assert.equal(item.status, 'unresolved'); assert.equal(affectedChecks, 1);
    engine.clarify('批准恢复演练预算 300 元'); await finished(s);
    assert.equal(item.status, 'completed'); assert.equal(affectedChecks, 2); assert.equal(s.discussionItems!.at(-1)!.status, 'completed');
  } finally { engine.dispose(); }
});

for (const reconnect of [false, true]) test('only actual recovery permits an unchanged no-vote candidate to be retried: ' + reconnect, async () => {
  const s = meeting(); const item = ordinaryItem(s, 'required'); item.status = 'unresolved'; s.discussionItems!.at(-1)!.status = 'active';
  item.result = '使用已有记录核对存档';
  item.voting = { threshold: 2 / 3, votes: s.roleIds.map(roleId => ({ roleId, agree: false, abstained: true, reason: '上次连接不可用' })), passed: false };
  item.followUp = { kind: 'votes', reason: '无有效票', nextStep: '恢复连接', reopenWhen: '实际重连', reconnectRoleIds: [s.roleIds[0]], ...(reconnect ? {} : { change: '用户上传业务报告，并未恢复连接' }) };
  s.roleSnapshots[0].connection = 'offline'; let ordinaryBallots = 0;
  const config = options(s, (last, active) => {
    if (last.includes('连接测试')) return 'OK';
    if (active !== item) return;
    if (last.includes('所有在线角色已回应')) return { consensus: true, discussionItemId: item.id, conclusion: item.result, revisionChanges: '仍然是原文' };
    if (last.includes('逐一确认候选结论')) { ordinaryBallots++; return { agree: true, conclusion: item.result }; }
  });
  const engine = new MeetingEngine(s, config);
  try {
    if (reconnect) await engine.reconnect(s.roleIds[0]);
    engine.start(); await finished(s);
    assert.equal(ordinaryBallots, reconnect ? 3 : 0);
    assert.equal(item.status, reconnect ? 'completed' : 'unresolved');
    if (reconnect) { assert.ok(item.mergedItems?.[0].voting?.votes.every(vote => vote.abstained)); assert.ok(s.messages.some(message => message.content.includes('在上一轮无有效票后已恢复连接'))); }
    else assert.equal(s.generatedAttachments?.length ?? 0, 0);
  } finally { engine.dispose(); }
});

test('required formal rejection keeps the ballot and blocks final documents', async () => {
  const s = meeting(); const item = ordinaryItem(s, 'required'); let finalProposals = 0;
  const engine = new MeetingEngine(s, options(s, (last, active) => {
    if (last.includes('所有在线角色已回应') && active?.kind === 'synthesis') finalProposals++;
    if (last.includes('逐一确认候选结论') && active === item) return { agree: false, conclusion: item.result, reason: '违反必需的恢复门禁' };
  }));
  try { engine.start(); await finished(s); assert.equal(item.status, 'rejected'); assert.match(item.rejectionReason!, /恢复门禁/); assert.equal(item.voting?.votes.length, 3); assert.equal(finalProposals, 0); assert.equal(s.discussionItems!.at(-1)!.status, 'incomplete'); assert.equal(s.generatedAttachments?.length ?? 0, 0); } finally { engine.dispose(); }
});

test('optional exclusion does not publish an unapproved final and reserved turns are not spent on ordinary retries', async () => {
  const s = meeting(); s.maxTurns = 6; const item = ordinaryItem(s, 'optional'); let ordinaryChecks = 0;
  const engine = new MeetingEngine(s, options(s, (last, active) => {
    if (last.includes('所有在线角色已回应') && active === item) { ordinaryChecks++; return { consensus: false, discussionItemId: item.id, reason: '未核对独立优化' }; }
    if (last.includes('逐一确认候选结论') && active?.kind === 'synthesis') return { agree: false, conclusion: active.result, reason: '交付遗漏关键验收场景' };
  }));
  try {
    engine.start(); await finished(s);
    assert.equal(ordinaryChecks, 1); assert.equal(s.turn, s.maxTurns); assert.equal(s.discussionItems!.at(-1)!.status, 'incomplete');
    assert.equal(s.generatedAttachments?.length ?? 0, 0); assert.match(s.summary, /拟排除的事项/); assert.doesNotMatch(s.summary, /最终审核已排除的事项/);
  } finally { engine.dispose(); }
});

for (const requirement of ['required', 'optional'] as const) test('an ordinary first round must not consume the final review reserve: ' + requirement, async () => {
  const s = meeting(); s.maxTurns = s.roleIds.length; const item = ordinaryItem(s, requirement);
  const final = s.discussionItems!.at(-1)!;
  const engine = new MeetingEngine(s, options(s));
  try {
    engine.start(); await finished(s);
    assert.equal(s.messages.filter(m => m.kind === 'speech' && m.discussionItemId === item.id).length, 0);
    assert.equal(item.status, 'unresolved');
    assert.match(item.followUp?.reason ?? '', /预留.*最终审核|最终审核.*预留/);
    assert.equal(final.status, requirement === 'optional' ? 'completed' : 'incomplete');
    assert.equal(s.turn, requirement === 'optional' ? s.maxTurns : 0);
    assert.deepEqual(final.voting?.excludedItemIds, requirement === 'optional' ? [item.id] : undefined);
    if (requirement === 'required') {
      assert.equal(s.maxTurns, 3);
      engine.continue(); await finished(s);
      assert.equal(s.maxTurns, 6);
      assert.equal(s.turn, 6);
      assert.equal(item.status, 'completed');
      assert.equal(final.status, 'completed');
    }
  } finally { engine.dispose(); }
});

for (const finalAbstains of [false, true]) test('explicit online abstentions need new input, not reconnection: ' + finalAbstains, async () => {
  const s = meeting(); const item = finalAbstains ? s.discussionItems!.at(-1)! : ordinaryItem(s, 'required');
  let ballots = 0; let reconnects = 0;
  const engine = new MeetingEngine(s, options(s, (last, active) => {
    if (last.includes('连接测试')) reconnects++;
    if (last.includes('逐一确认候选结论') && active === item) {
      ballots++; return { agree: false, abstained: true, conclusion: item.result, reason: '没有恢复演练的记录，无法评估' };
    }
  }));
  try {
    engine.start(); await finished(s);
    assert.equal(ballots, 3); assert.equal(reconnects, 0);
    assert.equal(item.status, finalAbstains ? 'incomplete' : 'unresolved');
    assert.ok(s.roleSnapshots.every(role => role.connection === 'online'));
    assert.match(item.followUp?.reason ?? '', /没有恢复演练的记录/);
    assert.match(item.followUp?.nextStep ?? '', /补充.*(材料|证据)|补齐.*(材料|证据)/);
    assert.doesNotMatch(item.followUp?.reopenWhen ?? '', /连接|重连/);
    assert.equal(s.generatedAttachments?.length ?? 0, 0);
  } finally { engine.dispose(); }
});

for (const edit of ['format', 'rename', 'paraphrase', 'empty-description', 'unverifiable-review', 'unmatched-objection', 'conclusion-only-evidence'] as const) test('superficial final revision does not trigger another ballot: ' + edit, async () => {
  const s = meeting(); let revisions = 0; let ballots = 0; let reviews = 0;
  const requiresReview = ['unverifiable-review', 'unmatched-objection', 'conclusion-only-evidence'].includes(edit);
  const engine = new MeetingEngine(s, options(s, (last, active) => {
    if (last.includes('核验实质修订')) {
      reviews++; assert.match(last, /缺少断电后验收/);
      return { material: true, reason: '已补齐断电验收', objection: edit === 'unmatched-objection' ? '未出现在原票的意见' : '缺少断电后验收',
        evidence: edit === 'unverifiable-review' ? '补充断电后验收' : edit === 'conclusion-only-evidence' ? '系统仅在网络正常时进行恢复' : recoveryAcceptance };
    }
    if (last.includes('所有在线角色已回应')) {
      revisions++;
      return { consensus: true, discussionItemId: active!.id, conclusion: revisions > 1 && edit !== 'format' && edit !== 'rename' ? '系统仅在网络正常时进行恢复' : '仅在联网时恢复系统',
        revisionChanges: revisions > 1 ? (edit === 'empty-description' ? '   ' : '补充断电后验收') : undefined,
        artifacts: [{ name: revisions > 1 && edit === 'rename' ? '新版方案.md' : '方案.md', content: revisions > 1 && edit === 'format' ? '##   恢复方案\n\n-   **仅在联网时恢复系统**' : '# 恢复方案\n- 仅在联网时恢复系统' + (revisions > 1 && requiresReview ? '\n' + recoveryAcceptance : '') }] };
    }
    if (last.includes('逐一确认候选结论')) { ballots++; return { agree: false, conclusion: active!.result, reason: '缺少断电后验收' }; }
  }));
  try {
    engine.start(); await finished(s);
    const final = s.discussionItems!.at(-1)!;
    assert.equal(revisions, 2); assert.equal(ballots, 3); assert.equal(reviews, requiresReview ? 1 : 0);
    assert.equal(final.status, 'incomplete'); assert.match(final.followUp?.reason ?? '', /实质修订/);
    assert.ok(final.mergedItems?.some(record => record.voting?.votes.length === 3));
    assert.equal(s.generatedAttachments?.length ?? 0, 0);
  } finally { engine.dispose(); }
});


test('a later optional item leaves the last complete round to final review', async () => {
  const s = meeting(); s.maxTurns = 6;
  const optional = ordinaryItem(s, 'optional'); optional.status = 'pending';
  const earlier: typeof optional = { id: 'earlier', title: '必交恢复验收', status: 'active', deliveryRequirement: 'required' };
  s.discussionItems!.splice(1, 0, earlier);
  const final = s.discussionItems!.at(-1)!;
  const engine = new MeetingEngine(s, options(s));
  try {
    engine.start(); await finished(s);
    assert.equal(earlier.status, 'completed');
    assert.equal(optional.status, 'unresolved');
    assert.equal(final.status, 'completed');
    assert.deepEqual(final.voting?.excludedItemIds, [optional.id]);
    assert.equal(s.messages.filter(m => m.kind === 'speech' && m.discussionItemId === optional.id).length, 0);
    assert.equal(s.turn, 6);
  } finally { engine.dispose(); }
});

test('an ordinary paraphrase with an unsupported change claim keeps the original failed ballot', async () => {
  const s = meeting(); const item = ordinaryItem(s, 'required'); s.consensusThreshold = 1;
  let proposals = 0, ballots = 0, reviews = 0;
  const engine = new MeetingEngine(s, options(s, (last, active) => {
    if (active !== item) return;
    if (last.includes('核验实质修订')) {
      reviews++; assert.match(last, /缺少断电后验收/); return { material: false, reason: '新版仍只覆盖联网恢复' };
    }
    if (last.includes('所有在线角色已回应')) {
      proposals++;
      return { consensus: true, discussionItemId: item.id, conclusion: proposals === 1 ? '仅在联网时恢复系统' : '系统只在网络连接可用时恢复', revisionChanges: '已全面优化，并补充断电后验收' };
    }
    if (last.includes('逐一确认候选结论')) {
      ballots++; return { agree: ballots === 1, conclusion: item.result, reason: ballots === 1 ? '' : '缺少断电后验收' };
    }
  }));
  try {
    engine.start(); await finished(s);
    assert.equal(proposals, 2); assert.equal(reviews, 0); assert.equal(ballots, 3);
    assert.equal(item.status, 'unresolved'); assert.match(item.followUp?.reason ?? '', /实质修订/);
    assert.equal(item.voting?.passed, false); assert.equal(item.result, '仅在联网时恢复系统');
  } finally { engine.dispose(); }
});


test('mixed abstentions track only the failed voter for reconnection and retain the business action', async () => {
  const s = meeting(); const item = ordinaryItem(s, 'required');
  let ballots = 0; let checked = false;
  const config = options(s, (last, active) => {
    if (last.includes('连接测试')) throw new Error('模拟模型仍然不可用');
    if (last.includes('逐一确认候选结论') && active === item) {
      if (++ballots === 1) return '无效票据';
      return { agree: false, abstained: true, conclusion: item.result, reason: '还缺恢复演练记录' };
    }
  });
  config.onChange = () => {
    if (checked || !item.followUp?.reconnectRoleIds) return;
    assert.deepEqual(item.followUp.reconnectRoleIds, [s.roleIds[0]]);
    assert.match(item.followUp.reason, /还缺恢复演练记录/);
    assert.match(item.followUp.nextStep, /连接.*补充可核验的材料/);
    checked = true;
  };
  const engine = new MeetingEngine(s, config);
  try {
    engine.start(); await finished(s);
    assert.equal(ballots, 3); assert.equal(checked, true);
    assert.equal(item.status, 'unresolved');
  } finally { engine.dispose(); }
});

test('correction cannot repeat a speaker when the budget only covers first speeches and final review', async () => {
  const s = meeting(); s.maxTurns = 6;
  const item = ordinaryItem(s, 'required'); const final = s.discussionItems!.at(-1)!;
  let corrected = false; let firstSpeech = true;
  const config = options(s, (last, active) => {
    if (last.includes('主持阶段：纠偏')) {
      corrected = true;
      return `请首位角色补充。<speaker_order>${JSON.stringify({ roleIds: [s.roleIds[0]] })}</speaker_order>`;
    }
    if (last.includes('主持阶段：')) return '请继续当前事项。<speaker_order>{"roleIds":[]}</speaker_order>';
    if (active === item && firstSpeech) { firstSpeech = false; return '建议先讨论事项1。'; }
  });
  config.getDefaultModel = () => model;
  const engine = new MeetingEngine(s, config);
  try {
    engine.start(); await finished(s);
    assert.equal(corrected, true);
    assert.deepEqual(s.messages.filter(m => m.kind === 'speech' && m.discussionItemId === item.id).map(m => m.roleId), s.roleIds);
    assert.equal(item.status, 'completed'); assert.equal(final.status, 'completed'); assert.equal(s.turn, 6);
  } finally { engine.dispose(); }
});

test('even a positive review cannot revote unchanged final documents with a paraphrased conclusion', async () => {
  const s = meeting(); const final = s.discussionItems!.at(-1)!;
  const paraphrase = '系统只在网络连接可用时恢复';
  let proposals = 0, reviews = 0, ballots = 0;
  const engine = new MeetingEngine(s, options(s, (last, active) => {
    if (last.includes('核验实质修订')) {
      reviews++;
      return { material: true, objection: '缺少断电验收', reason: '已补齐断电验收', evidence: paraphrase };
    }
    if (last.includes('所有在线角色已回应')) {
      proposals++;
      return { consensus: true, discussionItemId: active!.id, conclusion: proposals === 1 ? '仅在联网时恢复系统' : paraphrase,
        artifacts: [{ name: '恢复方案.md', content: '# 恢复方案\n- 仅在联网时恢复系统' }], revisionChanges: '补充断电验收' };
    }
    if (last.includes('逐一确认候选结论')) { ballots++; return { agree: false, conclusion: active!.result, reason: '缺少断电验收' }; }
  }));
  try {
    engine.start(); await finished(s);
    assert.equal(proposals, 2); assert.equal(reviews, 0); assert.equal(ballots, 3);
    assert.equal(final.status, 'incomplete'); assert.match(final.followUp?.reason ?? '', /正文或交付范围/);
    assert.ok(final.mergedItems?.some(record => record.voting?.votes.length === 3));
    assert.equal(s.generatedAttachments?.length ?? 0, 0);
  } finally { engine.dispose(); }
});

test('saved final review input reaches the next review even when later host messages concern another item', async () => {
  const s = meeting(); const final = s.discussionItems!.at(-1)!;
  const change = '已取得断电演练记录 R-2026，恢复后只读取已确认存档';
  s.status = 'completed'; final.status = 'incomplete';
  final.followUp = { kind: 'votes', reason: '材料不足', nextStep: '补断电记录', reopenWhen: '有断电演练记录', change };
  s.messages.push({ id: 'review-input', kind: 'host', discussionItemId: final.id, content: '复议补充：' + change, createdAt: 1 },
    { id: 'other', kind: 'host', discussionItemId: 'done', content: '另一事项的说明', createdAt: 2 });
  let proposal = '';
  const engine = new MeetingEngine(s, options(s, last => { if (last.includes('所有在线角色已回应')) proposal = last; }));
  try {
    engine.continue(); await finished(s);
    assert.ok(proposal.includes(change)); assert.equal(final.status, 'completed');
    assert.ok(final.mergedItems?.some(record => record.followUp?.change === change));
  } finally { engine.dispose(); }
});


for (const scenario of ['all-pass', 'child-fails', 'optional-child-fails', 'uncovered', 'wrong-source', 'no-budget'] as const) test('discussed remedies become independent child items: ' + scenario, async () => {
  const s = meeting(); const parent = ordinaryItem(s, scenario === 'optional-child-fails' ? 'optional' : 'required');
  parent.result = '旧方案允许自动重放写入';
  parent.convergence = { supplementalTurns: 3, supplementalBatches: 2, failedRounds: 3, proposerRoleId: s.roleIds[0] };
  const reasons = ['自动重放有重复写入风险', '没有限制恢复授权'];
  const original = parent.voting = { discussionItemId: parent.id, threshold: 2 / 3, votes: s.roleIds.map((roleId, i) => ({ roleId, agree: i === 0, reason: reasons[i - 1] ?? '' })), passed: false };
  const evidence = ['断电后只读取已确认的存档，不自动重放写入。', '仅当管理员显式确认授权才执行恢复操作。'];
  const remedyTitles = ['取消自动重放', '限制恢复授权'];
  const childDecisions = ['恢复时仅加载已确认存档，禁止自动重放写入。', '恢复前必须确认管理员授权，否则不得写入。'];
  if (scenario === 'no-budget') s.maxTurns = 7;
  s.messages.push({ id: 'other-source', discussionItemId: 'done', kind: 'speech', roleId: s.roleIds[0], content: evidence[0], createdAt: Date.now() });
  const seen = new Set<string>();
  const config = options(s, (last, active, messages) => {
    if (active === parent) {
      if (last.includes('仅回应当前事项的关键异议')) return scenario === 'wrong-source' ? evidence[1] : evidence.join('\n');
      if (last.includes('仅进行本次定向处理')) {
        const remedies = evidence.map((quote, i) => ({ title: remedyTitles[i], quote, objections: [reasons[i]] }));
        return { consensus: false, discussionItemId: parent.id, discussionRemedies: [...remedies.slice(0, scenario === 'uncovered' ? 1 : 2), remedies[0]] };
      }
      if (last.includes('逐一确认候选结论')) assert.fail('不得把补法当作父项新版直接表决');
    }
    const index = remedyTitles.indexOf(active?.title ?? '');
    if (index < 0) {
      if (active?.kind === 'synthesis' && last.includes('所有在线角色已回应')) {
        assert.ok(scenario === 'all-pass' || scenario === 'optional-child-fails');
        const synthesis = messages[0].content.split('会议记忆：')[0];
        if (scenario === 'all-pass') {
          assert.equal(parent.status, 'completed');
          assert.ok(childDecisions.every(decision => synthesis.includes(decision)));
        } else {
          assert.equal(parent.status, 'unresolved');
          assert.match(synthesis, /明确排除于本次交付/);
          assert.ok(!childDecisions.some(decision => synthesis.includes(decision)));
        }
      }
      return;
    }
    assert.equal(parent.status, 'unresolved');
    assert.deepEqual(parent.voting, original);
    seen.add(active!.id);
    if (last.includes('所有在线角色已回应')) return { consensus: true, discussionItemId: active!.id, conclusion: childDecisions[index] };
    if (last.includes('逐一确认候选结论')) return { discussionItemId: active!.id, agree: !scenario.endsWith('child-fails') || index === 0, conclusion: childDecisions[index], reason: '恢复授权需要进一步核实' };
    return '请核对本补法对应的原异议和验收条件。';
  });
  const engine = new MeetingEngine(s, config);
  try {
    engine.start(); await finished(s);
    const children = s.discussionItems!.filter(item => item.remedy?.parentId === parent.id);
    assert.equal(children.length, scenario === 'wrong-source' || scenario === 'no-budget' || scenario === 'uncovered' ? 0 : 2);
    assert.deepEqual(children.map(item => item.remedy!.sequence), children.map((_, i) => i + 1));
    assert.deepEqual(children.map(item => item.id), [...seen]);
    for (const item of children) assert.equal(item.voting?.discussionItemId, item.id);
    assert.equal(s.messages.filter(message => message.content.startsWith('讨论里已经提出补法：')).length, children.length ? 1 : 0);
    if (scenario === 'all-pass') {
      assert.equal(parent.status, 'completed'); assert.equal(parent.voting, undefined);
      assert.deepEqual(parent.mergedItems?.at(-1)?.voting, original);
      for (const decision of childDecisions) assert.ok(parent.result?.includes(decision));
      assert.ok(!parent.result?.includes('旧方案允许自动重放写入'));
      assert.equal(s.discussionItems!.at(-1)?.status, 'completed');
    } else {
      assert.equal(parent.status, 'unresolved'); assert.deepEqual(parent.voting, original);
      const final = s.discussionItems!.at(-1)!;
      if (scenario === 'optional-child-fails') {
        assert.equal(final.status, 'completed');
        assert.ok(final.voting?.excludedItemIds?.includes(parent.id));
      } else {
        assert.equal(final.status, 'incomplete'); assert.equal(s.generatedAttachments?.length ?? 0, 0);
      }
      for (const decision of childDecisions) assert.ok(!s.decisions.includes(decision));
    }
  } finally { engine.dispose(); }
});


test('a normal failed ballot splits one discussed remedy and keeps older history without duplicating it', async () => {
  const s = meeting(); const parent = ordinaryItem(s);
  const old = '确认时允许按文字查找依赖条款';
  const objection = '提交时没有复核依赖项是否受质疑';
  const quote = '提交时用版本和条款标识在事务内复核受质疑状态，命中则保留草稿。';
  const resolution = quote + '验收：受质疑不得推进，无质疑条款正常确认。';
  parent.mergedItems = [{ id: parent.id, title: parent.title, status: 'unresolved', result: '更早的历史记录' }];
  let parentVotes = 0; let childVotes = 0; let sourceId = '';
  const config = options(s, (last, active) => {
    if (active === parent) {
      if (last.includes('所有在线角色已回应')) {
        if (!parent.voting) return { consensus: true, discussionItemId: parent.id, conclusion: old };
        assert.match(last, /discussionRemedies/);
        sourceId = s.messages.find(message => message.discussionItemId === parent.id && message.kind === 'speech' && message.content === quote)!.id;
        return { consensus: false, discussionItemId: parent.id, discussionRemedies: [{ title: '提交时复核依赖', quote, objections: [objection] }] };
      }
      if (last.includes('逐一确认候选结论')) return { agree: parentVotes++ === 0, conclusion: old, reason: objection };
      return parent.voting ? quote : '检查确认请求的依赖处理。';
    }
    if (active?.remedy) {
      if (last.includes('所有在线角色已回应')) return { consensus: true, discussionItemId: active.id, conclusion: resolution, artifacts: [{ name: '不得独立发布.md', content: '子项材料' }] };
      if (last.includes('逐一确认候选结论')) {
        childVotes++;
        return { agree: true, discussionItemId: childVotes === 1 ? parent.id : active.id, conclusion: resolution };
      }
      return '核对这项补法是否消除提交时的竞态。';
    }
  });
  const engine = new MeetingEngine(s, config);
  try {
    engine.start(); await finished(s);
    const child = s.discussionItems!.find(item => item.remedy)!;
    assert.equal(parentVotes, 3); assert.equal(childVotes, 3);
    assert.equal(child.remedy?.messageId, sourceId);
    assert.equal(child.voting?.votes.filter(vote => vote.abstained).length, 1);
    assert.equal(parent.status, 'completed');
    assert.deepEqual(parent.mergedItems?.map(item => item.result), ['更早的历史记录', old]);
    assert.equal(parent.mergedItems?.at(-1)?.voting?.passed, false);
    assert.match(parent.result ?? '', /2\.1 提交时复核依赖/);
    assert.ok(!s.generatedAttachments?.some(file => file.discussionItemId === child.id));
  } finally { engine.dispose(); }
});

test('a final evidence blocker stops immediately, survives reload and reopens only after material is supplied', async () => {
  const s = meeting(); const final = s.discussionItems!.at(-1)!;
  const pending = { kind: 'evidence', reason: '缺 R-27 原始恢复记录', nextStep: '归档方补交 R-27', reopenWhen: 'R-27 可查且能核对恢复结果' };
  let checks = 0, votes = 0;
  const engine = new MeetingEngine(s, options(s, (last, active) => {
    if (last.includes('所有在线角色已回应')) { checks++; return { consensus: false, discussionItemId: active!.id, followUp: pending }; }
    if (last.includes('逐一确认候选结论')) votes++;
  }));
  const store = new Store(':memory:', { encrypt: v => v, decrypt: v => v });
  try {
    engine.start(); await finished(s);
    assert.equal(checks, 1); assert.equal(votes, 0); assert.equal(s.turn, 3);
    assert.equal(final.status, 'incomplete'); assert.match(s.statusReason!, /交付未完成/);
    for (const key of ['reason', 'nextStep', 'reopenWhen'] as const) { assert.equal(final.followUp?.[key], pending[key]); assert.ok(s.summary.includes(pending[key])); }
    assert.equal(s.generatedAttachments?.length ?? 0, 0);
    const state = store.getState(); state.meetings.push(s); store.saveState(state);
    const loaded = store.getState().meetings[0]; const saved = loaded.discussionItems!.at(-1)!;
    let newChecks = 0;
    const resumed = new MeetingEngine(loaded, options(loaded, (last, _active, messages) => {
      if (last.includes('所有在线角色已回应')) { newChecks++; assert.match(last, /R-27：恢复后只读取已确认存档/); }
      if (last.includes('逐一确认候选结论')) { votes++; assert.match(messages[0].content, /R-27：恢复后只读取已确认存档/); assert.match(last, /成果附件/); assert.equal(loaded.generatedAttachments?.length ?? 0, 0); }
    }));
    try {
      assert.throws(() => resumed.continue(), /补充/);
      assert.equal(loaded.status, 'completed'); assert.equal(loaded.maxTurns, s.maxTurns); assert.equal(newChecks, 0);
      saved.followUp!.change = 'R-27：恢复后只读取已确认存档';
      loaded.messages.push({ id: 'r27', kind: 'host', discussionItemId: saved.id, content: '复议补充：' + saved.followUp!.change, createdAt: 42 });
      resumed.continue(); await finished(loaded);
      assert.equal(newChecks, 1); assert.equal(votes, 3); assert.equal(saved.status, 'completed'); assert.equal(loaded.generatedAttachments?.length, 2);
    } finally { resumed.dispose(); }
  } finally { engine.dispose(); store.close(); }
});

test('legacy no-candidate replies cannot start an endless sequence by paraphrasing the same missing record', async () => {
  const s = meeting(); let checks = 0;
  const engine = new MeetingEngine(s, options(s, (last, active) => {
    if (last.includes('所有在线角色已回应')) {
      checks++; return { consensus: false, discussionItemId: active!.id, reason: checks === 1 ? '没有拿到 R-27 归档' : '归档 R-27 尚未收到', nextStep: '补充 R-27' };
    }
    assert.doesNotMatch(last, /逐一确认候选结论/);
  }));
  try {
    engine.start(); await finished(s);
    const final = s.discussionItems!.at(-1)!;
    assert.equal(checks, 2); assert.equal(s.turn, 6); assert.equal(final.status, 'incomplete');
    assert.match(final.followUp!.reason, /R-27/); assert.match(final.followUp!.nextStep, /补充 R-27/);
    assert.throws(() => engine.continue(), /补充/);
  } finally { engine.dispose(); }
});
