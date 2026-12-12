import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttachmentFiles } from '../src/main/attachment-files';
import { readAttachmentData } from '../src/main/materials';

test('imported binary bytes survive a new file repository and are not embedded in meeting state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rt-files-'));
  try {
    const vault = new AttachmentFiles(root);
    const raw = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
    const files = await readAttachmentData([{ name: '原始图片.png', data: raw }], vault.preserve.bind(vault));
    assert.equal(files[0].originalAvailable, true); assert.equal('data' in files[0], false);
    const restarted = new AttachmentFiles(root); const content = await restarted.content({ attachments: files }, files[0].id);
    assert.deepEqual(content.data, raw); assert.equal(content.name, '原始图片.png');
    assert.deepEqual(await readFile(await restarted.preview({ attachments: files }, files[0].id)), raw);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('legacy sources export labelled extracted text, generated files retain UTF8, unknown ids cannot access paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rt-files-'));
  try {
    const vault = new AttachmentFiles(root);
    const meeting = { attachments: [{ id: 'legacy', name: '原文.pdf', kind: 'pdf', text: '提取文字', size: 1 }], generatedAttachments: [{ id: 'generated', name: '需求.md', kind: 'md', text: '# 中文需求', size: 1, createdAt: 1, discussionItemId: 'last' }] };
    const legacy = await vault.content(meeting, 'legacy'); assert.equal(legacy.name, '原文.pdf.提取文本.txt');
    assert.equal(legacy.data.toString('utf8'), '提取文字');
    const generated = await vault.content(meeting, 'generated'); assert.equal(generated.data.toString('utf8'), '# 中文需求');
    assert.notEqual(generated.data.subarray(0, 3).toString('hex'), 'efbbbf');
    await assert.rejects(vault.content(meeting, '../../secret'), /不存在/);
    await assert.rejects(vault.preview({ attachments: [{ id: 'evil', name: 'run.exe', kind: 'exe', text: '', size: 1, originalAvailable: true }] }, 'unknown'), /不存在/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('generated previews use stable ASCII path components for external Windows open', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rt-files-'));
  try {
    const vault = new AttachmentFiles(root);
    const previewPath = await vault.preview({ attachments: [], generatedAttachments: [{ id: 'generated', name: '功能清单.md', kind: 'md', text: '# 功能清单', size: 1, createdAt: 1, discussionItemId: 'last' }] }, 'generated');
    assert.match(previewPath, /[\\/]attachment-generated\.md$/);
    assert.doesNotMatch(previewPath, /功能清单/);
    assert.equal((await readFile(previewPath)).toString('utf8'), '# 功能清单');
    const repeatedPath = await vault.preview({ attachments: [], generatedAttachments: [{ id: 'generated', name: '功能清单.md', kind: 'md', text: '# 已更新', size: 1, createdAt: 1, discussionItemId: 'last' }] }, 'generated');
    assert.equal(repeatedPath, previewPath);
    assert.equal((await readFile(previewPath)).toString('utf8'), '# 已更新');
  } finally { await rm(root, { recursive: true, force: true }); }
});
