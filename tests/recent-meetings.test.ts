import assert from 'node:assert/strict';
import test from 'node:test';
import type { Meeting } from '../src/shared/types';
import { sortRecentMeetings } from '../src/renderer/recent-meetings';

const meeting = (id: string, status: Meeting['status'], updatedAt: number): Meeting => ({ id, status, updatedAt } as Meeting);

test('keeps live meetings in a stable sidebar order while sorting history by update time', () => {
  const liveOlder = meeting('live-older', 'running', 100);
  const liveNewer = meeting('live-newer', 'concluding', 300);
  const completedOlder = meeting('completed-older', 'completed', 200);
  const completedNewer = meeting('completed-newer', 'completed', 400);

  assert.deepEqual(sortRecentMeetings([liveOlder, completedOlder, liveNewer, completedNewer]).map(item => item.id), [
    'live-older', 'live-newer', 'completed-newer', 'completed-older',
  ]);
});
