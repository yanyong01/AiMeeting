import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, symlink, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { readAttachmentData, readAttachments } from '../src/main/materials';
import { parseSkillFile, exportSkillFiles } from '../src/main/distill';

async function workspace(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'roundtable-materials-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
// A small ZIP builder also permits deliberately forged central-directory sizes.
function zip(files: Record<string, string>, declaredSize?: number, mode = 0) {
  let offset = 0;
  const data: Buffer[] = [], directory: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const filename = Buffer.from(name), raw = Buffer.from(text), compressed = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(declaredSize ?? raw.length, 22);
    local.writeUInt16LE(filename.length, 26);
    data.push(local, filename, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(0x0314, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10); central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(declaredSize ?? raw.length, 24); central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE((mode * 65536) >>> 0, 38); central.writeUInt32LE(offset, 42);
    directory.push(central, filename); offset += local.length + filename.length + compressed.length;
  }
  const cd = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...data, cd, end]);
}

test('attachments preserve UTF-8 text and JSON-serializable metadata', async t => {
  const root = await workspace(t);
  for (const name of ['notes.txt', 'skill.md', 'example.ts', 'data.json', 'table.csv']) {
    await writeFile(join(root, name), name.endsWith('.json') ? '{"中文":true}' : '中文材料\nsecond line');
  }
  const items = await readAttachments(['notes.txt', 'skill.md', 'example.ts', 'data.json', 'table.csv'].map(p => join(root, p)));
  assert.equal(items.length, 5); assert.match(items[0].text, /中文材料/);
  assert.deepEqual(JSON.parse(JSON.stringify(items)), items);
  assert.ok(items.every(a => a.id && a.name && a.size > 0 && a.kind));
  assert.ok(items.every(a => !('path' in a)));
});

test('attachment count, size and binary content are rejected before parsing', async t => {
  const root = await workspace(t), file = join(root, 'large.txt');
  await assert.rejects(readAttachments(Array(11).fill(file)), /10/);
  await writeFile(file, Buffer.alloc(20 * 1024 * 1024 + 1, 65));
  await assert.rejects(readAttachments([file]), /20\s?MB/);
  await writeFile(file, Buffer.from([0x41, 0, 0xff]));
  await assert.rejects(readAttachments([file]), /二进制|UTF-8/);
  await writeFile(join(root, 'unknown.bin'), Buffer.from([0x50, 0x4b, 0, 1]));
  const [binary] = await readAttachments([join(root, 'unknown.bin')]);
  assert.equal(binary.kind, 'bin');
  assert.match(binary.text, /文件附件：unknown\.bin/);
});

test('image attachments are accepted and represented without text decoding', async t => {
  const root = await workspace(t), file = join(root, 'photo.png');
  const png = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  png.writeUInt32BE(13, 8); png.writeUInt32BE(0x49484452, 12); png.writeUInt32BE(640, 16); png.writeUInt32BE(480, 20);
  await writeFile(file, png);
  const [item] = await readAttachments([file]);
  assert.equal(item.kind, 'png');
  assert.match(item.text, /图片附件：photo\.png/);
  assert.match(item.text, /640 × 480/);
  assert.match(item.text, /OCR|视觉模型/);
});

test('pasted attachment bytes are parsed once with bounded metadata', async () => {
  const [image, text] = await readAttachmentData([
    { name: 'pasted.png', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0xff]) },
    { name: 'pasted.md', data: new TextEncoder().encode('粘贴内容') },
  ]);
  assert.match(image.text, /图片附件：pasted\.png/);
  assert.equal(text.text, '粘贴内容');
});

test('XLSX extracts worksheet names, shared strings and cell values', async t => {
  const root = await workspace(t), file = join(root, '无忧行渠道项目_系统功能清单(1).xlsx');
  await writeFile(file, zip({
    '[Content_Types].xml': '<Types/>',
    'xl/workbook.xml': '<workbook><sheets><sheet name="功能清单" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>模块</t></si><si><t>优先级</t></si><si><t>渠道管理</t></si>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1</v></c></row></sheetData></worksheet>'
  }));
  const [item] = await readAttachments([file]);
  assert.equal(item.kind, 'xlsx');
  assert.match(item.text, /工作表：功能清单/);
  assert.match(item.text, /模块\t优先级/);
  assert.match(item.text, /渠道管理\t1/);
});

test('PPTX, OpenDocument and RTF attachments extract readable text', async t => {
  const root = await workspace(t);
  await writeFile(join(root, 'slides.pptx'), zip({
    'ppt/slides/slide1.xml': '<p:sld><p:cSld><a:t>渠道方案</a:t><a:br/><a:t>第一阶段</a:t></p:cSld></p:sld>',
  }));
  await writeFile(join(root, 'notes.odt'), zip({
    'content.xml': '<office:document-content><text:h>会议纪要</text:h><text:p>确认交付范围</text:p></office:document-content>',
  }));
  await writeFile(join(root, 'legacy.rtf'), '{\\rtf1\\ansi 渠道\\par 项目范围}');
  const [slides, notes, rtf] = await readAttachments([join(root, 'slides.pptx'), join(root, 'notes.odt'), join(root, 'legacy.rtf')]);
  assert.match(slides.text, /幻灯片：1/); assert.match(slides.text, /渠道方案/); assert.match(slides.text, /第一阶段/);
  assert.match(notes.text, /会议纪要/); assert.match(notes.text, /确认交付范围/);
  assert.match(rtf.text, /渠道/); assert.match(rtf.text, /项目范围/);
});

test('ZIP attachments extract readable text and common document entries', async t => {
  const root = await workspace(t), file = join(root, '无忧行项目.zip');
  await writeFile(file, zip({
    '说明/合作范围.md': '# 合作范围\n2026 至 2028 年渠道管理能力建设。',
    '说明/会议记录.txt': '需要统一渠道准入与结算规则。',
    '二进制/图标.bin': '\u0000'
  }));
  const [item] = await readAttachments([file]);
  assert.equal(item.kind, 'zip');
  assert.match(item.text, /合作范围/);
  assert.match(item.text, /渠道准入与结算规则/);
  assert.match(item.text, /ZIP 包含 3 个条目/);
});

test('attachment body is bounded and explicitly marks truncation', async t => {
  const root = await workspace(t), file = join(root, 'long.md');
  await writeFile(file, '中文正文'.repeat(50_000));
  const [item] = await readAttachments([file]);
  assert.ok(item.text.length <= 121_000); assert.match(item.text, /截断/);
});

test('PDF extraction recognizes a PDF with no text as scanned material', async t => {
  const root = await workspace(t), file = join(root, 'scanned.pdf');
  const parts = ['%PDF-1.4\n'];
  const offsets = [0];
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << >> /Contents 4 0 R >>', '<< /Length 0 >>\nstream\n\nendstream'];
  for (let i = 0; i < objects.length; i++) { offsets.push(Buffer.byteLength(parts.join(''))); parts.push(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`); }
  const xref = Buffer.byteLength(parts.join(''));
  parts.push(`xref\n0 5\n0000000000 65535 f \n${offsets.slice(1).map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
  await writeFile(file, parts.join(''));
  const [item] = await readAttachments([file]);
  assert.match(item.text, /扫描|OCR/);
});

test('DOCX preflight rejects huge, forged, traversal and symlink ZIP entries', async t => {
  const root = await workspace(t), file = join(root, 'bad.docx');
  for (const data of [zip({ 'word/document.xml': '<a/>' }, 100 * 1024 * 1024), zip({ 'word/document.xml': 'x'.repeat(200_000) }, 1), zip({ '../outside.xml': 'x' }), zip({ 'word/document.xml': 'x' }, undefined, 0o120777)]) {
    await writeFile(file, data);
    await assert.rejects(readAttachments([file]), /ZIP|DOCX|路径|符号/);
  }
});

test('DOCX extracts raw text without HTML or executing scripts', async t => {
  const root = await workspace(t), file = join(root, 'material.docx');
  await writeFile(file, zip({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>中文 DOCX 材料</w:t></w:r></w:p></w:body></w:document>'
  }));
  const [item] = await readAttachments([file]); assert.match(item.text, /中文 DOCX 材料/);
});

test('SKILL frontmatter and referenced adjacent resources roundtrip safely', async t => {
  const root = await workspace(t);
  await mkdir(join(root, 'references'));
  await writeFile(join(root, 'references', 'work.md'), '# 工作\n具体规则');
  await writeFile(join(root, 'SKILL.md'), '---\nname: "中文技能"\ndescription: >\n  第一行\n  第二行\nversion: "v1"\n---\n# 内容\n[工作](references/work.md)');
  const skill = await parseSkillFile(join(root, 'SKILL.md'));
  assert.equal(skill.name, '中文技能'); assert.equal(skill.description, '第一行 第二行');
  assert.equal(skill.resources?.['references/work.md'], '# 工作\n具体规则');
  await exportSkillFiles(skill, join(root, 'export'));
  const again = await parseSkillFile(join(root, 'export', 'SKILL.md'));
  assert.equal(again.content, skill.content); assert.equal(again.resources?.['references/work.md'], skill.resources?.['references/work.md']);
  const bytes = await readFile(join(root, 'export', 'SKILL.md'));
  assert.notDeepEqual([...bytes.subarray(0, 3)], [239, 187, 191]);
});

test('plain Markdown imports as a prompt skill using its heading and preserves the body', async t => {
  const root = await workspace(t), file = join(root, '需求.md');
  const content = '# 桌面验收材料\n\n发起人优先，角色掉线时说明原因并继续下一位。\n';
  await writeFile(file, content);
  const skill = await parseSkillFile(file);
  assert.equal(skill.name, '桌面验收材料');
  assert.match(skill.description, /Markdown.*提示词/);
  assert.equal(skill.content, content); assert.ok(skill.id);
  await exportSkillFiles(skill, join(root, 'export'));
  const again = await parseSkillFile(join(root, 'export', 'SKILL.md'));
  assert.equal(again.name, skill.name); assert.equal(again.content, content);
});

test('plain Markdown falls back to its filename and accepts UTF-8 BOM and CRLF', async t => {
  const root = await workspace(t), file = join(root, '中文提示词.MD');
  await writeFile(file, '\uFEFF请先确认需求。\r\n\r\n保留正文和空行。\r\n');
  const skill = await parseSkillFile(file);
  assert.equal(skill.name, '中文提示词');
  assert.equal(skill.content, '请先确认需求。\n\n保留正文和空行。\n');
  await writeFile(file, '# ' + '长'.repeat(101) + '\n正文');
  const long = await parseSkillFile(file);
  assert.equal(long.name, '长'.repeat(100));
  assert.equal(long.content, '# ' + '长'.repeat(101) + '\n正文');
});

test('plain Markdown keeps adjacent resources and rejects unsafe paths and oversized resources', async t => {
  const root = await workspace(t), file = join(root, 'prompt.md');
  await mkdir(join(root, 'refs'));
  await writeFile(join(root, 'refs', 'notes.md'), '\uFEFF补充规则\r\n');
  await writeFile(file, '# 提示词\n[规则](refs/notes.md)');
  assert.equal((await parseSkillFile(file)).resources?.['refs/notes.md'], '补充规则\r\n');
  await writeFile(file, '# 提示词\n[越界](../outside.md)');
  await assert.rejects(parseSkillFile(file), /路径|越界/);
  await writeFile(file, '# 提示词\n[规则](refs/notes.md)');
  await writeFile(join(root, 'refs', 'notes.md'), 'x'.repeat(256 * 1024 + 1));
  await assert.rejects(parseSkillFile(file), /大小|超出/);
});

test('plain Markdown still rejects empty, oversized, invalid UTF-8 and binary bodies', async t => {
  const root = await workspace(t), file = join(root, 'prompt.md');
  const invalid: [string | Buffer, RegExp][] = [
    [' \r\n', /content/],
    ['x'.repeat(120_001), /content/],
    ['x'.repeat(1024 * 1024 + 1), /大小|超出/],
    [Buffer.from([0xff, 0xfe, 0x41]), /UTF-8/],
    [Buffer.from([0x41, 0]), /二进制/]
  ];
  for (const [content, message] of invalid) {
    await writeFile(file, content);
    await assert.rejects(parseSkillFile(file), message);
  }
});

test('declared but malformed Markdown frontmatter is never treated as a plain prompt', async t => {
  const root = await workspace(t), file = join(root, 'prompt.md');
  const invalid: [string, RegExp][] = [
    ['---', /frontmatter/],
    ['---\nname: test\n', /闭合/],
    ['---\nname: test\n---\n正文', /description/],
    ['---\ndescription: test\n---\n正文', /name/],
    ['---\nname: test\ndescription: "broken\n---\n正文', /引号/],
    ['---\nname: first\nname: second\ndescription: test\n---\n正文', /重复/],
    ['---\nname: test\ndescription: test\nresources: invalid\n---\n正文', /资源/],
    ['--- \nname: test\ndescription: test\n---\n正文', /frontmatter/]
  ];
  for (const [content, message] of invalid) {
    await writeFile(file, '\uFEFF' + content.replace(/\n/g, '\r\n'));
    await assert.rejects(parseSkillFile(file), message);
  }
});

test('JSON import accepts UTF-8 BOM and CRLF but never falls back to Markdown', async t => {
  const root = await workspace(t), file = join(root, 'skill.json');
  await writeFile(file, '\uFEFF{\r\n"name":"json", "description":"d", "content":"c"\r\n}');
  assert.equal((await parseSkillFile(file)).name, 'json');
  for (const content of ['# 普通正文', '{"name":', '[]', '{"name":"json","content":"正文"}']) {
    await writeFile(file, content);
    await assert.rejects(parseSkillFile(file), /JSON|description/);
  }
});

test('optional industry survives JSON, BOM/CRLF frontmatter and export roundtrips', async t => {
  const root = await workspace(t), file = join(root, 'skill.json');
  const industry = '金融: 投研 #1';
  await writeFile(file, JSON.stringify({ name: '行业技能', description: '说明', content: '# 正文', industry }));
  const skill = await parseSkillFile(file);
  assert.equal(skill.industry, industry);
  await exportSkillFiles(skill, join(root, 'export'));
  const markdown = join(root, 'export', 'SKILL.md');
  const bytes = await readFile(markdown);
  assert.notDeepEqual([...bytes.subarray(0, 3)], [239, 187, 191]);
  assert.equal(bytes.includes(13), false);
  assert.match(bytes.toString('utf8'), /^industry: /m);
  await writeFile(markdown, '\uFEFF' + bytes.toString('utf8').replace(/\n/g, '\r\n'));
  const again = await parseSkillFile(markdown);
  assert.equal(again.industry, industry); assert.equal(again.content, skill.content);
  assert.equal(again.name, skill.name); assert.equal(again.description, skill.description);
  await writeFile(file, JSON.stringify({ name: '旧技能', description: '说明', content: '正文' }));
  const legacy = await parseSkillFile(file);
  assert.equal(Object.hasOwn(legacy, 'industry'), false);
  await exportSkillFiles(legacy, join(root, 'legacy'));
  assert.doesNotMatch(await readFile(join(root, 'legacy', 'SKILL.md'), 'utf8'), /^industry:/m);
});

test('optional industry allows empty values and trims whitespace consistently with saving skills', async t => {
  const root = await workspace(t), file = join(root, 'skill.json');
  for (const [i, industry] of ['', '   ', '  教育  '].entries()) {
    await writeFile(file, JSON.stringify({ name: '技能', description: '说明', content: '正文', industry }));
    const skill = await parseSkillFile(file);
    assert.equal(skill.industry, industry.trim());
    const target = join(root, 'export-' + i);
    await exportSkillFiles(skill, target);
    assert.equal((await parseSkillFile(join(target, 'SKILL.md'))).industry, industry.trim());
  }
});

test('industry accepts 40 characters and rejects invalid JSON and frontmatter values', async t => {
  const root = await workspace(t), file = join(root, 'skill.json');
  for (const industry of ['行'.repeat(40), '行'.repeat(41), 123, null, {}, false, '\u0000']) {
    await writeFile(file, JSON.stringify({ name: '行业技能', description: '说明', content: '正文', industry }));
    if (typeof industry === 'string' && industry.length === 40) assert.equal((await parseSkillFile(file)).industry, industry);
    else await assert.rejects(parseSkillFile(file), /industry/);
  }
  const markdown = join(root, 'SKILL.md');
  await writeFile(markdown, '---\nname: test\ndescription: test\nindustry: ' + '行'.repeat(41) + '\n---\n正文');
  await assert.rejects(parseSkillFile(markdown), /industry/);
  await writeFile(markdown, '---\nname: test\ndescription: test\nindustry: first\nindustry: second\n---\n正文');
  await assert.rejects(parseSkillFile(markdown), /重复/);
});

test('JSON packages validate resources, reject traversal and unsafe resource names', async t => {
  const root = await workspace(t), file = join(root, 'skill.json');
  await writeFile(file, JSON.stringify({ name: 'safe', description: 'description', content: '# content', resources: { 'refs/a.md': 'text' } }));
  assert.equal((await parseSkillFile(file)).resources?.['refs/a.md'], 'text');
  for (const path of ['../escape.md', 'C:/escape.md', 'refs/../../escape.md', 'refs\\evil.md', 'refs/a.md:stream', 'CON.md', 'refs/a. ', 'run.py', 'SKILL.md', 'refs/%2e%2e/a.md']) {
    await writeFile(file, JSON.stringify({ name: 'x', description: 'd', content: 'c', resources: { [path]: 'bad' } }));
    await assert.rejects(parseSkillFile(file), /资源|路径|文本|保留/);
  }
});

test('linked traversal and oversized skill files fail without reading outside the package', async t => {
  const root = await workspace(t), file = join(root, 'SKILL.md');
  await writeFile(file, '---\nname: x\ndescription: d\n---\n[escape](../escape.md)');
  await assert.rejects(parseSkillFile(file), /路径|越界/);
  await writeFile(file, 'x'.repeat(1024 * 1024 + 1));
  await assert.rejects(parseSkillFile(file), /大小|超出/);
});

test('export never overwrites an existing directory and rejects case-colliding paths', async t => {
  const root = await workspace(t), target = join(root, 'existing');
  await mkdir(target); await writeFile(join(target, 'keep.txt'), 'keep');
  const skill = { id: 's', name: 'safe', description: 'd', content: 'c' };
  await assert.rejects(exportSkillFiles(skill, target), /已存在/);
  assert.equal(await readFile(join(target, 'keep.txt'), 'utf8'), 'keep');
  await assert.rejects(exportSkillFiles({ ...skill, resources: { 'refs/A.md': 'a', 'refs/a.md': 'b' } }, join(root, 'new')), /冲突|重复/);
});

test('file and parent symlinks are rejected for reads and exports', async t => {
  const root = await workspace(t), actual = join(root, 'actual');
  await mkdir(actual); await writeFile(join(actual, 'a.txt'), 'a');
  try { await symlink(actual, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') { t.skip('OS disallows symlink creation'); return; } throw error; }
  await assert.rejects(readAttachments([join(root, 'link', 'a.txt')]), /符号|链接/);
  await assert.rejects(exportSkillFiles({ id: 's', name: 'n', description: 'd', content: 'c' }, join(root, 'link', 'export')), /符号|链接/);
});
test('PDF with a text layer extracts actual text rather than a scan placeholder', async t => {
  const root = await workspace(t), file = join(root, 'text.pdf');
  const stream = 'BT /F1 12 Tf 20 50 Td (Actual PDF material) Tj ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>', `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let data = '%PDF-1.4\n'; const offsets: number[] = [];
  for (let i = 0; i < objects.length; i++) { offsets.push(Buffer.byteLength(data)); data += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`; }
  const start = Buffer.byteLength(data);
  data += `xref\n0 6\n0000000000 65535 f \n${offsets.map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  await writeFile(file, data);
  const [item] = await readAttachments([file]);
  assert.match(item.text, /Actual PDF material/); assert.doesNotMatch(item.text, /没有可提取/);
});

test('PDF with an unusable font mapping is rejected as garbled instead of exposed as正文', async t => {
  const root = await workspace(t), file = join(root, 'garbled-font.pdf');
  const stream = 'BT /F1 12 Tf 20 50 Td (!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~ !"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~) Tj ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>', `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let data = '%PDF-1.4\n'; const offsets: number[] = [];
  for (let i = 0; i < objects.length; i++) { offsets.push(Buffer.byteLength(data)); data += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`; }
  const start = Buffer.byteLength(data);
  data += `xref\n0 6\n0000000000 65535 f \n${offsets.map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  await writeFile(file, data);
  const [item] = await readAttachments([file]);
  assert.match(item.text, /字体编码|乱码|OCR/);
  assert.doesNotMatch(item.text, /!"#\$%&/);
});

test('resource manifest imports safe text without requiring markdown links', async t => {
  const root = await workspace(t); await writeFile(join(root, 'notes.md'), '补充规则');
  await writeFile(join(root, 'SKILL.md'), '---\nname: test\ndescription: test\nresources:\n  - notes.md\n---\n正文');
  const skill = await parseSkillFile(join(root, 'SKILL.md'));
  assert.equal(skill.resources?.['notes.md'], '补充规则');
  await writeFile(join(root, 'SKILL.md'), '---\nname: test\ndescription: test\nresources: ["../outside.md"]\n---\n正文');
  await assert.rejects(parseSkillFile(join(root, 'SKILL.md')), /路径|越界/);
});

test('resource symlinks, prototype-shaped JSON and non-string resource bodies are rejected', async t => {
  const root = await workspace(t), file = join(root, 'skill.json');
  for (const resources of [[], { 'refs/a.md': 5 }, { 'refs/a.md': 'x'.repeat(256 * 1024 + 1) }]) {
    await writeFile(file, JSON.stringify({ name: 'x', description: 'd', content: 'c', resources }));
    await assert.rejects(parseSkillFile(file), /资源/);
  }
  await writeFile(file, '{"__proto__":{"name":"x","description":"d","content":"c"}}');
  await assert.rejects(parseSkillFile(file), /字段/);
  const actual = join(root, 'actual'); await mkdir(actual); await writeFile(join(actual, 'notes.md'), 'not to read');
  try { await symlink(actual, join(root, 'refs'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') return; throw error; }
  await writeFile(join(root, 'SKILL.md'), '---\nname: x\ndescription: d\n---\n[notes](refs/notes.md)');
  await assert.rejects(parseSkillFile(join(root, 'SKILL.md')), /符号|链接/);
});
