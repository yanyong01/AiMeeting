import type { Meeting } from '../shared/types';

export function sortRecentMeetings(meetings: Meeting[]): Meeting[] {
  const liveStatuses = new Set<Meeting['status']>(['running', 'waiting', 'concluding']);
  return meetings.map((meeting, index) => ({ meeting, index })).sort((a, b) => {
    const aLive = liveStatuses.has(a.meeting.status), bLive = liveStatuses.has(b.meeting.status);
    if (aLive !== bLive) return aLive ? -1 : 1;
    if (aLive) return a.index - b.index;
    return b.meeting.updatedAt - a.meeting.updatedAt || a.index - b.index;
  }).map(item => item.meeting);
}
