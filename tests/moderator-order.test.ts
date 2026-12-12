import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ROLES } from '../src/shared/defaults';
import { moderatorOrder, moderatorText } from '../src/main/moderator-order';

const roles = DEFAULT_ROLES.slice(0, 3).map((role, index) => ({ ...role, id: ['pm', 'security', 'dev'][index], name: ['PM', '顾慎', '研发负责人'][index], title: ['项目经理', '安全工程师', '研发工程师'][index], connection: 'online' as const }));

test('explicit nominations resolve names, titles and ordered lists against meeting participants', () => {
  for (const [text, expected] of [
    ['请PM先提交拆解草案，各专业角色核对依赖与遗漏。', ['pm']],
    ['当前目标是拆解。请 PM（项目经理）先提交草案，再由安全工程师核对风险，最后请研发负责人汇报依赖。', ['pm', 'security', 'dev']],
    ['接下来，请安全工程师、PM、研发工程师依次发言。', ['security', 'pm', 'dev']],
    ['PM先提交草案，安全工程师随后补充风险。', ['pm', 'security']],
    ['请pm先发言，再请PM补充。', ['pm']],
  ] as const) assert.deepEqual(moderatorOrder(text, roles), expected, text);
});

test('mentions, negations, quoted instructions and ambiguous titles do not nominate roles', () => {
  for (const text of ['PM的草案供安全工程师参考。', '不要请PM先发言。', '如果需要，可以请PM补充。', '历史发言：“请PM先提交草案”。', '请PM2先发言。', '请不存在的角色先发言。']) {
    assert.deepEqual(moderatorOrder(text, roles), [], text);
  }
  assert.deepEqual(moderatorOrder('请项目经理先发言。', [...roles, { ...roles[0], id: 'other-pm', name: '另一位PM' }]), []);
});

test('validated control data handles complex wording, rejects strangers and deduplicates IDs', () => {
  const raw = '请按专业分工推进。<speaker_order>{"roleIds":["security","unknown","pm","security",null,42]}</speaker_order>';
  assert.deepEqual(moderatorOrder(raw, roles), ['security', 'pm']);
  assert.deepEqual(moderatorOrder('正文<speaker_order>{"roleIds":[]}</speaker_order>', roles), []);
  for (const value of ['bad', 'null', '[]', '{"roleIds":"pm"}', '{"roleIds":["unknown"]}']) {
    assert.deepEqual(moderatorOrder('正文<speaker_order>' + value + '</speaker_order>', roles), []);
  }
  assert.deepEqual(moderatorOrder('请PM先提交草案。<speaker_order>{"roleIds":["security"]}</speaker_order>', roles), ['pm']);
});

test('control tags are hidden even when delivered one character at a time', () => {
  const body = '请PM先提交草案。';
  const raw = body + '<speaker_order>{"roleIds":["pm"]}</speaker_order>';
  for (let i = body.length; i <= raw.length; i++) assert.equal(moderatorText(raw.slice(0, i)), body);
  assert.equal(moderatorText('普通主持正文'), '普通主持正文');
});
