import assert from 'node:assert/strict';
import test from 'node:test';
import { learningDiffLines } from '../src/renderer/components/learning-diff';

test('navigation anchors separate edits and preserves unchanged text', () => {
  const before = '开头\n旧段\n共同段\n另一旧段\n结尾\n';
  const after = '开头\n新段\n共同段\n另一新段\n结尾\n';
  const diff = learningDiffLines(before, after);
  assert.equal(diff.count, 2);
  assert.deepEqual(diff.before.filter(line => line.index !== undefined).map(line => line.text), ['旧段\n', '另一旧段\n']);
  assert.deepEqual(diff.after.filter(line => line.index !== undefined).map(line => line.text), ['新段\n', '另一新段\n']);
  assert.equal(diff.before.map(line => line.text).join(''), before);
  assert.equal(diff.after.map(line => line.text).join(''), after);
  assert.equal(diff.before.find(line => line.text === '共同段\n')?.changed, undefined);
});

test('insertions, deletions and unchanged prompts have matching navigation positions', () => {
  for (const [before, after, count] of [
    ['头\n尾\n', '头\n新增\n尾\n', 1],
    ['头\n删除\n尾\n', '头\n尾\n', 1],
    ['同一行\n', '同一行\n', 0],
  ] as const) {
    const diff = learningDiffLines(before, after);
    assert.equal(diff.count, count);
    assert.equal(diff.before.filter(line => line.index !== undefined).length, count);
    assert.equal(diff.after.filter(line => line.index !== undefined).length, count);
    assert.equal(diff.before.map(line => line.text).join(''), before);
    assert.equal(diff.after.map(line => line.text).join(''), after);
  }
});
