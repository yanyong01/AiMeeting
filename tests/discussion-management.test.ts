import test from 'node:test';
import assert from 'node:assert/strict';
import type { Command, Meeting } from '../src/shared/types';
import { AppService } from '../src/main/service';
import { Store } from '../src/main/store';

const codec = { encrypt: (value: string) => value, decrypt: (value: string) => value };

function serviceWithMeeting(status: Meeting['status'] = 'paused'): { service: AppService; store: Store } {
  const store = new Store(':memory:', codec);
  const state = store.getState();
  const roleSnapshots = state.roles.slice(0, 2).map(role => ({ ...structuredClone(role), connection: 'online' as const }));
  const meeting: Meeting = {
    id: 'meeting', title: '议程管理', goal: '', roleIds: roleSnapshots.map(role => role.id), roleSnapshots, attachments: [], messages: [],
    handQueue: [], clarification: null, decisions: ['范围结论'], discussionItems: [
      { id: 'done', title: '范围', status: 'completed', result: '范围结论', source: 'model' },
      { id: 'active', title: '数据模型', status: 'active', source: 'model' },
      { id: 'pending-1', title: '接口联调', status: 'pending', source: 'model' },
      { id: 'pending-2', title: '发布计划', status: 'pending', source: 'model' }
    ],
    summary: '', summaries: [], memory: '', status, mode: 'demo', turn: 0, pointer: 0, version: 0,
    coveredRoleIds: [], maxTurns: 40, limitMinutes: 30, createdAt: 1, updatedAt: 1, startedAt: 1
  };
  state.meetings = [meeting]; store.saveState(state);
  return { service: new AppService(store), store };
}

test('new discussion items are inserted first in the pending queue and pending titles can be edited', async () => {
  const { service, store } = serviceWithMeeting();
  try {
    let state = await service.command({ type: 'meeting.discussion.add', id: 'meeting', title: '  安全评审  ' });
    let items = state.meetings[0].discussionItems!;
    assert.deepEqual(items.map(item => item.title), ['范围', '数据模型', '安全评审', '接口联调', '发布计划', '总结与成果交付：汇总以上所有事项，核对原始会议目标']);
    assert.equal(items[2].status, 'pending'); assert.equal(items[2].source, 'host');
    state = await service.command({ type: 'meeting.discussion.update', id: 'meeting', itemId: items[2].id, title: '安全与权限评审' });
    items = state.meetings[0].discussionItems!;
    assert.equal(items[2].title, '安全与权限评审');
    assert.deepEqual(store.getState().meetings[0].discussionItems, items);
  } finally { service.dispose(); store.close(); }
});

test('single and batch deletion remove only pending discussion items', async () => {
  const { service, store } = serviceWithMeeting();
  try {
    let state = await service.command({ type: 'meeting.discussion.delete', id: 'meeting', itemId: 'pending-1' });
    assert.deepEqual(state.meetings[0].discussionItems!.filter(item => item.kind !== 'synthesis').map(item => item.id), ['done', 'active', 'pending-2']);
    state = await service.command({ type: 'meeting.discussion.deleteMany', id: 'meeting', itemIds: ['pending-2'] });
    assert.deepEqual(state.meetings[0].discussionItems!.filter(item => item.kind !== 'synthesis').map(item => item.id), ['done', 'active']);
  } finally { service.dispose(); store.close(); }
});

test('editing or deleting active and completed items is rejected atomically', async () => {
  const { service, store } = serviceWithMeeting();
  try {
    const before = service.getState();
    for (const command of [
      { type: 'meeting.discussion.update', id: 'meeting', itemId: 'active', title: '修改进行中事项' },
      { type: 'meeting.discussion.delete', id: 'meeting', itemId: 'done' },
      { type: 'meeting.discussion.deleteMany', id: 'meeting', itemIds: ['pending-1', 'active'] }
    ] as Command[]) await assert.rejects(service.command(command), /只能修改或删除未开始的讨论事项/);
    assert.deepEqual(service.getState(), before);
    assert.deepEqual(store.getState().meetings, before.meetings);
  } finally { service.dispose(); store.close(); }
});

test('initiator can explicitly calibrate a paused meeting to a pending item without creating a decision', async () => {
  const { service, store } = serviceWithMeeting();
  try {
    const state = await service.command({ type: 'meeting.discussion.calibrate', id: 'meeting', itemId: 'pending-1' });
    const items = state.meetings[0].discussionItems!;
    assert.equal(items.find(item => item.id === 'active')?.status, 'pending');
    assert.equal(items.find(item => item.id === 'pending-1')?.status, 'active');
    assert.deepEqual(state.meetings[0].decisions, ['范围结论']);
    assert.match(state.notice ?? '', /不会生成正式决策/);
  } finally { service.dispose(); store.close(); }
});

test('running meetings reject initiator calibration until they are paused', async () => {
  const { service, store } = serviceWithMeeting();
  try {
    await service.command({ type: 'meeting.resume', id: 'meeting' });
    await assert.rejects(service.command({ type: 'meeting.discussion.calibrate', id: 'meeting', itemId: 'pending-1' }), /请先暂停/);
  } finally { service.dispose(); store.close(); }
});


test('final synthesis cannot be edited, deleted, batch deleted or activated ahead of unfinished work', async () => {
  const { service, store } = serviceWithMeeting();
  try {
    const final = service.getState().meetings[0].discussionItems!.at(-1)!;
    for (const command of [
      { type: 'meeting.discussion.update', id: 'meeting', itemId: final.id, title: '跳过总结' },
      { type: 'meeting.discussion.delete', id: 'meeting', itemId: final.id },
      { type: 'meeting.discussion.deleteMany', id: 'meeting', itemIds: ['pending-1', final.id] },
      { type: 'meeting.discussion.calibrate', id: 'meeting', itemId: final.id }
    ] as Command[]) await assert.rejects(service.command(command), /总结|前序/);
    assert.equal(service.getState().meetings[0].discussionItems!.at(-1)!.id, final.id);
    assert.ok(service.getState().meetings[0].discussionItems!.some(item => item.id === 'pending-1'));
  } finally { service.dispose(); store.close(); }
});

test('uploaded attachments are immutable and generated deletion persists across restart', async () => {
  const { service, store } = serviceWithMeeting(); service.dispose();
  const state = store.getState();
  state.meetings[0].attachments = [{ id: 'source', name: '原始.md', kind: 'md', text: '原始', size: 6 }];
  state.meetings[0].generatedAttachments = [{ id: 'generated', name: '结果.md', kind: 'md', text: '结果', size: 6, createdAt: 1, discussionItemId: 'done' }];
  store.saveState(state); const current = new AppService(store);
  try {
    await assert.rejects(current.command({ type: 'meeting.attachment.delete', id: 'meeting', attachmentId: 'source' }), /不允许删除/);
    await assert.rejects(current.command({ type: 'meeting.attachment.delete', id: 'meeting', attachmentId: 'unknown' }), /不存在/);
    await current.command({ type: 'meeting.attachment.delete', id: 'meeting', attachmentId: 'generated' });
    assert.equal(store.getState().meetings[0].attachments.length, 1);
    assert.equal(store.getState().meetings[0].generatedAttachments!.length, 0);
    current.dispose(); const reopened = new AppService(store);
    try { assert.equal(reopened.getState().meetings[0].generatedAttachments!.length, 0); }
    finally { reopened.dispose(); }
  } finally { current.dispose(); store.close(); }
});


test('legacy completed meetings retain their history and gain a pending final without fabricated deliverables', () => {
  const { service, store } = serviceWithMeeting('completed'); service.dispose();
  const before = store.getState(); const meeting = before.meetings[0];
  meeting.discussionItems = meeting.discussionItems!.filter(item => item.kind !== 'synthesis').map(item => ({ ...item, status: 'completed' }));
  meeting.summary = '历史纪要'; store.saveState(before);
  const reopened = new AppService(store);
  try {
    const migrated = reopened.getState().meetings[0];
    assert.equal(migrated.status, 'completed'); assert.equal(migrated.summary, '历史纪要');
    assert.equal(migrated.discussionItems!.at(-1)!.status, 'pending');
    assert.equal(migrated.discussionItems!.filter(item => item.kind === 'synthesis').length, 1);
    assert.equal(migrated.generatedAttachments?.length ?? 0, 0);
    assert.deepEqual(migrated.decisions, meeting.decisions);
  } finally { reopened.dispose(); store.close(); }
});

test('adding work during final discussion invalidates generation and moves final after the new item', async () => {
  const { service, store } = serviceWithMeeting(); service.dispose();
  const state = store.getState(); const meeting = state.meetings[0];
  for (const item of meeting.discussionItems!) item.status = item.kind === 'synthesis' ? 'active' : 'completed';
  meeting.generatedAttachments = [{ id: 'previous', name: '先前成果.md', kind: 'md', text: '先前成果', size: 12, createdAt: 1, discussionItemId: 'done' }];
  store.saveState(state); const current = new AppService(store);
  try {
    await current.command({ type: 'meeting.resume', id: 'meeting' });
    const version = current.getState().meetings[0].version;
    const added = (await current.command({ type: 'meeting.discussion.add', id: 'meeting', title: '补充验收' })).meetings[0];
    assert.ok(added.version > version);
    assert.equal(added.discussionItems!.find(item => item.status === 'active')!.title, '补充验收');
    assert.equal(added.discussionItems!.at(-1)!.kind, 'synthesis');
    assert.equal(added.discussionItems!.at(-1)!.status, 'pending');
    assert.equal(added.generatedAttachments![0].text, '先前成果');
    assert.deepEqual(store.getState().meetings[0].generatedAttachments, added.generatedAttachments);
  } finally { current.dispose(); store.close(); }
});

test('delivery scope and specific reconsideration evidence persist without resuming discussion', async () => {
  const { service, store } = serviceWithMeeting();
  let reopened: AppService | undefined;
  try {
    const change = { type: 'meeting.discussion.evidence', id: 'meeting', itemId: 'pending-1', change: '已取得书面授权：只处理匿名数据' } as const;
    await assert.rejects(service.command(change), /普通待确认/);
    await service.command({ type: 'meeting.discussion.update', id: 'meeting', itemId: 'pending-1', title: '接口联调', deliveryRequirement: 'optional' });
    service.dispose();
    const state = store.getState();
    const item = state.meetings[0].discussionItems!.find(value => value.id === change.itemId)!;
    assert.equal(item.deliveryRequirement, 'optional');
    item.status = 'unresolved';
    state.meetings[0].discussionItems!.find(value => value.id === 'active')!.status = 'unresolved';
    store.saveState(state);
    reopened = new AppService(store);
    const scope = { type: 'meeting.discussion.delivery', id: 'meeting', itemId: 'active', deliveryRequirement: 'optional' } as const;
    await assert.rejects(reopened.command({ ...scope, itemId: 'done' }), /未标记范围/);
    await reopened.command(scope);
    await assert.rejects(reopened.command(scope), /未标记范围/);
    const meeting = (await reopened.command(change)).meetings[0];
    assert.equal(meeting.discussionItems!.find(value => value.id === scope.itemId)!.deliveryRequirement, 'optional');
    assert.equal(meeting.status, 'paused');
    assert.equal(meeting.turn, 0);
    await assert.rejects(reopened.command(change), /未提交过/);
    const stored = store.getState().meetings[0];
    assert.equal(stored.discussionItems!.find(value => value.id === change.itemId)!.followUp?.change, change.change);
    assert.equal(stored.messages.filter(message => message.kind === 'host' && message.discussionItemId === change.itemId).length, 1);
  } finally { reopened?.dispose(); service.dispose(); store.close(); }
});

test('an ended meeting can save final review input without restarting or replacing the old ballot', async () => {
  const { service, store } = serviceWithMeeting('completed');
  let reopened: AppService | undefined;
  try {
    service.dispose();
    const state = store.getState(); const meeting = state.meetings[0];
    const voting = { threshold: 2 / 3, votes: meeting.roleIds.map(roleId => ({ roleId, agree: false, abstained: true, reason: '缺演练记录' })), passed: false };
    const finalItem = meeting.discussionItems!.find(item => item.kind === 'synthesis')!;
    finalItem.status = 'incomplete'; finalItem.voting = voting;
    finalItem.followUp = { kind: 'evidence', reason: '缺演练记录', nextStep: '补断电记录', reopenWhen: '有可查的断电演练记录' };
    store.saveState(state); reopened = new AppService(store);
    await assert.rejects(reopened.command({ type: 'meeting.continue', id: meeting.id }), /补充复议条件：有可查的断电演练记录/);
    assert.equal(reopened.getState().meetings[0].maxTurns, meeting.maxTurns);
    const command = { type: 'meeting.discussion.evidence', id: meeting.id, itemId: finalItem.id, change: '断电演练记录 R-2026 已归档' } as const;
    await assert.rejects(reopened.command({ ...command, change: '   ' }), /格式或长度无效/);
    const saved = (await reopened.command(command)).meetings[0];
    assert.equal(saved.status, 'completed'); assert.equal(saved.turn, 0);
    const final = store.getState().meetings[0].discussionItems!.find(item => item.id === finalItem.id)!;
    assert.equal(final.status, 'incomplete'); assert.deepEqual(final.voting, voting);
    assert.equal(final.followUp?.change, command.change);
    assert.ok(saved.messages.some(m => m.kind === 'host' && m.discussionItemId === finalItem.id && m.content.includes(command.change)));
    await assert.rejects(reopened.command(command), /未提交过/);
  } finally { reopened?.dispose(); service.dispose(); store.close(); }
});


test('remedy items survive persistence and cannot be edited, deleted or bypassed through parent evidence', async () => {
  const original = serviceWithMeeting(); original.service.dispose();
  const { store } = original;
  const data = store.getState(); const items = data.meetings[0].discussionItems!;
  const parent = items[1]; parent.status = 'unresolved';
  parent.followUp = { kind: 'remedies', reason: '讨论里已经提出补法', nextStep: '复议子项', reopenWhen: '子项通过' };
  const remedy = { parentId: parent.id, sequence: 1, messageId: 'source', quote: '提交时在事务中复核依赖版本', objections: ['未复核'] };
  items.splice(2, 0, { id: 'child', title: items[2].title, status: 'pending', source: 'model', deliveryRequirement: 'required', remedy },
    { id: 'next-child', title: '记录异常', status: 'pending', source: 'model', deliveryRequirement: 'required', remedy: { ...remedy, sequence: 2 } });
  store.saveState(data);
  const service = new AppService(store);
  try {
    await assert.rejects(() => service.command({ type: 'meeting.discussion.update', id: 'meeting', itemId: 'next-child', title: '变更补法' }), /补法子事项须保留/);
    await assert.rejects(() => service.command({ type: 'meeting.discussion.delete', id: 'meeting', itemId: 'next-child' }), /补法子事项须保留/);
    await assert.rejects(() => service.command({ type: 'meeting.discussion.deleteMany', id: 'meeting', itemIds: ['next-child', 'pending-1'] }), /补法子事项须保留/);
    await assert.rejects(() => service.command({ type: 'meeting.discussion.evidence', id: 'meeting', itemId: parent.id, change: '忽略未通过的子项' }));
    await assert.rejects(() => service.command({ type: 'meeting.discussion.delivery', id: 'meeting', itemId: parent.id, deliveryRequirement: 'optional' }));
    const state = await service.command({ type: 'meeting.discussion.add', id: 'meeting', title: '独立事项' });
    const result = state.meetings[0].discussionItems!;
    assert.deepEqual(result.slice(1, 6).map(item => item.title), [parent.title, '接口联调', '记录异常', '独立事项', '接口联调']);
    assert.deepEqual(store.getState().meetings[0].discussionItems!.find(item => item.id === 'child')?.remedy, remedy);
  } finally { service.dispose(); store.close(); }
});
