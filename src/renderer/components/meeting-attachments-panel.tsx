import { useState } from 'react';
import { ArrowDownToLine, FileText, LoaderCircle, Paperclip, Trash2 } from 'lucide-react';
import type { AppState, Attachment, Command, Meeting } from '../../shared/types';

export function MeetingAttachmentsPanel({ meeting, onCommand, notify }: { meeting: Meeting; onCommand: (command: Command) => Promise<AppState>; notify: (text: string) => void }) {
  const [busy, setBusy] = useState('');
  const generated = meeting.generatedAttachments ?? [];
  async function act(file: Attachment, action: 'open' | 'download' | 'delete') {
    if (busy) return;
    if (action === 'delete' && !window.confirm(`删除生成的附件「${file.name}」？\n讨论结论和会议记录会继续保留。`)) return;
    setBusy(file.id);
    try {
      if (action === 'delete') { await onCommand({ type: 'meeting.attachment.delete', id: meeting.id, attachmentId: file.id }); notify('生成附件已删除'); }
      else if (await window.roundtable.attachmentFile(meeting.id, file.id, action)) notify(action === 'open' ? '已打开附件' : '附件已下载');
    } catch (error) { notify(error instanceof Error ? error.message : '附件操作失败'); }
    finally { setBusy(''); }
  }
  function row(file: Attachment, isGenerated: boolean) {
    const artifact = generated.find(item => item.id === file.id);
    const item = meeting.discussionItems?.find(item => item.id === artifact?.discussionItemId);
    return <article className="meeting-attachment" key={file.id}>
      <div className="meeting-attachment-heading"><FileText size={20}/><div><strong>{file.name}</strong><p>{file.kind.toUpperCase()} · {Math.max(1, Math.ceil(file.size / 1024))} KB{artifact ? ` · ${new Date(artifact.createdAt).toLocaleString('zh-CN')}` : ''}</p>{item && <p>来自：{item.title}</p>}{!isGenerated && !file.originalAvailable && <p>历史材料仅保留提取文本，打开和下载将使用文本副本。</p>}</div></div>
      <div className="meeting-attachment-actions"><button className="btn btn-secondary" disabled={!!busy} onClick={() => void act(file, 'open')}>打开</button><button className="btn btn-secondary" disabled={!!busy} onClick={() => void act(file, 'download')}><ArrowDownToLine size={14}/>下载</button>{isGenerated && <button className="btn btn-delete" disabled={!!busy} aria-label={`删除附件${file.name}`} onClick={() => void act(file, 'delete')}><Trash2 size={14}/>删除</button>}{busy === file.id && <LoaderCircle size={15} className="spin"/>}</div>
      {isGenerated && <details className="meeting-attachment-preview"><summary>预览正文</summary><pre>{file.text}</pre></details>}
    </article>;
  }
  return <div id="attachments-panel" role="tabpanel" aria-labelledby="attachments-tab" className="meeting-attachments-panel">
    <section><h2><Paperclip size={19}/>上传的附件 <span>{meeting.attachments.length}</span></h2><p className="meeting-attachments-hint">会议开始时上传及后来补充的材料，可打开、下载，保留原始依据，不允许删除。</p>{meeting.attachments.length ? meeting.attachments.map(file => row(file, false)) : <p className="meeting-attachments-empty">本次会议没有上传附件。</p>}</section>
    <section><h2><FileText size={19}/>讨论生成的附件 <span>{generated.length}</span></h2><p className="meeting-attachments-hint">根据讨论结论生成的成果，可打开、下载或删除。最后的总结事项会按原始会议目标整理交付内容。</p>{generated.length ? generated.map(file => row(file, true)) : <p className="meeting-attachments-empty">尚未生成附件，成果通过表决后会显示在这里。</p>}</section>
  </div>;
}
