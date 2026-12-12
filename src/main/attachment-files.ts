import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import type { Attachment, Meeting } from '../shared/types';

const safeName = (name: string) => name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').replace(/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?=\.|$)/i, '_$1').slice(-150) || '附件.txt';
const openable = /\.(md|txt|csv|json|pdf|docx|xlsx|pptx|odt|ods|odp|rtf|png|jpg|jpeg|gif|webp|bmp)$/i;

/** 原始二进制文件单独保存，不进入频繁广播的会议JSON快照。 */
export class AttachmentFiles {
  constructor(private root: string, private previewRoot = root) {}
  async preserve(attachment: Attachment, data: Buffer): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(attachment.id)) throw new Error('附件标识无效');
    const dir = join(this.root, attachment.id); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'source'), data, { flag: 'wx' });
    attachment.originalAvailable = true;
  }
  async content(meeting: Pick<Meeting, 'attachments' | 'generatedAttachments'>, id: string): Promise<{ name: string; data: Buffer }> {
    const generated = meeting.generatedAttachments?.find(file => file.id === id);
    if (generated) return { name: safeName(generated.name), data: Buffer.from(generated.text, 'utf8') };
    const file = meeting.attachments.find(file => file.id === id);
    if (!file) throw new Error('附件不存在');
    if (file.originalAvailable && /^[0-9a-f-]{36}$/i.test(file.id)) {
      try { return { name: safeName(file.name), data: await readFile(join(this.root, file.id, 'source')) }; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    return { name: safeName(file.name + '.提取文本.txt'), data: Buffer.from(file.text, 'utf8') };
  }
  async preview(meeting: Pick<Meeting, 'attachments' | 'generatedAttachments'>, id: string): Promise<string> {
    const file = await this.content(meeting, id);
    if (!openable.test(file.name)) throw new Error(`此类${extname(file.name) || '未知格式'}附件请下载后打开`);
    const safeId = id.replace(/[^a-z0-9-]/gi, '_').slice(0, 100) || 'attachment';
    const dir = join(this.previewRoot, 'opened', safeId);
    await mkdir(dir, { recursive: true });
    const path = join(dir, `attachment-${safeId}${extname(file.name).toLowerCase()}`);
    await writeFile(path, file.data);
    return path;
  }
}
