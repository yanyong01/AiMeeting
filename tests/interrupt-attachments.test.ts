import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/main/store';
import { AppService } from '../src/main/service';

const file = { id: 'new-material', name: '补充.md', size: 18, kind: 'md', text: '新增约束：优先交付桌面版。' };
async function fixture() {
  const store = new Store(':memory:', { encrypt: value => value, decrypt: value => value });
  const service = new AppService(store);
  const state = await service.command({ type: 'meeting.create', title: '补充材料', goal: '讨论开发方案', roleIds: service.getState().roles.slice(0, 2).map(role => role.id), attachments: [], maxTurns: 12, limitMinutes: 30, mode: 'demo' });
  const id = state.meetings[0].id;
  await service.command({ type: 'meeting.pause', id });
  return { store, service, id };
}

test('host can send only a material and it is persisted with the new instruction', async () => {
  const { store, service, id } = await fixture();
  try {
    await service.command({ type: 'meeting.interrupt', id, content: '', attachments: [file] } as never);
    await service.command({ type: 'meeting.pause', id });
    const meeting = store.getState().meetings.find(value => value.id === id)!;
    assert.deepEqual(meeting.attachments, [file]);
    assert.match(meeting.messages.find(message => message.kind === 'system')?.content ?? '', /已解析 1 个附件/);
    assert.match(meeting.messages.findLast(message => message.kind === 'host')!.content, /新增材料/);
    assert.deepEqual(meeting.coveredRoleIds, []);
  } finally { service.dispose(); store.close(); }
});

test('invalid host attachments are rejected without changing the meeting', async () => {
  const { store, service, id } = await fixture();
  try {
    const before = service.getState().meetings[0];
    for (const attachments of [null, [{ ...file, text: 42 }], Array.from({ length: 11 }, () => file), [{ ...file, size: -1 }]]) {
      await assert.rejects(service.command({ type: 'meeting.interrupt', id, content: '补充', attachments } as never));
      assert.deepEqual(service.getState().meetings[0], before);
    }
    await assert.rejects(service.command({ type: 'meeting.interrupt', id, content: '  ', attachments: [] } as never), /插话/);
  } finally { service.dispose(); store.close(); }
});

test('additional materials respect the total meeting attachment limit', async () => {
  const { store, service, id } = await fixture();
  try {
    const files = Array.from({ length: 10 }, (_, index) => ({ ...file, id: `material-${index}` }));
    await service.command({ type: 'meeting.interrupt', id, content: '材料', attachments: files } as never);
    await service.command({ type: 'meeting.pause', id });
    const before = service.getState().meetings[0];
    await assert.rejects(service.command({ type: 'meeting.interrupt', id, content: '超限', attachments: [file] } as never), /10/);
    assert.deepEqual(service.getState().meetings[0], before);
  } finally { service.dispose(); store.close(); }
});
