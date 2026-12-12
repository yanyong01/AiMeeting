import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureSynthesisItem, parseDeliverables, synthesisContext } from '../src/main/meeting-deliverables';
import type { Meeting } from '../src/shared/types';

function agenda(): Meeting {
  return { title: '开发评审', goal: '交付开发需求文档及功能清单', discussionItems: [
    { id: 'one', title: '范围', status: 'completed', result: '仅支持桌面端' },
    { id: 'two', title: '接口', status: 'active' }
  ] } as Meeting;
}
test('synthesis is unique, last, goal-based and keeps its stable identity', () => {
  const meeting = agenda(); ensureSynthesisItem(meeting);
  const final = meeting.discussionItems!.at(-1)!;
  assert.equal(final.kind, 'synthesis'); assert.match(final.title, /总结/); assert.equal(final.status, 'pending');
  meeting.discussionItems!.push({ id: 'new', title: '新事项', status: 'pending' });
  ensureSynthesisItem(meeting); ensureSynthesisItem(meeting);
  assert.equal(meeting.discussionItems!.at(-1)!.id, final.id);
  assert.equal(meeting.discussionItems!.filter(item => item.kind === 'synthesis').length, 1);
  const context = synthesisContext(meeting);
  assert.match(context, /交付开发需求文档及功能清单/); assert.match(context, /仅支持桌面端/); assert.match(context, /接口/);
});
test('adding unfinished work reopens a completed synthesis without erasing earlier attachments', () => {
  const meeting = agenda(); ensureSynthesisItem(meeting);
  const final = meeting.discussionItems!.at(-1)!; final.status = 'completed'; final.result = '旧总结';
  ensureSynthesisItem(meeting);
  assert.equal(final.status, 'pending'); assert.equal(final.result, undefined);
});
test('deliverables support multiple document types and reject invalid batches atomically', () => {
  const files = parseDeliverables([{ name: '技术需求.md', content: '# 需求\n仅支持桌面端' }, { name: '功能清单.csv', content: '功能,验收\n会议,可创建' }], 'final');
  assert.equal(files.length, 2); assert.equal(files[1].kind, 'csv'); assert.equal(files[0].discussionItemId, 'final');
  assert.equal(files[0].size, Buffer.byteLength(files[0].text));
  for (const value of [[], [{ name: '../evil.md', content: '正文' }], [{ name: 'evil.exe', content: '正文' }], [{ name: 'empty.md', content: ' ' }], [{ name: 'a.md', content: 'a' }, { name: 'A.md', content: 'b' }]]) {
    assert.throws(() => parseDeliverables(value, 'final'), /附件/);
  }
});


test('screenshot summary aliases collapse into the fixed final and preserve old results and votes', () => {
  const meeting = agenda(); ensureSynthesisItem(meeting);
  const finalId = meeting.discussionItems!.at(-1)!.id;
  const voting = { threshold: 1, passed: true, votes: [{ roleId: 'pm', agree: true, reason: '核对完成' }] };
  meeting.discussionItems!.splice(2, 0,
    { id: 'summary8', title: '第8项：总结与成果交付', status: 'completed', result: '旧的需求汇总', voting },
    { id: 'summary9', title: '第9项：汇总全部事项并核对原始会议目标', status: 'active' });
  ensureSynthesisItem(meeting);
  assert.deepEqual(meeting.discussionItems!.map(item => item.id), ['one', 'two', finalId]);
  const final = meeting.discussionItems!.at(-1)!;
  assert.equal(final.status, 'pending');
  assert.equal(final.mergedItems?.find(item => item.id === 'summary8')?.result, '旧的需求汇总');
  assert.deepEqual(final.mergedItems?.find(item => item.id === 'summary8')?.voting, voting);
  const snapshot = JSON.stringify(meeting); ensureSynthesisItem(meeting);
  assert.equal(JSON.stringify(meeting), snapshot);
});

test('initial numbered duplicate topics are merged before the first discussion', () => {
  const meeting = { discussionItems: [
    { id: 'scope', title: '第1项：明确范围', status: 'active', source: 'model' },
    { id: 'same', title: '明确范围', status: 'pending', source: 'model' },
    { id: 'api', title: '2. 接口评审', status: 'pending', source: 'model' },
    { id: 'same-api', title: '第3项：接口评审', status: 'pending', source: 'model' },
    { id: 'summary', title: '总结与成果交付', status: 'pending', source: 'model' }
  ] } as Meeting;
  ensureSynthesisItem(meeting);
  assert.deepEqual(meeting.discussionItems!.map(item => item.id).slice(0, -1), ['scope', 'api']);
  assert.equal(meeting.discussionItems!.at(-1)!.kind, 'synthesis');
});

test('specific technical summaries, distinct scopes and host topics are not merged by fuzzy wording', () => {
  const titles = ['安全审计总结', 'Windows桌面技术选型与四层架构', 'Windows桌面技术选型与架构', '需求文档交付', '版本1.2接口', '版本12接口', '安全审计总结'];
  const meeting = { discussionItems: titles.map((title, index) => ({ id: String(index), title, status: 'pending', source: index === 6 ? 'host' : 'model' })) } as Meeting;
  ensureSynthesisItem(meeting);
  assert.deepEqual(meeting.discussionItems!.filter(item => item.kind !== 'synthesis').map(item => item.title), titles);
});

test('multiple explicit final items keep all historical votes and never remove generated file references', () => {
  const meeting = agenda(); ensureSynthesisItem(meeting);
  const final = meeting.discussionItems!.at(-1)!;
  meeting.discussionItems!.push({ id: 'older-final', title: '旧总结', kind: 'synthesis', status: 'completed', result: '旧成果结论', voting: { threshold: 1, votes: [], passed: true } });
  meeting.generatedAttachments = [{ id: 'file', name: '需求.md', kind: 'md', text: '正文', size: 6, createdAt: 1, discussionItemId: 'older-final' }];
  ensureSynthesisItem(meeting);
  assert.equal(meeting.discussionItems!.at(-1)!.id, final.id);
  assert.equal(final.mergedItems?.find(item => item.id === 'older-final')?.result, '旧成果结论');
  assert.equal(meeting.generatedAttachments[0].discussionItemId, 'older-final');
});

test('reopening a completed final archives its previous conclusion and full ballot', () => {
  const meeting = agenda(); ensureSynthesisItem(meeting);
  const final = meeting.discussionItems!.at(-1)!;
  final.status = 'completed'; final.result = '原交付结论';
  final.voting = { threshold: 1, passed: true, votes: [{ roleId: 'pm', agree: false, reason: '历史异议' }] };
  ensureSynthesisItem(meeting);
  assert.equal(final.status, 'pending'); assert.equal(final.result, undefined);
  assert.equal(final.mergedItems?.[0].result, '原交付结论');
  assert.equal(final.mergedItems?.[0].voting?.votes[0].reason, '历史异议');
});

test('rejected prior items allow final synthesis and remain explicitly unconfirmed', () => {
  const meeting = agenda();
  meeting.discussionItems![1].status = 'rejected';
  meeting.discussionItems![1].result = '未通过的接口候选';
  meeting.discussionItems![1].rejectionReason = '明确反对超过90%';
  meeting.discussionItems![1].voting = { threshold: 2 / 3, passed: false, votes: [{ roleId: 'pm', agree: false, reason: '接口风险不可接受' }] };
  ensureSynthesisItem(meeting);
  const final = meeting.discussionItems!.at(-1)!;
  assert.equal(final.kind, 'synthesis');
  assert.equal(final.status, 'pending');
  const context = synthesisContext(meeting);
  assert.match(context, /\[rejected\] 接口/);
  assert.match(context, /被否决的候选结论（非已确认）：未通过的接口候选/);
  assert.match(context, /否决原因：明确反对超过90%/);
  assert.doesNotMatch(context, /已通过结论：未通过的接口候选/);
});

test('reopening a rejected final archives its candidate, ballot and rejection reason', () => {
  const meeting = agenda(); ensureSynthesisItem(meeting);
  const final = meeting.discussionItems!.at(-1)!;
  final.status = 'rejected'; final.result = '被否决的交付总结';
  final.rejectionReason = '总结遗漏关键风险';
  final.voting = { threshold: 2 / 3, passed: false, votes: [{ roleId: 'pm', agree: false, reason: '总结遗漏关键风险' }] };
  ensureSynthesisItem(meeting);
  assert.equal(final.status, 'pending'); assert.equal(final.result, undefined);
  assert.equal(final.voting, undefined); assert.equal(final.rejectionReason, undefined);
  assert.equal(final.mergedItems?.[0].status, 'rejected');
  assert.equal(final.mergedItems?.[0].result, '被否决的交付总结');
  assert.equal(final.mergedItems?.[0].voting?.passed, false);
  assert.equal(final.mergedItems?.[0].rejectionReason, '总结遗漏关键风险');
});

test('a current global-summary alias moves discussion to the sole final after ordinary items finish', () => {
  const meeting = { discussionItems: [
    { id: 'done', title: '范围', status: 'completed', result: '范围结论' },
    { id: 'summary', title: '第9项：汇总全部事项并核对原始会议目标', status: 'active' }
  ] } as Meeting;
  ensureSynthesisItem(meeting);
  assert.equal(meeting.discussionItems!.length, 2);
  assert.equal(meeting.discussionItems!.at(-1)!.status, 'active');
  assert.equal(meeting.discussionItems!.at(-1)!.kind, 'synthesis');
});


test('completed exact duplicate topics preserve each conclusion while an active revision and host items remain', () => {
  const meeting = { discussionItems: [
    { id: 'done1', title: '第1项：范围', status: 'completed', result: '第一版结论', source: 'model' },
    { id: 'done2', title: '范围', status: 'completed', result: '第二版结论', source: 'model' },
    { id: 'revision', title: '范围', status: 'active', source: 'model' },
    { id: 'host', title: '范围', status: 'pending', source: 'host' }
  ] } as Meeting;
  ensureSynthesisItem(meeting);
  assert.deepEqual(meeting.discussionItems!.slice(0, -1).map(item => item.id), ['done1', 'revision', 'host']);
  assert.equal(meeting.discussionItems![0].mergedItems?.[0].result, '第二版结论');
  assert.equal(meeting.discussionItems![1].status, 'active');
});

test('normalization never merges version numbers or opposing comparison conditions', () => {
  const titles = ['1.2接口规范', '2接口规范', '延迟 >= 100ms', '延迟 <= 100ms'];
  const meeting = { discussionItems: titles.map((title, index) => ({ id: String(index), title, status: 'pending', source: 'model' })) } as Meeting;
  ensureSynthesisItem(meeting);
  assert.deepEqual(meeting.discussionItems!.slice(0, -1).map(item => item.title), titles);
});

test('final audit uses the saved ballot and only traceable records of the approved conclusion', () => {
  const meeting = agenda();
  const item = meeting.discussionItems![0];
  item.voting = { discussionItemId: item.id, passed: true, threshold: 2 / 3, votes: [
    { roleId: 'a', agree: true, reason: '' }, { roleId: 'b', agree: true, reason: '' },
    { roleId: 'c', agree: false, reason: '暂不支持移动端' }, { roleId: 'd', agree: false, abstained: true, reason: '连接中断' },
  ] };
  const system = (id: string, content: string, discussionItemId?: string, roleId?: string) => ({ id, kind: 'system' as const, content, discussionItemId, roleId, createdAt: 10 });
  meeting.messages = [
    system('stale-ballot', 'D：弃权（不计入有效票），原因：连接中断', item.id, 'd'),
    system('candidate', '候选结论（逐一收集意见，需至少 2/3 票同意；掉线或格式错误回复弃权，不计入分母）：仅支持桌面端'),
    system('ticket-a', 'A：同意', item.id, 'a'),
    system('ticket-other', 'B：同意', 'two', 'b'),
    system('ticket-c', 'C：不同意，原因：暂不支持移动端', item.id, 'c'),
    system('result-one', '当前事项已按比例通过（2/3 票同意，弃权 1 票，保留不同意见）：仅支持桌面端'),
    system('later-ticket', 'D：弃权（不计入有效票），原因：连接中断', item.id, 'd'),
  ];
  const context = synthesisContext(meeting);
  for (const value of ['事项ID：one', '2/3', '弃权 1', 'roleId=a', 'roleId=b', 'roleId=c', 'roleId=d', '暂不支持移动端', '连接中断', 'result-one', 'ticket-a', 'ticket-c']) assert.ok(context.includes(value), value);
  assert.doesNotMatch(context, /stale-ballot|ticket-other|later-ticket/);
  item.voting.discussionItemId = 'two';
  const unlinked = synthesisContext(meeting);
  assert.doesNotMatch(unlinked, /roleId=|ticket-a|ticket-c/);
});

test('complete remedy groups quote the children ballots without inventing a parent ballot', () => {
  const meeting = agenda();
  const parent = meeting.discussionItems![0];
  meeting.discussionItems!.splice(1, 0, {
    id: 'remedy', title: '范围补法', status: 'completed', result: '支持桌面端',
    remedy: { parentId: parent.id, sequence: 1, messageId: 'speech', quote: '支持桌面端', objections: ['范围不明确'] },
    voting: { discussionItemId: 'remedy', passed: true, threshold: 2 / 3, votes: [{ roleId: 'child-voter', agree: true, reason: '' }] },
  });
  meeting.decisions = ['支持桌面端'];
  const completed = synthesisContext(meeting);
  assert.match(completed, /不是父项重新表决/);
  assert.match(completed, /正式票据（事项ID：remedy）/);
  assert.doesNotMatch(completed, /正式票据（事项ID：one）/);
  parent.status = 'unresolved'; delete parent.result;
  const unfinished = synthesisContext(meeting);
  assert.doesNotMatch(unfinished, /child-voter|支持桌面端/);
});
