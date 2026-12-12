import test from 'node:test';
import assert from 'node:assert/strict';
import { PASTE_BRIDGE_RESTART_MESSAGE, readPastedAttachments } from '../src/renderer/paste';

test('missing paste bridge reports restart guidance instead of throwing', async () => {
  const notices: string[] = [];
  const result = await readPastedAttachments({}, [], message => notices.push(message));
  assert.deepEqual(result, []);
  assert.deepEqual(notices, [PASTE_BRIDGE_RESTART_MESSAGE]);
});

test('paste bridge returns parsed attachments', async () => {
  const attachment = { id: 'a1', name: 'pasted.txt', size: 4, kind: 'text/plain', text: '内容' };
  const result = await readPastedAttachments({ readPastedFiles: async () => [attachment] }, [], () => {});
  assert.deepEqual(result, [attachment]);
});

test('paste bridge errors remain user-readable', async () => {
  const notices: string[] = [];
  const result = await readPastedAttachments({ readPastedFiles: async () => { throw new Error('附件读取失败'); } }, [], message => notices.push(message));
  assert.deepEqual(result, []);
  assert.deepEqual(notices, ['附件读取失败']);
});
