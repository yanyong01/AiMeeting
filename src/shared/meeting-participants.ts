import type { Meeting } from './types';

export function meetingParticipants(meeting: Pick<Meeting, 'roleSnapshots'>): string {
  // 以本次会议快照为准，避免后续角色配置变更或掉线导致身份丢失。
  return '## 参会成员及身份\n\n- 发起人（用户）' + meeting.roleSnapshots.map(role => `\n- ${role.name}（${role.title.trim() || '身份未记录'}）`).join('');
}

export function withMeetingParticipants(meeting: Pick<Meeting, 'roleSnapshots'>, summary: string): string {
  const participants = meetingParticipants(meeting);
  if (summary === participants || summary.startsWith(participants + '\n\n')) return summary;
  return participants + (summary ? '\n\n' + summary : '');
}
