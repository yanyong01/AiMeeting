import test from 'node:test';
import assert from 'node:assert/strict';
import { briefingContentForFile } from '../src/renderer/briefing-detail';

test('selected briefing file does not fall back to another file aggregate', () => {
  assert.equal(briefingContentForFile({ content: '' }, '第一文件的汇总解析'), undefined);
  assert.equal(briefingContentForFile({ content: '第二文件的解析结果' }, '第一文件的汇总解析'), '第二文件的解析结果');
  assert.equal(briefingContentForFile(undefined, '旧会议的汇总解析'), '旧会议的汇总解析');
});
