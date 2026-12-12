import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, extname, join, parse, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import type { Attachment } from '../shared/types';

const MAX_FILE = 20 * 1024 * 1024;
const MAX_TEXT = 120_000;
const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.mdx', '.rst', '.adoc', '.json', '.jsonl', '.csv', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.ipynb', '.py', '.java', '.c', '.h', '.cpp', '.hpp', '.cs', '.go', '.rs', '.rb', '.php', '.swift', '.kt', '.kts', '.scala', '.sh', '.bash', '.ps1', '.psm1', '.bat', '.cmd', '.sql', '.html', '.xhtml', '.css', '.scss', '.less', '.vue', '.svelte', '.xml', '.svg', '.yaml', '.yml', '.toml', '.ini', '.conf', '.env', '.log', '.r', '.m', '.mm', '.dart', '.lua', '.ex', '.exs', '.erl', '.clj', '.proto', '.graphql', '.groovy', '.gradle', '.tex', '.cmake']);
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico', '.tif', '.tiff', '.avif', '.heic', '.heif']);
const OOXML_SHEET_EXTENSIONS = new Set(['.xlsx', '.xlsm', '.xltx', '.xltm']);
const OOXML_SLIDE_EXTENSIONS = new Set(['.pptx', '.pptm', '.ppsx', '.ppsm', '.potx', '.potm']);
const OOXML_DOCUMENT_EXTENSIONS = new Set(['.docx', '.docm', '.dotx', '.dotm']);
const OPEN_DOCUMENT_EXTENSIONS = new Set(['.odt', '.ods', '.odp']);
// Exported packages contain data and prompts only, never executable source files.
const RESOURCE_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.json', '.csv', '.yaml', '.yml']);

export async function assertSafePath(filePath: string): Promise<void> {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) throw new Error('文件路径无效');
  const absolute = resolve(filePath), root = parse(absolute).root;
  let cursor = root;
  for (const part of absolute.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    if (part.includes(':') || /[. ]$/.test(part)) throw new Error('文件路径含不安全的名称');
    cursor = join(cursor, part);
    const info = await lstat(cursor);
    if (info.isSymbolicLink()) throw new Error('不允许读取或写入符号链接路径');
  }
}

export function decodeText(data: Buffer): string {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { throw new Error('材料不是有效的 UTF-8 文本，拒绝未知二进制'); }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new Error('材料包含二进制控制字符');
  return text.replace(/^\uFEFF/, '');
}

export async function readBoundedFile(filePath: string, maxBytes: number): Promise<Buffer> {
  await assertSafePath(filePath);
  const before = await lstat(filePath);
  if (!before.isFile()) throw new Error('材料必须是普通文件');
  if (before.size > maxBytes) throw new Error(`文件大小超出限制（${maxBytes === MAX_FILE ? '20 MB' : `${maxBytes} 字节`}）`);
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.ino !== before.ino || info.dev !== before.dev || info.size > maxBytes) throw new Error('文件发生变化或大小超出限制');
    const buffer = Buffer.alloc(Math.min(info.size + 1, maxBytes + 1));
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (length > maxBytes || after.size !== info.size || length !== info.size) throw new Error('读取期间文件变化或大小超出限制');
    await assertSafePath(filePath);
    return buffer.subarray(0, length);
  } finally { await handle.close(); }
}

export function validateResourcePath(path: string): string {
  if (typeof path !== 'string' || !path || path.length > 240 || /[\\:%?#\x00-\x1f<>"|*]/.test(path) || path.startsWith('/')) throw new Error('资源路径无效或越界');
  const parts = path.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p))) throw new Error('资源路径越界或含系统保留名称');
  if (parts[0].toLowerCase() === 'skill.md' || !RESOURCE_EXTENSIONS.has(extname(path).toLowerCase())) throw new Error('资源必须为受控文本，不能覆盖保留的 SKILL.md');
  return path;
}

export function validateResources(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 40) throw new Error('技能资源格式错误或超过 40 个');
  const resources: Record<string, string> = Object.create(null);
  const names = new Set<string>();
  let bytes = 0;
  for (const [path, text] of Object.entries(value)) {
    validateResourcePath(path);
    const key = path.toLowerCase();
    if (names.has(key) || [...names].some(n => n.startsWith(key + '/') || key.startsWith(n + '/'))) throw new Error('资源路径重复或冲突');
    if (typeof text !== 'string' || Buffer.byteLength(text) > 256 * 1024) throw new Error('技能资源文本大小超出限制');
    decodeText(Buffer.from(text));
    bytes += Buffer.byteLength(text);
    if (bytes > 1024 * 1024) throw new Error('技能资源总大小超出限制');
    names.add(key); resources[path] = text;
  }
  return resources;
}

function boundedText(text: string): string {
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + '\n[正文已截断，超过 120000 字符；请拆分材料补充。]' : text;
}

// Inspect both ZIP headers and actual inflated lengths before Mammoth can expand entries.
function inspectDocx(data: Buffer): void {
  let end = -1;
  for (let pos = data.length - 22; pos >= Math.max(0, data.length - 65_557); pos--) {
    if (data.readUInt32LE(pos) === 0x06054b50 && pos + 22 + data.readUInt16LE(pos + 20) === data.length) { end = pos; break; }
  }
  if (end < 0) throw new Error('DOCX ZIP 目录无效');
  const count = data.readUInt16LE(end + 10), start = data.readUInt32LE(end + 16), size = data.readUInt32LE(end + 12);
  if (!count || count > 512 || data.readUInt16LE(end + 4) || data.readUInt16LE(end + 6) || data.readUInt16LE(end + 8) !== count || start + size !== end) throw new Error('DOCX ZIP 目录超限，不支持分卷或 ZIP64');
  let cursor = start, total = 0;
  const names = new Set<string>(), ranges: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || data.readUInt32LE(cursor) !== 0x02014b50) throw new Error('DOCX ZIP 条目损坏');
    const flags = data.readUInt16LE(cursor + 8), method = data.readUInt16LE(cursor + 10);
    const compressed = data.readUInt32LE(cursor + 20), expanded = data.readUInt32LE(cursor + 24);
    const nameSize = data.readUInt16LE(cursor + 28), extraSize = data.readUInt16LE(cursor + 30), commentSize = data.readUInt16LE(cursor + 32);
    const local = data.readUInt32LE(cursor + 42), mode = data.readUInt32LE(cursor + 38) >>> 16;
    const next = cursor + 46 + nameSize + extraSize + commentSize;
    if (next > end) throw new Error('DOCX ZIP 条目越界');
    const name = decodeText(data.subarray(cursor + 46, cursor + 46 + nameSize));
    const parts = name.replace(/\/$/, '').split('/');
    if (!name || /[\\:\x00]/.test(name) || name.startsWith('/') || parts.some(p => !p || p === '..' || p === '.') || (mode & 0xf000) === 0xa000 || names.has(name.toLowerCase())) throw new Error('DOCX ZIP 含危险路径、符号链接或重复条目');
    names.add(name.toLowerCase()); total += expanded;
    if (flags & 1 || ![0, 8].includes(method) || expanded > 8 * 1024 * 1024 || total > 40 * 1024 * 1024 || expanded > Math.max(1, compressed) * 100) throw new Error('DOCX ZIP 解压大小或压缩比例超限');
    if (local + 30 > start || data.readUInt32LE(local) !== 0x04034b50 || data.readUInt16LE(local + 8) !== method || data.readUInt16LE(local + 6) !== flags) throw new Error('DOCX ZIP 本地头不一致');
    const localNameSize = data.readUInt16LE(local + 26), localExtraSize = data.readUInt16LE(local + 28);
    const begin = local + 30 + localNameSize + localExtraSize, finish = begin + compressed;
    if (finish > start || decodeText(data.subarray(local + 30, local + 30 + localNameSize)) !== name) throw new Error('DOCX ZIP 数据越界');
    ranges.push([local, finish]);
    let inflated: Buffer;
    try { inflated = method === 0 ? data.subarray(begin, finish) : inflateRawSync(data.subarray(begin, finish), { maxOutputLength: Math.max(1, expanded) }); }
    catch { throw new Error('DOCX ZIP 解压数据大小异常'); }
    if (inflated.length !== expanded) throw new Error('DOCX ZIP 解压长度不一致');
    if (/\.(xml|rels)$/i.test(name) && /<!DOCTYPE|<!ENTITY/i.test(inflated.toString('utf8'))) throw new Error('DOCX ZIP 不允许 XML 外部实体或 DTD');
    cursor = next;
  }
  ranges.sort((a, b) => a[0] - b[0]);
  if (cursor !== end || ranges.some((r, i) => i > 0 && r[0] < ranges[i - 1][1]) || !names.has('word/document.xml') || !names.has('[content_types].xml')) throw new Error('DOCX ZIP 结构异常或缺少正文');
}

function readZipEntries(data: Buffer): Map<string, Buffer> {
  let end = -1;
  for (let pos = data.length - 22; pos >= Math.max(0, data.length - 65_557); pos--) {
    if (data.readUInt32LE(pos) === 0x06054b50 && pos + 22 + data.readUInt16LE(pos + 20) === data.length) { end = pos; break; }
  }
  if (end < 0) throw new Error('XLSX ZIP 目录无效');
  const count = data.readUInt16LE(end + 10), start = data.readUInt32LE(end + 16), size = data.readUInt32LE(end + 12);
  if (!count || count > 512 || data.readUInt16LE(end + 4) || data.readUInt16LE(end + 6) || data.readUInt16LE(end + 8) !== count || start + size !== end) throw new Error('XLSX ZIP 目录超限，不支持分卷或 ZIP64');
  let cursor = start, total = 0;
  const names = new Set<string>(), ranges: [number, number][] = [], entries = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || data.readUInt32LE(cursor) !== 0x02014b50) throw new Error('XLSX ZIP 条目损坏');
    const flags = data.readUInt16LE(cursor + 8), method = data.readUInt16LE(cursor + 10);
    const compressed = data.readUInt32LE(cursor + 20), expanded = data.readUInt32LE(cursor + 24);
    const nameSize = data.readUInt16LE(cursor + 28), extraSize = data.readUInt16LE(cursor + 30), commentSize = data.readUInt16LE(cursor + 32);
    const local = data.readUInt32LE(cursor + 42), mode = data.readUInt32LE(cursor + 38) >>> 16;
    const next = cursor + 46 + nameSize + extraSize + commentSize;
    if (next > end) throw new Error('XLSX ZIP 条目越界');
    const name = decodeText(data.subarray(cursor + 46, cursor + 46 + nameSize));
    const parts = name.replace(/\/$/, '').split('/');
    if (!name || /[\\:\x00]/.test(name) || name.startsWith('/') || parts.some(part => !part || part === '..' || part === '.') || (mode & 0xf000) === 0xa000 || names.has(name.toLowerCase())) throw new Error('XLSX ZIP 含危险路径、符号链接或重复条目');
    names.add(name.toLowerCase()); total += expanded;
    if (flags & 1 || ![0, 8].includes(method) || expanded > 8 * 1024 * 1024 || total > 40 * 1024 * 1024 || expanded > Math.max(1, compressed) * 100) throw new Error('XLSX ZIP 解压大小或压缩比例超限');
    if (local + 30 > start || data.readUInt32LE(local) !== 0x04034b50 || data.readUInt16LE(local + 8) !== method || data.readUInt16LE(local + 6) !== flags) throw new Error('XLSX ZIP 本地头不一致');
    const localNameSize = data.readUInt16LE(local + 26), localExtraSize = data.readUInt16LE(local + 28);
    const begin = local + 30 + localNameSize + localExtraSize, finish = begin + compressed;
    if (finish > start || decodeText(data.subarray(local + 30, local + 30 + localNameSize)) !== name) throw new Error('XLSX ZIP 数据越界');
    let inflated: Buffer;
    try { inflated = method === 0 ? data.subarray(begin, finish) : inflateRawSync(data.subarray(begin, finish), { maxOutputLength: Math.max(1, expanded) }); }
    catch { throw new Error('XLSX ZIP 解压数据大小异常'); }
    if (inflated.length !== expanded) throw new Error('XLSX ZIP 解压长度不一致');
    if (/\.(xml|rels)$/i.test(name) && /<!DOCTYPE|<!ENTITY/i.test(inflated.toString('utf8'))) throw new Error('XLSX ZIP 不允许 XML 外部实体或 DTD');
    entries.set(name, inflated); ranges.push([local, finish]); cursor = next;
  }
  ranges.sort((a, b) => a[0] - b[0]);
  if (cursor !== end || ranges.some((range, index) => index > 0 && range[0] < ranges[index - 1][1])) throw new Error('XLSX ZIP 结构异常');
  return entries;
}

function xmlValue(value: string): string {
  return value.replace(/&(?:amp|lt|gt|quot|apos);|&#x[0-9a-f]+;|&#\d+;/gi, entity => {
    if (entity === '&amp;') return '&'; if (entity === '&lt;') return '<'; if (entity === '&gt;') return '>'; if (entity === '&quot;') return '"'; if (entity === '&apos;') return "'";
    const code = entity.startsWith('&#x') ? Number.parseInt(entity.slice(3, -1), 16) : Number.parseInt(entity.slice(2, -1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : entity;
  });
}

function xmlText(xml: string): string {
  return xmlValue(xml.replace(/<[^>]+>/g, ''));
}

function zipPath(target: string): string {
  const raw = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
  const parts: string[] = [];
  for (const part of raw.split('/')) { if (!part || part === '.') continue; if (part === '..') { if (!parts.length) throw new Error('XLSX 关系路径越界'); parts.pop(); } else parts.push(part); }
  return parts.join('/');
}

function extractXlsx(data: Buffer): string {
  const entries = readZipEntries(data);
  const workbook = entries.get('xl/workbook.xml'), relationships = entries.get('xl/_rels/workbook.xml.rels');
  if (!workbook || !relationships) throw new Error('XLSX 缺少工作簿定义');
  const rels = new Map<string, string>();
  for (const match of relationships.toString('utf8').matchAll(/<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]+)"[^>]*\/?\s*>/gi)) rels.set(match[1], zipPath(match[2]));
  const shared: string[] = [];
  const sharedXml = entries.get('xl/sharedStrings.xml')?.toString('utf8');
  if (sharedXml) for (const item of sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)) shared.push(xmlText(item[1]));
  const output: string[] = [];
  for (const sheet of workbook.toString('utf8').matchAll(/<sheet\b([^>]*?)\/?\s*>/gi)) {
    const attributes = sheet[1], nameMatch = attributes.match(/\bname="([^"]*)"/i), relationMatch = attributes.match(/\br:id="([^"]*)"/i);
    if (!nameMatch || !relationMatch) continue;
    const sheetPath = rels.get(relationMatch[1]); if (!sheetPath) continue;
    const sheetXml = entries.get(sheetPath)?.toString('utf8'); if (!sheetXml) continue;
    output.push(`工作表：${xmlValue(nameMatch[1])}`);
    for (const row of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      const cells = new Map<number, string>(); let maxColumn = -1;
      for (const cell of row[1].matchAll(/<c\b([^>]*?)(?:\/\s*>|>([\s\S]*?)<\/c>)/gi)) {
        const attributes = cell[1], body = cell[2] || '', reference = attributes.match(/\br="([A-Z]+)\d*"/i); if (!reference) continue;
        let column = 0; for (const letter of reference[1].toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64; column--;
        const type = attributes.match(/\bt="([^"]+)"/i)?.[1], formula = body.match(/<f\b[^>]*>([\s\S]*?)<\/f>/i)?.[1], value = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i)?.[1];
        let text = formula && !value ? `=${xmlText(formula)}` : value === undefined ? xmlText(body.match(/<is\b[^>]*>([\s\S]*?)<\/is>/i)?.[1] || '') : xmlText(value);
        if (type === 's' && value !== undefined) text = shared[Number(value)] ?? text;
        if (type === 'b') text = text === '1' ? 'TRUE' : 'FALSE';
        cells.set(column, text); maxColumn = Math.max(maxColumn, column);
      }
      if (maxColumn >= 0) output.push(Array.from({ length: maxColumn + 1 }, (_, index) => cells.get(index) || '').join('\t'));
    }
  }
  return boundedText(output.length ? output.join('\n') : 'Excel 工作簿中没有可提取的工作表或单元格内容。');
}

function extractPptx(data: Buffer): string {
  const entries = readZipEntries(data);
  const slides = [...entries.keys()]
    .map(path => ({ path, number: /^ppt\/slides\/slide(\d+)\.xml$/i.exec(path)?.[1] }))
    .filter((item): item is { path: string; number: string } => Boolean(item.number))
    .sort((a, b) => Number(a.number) - Number(b.number));
  const output: string[] = [];
  for (const slide of slides) {
    const xml = entries.get(slide.path)?.toString('utf8');
    if (!xml) continue;
    const text = xmlValue(xml
      .replace(/<a:br\b[^>]*\/?\s*>/gi, '\n')
      .replace(/<\/a:p\s*>/gi, '\n')
      .replace(/<[^>]+>/g, ''))
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (text) output.push(`幻灯片：${slide.number}\n${text}`);
  }
  return boundedText(output.length ? output.join('\n\n') : 'PowerPoint 中没有可提取的文字；如果内容是图片或图表，请先 OCR 或导出为可读文本。');
}

function extractOpenDocument(data: Buffer, extension: string): string {
  const entries = readZipEntries(data), content = entries.get('content.xml');
  if (!content) throw new Error(`${extension.slice(1).toUpperCase()} 文档缺少 content.xml`);
  const text = xmlValue(content.toString('utf8')
    .replace(/<text:(?:p|h|list-item)\b[^>]*>/gi, '')
    .replace(/<\/text:(?:p|h|list-item)\s*>/gi, '\n')
    .replace(/<text:tab\b[^>]*\/?\s*>/gi, '\t')
    .replace(/<text:line-break\b[^>]*\/?\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return boundedText(text || `${extension.slice(1).toUpperCase()} 文档中没有可提取的正文；如果内容是图片，请先 OCR。`);
}

function extractRtf(data: Buffer): string {
  const source = decodeText(data).replace(/\r\n?/g, '\n');
  const text = source
    .replace(/\\par\b\s?/gi, '\n')
    .replace(/\\tab\b\s?/gi, '\t')
    .replace(/\\'[0-9a-f]{2}/gi, match => String.fromCharCode(Number.parseInt(match.slice(2), 16)))
    .replace(/\\u(-?\d+)\??/gi, (_, code: string) => String.fromCharCode(Number(code) < 0 ? Number(code) + 65_536 : Number(code)))
    .replace(/\\[a-z]+-?\d*\s?/gi, '')
    .replace(/[{}]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return boundedText(text || 'RTF 文档中没有可提取的正文。');
}

async function extractZip(data: Buffer): Promise<string> {
  const entries = readZipEntries(data), output: string[] = [], skipped: string[] = [];
  for (const [name, entry] of entries) {
    if (name.endsWith('/')) continue;
    const extension = extname(name).toLowerCase(), basenameValue = basename(name);
    const isText = TEXT_EXTENSIONS.has(extension) || ['Dockerfile', 'Makefile'].includes(basenameValue);
    let text: string | undefined;
    try {
      if (extension === '.pdf') text = await extractPdf(entry);
      else if (OOXML_SHEET_EXTENSIONS.has(extension)) text = extractXlsx(entry);
      else if (OOXML_SLIDE_EXTENSIONS.has(extension)) text = extractPptx(entry);
      else if (OPEN_DOCUMENT_EXTENSIONS.has(extension)) text = extractOpenDocument(entry, extension);
      else if (extension === '.rtf') text = extractRtf(entry);
      else if (OOXML_DOCUMENT_EXTENSIONS.has(extension)) {
        inspectDocx(entry);
        const mammoth = await import('mammoth');
        text = boundedText((await mammoth.extractRawText({ buffer: entry })).value);
      } else if (isText) text = boundedText(decodeText(entry));
    } catch { skipped.push(name); continue; }
    if (text?.trim()) output.push(`文件：${name}\n${text.trim()}`);
    if (output.join('\n\n').length >= MAX_TEXT) break;
  }
  const body = output.join('\n\n').slice(0, MAX_TEXT);
  const skippedNote = skipped.length ? `\n\n未提取的条目（格式不支持或内容异常）：${skipped.slice(0, 20).join('、')}${skipped.length > 20 ? '等' : ''}` : '';
  return boundedText(`ZIP 包含 ${entries.size} 个条目。\n\n${body || 'ZIP 内没有可提取的文本或常见文档正文。'}${skippedNote}`);
}

function imageDimensions(data: Buffer): string | undefined {
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && data.readUInt32BE(12) === 0x49484452) return `${data.readUInt32BE(16)} × ${data.readUInt32BE(20)}`;
  if (data.length >= 10 && (data.subarray(0, 6).toString('ascii') === 'GIF87a' || data.subarray(0, 6).toString('ascii') === 'GIF89a')) return `${data.readUInt16LE(6)} × ${data.readUInt16LE(8)}`;
  if (data.length >= 26 && data.subarray(0, 2).toString('ascii') === 'BM') return `${Math.abs(data.readInt32LE(18))} × ${Math.abs(data.readInt32LE(22))}`;
  if (data.length >= 30 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP' && data.subarray(12, 16).toString('ascii') === 'VP8X') return `${1 + data.readUIntLE(24, 3)} × ${1 + data.readUIntLE(27, 3)}`;
  if (data.length >= 4 && data.readUInt16BE(0) === 0xffd8) {
    let cursor = 2;
    while (cursor + 4 <= data.length) {
      if (data[cursor] !== 0xff) { cursor++; continue; }
      while (cursor < data.length && data[cursor] === 0xff) cursor++;
      const marker = data[cursor++];
      if (marker === 0xd8 || marker === 0xd9) continue;
      if (cursor + 2 > data.length) break;
      const length = data.readUInt16BE(cursor);
      if (length < 2 || cursor + length > data.length) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) return `${data.readUInt16BE(cursor + 5)} × ${data.readUInt16BE(cursor + 3)}`;
      cursor += length;
    }
  }
  return undefined;
}

function extractImage(name: string, data: Buffer): string {
  const size = imageDimensions(data);
  const suffix = size ? `\n尺寸：${size} 像素` : '\n图片文件头未识别，已保留原始文件信息';
  return `[图片附件：${name}]${suffix}\n当前版本已提取图片元信息，但未接入 OCR 或视觉模型，无法读取图片中的文字和图表。`;
}

async function extractPdf(data: Buffer): Promise<string> {
  if (!data.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw new Error('PDF 文件头无效');
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(data), isEvalSupported: false, maxImageSize: 1 });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void parser.destroy().catch(() => {}); }, 20_000);
  try {
    const info = await parser.getInfo();
    let text = '', scanPages = 0, garbagePages = 0, page = 1;
    for (; page <= Math.min(info.total, 200) && text.length < MAX_TEXT; page++) {
      if (timedOut) throw new Error('PDF 解析超时');
      const result = await parser.getText({ partial: [page], pageJoiner: '' });
      if (!result.text.trim()) scanPages++;
      else if (isLikelyPdfGarbage(result.text)) garbagePages++;
      else text += `\n[第 ${page} 页]\n${result.text}`;
    }
    if (!text.trim()) {
      if (garbagePages) return '此 PDF 的文字层字体编码无法可靠映射，解析结果疑似乱码。请将 PDF 另存为可搜索 PDF，或先 OCR 后重新导入。';
      return '此 PDF 没有可提取的文字，可能是扫描件，请先 OCR 后重新导入。';
    }
    if (scanPages) text += `\n[有 ${scanPages} 页未提取到文字，可能为扫描页，需要 OCR。]`;
    if (garbagePages) text += `\n[有 ${garbagePages} 页文字层疑似乱码，已跳过；请将 PDF 另存为可搜索 PDF，或先 OCR 后重新导入。]`;
    if (page <= info.total) text += '\n[PDF 页数或正文超限，后续内容已截断，请拆分导入。]';
    return boundedText(text);
  } catch (error) {
    if (timedOut) throw new Error('PDF 解析超过 20 秒，请拆分文件后重试');
    throw error;
  } finally { clearTimeout(timer); await parser.destroy().catch(() => {}); }
}

function isLikelyPdfGarbage(value: string): boolean {
  const sample = value.replace(/\s+/g, '');
  if (sample.length < 24) return false;
  const chars = [...sample];
  const cjk = chars.filter(char => /[\u3400-\u9fff]/u.test(char)).length;
  const lettersOrNumbers = chars.filter(char => /[\p{L}\p{N}]/u.test(char)).length;
  const symbols = chars.filter(char => /[!@#$%^&*_=+{}\[\]|\\:;<>?~`]/u.test(char)).length;
  const extendedLatin = chars.filter(char => /[\u0080-\u00ff]/u.test(char)).length;
  if (chars.filter(char => char === '\uFFFD').length > 0) return true;
  if (cjk / chars.length < 0.12 && extendedLatin / chars.length > 0.08 && symbols / chars.length > 0.08) return true;
  return symbols >= 24 && symbols / chars.length > 0.35 && lettersOrNumbers / chars.length < 0.5;
}

async function parseAttachment(name: string, data: Buffer): Promise<Attachment> {
  const extension = extname(name).toLowerCase();
  const basenameValue = basename(name);
  const isText = TEXT_EXTENSIONS.has(extension) || ['Dockerfile', 'Makefile'].includes(basenameValue);
  let text: string;
  if (extension === '.pdf') text = await extractPdf(data);
  else if (extension === '.zip') text = await extractZip(data);
  else if (OOXML_SHEET_EXTENSIONS.has(extension)) text = extractXlsx(data);
  else if (OOXML_SLIDE_EXTENSIONS.has(extension)) text = extractPptx(data);
  else if (OPEN_DOCUMENT_EXTENSIONS.has(extension)) text = extractOpenDocument(data, extension);
  else if (extension === '.rtf') text = extractRtf(data);
  else if (OOXML_DOCUMENT_EXTENSIONS.has(extension)) {
    inspectDocx(data);
    const mammoth = await import('mammoth');
    const result = await mammoth.extractRawText({ buffer: data });
    text = boundedText(result.value);
    if (!text.trim()) text = 'DOCX 中没有可提取的正文；若材料为图片，请先 OCR。';
  } else if (isText) text = boundedText(decodeText(data));
  else if (IMAGE_EXTENSIONS.has(extension)) text = extractImage(basenameValue, data);
  else text = `[文件附件：${basenameValue}]\n当前版本已保留文件信息，暂未提取文件正文。`;
  return { id: randomUUID(), name: basenameValue, size: data.length, kind: extension.slice(1) || 'file', text };
}

export async function readAttachmentData(files: Array<{ name: string; data: Uint8Array }>, preserve?: (attachment: Attachment, data: Buffer) => Promise<void>): Promise<Attachment[]> {
  if (!Array.isArray(files) || files.length > 10 || files.some(file => !file || typeof file.name !== 'string' || !(file.data instanceof Uint8Array))) throw new Error('一次最多导入 10 个文件');
  const attachments: Attachment[] = [];
  for (const file of files) {
    if (!file.name.trim() || file.name.length > 512 || file.name.includes('\0')) throw new Error('文件名无效');
    if (file.data.byteLength > MAX_FILE) throw new Error('文件大小超出限制（20 MB）');
    const data = Buffer.from(file.data); const attachment = await parseAttachment(file.name, data);
    if (preserve) await preserve(attachment, data);
    attachments.push(attachment);
  }
  return attachments;
}

export async function readAttachments(paths: string[], preserve?: (attachment: Attachment, data: Buffer) => Promise<void>): Promise<Attachment[]> {
  if (!Array.isArray(paths) || paths.length > 10 || paths.some(p => typeof p !== 'string')) throw new Error('一次最多导入 10 个文件');
  const attachments: Attachment[] = [];
  for (const filePath of paths) {
    const data = await readBoundedFile(filePath, MAX_FILE);
    const attachment = await parseAttachment(filePath, data);
    if (preserve) await preserve(attachment, data);
    attachments.push(attachment);
  }
  return attachments;
}
function requiredString(value: unknown, field: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new Error(`技能字段 ${field} 格式或大小错误`);
  return value;
}

export function validateSkillData(value: unknown): Omit<import('../shared/types').Skill, 'id'> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('技能格式错误');
  const data = value as Record<string, unknown>, industry = data.industry;
  if (industry !== undefined && (typeof industry !== 'string' || industry.length > 40 || industry.includes('\0'))) throw new Error('技能字段 industry 格式或大小错误');
  const skill = { name: requiredString(data.name, 'name', 100), description: requiredString(data.description, 'description', 2000), content: requiredString(data.content, 'content', 120_000), resources: validateResources(data.resources) };
  return { ...skill, ...(industry === undefined ? {} : { industry: industry.trim() }), ...(data.source === undefined ? {} : { source: requiredString(data.source, 'source', 500) }), ...(data.version === undefined ? {} : { version: requiredString(data.version, 'version', 120) }) };
}

function scalar(text: string): string {
  const value = text.trim();
  if (value.startsWith('"')) {
    try { const parsed: unknown = JSON.parse(value); if (typeof parsed === 'string') return parsed; } catch { /* reject malformed quoted YAML below */ }
    throw new Error('SKILL.md frontmatter 引号格式错误');
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'")) throw new Error('SKILL.md frontmatter 引号格式错误');
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[!&*\[\]{]/.test(value)) throw new Error('不支持此 frontmatter 字段语法，请使用普通文本');
  return value.replace(/\s+#.*$/, '').trim();
}

function parseFrontmatter(text: string): { data: Record<string, unknown>; content: string; paths: string[] } {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) throw new Error('SKILL.md 缺少 frontmatter（name、description）');
  const close = normalized.indexOf('\n---', 4);
  if (close < 0 || !/^\n---(?:\n|$)/.test(normalized.slice(close))) throw new Error('SKILL.md frontmatter 未正确闭合');
  const lines = normalized.slice(4, close).split('\n'), data: Record<string, unknown> = Object.create(null), paths: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^(name|description|industry|source|version|resources):\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const [, key, raw] = match;
    if (Object.hasOwn(data, key)) throw new Error('SKILL.md frontmatter 字段重复');
    if (key === 'resources') {
      if (raw.trim().startsWith('[')) {
        let list: unknown;
        try { list = JSON.parse(raw); } catch { throw new Error('技能资源列表格式错误'); }
        if (!Array.isArray(list) || list.some(p => typeof p !== 'string')) throw new Error('技能资源列表格式错误');
        paths.push(...list); data.resources = true;
      } else if (!raw.trim()) {
        while (i + 1 < lines.length && /^\s+-\s+/.test(lines[i + 1])) paths.push(scalar(lines[++i].replace(/^\s+-\s+/, '')));
        data.resources = true;
      } else throw new Error('技能资源列表格式错误');
    } else if (/^[|>][-+]?\s*$/.test(raw)) {
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || !lines[i + 1])) block.push(lines[++i].replace(/^ {1,2}/, ''));
      data[key] = block.join(raw.startsWith('>') ? ' ' : '\n').trim();
    } else data[key] = scalar(raw);
  }
  delete data.resources;
  return { data, paths, content: normalized.slice(close + 4).replace(/^\n/, '') };
}

function resourceReferences(text: string): string[] {
  const paths: string[] = [];
  for (const match of text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)|`([^`\n]+\.(?:md|markdown|txt|json|csv|yaml|yml))`/gi)) {
    let path = (match[1] || match[2]).replace(/^<|>$/g, '');
    if (/^(?:https?:|mailto:|#)/i.test(path)) continue;
    path = path.split('#')[0].replace(/^\.\//, '');
    if (!RESOURCE_EXTENSIONS.has(extname(path).toLowerCase()) || path.toLowerCase() === 'skill.md') continue;
    paths.push(validateResourcePath(path));
  }
  return paths;
}

export async function parseSkillFile(filePath: string): Promise<import('../shared/types').Skill> {
  const text = decodeText(await readBoundedFile(filePath, 1024 * 1024));
  let raw: Record<string, unknown>, paths: string[];
  if (extname(filePath).toLowerCase() === '.json') {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new Error('技能 JSON 无法解析'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('技能 JSON 格式错误');
    raw = ((parsed as Record<string, unknown>).skill ?? parsed) as Record<string, unknown>;
    paths = [];
  } else if (['.md', '.markdown'].includes(extname(filePath).toLowerCase()) && !/^---(?:[ \t]*(?:\r?\n|$))/.test(text)) {
    // The file picker accepts plain Markdown; declared frontmatter must still pass strict validation.
    const content = text.replace(/\r\n/g, '\n');
    const heading = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/m.exec(content)?.[1].trim();
    const name = (heading || basename(filePath, extname(filePath))).slice(0, 100);
    raw = { name, description: `从 Markdown 导入的提示词技能：${name}`, content }; paths = [];
  } else {
    const parsed = parseFrontmatter(text);
    raw = { ...parsed.data, content: parsed.content }; paths = parsed.paths;
  }
  const skill = validateSkillData(raw), resources = skill.resources ?? Object.create(null) as Record<string, string>;
  paths.push(...resourceReferences(skill.content));
  const root = resolve(filePath, '..');
  const visited = new Set(Object.keys(resources));
  for (let i = 0; i < paths.length; i++) {
    const path = validateResourcePath(paths[i]);
    if (visited.has(path)) continue;
    if (visited.size >= 40) throw new Error('技能资源超过 40 个');
    visited.add(path);
    resources[path] = decodeText(await readBoundedFile(join(root, path), 256 * 1024));
    validateResources(resources);
    paths.push(...resourceReferences(resources[path]));
  }
  return { id: randomUUID(), ...skill, ...(Object.keys(resources).length ? { resources: validateResources(resources) } : {}) };
}

export async function exportSkillFiles(skill: import('../shared/types').Skill, directory: string): Promise<void> {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  const validated = validateSkillData(skill);
  if (typeof directory !== 'string' || !directory.trim() || directory.includes('\0')) throw new Error('导出目录路径无效');
  const target = resolve(directory), parent = dirname(target);
  validateResourcePath(basename(target) + '/placeholder.md');
  await assertSafePath(parent);
  // An exclusive new directory prevents accidental overwrite of unrelated skills.
  try { await mkdir(target); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('导出目录已存在，请选择新的目录'); throw error; }
  const resources = validated.resources ?? {};
  const fields = ['---', `name: ${JSON.stringify(validated.name)}`, `description: ${JSON.stringify(validated.description)}`, ...(validated.industry === undefined ? [] : [`industry: ${JSON.stringify(validated.industry)}`]), ...(validated.source ? [`source: ${JSON.stringify(validated.source)}`] : []), ...(validated.version ? [`version: ${JSON.stringify(validated.version)}`] : []), `resources: ${JSON.stringify(Object.keys(resources))}`, '---', validated.content];
  for (const [path, content] of [['SKILL.md', fields.join('\n')], ...Object.entries(resources)]) {
    const destination = join(target, path);
    let cursor = target;
    for (const component of path.split('/').slice(0, -1)) {
      await assertSafePath(cursor); cursor = join(cursor, component);
      try { await mkdir(cursor); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      await assertSafePath(cursor);
    }
    await assertSafePath(dirname(destination));
    await writeFile(destination, content, { encoding: 'utf8', flag: 'wx' });
  }
}
