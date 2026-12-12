import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ROLES } from '../src/shared/defaults';
import type { Meeting } from '../src/shared/types';
import { meetingParticipants, withMeetingParticipants } from '../src/shared/meeting-participants';

function participants(): Pick<Meeting, 'roleSnapshots'> {
  return { roleSnapshots: [
    { ...structuredClone(DEFAULT_ROLES[0]), name: 'PM', title: '项目经理', connection: 'online' },
    { ...structuredClone(DEFAULT_ROLES[1]), name: '周序', title: '架构师', connection: 'offline' }
  ] };
}

test('participant roster lists the initiator and every snapshotted member with their identity', () => {
  assert.equal(meetingParticipants(participants()), '## 参会成员及身份\n\n- 发起人（用户）\n- PM（项目经理）\n- 周序（架构师）');
});

test('legacy minutes get the roster without changing the original summary or snapshots', () => {
  const meeting = participants(); const original = structuredClone(meeting);
  const summary = '# 旧纪要\n\nPM确认交付目标。';
  const formatted = withMeetingParticipants(meeting, summary);
  assert.equal(formatted, meetingParticipants(meeting) + '\n\n' + summary);
  assert.deepEqual(meeting, original);
  assert.equal(summary, '# 旧纪要\n\nPM确认交付目标。');
  assert.equal(withMeetingParticipants(meeting, formatted), formatted);
});

test('empty minutes still identify members and missing identities are explicit', () => {
  const meeting = participants(); meeting.roleSnapshots[0].title = '  ';
  assert.ok(meetingParticipants(meeting).includes('PM（身份未记录）'));
  assert.equal(withMeetingParticipants(meeting, ''), meetingParticipants(meeting));
  assert.equal(meetingParticipants({ roleSnapshots: [] }), '## 参会成员及身份\n\n- 发起人（用户）');
});
