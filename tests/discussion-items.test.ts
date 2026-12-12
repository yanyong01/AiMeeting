import test from 'node:test';
import assert from 'node:assert/strict';
import type { Meeting } from '../src/shared/types';
import { discussionItemNumbers } from '../src/shared/discussion-numbering';
import { DEFAULT_ROLES } from '../src/shared/defaults';
import { convergenceBudgetText, discussionProgress, discussionVoteLabel, discussionVoteText, discussionSystemMessage } from '../src/renderer/discussion-items';

function meeting(overrides: Partial<Meeting> = {}): Meeting {
  return {
    id: 'discussion-progress', title: '技术评审', goal: '', roleIds: [], roleSnapshots: [], attachments: [], messages: [],
    handQueue: [], clarification: null, decisions: [], summary: '', summaries: [], memory: '', status: 'running', mode: 'demo',
    turn: 0, pointer: 0, version: 0, coveredRoleIds: [], maxTurns: 40, limitMinutes: 30,
    createdAt: 1, updatedAt: 1, startedAt: 1, ...overrides
  };
}

test('legacy host decisions stay out of discussion items even without a structured agenda', () => {
  for (const discussionItems of [undefined, []]) {
    const source = meeting({ discussionItems, decisions: ['首版仅支持附件 tab 内查看，暂缓导出（建议）', '采用建议规则', '允许终止，并在产物中明确标记未决/未完成'] });
    const before = structuredClone(source);
    assert.deepEqual(discussionProgress(source), { items: [], completed: 0, current: 0, total: 0, percent: 0 });
    assert.deepEqual(source, before);
  }
});

test('host answers do not append completed items after the final synthesis', () => {
  const discussionItems: NonNullable<Meeting['discussionItems']> = Array.from({ length: 27 }, (_, index) => ({
    id: String(index + 1), title: index === 26 ? '总结与成果交付' : '讨论事项 ' + (index + 1),
    status: index === 0 ? 'completed' : index === 1 ? 'active' : 'pending',
    ...(index === 0 ? { result: '已通过的团队结论' } : {}),
    ...(index === 26 ? { kind: 'synthesis' as const } : {})
  }));
  const source = meeting({ discussionItems, decisions: ['已通过的团队结论', '首版仅支持附件 tab 内查看，暂缓导出（建议）', '采用建议规则', '允许终止，并在产物中明确标记未决/未完成'] });
  const before = structuredClone(source);
  const progress = discussionProgress(source);
  assert.equal(progress.total, 27);
  assert.equal(progress.current, 2);
  assert.equal(progress.completed, 1);
  assert.equal(progress.percent, 4);
  assert.deepEqual(progress.items, discussionItems);
  assert.equal(progress.items.at(-1)?.kind, 'synthesis');
  assert.deepEqual(source, before);
});

test('new host decisions leave agenda progress unchanged', () => {
  const source = meeting({ discussionItems: [{ id: 'topic', title: '产品范围', status: 'active' }] });
  const before = discussionProgress(source);
  source.decisions.push('暂缓导出', '暂缓导出', '');
  assert.deepEqual(discussionProgress(source), before);
  assert.deepEqual(source.decisions, ['暂缓导出', '暂缓导出', '']);
});

test('real discussion items survive matching decision text and generic titles', () => {
  const source = meeting({
    discussionItems: [
      { id: 'first', title: '讨论事项 1', status: 'completed', result: '采用建议规则' },
      { id: 'second', title: '正式议程', status: 'completed', result: '采用建议规则' }
    ],
    decisions: ['采用建议规则', '另一个发起人决定']
  });
  const progress = discussionProgress(source);
  assert.deepEqual(progress.items, source.discussionItems);
  assert.equal(progress.total, 2);
  assert.equal(progress.current, 2);
  assert.equal(progress.completed, 2);
  assert.equal(progress.percent, 100);
});

test('structured discussion progress counts completed, active and pending items', () => {
  const progress = discussionProgress(meeting({ discussionItems: [
    { id: '1', title: '范围', status: 'completed', result: '先做核心链路。' },
    { id: '2', title: '数据模型', status: 'active' },
    { id: '3', title: '发布计划', status: 'pending' }
  ] }));
  assert.equal(progress.completed, 1);
  assert.equal(progress.total, 3);
  assert.equal(progress.percent, 33);
  assert.deepEqual(progress.items.map(item => item.status), ['completed', 'active', 'pending']);
});

test('rejected items count as handled progress without becoming approved decisions', () => {
  const source = meeting({ discussionItems: [
    { id: '1', title: '已通过', status: 'completed', result: '已确认结论' },
    { id: '2', title: '已否决', status: 'rejected', result: '未确认候选', rejectionReason: '明确反对超过80%', voting: { threshold: 2 / 3, passed: false, votes: [] } },
    { id: '3', title: '当前事项', status: 'active' },
    { id: '4', title: '后续事项', status: 'pending' }
  ], decisions: ['已确认结论'] });
  const progress = discussionProgress(source);
  assert.equal(progress.completed, 2);
  assert.equal(progress.current, 3);
  assert.equal(progress.total, 4);
  assert.equal(progress.percent, 50);
  assert.deepEqual(progress.items.map(item => item.status), ['completed', 'rejected', 'active', 'pending']);
  assert.deepEqual(source.decisions, ['已确认结论']);
});

test('discussion vote labels keep approved votes visible alongside dissent and abstention', () => {
  assert.deepEqual([
    discussionVoteLabel({ agree: true }),
    discussionVoteLabel({ agree: false }),
    discussionVoteLabel({ agree: false, abstained: true })
  ], ['同意（有效票）', '不同意见', '弃权（不计入）']);
});


test('approved votes omit repeated text while dissent and abstention retain reasons', () => {
  assert.equal(discussionVoteText({ roleId: 'a', agree: true, reason: '候选结论全文，不应重复' }, 'PM'), '同意（有效票） · PM');
  assert.equal(discussionVoteText({ roleId: 'a', agree: true, reason: '' }, 'PM'), '同意（有效票） · PM');
  assert.equal(discussionVoteText({ roleId: 'b', agree: false, reason: '回滚尚未演练' }, 'QA'), '不同意见 · QA：回滚尚未演练');
  assert.equal(discussionVoteText({ roleId: 'c', agree: false, abstained: true, reason: '缺少评估材料' }, '架构师'), '弃权（不计入） · 架构师：缺少评估材料');
  assert.equal(discussionVoteText({ roleId: 'b', agree: false, reason: '  ' }, 'QA'), '不同意见 · QA：未提供不同意原因');
  assert.equal(discussionVoteText({ roleId: 'c', agree: false, abstained: true, reason: '' }, '架构师'), '弃权（不计入） · 架构师：未提供弃权原因');
});

test('convergence budget distinguishes current-item limits from meeting totals', () => {
  const roleSnapshots = DEFAULT_ROLES.slice(0, 4).map((role, index) => ({
    ...structuredClone(role), modelId: role.id, connection: index < 3 ? 'online' as const : 'offline' as const
  }));
  const source = meeting({
    turn: 16, maxTurns: 100, roleSnapshots,
    discussionItems: [{ id: 'architecture', title: '桌面架构选型', status: 'active', convergence: { supplementalTurns: 2, supplementalBatches: 2, failedRounds: 1, blocker: '缺少验证材料' } }]
  });
  assert.deepEqual(convergenceBudgetText(source), {
    summary: '当前事项补充预算：2/2 批 · 2/3 人次 · 共识检查 1/3 次',
    detail: '整场正式发言：16/100。单事项补充最多两批、合计不超过在线角色数；到限后停止自由讨论：最多一次定向处理，或记录缺口、责任方和重开条件；为最终审核预留预算。'
  });
  assert.equal(convergenceBudgetText(meeting()), undefined);
  assert.equal(convergenceBudgetText(meeting({ discussionItems: [{ id: 'active', title: '当前事项', status: 'active' }] })), undefined);
});

test('historical approval messages render concisely without changing original content', () => {
  const message = { id: 'vote', kind: 'system' as const, roleId: 'pm', content: 'PM明确同意候选结论：完整候选结论', createdAt: 1 };
  assert.equal(discussionSystemMessage(message, 'PM'), 'PM：同意');
  assert.equal(message.content, 'PM明确同意候选结论：完整候选结论');
  assert.equal(discussionSystemMessage({ ...message, content: '【体验模式模拟确认】' + message.content }, 'PM'), '【体验模式模拟确认】PM：同意');
  for (const content of ['候选结论：完整候选结论', 'PM未同意同一候选结论：缺少回滚演练', 'PM本次表决视为弃权，不计入有效票：请求超时']) {
    assert.equal(discussionSystemMessage({ ...message, content }, 'PM'), content);
  }
  assert.equal(discussionSystemMessage({ ...message, kind: 'speech' }, 'PM'), message.content);
  assert.equal(discussionSystemMessage({ ...message, roleId: undefined }, 'PM'), message.content);
});

test('historical failed checks use consensus-check wording without rewriting stored messages', () => {
  const message = { id: 'check', kind: 'system' as const, content: '当前事项第 2 轮未通过：缺少验收证据', createdAt: 1 };
  assert.equal(discussionSystemMessage(message), '当前事项第 2 次共识检查未通过：缺少验收证据');
  assert.equal(message.content, '当前事项第 2 轮未通过：缺少验收证据');
});


test('discussion tab uses the active ordinal while actual completion progress stays separate', () => {
  const discussionItems: NonNullable<Meeting['discussionItems']> = Array.from({ length: 10 }, (_, index) => ({
    id: String(index + 1), title: `事项 ${index + 1}`, status: index === 9 ? 'active' : 'completed'
  }));
  const progress = discussionProgress(meeting({ discussionItems }));
  assert.equal(progress.current, 10);
  assert.equal(progress.total, 10);
  assert.equal(progress.completed, 9);
  assert.equal(progress.percent, 90);
});

test('all completed items keep the final ordinal without overflowing the total', () => {
  const discussionItems: NonNullable<Meeting['discussionItems']> = Array.from({ length: 10 }, (_, index) => ({
    id: String(index + 1), title: `事项 ${index + 1}`, status: 'completed'
  }));
  const progress = discussionProgress(meeting({ discussionItems }));
  assert.equal(progress.current, 10);
  assert.equal(progress.total, 10);
  assert.equal(progress.percent, 100);
  assert.equal(discussionProgress(meeting({ decisions: ['旧会议结论'] })).current, 0);
});

test('current ordinal follows item order rather than completed count', () => {
  const progress = discussionProgress(meeting({ discussionItems: [
    { id: '1', title: '待处理', status: 'pending' },
    { id: '2', title: '当前讨论', status: 'active' },
    { id: '3', title: '已处理', status: 'completed' }
  ] }));
  assert.equal(progress.current, 2);
  assert.equal(progress.completed, 1);
  assert.equal(discussionProgress(meeting({ discussionItems: [
    { id: '1', title: '当前讨论', status: 'active' },
    { id: '2', title: '待处理', status: 'pending' }
  ] })).current, 1);
});

test('empty and unfinished agendas without an active item have no current ordinal', () => {
  const empty = discussionProgress(meeting());
  assert.equal(empty.current, 0);
  assert.equal(empty.total, 0);
  assert.equal(empty.percent, 0);
  for (const firstStatus of ['pending', 'completed'] as const) {
    const progress = discussionProgress(meeting({ discussionItems: [
      { id: '1', title: '事项一', status: firstStatus },
      { id: '2', title: '待处理', status: 'pending' }
    ] }));
    assert.equal(progress.current, 0);
    assert.equal(progress.total, 2);
  }
});


test('remedies keep hierarchical labels without shifting later main items', () => {
  const source = meeting({ discussionItems: [
    ...Array.from({ length: 4 }, (_, i) => ({ id: String(i), title: '已确认前项', status: 'completed' as const })),
    { id: 'parent', title: '推进规则', status: 'unresolved' },
    { id: 'c1', title: '版本绑定', status: 'completed', remedy: { parentId: 'parent', sequence: 1, messageId: 'm1', quote: '版本绑定', objections: ['缺少版本'] } },
    { id: 'c2', title: '事务复核', status: 'active', remedy: { parentId: 'parent', sequence: 2, messageId: 'm2', quote: '事务复核', objections: ['缺少复核'] } },
    { id: 'next', title: '下一主项', status: 'pending' },
    { id: 'final', title: '交付', kind: 'synthesis', status: 'pending' },
  ] });
  let progress = discussionProgress(source);
  const numbers = discussionItemNumbers(progress.items);
  assert.deepEqual(['parent', 'c1', 'c2', 'next', 'final'].map(id => numbers.get(id)), ['5', '5.1', '5.2', '6', '7']);
  assert.equal(progress.currentLabel, '5.2'); assert.equal(progress.completed, 4); assert.equal(progress.total, 7);
  source.discussionItems![4].status = 'completed'; source.discussionItems![6].status = 'completed'; source.discussionItems![7].status = 'active';
  progress = discussionProgress(source);
  assert.equal(progress.current, 6); assert.equal(progress.currentLabel, undefined); assert.equal(progress.completed, 5);
});
