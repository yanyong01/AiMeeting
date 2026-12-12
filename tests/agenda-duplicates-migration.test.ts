import test from 'node:test';
import assert from 'node:assert/strict';
import { AppService } from '../src/main/service';
import { Store } from '../src/main/store';
import type { Meeting } from '../src/shared/types';

test('loading old summary aliases migrates once and persists all original evidence and files', () => {
  const store = new Store(':memory:', { encrypt: value => value, decrypt: value => value });
  const state = store.getState();
  const meeting: Meeting = {
    id: 'legacy', title: '重复议程迁移验收', goal: '交付需求', roleIds: [], roleSnapshots: [], attachments: [],
    messages: [{ id: 'speech', kind: 'speech', content: '原发言', createdAt: 1, discussionItemId: 'summary8' }],
    handQueue: [], clarification: null, decisions: ['原业务回答', '原总结'], summary: '原纪要', summaries: ['原纪要'], memory: '原记忆',
    status: 'completed', mode: 'live', turn: 20, pointer: 0, version: 1, coveredRoleIds: [], maxTurns: 100, limitMinutes: 30, createdAt: 1, updatedAt: 1, startedAt: 1,
    discussionItems: [
      { id: 'scope', title: '范围', status: 'completed', result: '范围结论' },
      { id: 'summary8', title: '第8项：总结与成果交付', status: 'completed', result: '原总结', voting: { threshold: 1, passed: true, votes: [{ roleId: 'pm', agree: true, reason: '' }, { roleId: 'qa', agree: false, reason: '保留异议' }] } },
      { id: 'summary9', title: '第9项：汇总全部事项并核对原始会议目标', status: 'pending' },
      { id: 'final', title: '总结与成果交付：汇总以上所有事项，核对原始会议目标', kind: 'synthesis', status: 'pending' }
    ],
    generatedAttachments: [{ id: 'file', name: '原需求.md', kind: 'md', text: '原正文', size: 9, createdAt: 1, discussionItemId: 'summary8' }]
  };
  state.meetings = [meeting]; store.saveState(state);
  const service = new AppService(store);
  try {
    const migrated = service.getState().meetings[0];
    assert.deepEqual(migrated.discussionItems!.map(item => item.id), ['scope', 'final']);
    assert.deepEqual(migrated.messages, meeting.messages);
    assert.deepEqual(migrated.generatedAttachments, meeting.generatedAttachments);
    assert.deepEqual(migrated.decisions, meeting.decisions); assert.equal(migrated.summary, meeting.summary);
    assert.equal(migrated.discussionItems![1].status, 'pending');
    assert.equal(migrated.discussionItems![1].mergedItems?.[0].voting?.votes[1].reason, '保留异议');
    service.dispose();
    const reopened = new AppService(store);
    try { assert.deepEqual(reopened.getState().meetings[0].discussionItems, migrated.discussionItems); }
    finally { reopened.dispose(); }
  } finally { service.dispose(); store.close(); }
});
