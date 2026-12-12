import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('meeting counters keep all discussion records while formal turns remain cumulative', async () => {
  const source = await readFile(new URL('../src/renderer/app.tsx', import.meta.url), 'utf8');
  assert.match(source, /讨论现场<span>\{meeting\.messages\.filter\(message=>message\.kind==='speech'\)\.length\}<\/span>/);
  assert.match(source, /className="turn-counter"[^\n]*>\{meeting\.turn\} \/ \{meeting\.maxTurns\} 次发言/);
  assert.doesNotMatch(source, /turn-counter[^\n]+segmentTurn/);
});

test('new meeting duration starts at the shared default and can be changed', async () => {
  const source = await readFile(new URL('../src/renderer/app.tsx', import.meta.url), 'utf8');
  assert.match(source, /const \[minutes,setMinutes\] = useState\(DEFAULT_MEETING_LIMIT_MINUTES\)/);
  assert.match(source, /id="minute-limit"[^>]*value=\{minutes\} onChange=\{event=>setMinutes\(Number\(event\.target\.value\)\)\}/);
});

test('new meetings start without preselected roles', async () => {
  const source = await readFile(new URL('../src/renderer/app.tsx', import.meta.url), 'utf8');
  assert.match(source, /const \[selected,setSelected\] = useState<string\[\]>\(\[\]\)/);
  assert.match(source, /if\(roles\.length<2\) return notify\('请至少邀请两位角色参与讨论'\)/);
});
