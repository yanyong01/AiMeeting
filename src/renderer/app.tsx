import { MeetingGoalOptimizer } from './components/meeting-goal-optimizer';
import { MeetingAttachmentsPanel } from './components/meeting-attachments-panel';
import { createPortal } from 'react-dom';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowDownToLine, ArrowRight, ArrowUp, AudioLines, Ban, Check, CheckCheck, ChevronDown, ChevronRight, CircleHelp, Clock3, Copy, FileText, Hand, Lightbulb, ListChecks, LoaderCircle, Maximize2, MessageCircle, Paperclip, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Pause, Pencil, Play, Plus, MoreHorizontal, RotateCcw, Settings, Settings2, ShieldCheck, Sparkles, Square, Trash2, Users, Workflow, X } from 'lucide-react';
import type { AppState, Attachment, BriefingFile, Command, DiscussionItem, Meeting, Message, Role } from '../shared/types';
import { CONSENSUS_THRESHOLDS, DEFAULT_CONSENSUS_THRESHOLD, consensusThresholdLabel } from '../shared/consensus';
import { DEFAULT_MEETING_GLOBAL_PROMPT, DEFAULT_MEETING_LIMIT_MINUTES, MEETING_GOAL_MAX_LENGTH } from '../shared/defaults';
import { withMeetingParticipants } from '../shared/meeting-participants';
import { sortRecentMeetings } from './recent-meetings';
import { canRecordDiscussionEvidence, followUpDetails } from '../shared/discussion-follow-up';
import { discussionItemNumbers } from '../shared/discussion-numbering';
import { convergenceBudgetText, discussionProgress, discussionSystemMessage, discussionVoteText, type DiscussionProgress } from './discussion-items';
import { briefingContentForFile } from './briefing-detail';
import { SettingsPanel } from './components/settings-panel';
import { learningStatusText, MeetingLearningPanel } from './components/meeting-learning-panel';
import { readPastedAttachments } from './paste';
type View = { kind: 'new' } | { kind: 'settings'; tab?: 'roles' | 'skills' | 'models' | 'distill' | 'appearance' } | { kind: 'meeting'; id: string };
const dateTimeLabel = (time: number) => {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};
export function Avatar({ role, size = '', children }: { role?: Pick<Role, 'avatar' | 'color'>; size?: string; children?: ReactNode }) { return <span className={`avatar avatar-${role?.color || 'sage'} ${size}`}>{children || role?.avatar || '我'}</span>; }
function Mark({ small = false }: { small?: boolean }) { return <svg className={small ? 'brand-mark small' : 'brand-mark'} viewBox="0 0 44 44" fill="none" aria-hidden="true"><circle cx="22" cy="23" r="12" stroke="currentColor" strokeWidth="2.4"/><circle cx="22" cy="7" r="4" fill="currentColor"/><circle cx="8" cy="30" r="4" fill="currentColor"/><circle cx="36" cy="30" r="4" fill="currentColor"/><path d="M18 23h8M22 19v8" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>; }
function WindowTitleBar({ sidebarControl }: { sidebarControl?: ReactNode }) { return <div className="window-titlebar"><Mark small/><span>圆桌 AI</span>{sidebarControl}</div>; }
function RichText({ text }: { text: string }) {
  const lineBreak = String.fromCharCode(10);
  const paragraphBreak = new RegExp(`${lineBreak}{2,}`);
  return <div className="rich-text">{text.split(/(```[\s\S]*?```)/g).map((part, i) => {
    if (!part.startsWith('```')) return part.split(paragraphBreak).map((paragraph, j) => {
      const plain = paragraph.replace(/\*\*([^*]+)\*\*/g, '$1');
      if (/^#{1,4} /.test(plain)) { const [heading, ...body] = plain.split(lineBreak); return <div key={`${i}-${j}`}><h4>{heading.replace(/^#{1,4} /, '')}</h4>{body.length > 0 && <p>{body.join(lineBreak)}</p>}</div>; }
      return <p key={`${i}-${j}`}>{plain}</p>;
    });
    const content = part.slice(3).replace(/```$/, '');
    const firstLine = content.indexOf(lineBreak);
    const code = firstLine < 0 ? content : content.slice(firstLine + lineBreak.length);
    return <pre key={i}><code>{code}</code></pre>;
  })}</div>;
}
export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [view, setView] = useState<View>({ kind: 'new' });
  const returnView = useRef<View>({ kind: 'new' });
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [meetingAction, setMeetingAction] = useState<{ kind: 'rename' | 'delete'; meeting: Meeting } | null>(null);
  function openSettings(tab?: Extract<View, { kind: 'settings' }>['tab']) {
    if (view.kind !== 'settings') returnView.current = view;
    setView({ kind: 'settings', tab });
  }
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [busy, setBusy] = useState(false);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previousState = useRef<AppState | null>(null);
  const stateReady = useRef(false);
  const notify = useCallback((message: string) => { setToast(message); if (toastTimer.current) clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => setToast(''), 3000); }, []);
  const acceptState = useCallback((next: AppState) => {
    const previous = previousState.current;
    if (previous && stateReady.current) {
      for (const meeting of next.meetings) {
        const before = previous.meetings.find(item => item.id === meeting.id);
        if (!before) continue;
        if (before.status !== 'completed' && meeting.status === 'completed') notify(`会议「${meeting.title}」已完成`);
        const previousClarification = before.clarification?.id;
        const currentClarification = meeting.clarification?.id;
        if (currentClarification && currentClarification !== previousClarification) notify(`会议「${meeting.title}」需要你的业务决策`);
      }
    }
    previousState.current = next;
    stateReady.current = true;
    setState(next);
  }, [notify]);
  useEffect(() => {
    if (!window.roundtable) { setError('请从圆桌 AI 桌面窗口打开。开发时运行 npm run dev，安装版无需 Node.js。'); return; }
    let mounted = true;
    window.roundtable.getState().then(next => { if (mounted) acceptState(next); }).catch(reason => { if (mounted) setError(String(reason.message || reason)); });
    const off = window.roundtable.onState(next => acceptState(next));
    return () => { mounted = false; off(); if (toastTimer.current) clearTimeout(toastTimer.current); };
  }, [acceptState]);
  useEffect(() => {
    if (!state) return;
    document.documentElement.dataset.theme = state.settings.theme;
    document.documentElement.dataset.font = state.settings.fontFamily;
    document.documentElement.style.fontSize = `${state.settings.fontSize}px`;
  }, [state?.settings.theme, state?.settings.fontFamily, state?.settings.fontSize]);
  const command = useCallback(async (value: Command, showFeedback = true) => {
    try { const next = await window.roundtable.command(value); acceptState(next); if (showFeedback && next.notice) notify(next.notice); return next; }
    catch (reason) { if (showFeedback) notify(reason instanceof Error ? reason.message : '操作失败，请重试'); throw reason; }
  }, [acceptState, notify]);
  const files = async () => { try { return await window.roundtable.pickFiles(); } catch (reason) { notify(reason instanceof Error ? reason.message : '无法读取文件'); return []; } };
  const exportMeeting = async (meeting: Meeting, format: 'md' | 'json') => { try { if (await window.roundtable.exportMeeting(meeting.id, format)) notify('会议记录已导出'); } catch (reason) { notify(reason instanceof Error ? reason.message : '导出失败'); } };
  if (!state) return <><WindowTitleBar/><div className="boot-screen"><Mark/><h1>圆桌 AI</h1>{error ? <><p className="boot-error">{error}</p><button className="btn btn-secondary" onClick={() => location.reload()}>重新连接</button></> : <p><LoaderCircle className="spin" size={16}/> 正在加载…</p>}</div></>;
  const current = view.kind === 'meeting' ? state.meetings.find(meeting => meeting.id === view.id) : undefined;
  const recent = sortRecentMeetings(state.meetings);
  const sidebarControl = <button className="icon-button sidebar-toggle" title={sidebarCollapsed ? '展开侧栏' : '收起侧栏'} aria-label={sidebarCollapsed ? '展开侧栏' : '收起侧栏'} aria-expanded={!sidebarCollapsed} onClick={() => setSidebarCollapsed(value => !value)}>{sidebarCollapsed ? <PanelLeftOpen size={20}/> : <PanelLeftClose size={20}/>}</button>;
  async function create(input: Extract<Command, { type: 'meeting.create' }>) {
    setBusy(true);
    try { const next = await command(input); const added = next.meetings.find(meeting => !state!.meetings.some(old => old.id === meeting.id)); if (added) setView({ kind: 'meeting', id: added.id }); }
    catch { /* surfaced by command */ } finally { setBusy(false); }
  }
  return <div className={`app-shell ${view.kind === 'settings' ? 'settings-open' : ''} ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
    <WindowTitleBar sidebarControl={sidebarControl}/>
    <aside className="sidebar">
      <button className={`new-meeting-button ${view.kind === 'new' ? 'active' : ''}`} onClick={() => setView({ kind: 'new' })}><Plus size={18}/> 新建会议</button>
      <div className="sidebar-section-title"><span>最近会议</span><span>{state.meetings.length ? String(state.meetings.length).padStart(2,'0') : '—'}</span></div>
      <div className="sidebar-meetings">{recent.length ? recent.map(meeting => <RecentMeeting key={meeting.id} meeting={meeting} selected={view.kind === 'meeting' && view.id === meeting.id} onOpen={() => setView({ kind: 'meeting', id: meeting.id })} onAction={kind => setMeetingAction({ kind, meeting })}/>) : <div className="sidebar-empty"><MessageCircle size={22}/><p>还没有会议记录</p></div>}</div>
      <div className="sidebar-bottom"><button className={`sidebar-nav settings-nav ${view.kind === 'settings' ? 'selected' : ''}`} onClick={() => openSettings()}><Settings size={18}/><span>配置中心</span></button></div>
    </aside>
    <div className="main-shell">
      <main className={`main-content ${view.kind === 'meeting' ? 'meeting-content' : ''}`}>
        {view.kind === 'new' && <NewMeeting state={state} onStart={create} onCommand={command} busy={busy} onPickFiles={files} onDroppedFiles={async dropped => { try { return await window.roundtable.readDroppedFiles(dropped); } catch (reason) { notify(reason instanceof Error ? reason.message : '无法读取文件'); return []; } }} onSettings={tab => openSettings(tab)} notify={notify}/>}
        {view.kind === 'settings' && <SettingsPanel sidebarCollapsed={sidebarCollapsed} onBack={() => setView(returnView.current)} state={state} onCommand={value => command(value, false)} onPickFiles={files} onImportSkill={async () => { const skill = await window.roundtable.importSkill(); if (skill) { setState(await window.roundtable.getState()); } return skill; }} onExportSkill={async id => { return window.roundtable.exportSkill(id); }} onOpenExternal={url => window.roundtable.openExternal(url)} initialTab={view.tab}/>}
        {view.kind === 'meeting' && current && <MeetingView key={current.id} onPickFiles={files} onPasteFiles={pasted => readPastedAttachments(window.roundtable, pasted, notify)} meeting={current} state={state} onCommand={command} onExport={format => exportMeeting(current, format)} notify={notify}/>}
        {view.kind === 'meeting' && !current && <div className="empty-state"><MessageCircle/><h2>会议已被删除</h2><button className="btn btn-primary" onClick={() => setView({ kind: 'new' })}>新建会议</button></div>}
      </main>
    </div>
    {meetingAction && <MeetingActionDialog key={`${meetingAction.kind}-${meetingAction.meeting.id}`} action={meetingAction} onClose={() => setMeetingAction(null)} onSubmit={async title => {
      const { kind, meeting } = meetingAction;
      await command(kind === 'rename' ? { type: 'meeting.rename', id: meeting.id, title } : { type: 'meeting.delete', id: meeting.id });
      if (kind === 'delete' && view.kind === 'meeting' && view.id === meeting.id) setView({ kind: 'new' });
      notify(kind === 'rename' ? '会议已重命名' : '会议已删除');
      setMeetingAction(null);
    }}/>}
    {toast && <div className="toast" role="status"><CircleHelp size={17}/><span>{toast}</span><button aria-label="关闭提示" onClick={() => setToast('')}><X size={14}/></button></div>}
  </div>;
}

function RecentMeeting({ meeting, selected, onOpen, onAction }: { meeting: Meeting; selected: boolean; onOpen: () => void; onAction: (kind: 'rename' | 'delete') => void }) {
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!position) return;
    menu.current?.querySelector<HTMLButtonElement>('button')?.focus();
    function outside(event: PointerEvent) {
      if (!menu.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setPosition(null);
    }
    function close() { setPosition(null); }
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [position]);
  return <div className={`recent-meeting-row ${selected ? 'selected' : ''} ${position ? 'menu-open' : ''}`}>
    <button title={meeting.title} className="sidebar-meeting" onClick={onOpen}><MessageCircle size={15}/><span>{meeting.title}</span>{meeting.status !== 'completed' && <i className={`meeting-dot ${meeting.status}`}/>}</button>
    <button ref={trigger} className="recent-meeting-more" title="会议操作" aria-label={`${meeting.title}的操作`} aria-haspopup="menu" aria-expanded={!!position} onClick={() => {
      if (position) return setPosition(null);
      const rect = trigger.current!.getBoundingClientRect();
      setPosition({ left: rect.left, top: Math.min(rect.bottom + 4, window.innerHeight - 108) });
    }}><MoreHorizontal size={17}/></button>
    {position && createPortal(<div ref={menu} className="meeting-context-menu" role="menu" aria-label="会议操作" style={position} onKeyDown={event => {
      const items = Array.from(menu.current!.querySelectorAll<HTMLButtonElement>('button'));
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'Escape') { event.preventDefault(); setPosition(null); trigger.current?.focus(); }
      if (event.key === 'Tab') setPosition(null);
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      }
    }}>{(['rename', 'delete'] as const).map(kind => <button key={kind} role="menuitem" className={kind === 'delete' ? 'danger' : ''} onClick={() => { setPosition(null); trigger.current?.focus(); onAction(kind); }}>{kind === 'rename' ? <Pencil size={15}/> : <Trash2 size={15}/>} {kind === 'rename' ? '重命名' : '删除'}</button>)}</div>, document.body)}
  </div>;
}

function MeetingActionDialog({ action, onClose, onSubmit }: { action: { kind: 'rename' | 'delete'; meeting: Meeting }; onClose: () => void; onSubmit: (title: string) => Promise<void> }) {
  const [title, setTitle] = useState(action.meeting.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  closeRef.current = onClose;
  busyRef.current = busy;
  const rename = action.kind === 'rename';
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const input = dialog.current?.querySelector<HTMLInputElement>('input');
    if (input) { input.focus(); input.select(); } else dialog.current?.querySelector<HTMLButtonElement>('[data-cancel]')?.focus();
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape' && !busyRef.current) { event.preventDefault(); closeRef.current(); }
      if (event.key === 'Tab') {
        const items = Array.from(dialog.current?.querySelectorAll<HTMLElement>('input,button:not(:disabled)') || []);
        const first = items[0], last = items[items.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('keydown', key); if (previous?.isConnected) previous.focus(); };
  }, []);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || (rename && !title.trim())) return;
    setBusy(true); setError('');
    try { await onSubmit(title.trim()); }
    catch (reason) { setError(reason instanceof Error ? reason.message : '操作失败，请重试'); setBusy(false); }
  }
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}><div ref={dialog} className="meeting-action-dialog" role="dialog" aria-modal="true" aria-labelledby="meeting-action-title" aria-describedby={rename ? undefined : 'meeting-delete-description'}><h2 id="meeting-action-title">{rename ? '重命名会议' : '删除会议'}</h2><form onSubmit={submit}>{rename ? <label className="field-label">会议名称<input className="input" value={title} maxLength={200} disabled={busy} onChange={event => setTitle(event.target.value)}/></label> : <p id="meeting-delete-description">确认删除“{action.meeting.title}”及其会议记录？{action.meeting.status !== 'completed' && '删除后将停止这场会议。'}</p>}{error && <p className="form-error" role="alert">{error}</p>}<div className="meeting-action-footer"><button type="button" className="btn btn-secondary" data-cancel disabled={busy} onClick={onClose}>取消</button><button type="submit" className={`btn ${rename ? 'btn-primary' : 'btn-delete'}`} disabled={busy || (rename && !title.trim())}>{busy && <LoaderCircle className="spin" size={14}/>} {rename ? '保存' : '删除'}</button></div></form></div></div>;
}

function EndMeetingDialog({onClose,onConfirm}:{onClose:()=>void;onConfirm:()=>Promise<unknown>}) {
  const dialog=useRef<HTMLDivElement>(null);
  useEffect(()=>{const previous=document.activeElement as HTMLElement|null;dialog.current?.querySelector<HTMLButtonElement>('[data-confirm]')?.focus();function key(event:KeyboardEvent){if(event.key==='Escape'){event.preventDefault();onClose();}if(event.key==='Tab'&&dialog.current){const items=Array.from(dialog.current.querySelectorAll<HTMLElement>('button:not(:disabled)'));const first=items[0],last=items[items.length-1];if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}}}window.addEventListener('keydown',key);return()=>{window.removeEventListener('keydown',key);if(previous?.isConnected)previous.focus();};},[onClose]);
  return <div className="modal-backdrop end-meeting-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget)onClose();}}><div ref={dialog} className="end-meeting-dialog" role="dialog" aria-modal="true" aria-labelledby="end-meeting-title" aria-describedby="end-meeting-description"><div className="end-meeting-titlebar"><span id="end-meeting-title">圆桌 AI</span><button type="button" aria-label="关闭" onClick={onClose}><X size={25}/></button></div><div className="end-meeting-body"><p id="end-meeting-description">结束这场会议并生成当前纪要？</p></div><div className="end-meeting-footer"><button type="button" className="btn btn-primary" data-confirm onClick={()=>{onClose();void onConfirm();}}>确定</button><button type="button" className="btn btn-secondary" onClick={onClose}>取消</button></div></div></div>;
}

function GlobalPromptDialog({ value, onClose, onSave }: { value: string; onClose: () => void; onSave: (value: string) => Promise<void> }) {
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => { dialog.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus(); }, []);
  async function save() { if (saving) return; setSaving(true); try { await onSave(draft.trim()); onClose(); } catch { /* surfaced by command */ } finally { setSaving(false); } }
  return <div className="modal-backdrop global-prompt-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !saving) onClose(); }}><div ref={dialog} className="global-prompt-dialog" role="dialog" aria-modal="true" aria-labelledby="global-prompt-title"><div className="global-prompt-dialog-header"><div><h2 id="global-prompt-title"><Lightbulb size={18}/>会议全局提示词</h2><p>保存后将作为后续新建会议的默认提示词。</p></div><button type="button" className="icon-button" aria-label="关闭会议全局提示词" disabled={saving} onClick={onClose}><X size={17}/></button></div><textarea className="input global-prompt-dialog-input" placeholder="例如：优先选择可验证、低风险的方案；有分歧时明确指出依据。" maxLength={20000} value={draft} disabled={saving} onChange={event => setDraft(event.target.value)}/><div className="global-prompt-dialog-footer"><span>{draft.length}/20000</span><div><button type="button" className="btn btn-secondary" disabled={saving} onClick={onClose}>取消</button><button type="button" className="btn btn-primary" disabled={saving} onClick={() => void save()}>{saving && <LoaderCircle size={15} className="spin"/>}{saving ? '保存中' : '保存'}</button></div></div></div></div>;
}

function BriefingControlButtons({meeting,status,onCommand,attachmentIds,fileStatus}:{meeting:Meeting;status:NonNullable<Meeting['briefingStatus']>;onCommand:(command:Command)=>Promise<AppState>;attachmentIds?:string[];fileStatus?:BriefingFile['status']}) {
  if (fileStatus === 'completed') return null;
  if (status === 'streaming' || status === 'pending') return <button type="button" className="icon-button briefing-control danger" title="停止解析" aria-label="停止附件解析" onClick={()=>void onCommand({type:'meeting.briefing.stop',id:meeting.id})}><Square size={14}/></button>;
  if (status === 'completed') return null;
  return <button type="button" className="icon-button briefing-control primary" title="开始解析" aria-label="开始附件解析" disabled={meeting.status==='completed'||meeting.status==='concluding'} onClick={()=>void onCommand({type:'meeting.briefing.start',id:meeting.id,attachmentIds})}><Play size={14}/></button>;
}

function BriefingDetailDialog({meeting,status,onClose,onCommand}:{meeting:Meeting;status:NonNullable<Meeting['briefingStatus']>;onClose:()=>void;onCommand:(command:Command)=>Promise<AppState>}) {
  const files: BriefingFile[] = meeting.briefingFiles?.length ? meeting.briefingFiles : meeting.attachments.map((file, index) => ({ attachmentId: file.id, name: file.name, status: status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : status === 'cancelled' ? 'cancelled' : index === 0 && status === 'streaming' ? 'streaming' : 'pending', content: file.text, error: meeting.briefingError }));
  const [activeFileId, setActiveFileId] = useState(files.find(file => file.status === 'streaming')?.attachmentId ?? files[0]?.attachmentId ?? '');
  const dialog=useRef<HTMLDivElement>(null);
  useEffect(() => { if (!files.some(file => file.attachmentId === activeFileId)) setActiveFileId(files[0]?.attachmentId ?? ''); }, [files, activeFileId]);
  useEffect(()=>{const previous=document.activeElement as HTMLElement|null;dialog.current?.querySelector<HTMLButtonElement>('[data-close]')?.focus();function key(event:KeyboardEvent){if(event.key==='Escape'){event.preventDefault();onClose();}if(event.key==='Tab'&&dialog.current){const items=Array.from(dialog.current.querySelectorAll<HTMLElement>('button:not(:disabled),summary'));const first=items[0],last=items[items.length-1];if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}}}window.addEventListener('keydown',key);return()=>{window.removeEventListener('keydown',key);if(previous?.isConnected)previous.focus();};},[onClose]);
  const activeFile = files.find(file => file.attachmentId === activeFileId);
  const activeContent = briefingContentForFile(activeFile, meeting.briefing);
  const statusIcon = (file: BriefingFile) => file.status === 'streaming' ? <LoaderCircle size={13} className="spin"/> : file.status === 'completed' ? <CheckCheck size={13}/> : file.status === 'failed' ? <CircleHelp size={13}/> : file.status === 'cancelled' ? <Square size={13}/> : <FileText size={13}/>;
  return createPortal(
    <div className="modal-backdrop briefing-detail-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget)onClose();}}>
      <div ref={dialog} className="briefing-detail-dialog" role="dialog" aria-modal="true" aria-labelledby="briefing-detail-title" aria-describedby="briefing-detail-description">
        <header className="briefing-detail-header">
          <div><span>附件解析</span><h2 id="briefing-detail-title">解析详情</h2><p id="briefing-detail-description">每个附件单独展示解析进度，切换文件可查看对应内容。</p></div>
          <button type="button" className="icon-button" data-close aria-label="关闭解析详情" title="关闭" onClick={onClose}><X size={18}/></button>
        </header>
        <div className="briefing-detail-body">
          <section className="briefing-detail-foundation">
            <details><summary>背景与讨论目标</summary><p>{meeting.goal||'未填写'}</p></details>
            <details><summary>全局提示词</summary><p>{meeting.globalPrompt||DEFAULT_MEETING_GLOBAL_PROMPT}</p></details>
             {meeting.layeredBriefing&&<div className="layered-briefing"><div><span>L0 一句话摘要</span><p>{meeting.layeredBriefing.l0}</p></div><div><span>L1 会议简报</span><RichText text={meeting.layeredBriefing.l1}/></div><div><span>议题列表</span><ol>{meeting.layeredBriefing.topics.map(topic=><li key={topic.id}>{topic.title}</li>)}</ol></div></div>}
          </section>
          <div className="briefing-detail-sticky">
            <div className="briefing-detail-result-heading">
              <h3>附件解析</h3>
              <div className="briefing-detail-result-actions">
                <span className={'briefing-status ' + status}>{status==='streaming'||status==='pending'?<><LoaderCircle size={13} className="spin"/>{meeting.briefingProgress?`正在解析 ${meeting.briefingProgress.current}/${meeting.briefingProgress.total}`:'正在解析'}</>:status==='failed'?<><CircleHelp size={13}/>解析失败</>:status==='cancelled'&&meeting.briefingError?.startsWith('已完成所选附件')?<><CheckCheck size={13}/>部分完成</>:status==='cancelled'?<><Square size={13}/>已停止</>:<><CheckCheck size={13}/>已完成</>}</span>
                <BriefingControlButtons meeting={meeting} status={status} fileStatus={activeFile?.status} attachmentIds={activeFile ? [activeFile.attachmentId] : undefined} onCommand={onCommand}/>
              </div>
            </div>
            <div className="briefing-file-tabs-shell">
              <div className="briefing-file-tabs" role="tablist" aria-label="附件解析文件">
                {files.map(file=><button type="button" role="tab" aria-selected={activeFileId===file.attachmentId} className={activeFileId===file.attachmentId?'active':''} title={file.name} key={file.attachmentId} onClick={()=>setActiveFileId(file.attachmentId)}>{statusIcon(file)}<span>{file.name}</span></button>)}
              </div>
            </div>
          </div>
          {meeting.briefingError&&<p className="briefing-error">{meeting.briefingError}</p>}
          <div className="briefing-detail-content" role="tabpanel">{activeContent?<RichText text={activeContent}/>:activeFile?.status==='failed'?<p className="queue-empty">当前文件解析失败，请点击开始解析重试。</p>:activeFile?.status==='cancelled'?<p className="queue-empty">当前文件解析已停止，可点击开始解析重试。</p>:activeFile?<p className="queue-empty">当前文件解析结果正在生成，完成后会在这里持续更新。</p>:<p className="queue-empty">解析结果正在生成，完成后会在这里持续更新。</p>}</div>
        </div>
      </div>
    </div>,
    document.body
  );
}

function NewMeeting({ state, onStart, onCommand, busy, onPickFiles, onDroppedFiles, onSettings, notify }: { state: AppState; onStart: (command: Extract<Command, {type:'meeting.create'}>) => Promise<void>; onCommand: (command: Command) => Promise<AppState>; busy: boolean; onPickFiles: () => Promise<Attachment[]>; onDroppedFiles: (files: File[]) => Promise<Attachment[]>; onSettings: (tab:'roles'|'models') => void; notify: (text:string) => void }) {
  const [title,setTitle] = useState('');
  const [goal,setGoal] = useState('');
  const [goalOptimizerOpen,setGoalOptimizerOpen] = useState(false);
  const [globalPrompt,setGlobalPrompt] = useState(state.settings.defaultMeetingGlobalPrompt);
  const [globalPromptOpen,setGlobalPromptOpen] = useState(false);
  const [selected,setSelected] = useState<string[]>([]);
  const [roleDialogOpen,setRoleDialogOpen] = useState(false);
  const [draftSelected,setDraftSelected] = useState(selected);
  const [attachments,setAttachments] = useState<Attachment[]>([]);
  const [mode,setMode] = useState<'demo'|'live'>(state.settings.demoMode ? 'demo' : 'live');
  const [maxTurns,setMaxTurns] = useState(100);
  const [consensusThreshold,setConsensusThreshold] = useState(state.settings.consensusThreshold);
  const [minutes,setMinutes] = useState(DEFAULT_MEETING_LIMIT_MINUTES);
  const [dragging,setDragging] = useState(false);
  const [reading,setReading] = useState(false);
  const roles = selected.map(id => state.roles.find(role => role.id === id)).filter((role): role is Role => !!role);
  function openRoleDialog() { setDraftSelected(selected); setRoleDialogOpen(true); }
  function toggleDraft(id: string) { setDraftSelected(previous => previous.includes(id) ? previous.filter(value => value !== id) : previous.length < 8 ? [...previous,id] : previous); }
  function removeSelectedRole(id: string) { setSelected(previous => previous.filter(value => value !== id)); }
  async function addFiles(read: () => Promise<Attachment[]>) {
    setReading(true);
    try { const added = await read(); setAttachments(previous => { const merged = [...previous]; for (const item of added) if (!merged.some(existing => existing.name === item.name && existing.size === item.size)) merged.push(item); if(merged.length>10) notify('每场会议最多上传 10 份材料'); return merged.slice(0,10); }); }
    catch(reason) { notify(reason instanceof Error ? reason.message : '读取文件失败'); }
    finally { setReading(false); }
  }
  function toggle(id: string) { setSelected(previous => previous.includes(id) ? previous.filter(value => value !== id) : previous.length < 8 ? [...previous,id] : previous); }
  function moveLeft(index: number) { const ids = roles.map(role=>role.id); [ids[index-1],ids[index]]=[ids[index],ids[index-1]]; setSelected(ids); }
  function sample() { setTitle('AI 会议产品 · 首版技术方案评审'); setGoal('我们计划开发一款 AI 多角色会议应用。请围绕首版功能边界、Windows 桌面架构、流式会议调度和角色掉线恢复进行评审。要求尽量减少依赖，优先交付可验证的最小版本，并明确开发任务与验收标准。'); }
  async function saveGlobalPrompt(value: string) { const defaultMeetingGlobalPrompt = value || DEFAULT_MEETING_GLOBAL_PROMPT; await onCommand({ type: 'settings.save', settings: { ...state.settings, defaultMeetingGlobalPrompt } }); setGlobalPrompt(defaultMeetingGlobalPrompt); notify('已保存为后续新建会议的默认提示词'); }
  async function submit(event: FormEvent) { event.preventDefault(); if(!title.trim()) return notify('请先填写会议主题'); if(!goal.trim()&&!attachments.length) return notify('请填写讨论目标或上传讨论材料'); if(roles.length<2) return notify('请至少邀请两位角色参与讨论'); if(mode==='live'&&!state.models.length) return notify('请先在配置中心添加大模型'); await onStart({type:'meeting.create',title:title.trim(),goal:goal.trim(),globalPrompt:globalPrompt.trim(),roleIds:roles.map(role=>role.id),attachments,maxTurns,consensusThreshold,limitMinutes:minutes,mode}); }
  return <div className="new-page"><div className="page-heading"><h1>新建会议</h1><button className="btn btn-primary start-button" disabled={busy||reading} type="submit" form="new-meeting-form">{busy?<LoaderCircle size={17} className="spin"/>:<AudioLines size={17}/>} {busy?'正在创建':'开始会议'}<ArrowRight size={16}/></button></div>
    <div className="new-grid"><form id="new-meeting-form" className="meeting-form" onSubmit={submit}><section className="form-section"><div className="section-heading"><div><span className="step-number">01</span><h2>会议内容</h2></div><div className="section-heading-actions"><button type="button" className={`icon-button global-prompt-trigger ${globalPrompt.trim() ? 'has-value' : ''}`} title="设置会议全局提示词" aria-label="设置会议全局提示词" aria-pressed={Boolean(globalPrompt.trim())} onClick={() => setGlobalPromptOpen(true)}><Lightbulb size={16}/></button><button type="button" className="text-button" onClick={sample}><Sparkles size={14}/>试试示例</button></div></div><label className="field-label" htmlFor="meeting-title">会议主题 <span>*</span></label><input id="meeting-title" className="input title-input" placeholder="例如：新产品技术方案评审" maxLength={120} value={title} onChange={event=>setTitle(event.target.value)}/><label className="field-label goal-label" htmlFor="meeting-goal">背景与讨论目标</label>
    <div className="meeting-goal-field">
      <textarea id="meeting-goal" className="input goal-input" placeholder="填写背景、问题或预期结论，也可以上传材料。" maxLength={MEETING_GOAL_MAX_LENGTH} value={goal} onChange={event=>setGoal(event.target.value)}/>
      <button type="button" className="icon-button meeting-goal-trigger" title="AI 优化" aria-label="AI 优化" aria-haspopup="dialog" disabled={!goal.trim()} onClick={() => setGoalOptimizerOpen(true)}><Sparkles size={16} aria-hidden="true"/></button>
    </div>
    <div className={`upload-zone ${dragging?'dragging':''}`} onDragOver={event=>{event.preventDefault();setDragging(true);}} onDragLeave={()=>setDragging(false)} onDrop={event=>{event.preventDefault();setDragging(false);void addFiles(()=>onDroppedFiles(Array.from(event.dataTransfer.files)));}}><button type="button" disabled={reading} onClick={()=>void addFiles(onPickFiles)}><span className="upload-icon">{reading?<LoaderCircle className="spin" size={18}/>:<Paperclip size={18}/>}</span><span><strong>{reading?'正在读取材料…':'添加讨论材料'} <small>或将文件拖到这里</small></strong><span>文档、代码、图片及其他常见文件 · 单份不超过 20 MB</span></span><Plus size={17}/></button></div>{attachments.length>0&&<div className="attachment-list">{attachments.map(file=><div className="attachment-chip" key={file.id}><FileText size={14}/><span title={file.name}>{file.name}</span><small>{Math.ceil(file.size/1024)} KB</small><button type="button" aria-label={`移除${file.name}`} onClick={()=>setAttachments(previous=>previous.filter(item=>item.id!==file.id))}><X size={13}/></button></div>)}</div>}<div className="material-note"><ShieldCheck size={13}/>材料保存在本机；真实模式下，相关内容会发送给所选模型。</div></section>
    <section className="form-section roles-section"><div className="section-heading"><div><span className="step-number">02</span><h2>参与角色</h2></div><button type="button" className="btn btn-secondary role-picker-trigger" onClick={openRoleDialog}><Users size={14}/>选择角色（{roles.length}）</button></div><div className="role-grid">{roles.map(role=><div key={role.id} className="role-card selected"><button type="button" className="role-remove" title={`移除${role.name}`} aria-label={`移除${role.name}`} onClick={()=>removeSelectedRole(role.id)}><X size={14}/></button><span className="role-card-top"><Avatar role={role}/><span className="role-card-identity"><strong>{role.name}</strong><small>{role.title}</small></span></span><p>{role.description}</p></div>)}</div></section>
</form>
    <aside className="new-aside"><div className="meeting-options"><h3><Settings2 size={14}/>会议设置</h3><label htmlFor="meeting-mode">运行模式<select id="meeting-mode" value={mode} onChange={event=>setMode(event.target.value as 'demo'|'live')}><option value="demo">体验模式 · 无需密钥</option><option value="live">真实大模型</option></select></label><div className="mode-description">{mode==='demo'?'使用本地示例演示完整会议流程。':'使用已配置模型，调用费用由服务商收取。'}</div>{mode==='live'&&<button type="button" className="text-button" onClick={()=>onSettings('models')}>配置大模型<ArrowRight size={12}/></button>}<label htmlFor="consensus-threshold">事项通过比例<select id="consensus-threshold" value={consensusThreshold} onChange={event=>setConsensusThreshold(Number(event.target.value))}>{CONSENSUS_THRESHOLDS.map(value=><option key={value} value={value}>{consensusThresholdLabel(value)}{value===DEFAULT_CONSENSUS_THRESHOLD?'（默认）':''}</option>)}</select></label><p className="limit-note">{roles.length>0?`无人弃权时，至少 ${Math.ceil(roles.length*consensusThreshold)} / ${roles.length} 票同意即可通过。`:"选择角色后计算所需同意票数。"}掉线或格式错误回复弃权，不计入分母，保留不同意见。</p><label htmlFor="turn-limit">发言上限<select id="turn-limit" value={maxTurns} onChange={event=>setMaxTurns(Number(event.target.value))}>{[12,24,40,80,100,200,300,500,1000].map(value=><option key={value} value={value}>{value} 次发言</option>)}</select></label><label htmlFor="minute-limit">时长上限<select id="minute-limit" value={minutes} onChange={event=>setMinutes(Number(event.target.value))}>{[10,30,60,120].map(value=><option key={value} value={value}>{value} 分钟</option>)}</select></label><p className="limit-note"><Clock3 size={12}/>默认自动推进；达到上限后自动整理纪要并结束。</p></div><div className="meeting-options meeting-order"><h3><Workflow size={14}/>发言顺序</h3><p>基础顺序 · 本轮未发言角色可举手提前</p><div className="role-order">{roles.length?roles.map((role,index)=><div key={role.id}><span>{index+1}</span><strong title={role.name}>{role.name}</strong><small title={role.title}>{role.title}</small>{index>0&&<button type="button" title="向前调整发言顺序" aria-label={`${role.name}提前发言`} onClick={()=>moveLeft(index)}><ArrowUp size={14}/></button>}</div>):<span className="muted">选择至少两位角色开始讨论</span>}</div></div></aside></div>
  {roleDialogOpen&&<div className="role-picker-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget)setRoleDialogOpen(false);}}><div className="role-picker-dialog" role="dialog" aria-modal="true" aria-labelledby="role-picker-title"><div className="role-picker-header"><div><h2 id="role-picker-title">选择参与角色</h2><p>最多选择 8 位角色，至少保留 2 位。</p></div><button type="button" className="icon-button" aria-label="关闭角色选择" onClick={()=>setRoleDialogOpen(false)}><X size={17}/></button></div><div className="role-picker-grid">{state.roles.map(role=><button type="button" key={role.id} className={`role-card ${draftSelected.includes(role.id)?'selected':''}`} aria-pressed={draftSelected.includes(role.id)} onClick={()=>toggleDraft(role.id)}><span className="role-card-top"><Avatar role={role}/><span className="role-card-identity"><strong>{role.name}</strong><small>{role.title}</small></span><span className="role-check">{draftSelected.includes(role.id)&&<Check size={11} strokeWidth={3}/>}</span></span><p>{role.description}</p></button>)}</div><div className="role-picker-footer"><button type="button" className="btn btn-secondary" onClick={()=>onSettings('roles')}><Plus size={14}/>新增角色</button><span>已选 {draftSelected.length} 位</span><div><button type="button" className="btn btn-secondary" onClick={()=>setRoleDialogOpen(false)}>取消</button><button type="button" className="btn btn-primary" disabled={draftSelected.length<2} onClick={()=>{setSelected(draftSelected);setRoleDialogOpen(false);}}>确认选择</button></div></div></div></div>}
  {goalOptimizerOpen && <MeetingGoalOptimizer original={goal} mode={mode} onClose={() => setGoalOptimizerOpen(false)} onConfirm={setGoal}/>}
  {globalPromptOpen && <GlobalPromptDialog value={globalPrompt} onClose={() => setGlobalPromptOpen(false)} onSave={saveGlobalPrompt}/>}
  </div>;
}
function MeetingView({meeting,state,onCommand,onExport,notify,onPickFiles,onPasteFiles}:{onPickFiles:()=>Promise<Attachment[]>;onPasteFiles:(files:File[])=>Promise<Attachment[]>;meeting:Meeting;state:AppState;onCommand:(command:Command)=>Promise<AppState>;onExport:(format:'md'|'json')=>Promise<void>;notify:(text:string)=>void}) {
  const [input,setInput]=useState('');const [sending,setSending]=useState(false);const [tab,setTab]=useState<'discussion'|'items'|'summary'|'attachments'>('discussion');const [sideTab,setSideTab]=useState('roles');const [sideCollapsed,setSideCollapsed]=useState(false);const [briefingDetailOpen,setBriefingDetailOpen]=useState(false);const [clarifyOpen,setClarifyOpen]=useState(!!meeting.clarification);const [endMeetingOpen,setEndMeetingOpen]=useState(false);const [now,setNow]=useState(Date.now());const [follow,setFollow]=useState(true);const [reconnecting,setReconnecting]=useState('');
  const [materials,setMaterials]=useState<Attachment[]>([]);const [picking,setPicking]=useState(false);const [parsingPaste,setParsingPaste]=useState(false);
  const composerRef=useRef<HTMLTextAreaElement>(null);const briefingPanelRef=useRef<HTMLElement>(null);
  const learningPanelRef=useRef<HTMLElement>(null);
  const [jumpToLearning,setJumpToLearning]=useState(false);
  const latestLearning=meeting.learningRuns?.at(-1);
  const learningNotice=latestLearning ? learningStatusText(latestLearning) : meeting.status==='completed'
    ? (meeting.mode==='demo' ? '体验会议不生成优化建议' : '暂无优化建议') : null;
  const logRef=useRef<HTMLDivElement>(null);const seenQuestion=useRef(meeting.clarification?.id);
  const currentModerator=meeting.messages.find(message=>message.streaming&&message.kind==='moderator');
  const currentSpeech=meeting.messages.find(message=>message.streaming&&message.kind==='speech');
  const streamingSummary=meeting.messages.find(message=>message.streaming&&message.kind==='summary');const briefingStatus=meeting.briefingStatus??(meeting.attachments.length?'pending':'completed');
  const briefingProgress=meeting.briefingProgress;
  const briefingFiles=meeting.briefingFiles??meeting.attachments.map((file,index)=>({attachmentId:file.id,name:file.name,status:briefingStatus==='completed'?'completed':briefingStatus==='failed'?'failed':index===0&&briefingStatus==='streaming'?'streaming':'pending',content:file.text}));
  const activeBriefingFile=briefingFiles.find(file=>file.status==='streaming')??briefingFiles.find(file=>file.status==='pending');
  useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[]);
  useEffect(()=>{if(meeting.clarification&&seenQuestion.current!==meeting.clarification.id){seenQuestion.current=meeting.clarification.id;setClarifyOpen(true);}if(!meeting.clarification)setClarifyOpen(false);},[meeting.clarification]);
  useEffect(()=>{if(follow&&logRef.current) logRef.current.scrollTop=logRef.current.scrollHeight;},[meeting.messages,follow,tab]);
  useEffect(()=>{function paste(event: ClipboardEvent){if(meeting.status==='completed'||sending||picking||parsingPaste)return;const files=Array.from(event.clipboardData?.files||[]);if(!files.length)return;event.preventDefault();const pastedText=event.clipboardData?.getData('text/plain')||'';if(pastedText)setInput(previous=>previous+pastedText);setParsingPaste(true);void onPasteFiles(files).then(parsed=>{if(!parsed.length)return;setMaterials(previous=>{const unique=[...previous,...parsed.filter(file=>!previous.some(item=>item.name===file.name&&item.size===file.size))];if(meeting.attachments.length+unique.length>10){notify('每场会议最多允许10个附件');return previous;}return unique;});}).finally(()=>setParsingPaste(false));}const node=composerRef.current;if(!node)return;node.addEventListener('paste',paste);return()=>node.removeEventListener('paste',paste);},[meeting.status,sending,picking,parsingPaste,onPasteFiles,notify,meeting.attachments.length]);
  useEffect(()=>{
    if(!jumpToLearning)return;
    const panel=learningPanelRef.current;
    panel?.focus({preventScroll:true});
    panel?.scrollIntoView({block:'start',inline:'nearest'});
    setJumpToLearning(false);
  },[jumpToLearning]);
  async function act(command:Command){try{await onCommand(command);}catch{/* surfaced by parent */}}
  function showBriefingPanel(){setBriefingDetailOpen(true);}
  async function interrupt(event:FormEvent){event.preventDefault();if((!input.trim()&&!materials.length)||sending||picking)return;setSending(true);try{await onCommand({type:'meeting.interrupt',id:meeting.id,content:input.trim(),attachments:materials});setInput('');setMaterials([]);if(composerRef.current)composerRef.current.style.height='auto';setFollow(true);setTab('discussion');}catch{/* surfaced by parent */}finally{setSending(false);}}
  const seconds=Math.max(0,Math.ceil(((meeting.autoEndAt||now)-now)/1000));
  const discussion=discussionProgress(meeting);
  const convergenceBudget=convergenceBudgetText(meeting);
  const incompleteDelivery=meeting.discussionItems?.find(item=>item.kind==='synthesis'&&item.status==='incomplete');
  return <div className="meeting-page"><div className="meeting-header"><div className="meeting-title-group"><div className="meeting-heading"><h1 title={meeting.title}>{meeting.title}</h1></div></div><div className="meeting-header-actions">{(meeting.status==='paused'||meeting.status==='completed')&&<button className="icon-button meeting-restart-button" title="初始化并重新开始会议" aria-label="初始化并重新开始会议" onClick={()=>void act({type:'meeting.restart',id:meeting.id})}><RotateCcw size={16}/></button>}{meeting.status==='running'||meeting.status==='concluding'?<button className="btn btn-secondary" onClick={()=>void act({type:'meeting.pause',id:meeting.id})}><Pause size={14}/>暂停</button>:meeting.status==='paused'?<button className="btn btn-primary" onClick={()=>void act({type:'meeting.resume',id:meeting.id})}><Play size={14}/>继续讨论</button>:meeting.status==='completed'?<button className="btn btn-secondary" onClick={()=>void act({type:'meeting.continue',id:meeting.id})}><RotateCcw size={14}/>接续会议</button>:null}<details className="export-menu"><summary className="icon-button" title="导出会议记录"><ArrowDownToLine size={17}/></summary><div><button onClick={()=>void onExport('md')}>Markdown 记录</button><button onClick={()=>void onExport('json')}>JSON 完整数据</button></div></details>{meeting.status!=='completed'&&<button className="icon-button end-button" title="结束会议" aria-label="结束会议" onClick={()=>setEndMeetingOpen(true)}><Square size={14}/></button>}</div></div>
    {learningNotice&&<button type="button" className="meeting-learning-notice" onClick={()=>{setTab('summary');setJumpToLearning(true);}}>
      <Sparkles size={16} aria-hidden="true"/><strong>会后优化</strong><span>{learningNotice}</span><span className="learning-notice-link">查看<ChevronRight size={14} aria-hidden="true"/></span>
    </button>}
    {meeting.mode==='demo'&&<div className="demo-notice"><Sparkles size={13}/>体验会议 · 发言由本地示例生成，用于体验流程；真实讨论请配置大模型。</div>}
    {meeting.status==='concluding'&&<div className="meeting-banner concluding"><CheckCheck size={18}/><div><strong>{meeting.autoEndAt ? '团队建议结束讨论' : '正在整理会议纪要'}</strong><span>{meeting.autoEndAt ? `${seconds} 秒后保存纪要。你可以继续补充观点。` : '正在将讨论内容整理为决策、分歧与待办。'}</span></div>{meeting.autoEndAt&&<button className="btn btn-secondary" onClick={()=>void act({type:'meeting.cancelEnd',id:meeting.id})}>继续讨论</button>}</div>}
    {meeting.status==='waiting'&&<div className="meeting-banner waiting"><CircleHelp size={18}/><div><strong>一个业务问题，需要你来决定</strong><span>{meeting.clarification?.question}</span></div><button className="btn btn-primary" onClick={()=>setClarifyOpen(true)}>查看业务决策<ArrowRight size={13}/></button></div>}
    {incompleteDelivery&&meeting.status==='completed'&&<div className="meeting-banner paused delivery-incomplete" role="status"><FileText size={17}/><div><strong>会议已结束，交付未完成</strong><span>{incompleteDelivery.convergence?.blocker||'最终文档尚未通过审核，已保留修订进度。'} 不会将未通过的内容标记为已完成。</span></div></div>}
    {meeting.status==='paused'&&<div className="meeting-banner paused"><Pause size={17}/><div><strong>会议已暂停</strong><span>{meeting.statusReason||'准备好后，可以接着讨论。'}</span>{convergenceBudget&&<div className="convergence-budget"><span>{convergenceBudget.summary}</span><small>{convergenceBudget.detail}</small></div>}</div></div>}
    <div className={`meeting-workspace${sideCollapsed?' meeting-workspace-side-collapsed':''}`}><section className="discussion-panel"><div className="discussion-tabs"><div className="tab-list" role="tablist" aria-label="会议内容"><button id="discussion-tab" role="tab" aria-selected={tab==='discussion'} aria-controls="discussion-panel" className={tab==='discussion'?'active':''} onClick={()=>setTab('discussion')}><MessageCircle size={15}/>讨论现场<span>{meeting.messages.filter(message=>message.kind==='speech').length}</span></button><button id="items-tab" role="tab" aria-selected={tab==='items'} aria-controls="items-panel" className={tab==='items'?'active':''} onClick={()=>setTab('items')}><ListChecks size={15}/>讨论事项{discussion.total>0&&<span title={discussion.completed===discussion.total?'全部讨论事项已处理':discussion.current?`正在讨论第 ${discussion.currentLabel??discussion.current} 项，共 ${discussion.total} 项`:'当前没有正在讨论的事项'}>{discussion.currentLabel??discussion.current}/{discussion.total}</span>}</button><button id="summary-tab" role="tab" aria-selected={tab==='summary'} aria-controls="summary-panel" className={tab==='summary'?'active':''} onClick={()=>setTab('summary')}><FileText size={15}/>会议纪要</button><button id="attachments-tab" role="tab" aria-selected={tab==='attachments'} aria-controls="attachments-panel" className={tab==='attachments'?'active':''} onClick={()=>setTab('attachments')}><Paperclip size={15}/>附件{(meeting.attachments.length+(meeting.generatedAttachments?.length??0))>0&&<span className="tab-count">{meeting.attachments.length+(meeting.generatedAttachments?.length??0)}</span>}</button></div><div className="discussion-tabs-actions"><span className="turn-counter" title={`累计成功发言 / 当前累计上限；到限自动收尾，主动继续时每次增加 ${meeting.turnIncrement ?? meeting.maxTurns} 次`}>{meeting.turn} / {meeting.maxTurns} 次发言</span><button className="icon-button meeting-side-toggle" title={sideCollapsed?'展开成员面板':'收起成员面板'} aria-label={sideCollapsed?'展开成员面板':'收起成员面板'} aria-expanded={!sideCollapsed} onClick={()=>setSideCollapsed(value=>!value)}>{sideCollapsed?<PanelRightOpen size={16}/>:<PanelRightClose size={16}/>}</button></div></div>
    {tab==='discussion'?<><div id="discussion-panel" className="message-log" ref={logRef} onScroll={()=>{const node=logRef.current;if(node)setFollow(node.scrollHeight-node.scrollTop-node.clientHeight<100);}} role="log" aria-label="会议讨论记录"><div className="meeting-start-divider"><span/><span>会议开始</span><span/></div>{meeting.messages.map(message=><MessageCard message={message} role={meeting.roleSnapshots.find(role=>role.id===message.roleId)} key={message.id} notify={notify}/>)}{meeting.status==='running'&&!currentSpeech&&!currentModerator&&(briefingStatus==='pending'||briefingStatus==='streaming'?<div className="preparing-message briefing-preparing"><LoaderCircle size={14} className="spin"/><span>正在解析{briefingProgress?`第 ${briefingProgress.current}/${briefingProgress.total} 块：${briefingProgress.fileName}`:`：${activeBriefingFile?.name??'会议材料'}`}…</span><button type="button" className="text-button" onClick={showBriefingPanel}>查看解析详情<ArrowRight size={13}/></button></div>:!meeting.discussionItems?.length&&meeting.turn===0?<div className="preparing-message"><LoaderCircle size={14} className="spin"/>正在生成初始讨论事项…</div>:<div className="preparing-message"><LoaderCircle size={14} className="spin"/>正在组织下一位角色的发言…</div>)}{meeting.status==='completed'&&<div className="discussion-completed"><CheckCheck size={20}/><strong>本次讨论已结束</strong><span>观点、决策与待办已整理为会议纪要。</span><button className="text-button" onClick={()=>setTab('summary')}>查看会议纪要<ArrowRight size={14}/></button></div>}</div>{!follow&&<button className="jump-latest" onClick={()=>setFollow(true)}><ArrowDown size={14}/>回到最新发言</button>}<form className="host-composer" onSubmit={interrupt}>
      {materials.length > 0 && <div className="composer-attachments">{materials.map(file => <div className="attachment-chip" key={file.id}><FileText size={14}/><span title={file.name}>{file.name}</span><button type="button" disabled={sending} aria-label={`移除${file.name}`} onClick={() => setMaterials(previous => previous.filter(item => item.id !== file.id))}><X size={13}/></button></div>)}</div>}
      <textarea ref={composerRef} rows={2} aria-label="发起人插话" placeholder={meeting.status==='completed'?'会议已结束，接续会议后可继续讨论':'补充信息、提问或调整讨论方向…'} value={input} maxLength={20000} disabled={sending||meeting.status==='completed'} onChange={event=>{setInput(event.target.value);event.target.style.height='auto';event.target.style.height=`${Math.min(event.target.scrollHeight,160)}px`;}} onKeyDown={event=>{if(event.key==='Enter'&&!event.shiftKey&&!event.nativeEvent.isComposing){event.preventDefault();if((input.trim()||materials.length)&&meeting.status!=='completed')void interrupt(event);}}}/>
      <div className="composer-bottom"><div className="composer-tools"><button className="composer-attach" type="button" title="添加附件" aria-label="添加插话附件" disabled={picking||parsingPaste||sending||meeting.status==='completed'} onClick={async()=>{setPicking(true);try{const files=await onPickFiles();setMaterials(previous=>{const unique=[...previous,...files.filter(file=>!previous.some(item=>item.name===file.name&&item.size===file.size))];if(meeting.attachments.length+unique.length>10){notify('每场会议最多允许10个附件');return previous;}return unique;});}finally{setPicking(false);}}}>{picking||parsingPaste?<LoaderCircle size={18} className="spin"/>:<Paperclip size={20}/>}</button><span className="composer-context">发起人 · 业务方向与优先插话 · 可粘贴图片或附件</span></div><button className="composer-send" type="submit" title="发送插话（Enter）" aria-label="发送插话" disabled={(!input.trim()&&!materials.length)||picking||parsingPaste||sending||meeting.status==='completed'}>{sending?<LoaderCircle size={17} className="spin"/>:<ArrowUp size={19}/>}</button></div>
    </form></>:tab==='items'?<DiscussionItemsPanel meeting={meeting} progress={discussion} onCommand={onCommand} notify={notify}/>:tab==='attachments'?<MeetingAttachmentsPanel meeting={meeting} onCommand={onCommand} notify={notify}/>:<div id="summary-panel" role="tabpanel" aria-labelledby="summary-tab" className="summary-panel"><MeetingLearningPanel key={meeting.id} panelRef={learningPanelRef} meeting={meeting} models={state.models} onCommand={onCommand} notify={notify}/>{streamingSummary?<><p className="preparing-message"><LoaderCircle size={14} className="spin"/>纪要正在生成…</p><RichText text={withMeetingParticipants(meeting,streamingSummary.content)}/></>:meeting.summary?<RichText text={withMeetingParticipants(meeting,meeting.summary)}/>:meeting.memory?<><RichText text={withMeetingParticipants(meeting,'')}/><h3>当前讨论记忆</h3><RichText text={meeting.memory}/></>:<><RichText text={withMeetingParticipants(meeting,'')}/><div className="summary-empty">团队正在交换观点，纪要将在讨论后形成。</div></>}{meeting.decisions.length>0&&<details className="summary-decisions"><summary>已确认的业务决策与团队结论</summary>{meeting.decisions.map((decision,index)=><p key={index}><CheckCheck size={15}/>{decision}</p>)}</details>}{meeting.roleSnapshots.some(role=>role.connection==='offline')&&<div className="offline-note"><CircleHelp size={15}/>存在掉线角色，本次纪要不将未参与视为同意。请结合实际发言评估结论。</div>}{meeting.summaries.length>0&&<details className="previous-summaries"><summary>历史阶段纪要（{meeting.summaries.length}）</summary>{meeting.summaries.map((summary,index)=><RichText key={index} text={withMeetingParticipants(meeting,summary)}/>)}</details>}</div>}</section>
    <aside className={`meeting-side${sideCollapsed?' meeting-side-collapsed':''}`}><div className="side-heading"><h3>圆桌成员</h3><span>{meeting.roleSnapshots.filter(role=>role.connection==='online').length}/{meeting.roleSnapshots.length} 在线</span></div><div className="participants"><div className="participant host-participant"><Avatar size="small">我</Avatar><div><strong>我<span className="host-tag">发起人</span></strong><small>AI 主持人 · 默认模型</small><span className={`participant-status ${currentModerator?'speaking':''}`}>{currentModerator?<><AudioLines size={12}/>正在主持</>:meeting.status==='running'?'把握议题，推动讨论收敛':'用户提供业务决策'}</span></div><span className="online-indicator"/></div>{meeting.roleSnapshots.map(role=>{const speaking=currentSpeech?.roleId===role.id;const raised=meeting.handQueue.some(hand=>hand.roleId===role.id);return <div className={`participant ${role.connection==='offline'?'offline':''}`} key={role.id}><Avatar role={role} size="small"/><div><strong>{role.name}<small>{role.title}</small></strong><span className={`participant-status ${speaking?'speaking':''}`}>{role.connection==='offline'?'已掉线':speaking?<><AudioLines size={12}/>正在发言</>:raised?<><Hand size={11}/>已举手</>:meeting.status==='running'?'正在聆听':'等待讨论'}</span>{role.connection==='offline'&&<><p className="offline-reason" title={role.error}>{role.error||'模型服务暂时不可用'}</p><button className="text-button" disabled={reconnecting===role.id} onClick={async()=>{setReconnecting(role.id);await act({type:'meeting.reconnect',id:meeting.id,roleId:role.id});setReconnecting('');}}>{reconnecting===role.id?<LoaderCircle size={11} className="spin"/>:<RotateCcw size={11}/>}重新连接</button></>}</div>{speaking&&<span className="voice-bars"><i/><i/><i/></span>}</div>;})}</div><div className="side-subheading"><Hand size={14}/><strong>举手队列</strong><span>{meeting.handQueue.length}</span></div>{meeting.handQueue.length?<div className="hand-queue">{meeting.handQueue.map((hand,index)=><div key={hand.roleId}><span className="queue-number">{index+1}</span><div><strong>{meeting.roleSnapshots.find(role=>role.id===hand.roleId)?.name}</strong><p>{hand.reason}</p></div></div>)}</div>:<p className="queue-empty">有新的观点时，角色会主动举手。</p>}
      <div className="side-tabs">{[['roles','会议信息'],['materials','讨论材料'],['decisions','已决事项']].map(([id,label])=><button key={id} className={sideTab===id?'active':''} onClick={()=>setSideTab(id)}>{label}</button>)}</div>{sideTab==='roles'&&<div className="meeting-facts"><div><span>讨论方式</span><strong>轮流发言 · 举手优先</strong></div><div><span>运行模式</span><strong>{meeting.mode==='demo'?'本地体验':'真实大模型'}</strong></div><div><span>时长上限</span><strong>{meeting.limitMinutes} 分钟</strong></div><div><span>会议空间</span><strong>独立记忆</strong></div><div><span>会议发起时间</span><strong className="meeting-start-time">{dateTimeLabel(meeting.createdAt)}</strong></div><p><ShieldCheck size={13}/>切换页面不会影响正在进行的会议。</p></div>}{sideTab==='materials'&&<div className="side-materials"><section ref={briefingPanelRef} tabIndex={-1} className="briefing-panel"><div className="briefing-panel-header"><div><strong>会议基础信息</strong><span>全局约束、讨论目标与发起人解析，所有角色必须阅读</span></div><div className="briefing-panel-actions"><span className={`briefing-status ${briefingStatus}`}>{briefingStatus==='streaming'||briefingStatus==='pending'?<><LoaderCircle size={12} className="spin"/>{briefingProgress?`正在解析 ${briefingProgress.current}/${briefingProgress.total}`:'正在解析'}</>:briefingStatus==='failed'?<><CircleHelp size={12}/>解析失败</>:briefingStatus==='cancelled'&&meeting.briefingError?.startsWith('已完成所选附件')?<><CheckCheck size={12}/>部分完成</>:briefingStatus==='cancelled'?<><Square size={12}/>已停止</>:<><CheckCheck size={12}/>已完成</>}</span><BriefingControlButtons meeting={meeting} status={briefingStatus} onCommand={onCommand}/><button type="button" className="icon-button briefing-expand" title="放大查看解析详情" aria-label="放大查看解析详情" onClick={()=>setBriefingDetailOpen(true)}><Maximize2 size={13}/></button></div></div><div className="briefing-foundation"><div><span>背景与讨论目标</span><p>{meeting.goal||'未填写'}</p></div><div><span>全局提示词</span><p>{meeting.globalPrompt||DEFAULT_MEETING_GLOBAL_PROMPT}</p></div></div><div className="briefing-label">发起人解析</div>{meeting.briefingError&&<p className="briefing-error">{meeting.briefingError}</p>}<div className="briefing-content">{meeting.briefing?<RichText text={meeting.briefing}/>:<p className="queue-empty">添加附件后，会议开始前会由发起人先解析。</p>}</div></section>{meeting.attachments.length?meeting.attachments.map(file=><details key={file.id}><summary><FileText size={14}/>{file.name}<ChevronDown size={12}/></summary><pre>{file.text.slice(0,6000)}{file.text.length>6000?'\n（预览已截断，完整内容用于会议）':''}</pre></details>):<p className="queue-empty">本次会议使用主题和背景作为材料。</p>}</div>}{sideTab==='decisions'&&<div className="side-decisions">{meeting.decisions.length?meeting.decisions.map((decision,index)=><p key={index}><CheckCheck size={13}/>{decision}</p>):<p className="queue-empty">你的业务澄清会记录在这里。</p>}</div>}</aside></div>
    {clarifyOpen&&meeting.clarification&&<ClarificationDialog meeting={meeting} onClose={()=>setClarifyOpen(false)} onAnswer={answer=>onCommand({type:'meeting.clarify',id:meeting.id,answer})}/>}
    {briefingDetailOpen&&<BriefingDetailDialog meeting={meeting} status={briefingStatus} onClose={()=>setBriefingDetailOpen(false)} onCommand={onCommand}/>}
    {endMeetingOpen&&<EndMeetingDialog onClose={()=>setEndMeetingOpen(false)} onConfirm={()=>act({type:'meeting.end',id:meeting.id})}/>}
  </div>;
}
function DiscussionItemsPanel({meeting,progress,onCommand,notify}:{meeting:Meeting;progress:DiscussionProgress;onCommand:(command:Command)=>Promise<AppState>;notify:(text:string)=>void}) {
  const [editor,setEditor]=useState<{mode:'add'}|{mode:'edit';item:DiscussionItem}|null>(null);const [selected,setSelected]=useState<string[]>([]);const [deleteIds,setDeleteIds]=useState<string[]>([]);
  const numbers=discussionItemNumbers(progress.items);const parents=new Set(progress.items.flatMap(item=>item.remedy?[item.remedy.parentId]:[]));const pending=progress.items.filter(item=>item.status==='pending'&&item.kind!=='synthesis'&&!item.remedy&&!item.remedy);const allSelected=pending.length>0&&pending.every(item=>selected.includes(item.id));
  useEffect(()=>{const available=new Set(pending.map(item=>item.id));setSelected(values=>values.filter(id=>available.has(id)));},[meeting.discussionItems]);
  async function save(title:string,deliveryRequirement?:DiscussionItem['deliveryRequirement']){if(editor?.mode==='edit')await onCommand({type:'meeting.discussion.update',id:meeting.id,itemId:editor.item.id,title,deliveryRequirement});else await onCommand({type:'meeting.discussion.add',id:meeting.id,title,deliveryRequirement});notify(editor?.mode==='edit'?'讨论事项已更新':'讨论事项已新增，并置于未开始队列首位');setEditor(null);}
  async function remove(){const ids=[...deleteIds];if(!ids.length)return;await onCommand(ids.length===1?{type:'meeting.discussion.delete',id:meeting.id,itemId:ids[0]}:{type:'meeting.discussion.deleteMany',id:meeting.id,itemIds:ids});setSelected(values=>values.filter(id=>!ids.includes(id)));setDeleteIds([]);notify(ids.length===1?'讨论事项已删除':`已删除 ${ids.length} 个未开始事项`);}
  const [evidence,setEvidence]=useState<{itemId:string;change:string}|null>(null);const [savingEvidence,setSavingEvidence]=useState(false);
  async function addEvidence(){
    if(!evidence?.change.trim()||savingEvidence)return;
    setSavingEvidence(true);
    try{await onCommand({type:'meeting.discussion.evidence',id:meeting.id,itemId:evidence.itemId,change:evidence.change.trim()});setEvidence(null);notify('已记录复议条件；不会自动恢复会议');}
    catch(error){notify(error instanceof Error?error.message:'未能保存复议条件');}finally{setSavingEvidence(false);}
  }
  async function confirmDelivery(item:DiscussionItem,deliveryRequirement:NonNullable<DiscussionItem['deliveryRequirement']>){
    const text=deliveryRequirement==='required'?'必交事项或关键依赖':'独立、非必交（仍须经最终审核明确排除）';
    if(!window.confirm(`确认将「${item.title}」标记为${text}吗？`))return;
    try{await onCommand({type:'meeting.discussion.delivery',id:meeting.id,itemId:item.id,deliveryRequirement});notify('已记录交付范围；不会自动恢复会议');}
    catch(error){notify(error instanceof Error?error.message:'未能确认交付范围');}
  }
  async function calibrate(item:DiscussionItem){if(!window.confirm(`将「${item.title}」设为当前讨论事项？\n\n只调整议题状态，不会生成正式决策。运行中的会议需先暂停。`))return;await onCommand({type:'meeting.discussion.calibrate',id:meeting.id,itemId:item.id});notify(`已将「${item.title}」校准为当前讨论事项`);}
  return <div id="items-panel" className="discussion-items-panel" role="tabpanel" aria-labelledby="items-tab"><div className="discussion-items-toolbar"><label><input type="checkbox" checked={allSelected} disabled={!pending.length} onChange={event=>setSelected(event.target.checked?pending.map(item=>item.id):[])}/>全选未开始</label><div className="discussion-toolbar-progress"><span>讨论进度</span><strong>{progress.completed} / {progress.total || 0} 已处理</strong><div className="discussion-progress-track" role="progressbar" aria-label="讨论事项处理进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent}><span style={{width:`${progress.percent}%`}}/></div><span className="discussion-progress-value">{progress.percent}%</span></div><div className="discussion-items-actions"><button type="button" className="icon-button danger" disabled={!selected.length} title="删除所选" aria-label="删除所选讨论事项" onClick={()=>setDeleteIds(selected)}><Trash2 size={16}/></button><button type="button" className="icon-button primary" disabled={meeting.status==='completed'} title="新增讨论事项" aria-label="新增讨论事项" onClick={()=>setEditor({mode:'add'})}><Plus size={17}/></button></div></div>{progress.items.length?<ol className="discussion-item-list">{progress.items.map(item=>{const topic=meeting.layeredBriefing?.topics.find(value=>value.id===item.briefingTopicId);const settled=item.status==='completed'||item.status==='rejected'||item.status==='unresolved';const ItemDetails=settled?'details':'div';return <li key={item.id} className={`discussion-item ${item.status}`}><span className="discussion-item-select">{item.status==='pending'&&item.kind!=='synthesis'&&!item.remedy&&<label className="discussion-item-check"><input type="checkbox" checked={selected.includes(item.id)} aria-label={`选择${item.title}`} onChange={event=>setSelected(values=>event.target.checked?[...values,item.id]:values.filter(id=>id!==item.id))}/></label>}</span><span className="discussion-item-number">{item.remedy?numbers.get(item.id):numbers.get(item.id)?.padStart(2,'0')}</span><span className="discussion-item-status-icon">{item.status==='completed'?<CheckCheck size={17}/>:item.status==='rejected'?<Ban size={17}/>:item.status==='active'?<AudioLines size={17}/>:<Clock3 size={17}/>}</span><div><div className="discussion-item-heading"><strong>{item.title}{item.kind==='synthesis'&&<span className="synthesis-label">固定最后一项 · 先复议待确认事项，再审核并交付文档</span>}</strong><div className="discussion-item-heading-actions"><span>{item.status==='completed'?'已完成':item.status==='incomplete'?'交付未完成':item.status==='unresolved'?(item.followUp?.kind==='remedies'?'待补法通过':'待确认'):item.status==='rejected'?'不通过':item.status==='active'?'讨论中':'未开始'}</span>{item.status==='pending'&&item.kind!=='synthesis'&&!item.remedy&&<><button type="button" className="icon-button" title="修改讨论事项" aria-label={`修改${item.title}`} onClick={()=>setEditor({mode:'edit',item})}><Pencil size={14}/></button><button type="button" className="icon-button danger" title="删除${item.title}" aria-label={`删除${item.title}`} onClick={()=>setDeleteIds([item.id])}><Trash2 size={14}/></button></>}{item.status==='pending'&&(item.kind!=='synthesis'||progress.items.every(value=>value.kind==='synthesis'||value.status==='completed'||value.status==='rejected'||value.status==='unresolved'))&&(meeting.status==='paused'||meeting.status==='completed')&&<button type="button" className="icon-button" title="设为当前讨论事项" aria-label={`将${item.title}设为当前讨论事项`} onClick={()=>void calibrate(item)}><Play size={14}/></button>}</div></div><ItemDetails className={settled?'discussion-item-details':undefined}>{settled&&<summary><ChevronRight size={14} aria-hidden="true"/><span className="discussion-item-expand">展开详情</span><span className="discussion-item-collapse">收起详情</span></summary>}{item.remedy&&<div className="discussion-item-result"><span>讨论里已提出的补法</span><p>{item.remedy.quote}</p><span>对应原异议：{item.remedy.objections.join('；')}</span></div>}{item.status==='active'&&topic?.detail&&<div className="discussion-item-result"><span>当前议题详情</span><p>{topic.detail}</p></div>}{item.voting&&<div className="discussion-item-result"><span>表决结果：{item.status==='rejected'?'不通过（已否决）':item.voting.passed?'已通过':'未通过'} · {item.voting.votes.filter(vote=>vote.agree).length}/{item.voting.votes.filter(vote=>!vote.abstained).length} 有效票同意 · 门槛 {consensusThresholdLabel(item.voting.threshold)}</span>{item.voting.votes.map(vote=><p key={vote.roleId}>{discussionVoteText(vote,meeting.roleSnapshots.find(role=>role.id===vote.roleId)?.name??vote.roleId)}</p>)}</div>}{(item.status==='unresolved'||item.status==='rejected'||item.status==='incomplete')&&<div className={`discussion-item-result${item.status==='unresolved'?'':' discussion-item-rejection'}`}><span>{item.status==='incomplete'?'交付未完成':item.status==='rejected'?'不通过 · 正式否决':item.followUp?.kind==='stalled'?'未达成':'待确认'}</span>{followUpDetails(item,meeting.roleSnapshots).map(line=><p key={line}>{line}</p>)}{item.followUp?.change&&<p>已记录的新条件：{item.followUp.change}</p>}{canRecordDiscussionEvidence(meeting.status,item)&&<button type="button" className="text-button" onClick={()=>setEvidence({itemId:item.id,change:''})}>{item.kind==='synthesis'?'补充最终交付材料':'补充复议条件'}</button>}{item.status==='unresolved'&&item.kind!=='synthesis'&&!item.remedy&&item.followUp?.kind!=='remedies'&&!item.deliveryRequirement&&(meeting.status==='paused'||meeting.status==='completed')&&<div className="discussion-item-dialog-footer"><button type="button" className="btn btn-secondary" onClick={()=>void confirmDelivery(item,'required')}>确认为必交项</button><button type="button" className="btn btn-secondary" onClick={()=>void confirmDelivery(item,'optional')}>确认为非必交项</button></div>}{canRecordDiscussionEvidence(meeting.status,item)&&evidence?.itemId===item.id&&<form onSubmit={event=>{event.preventDefault();void addEvidence();}}><label className="field-label" htmlFor="discussion-recheck-change">可核对的新证据、发起人授权或实质修订</label><textarea id="discussion-recheck-change" className="input" maxLength={4000} value={evidence.change} disabled={savingEvidence} onChange={event=>setEvidence({...evidence,change:event.target.value})}/><div className="discussion-item-dialog-footer"><button type="button" className="btn btn-secondary" disabled={savingEvidence} onClick={()=>setEvidence(null)}>取消</button><button type="submit" className="btn btn-primary" disabled={savingEvidence||!evidence.change.trim()}>保存复议条件</button></div></form>}</div>}{item.status==='active'&&item.revision&&<p className="discussion-item-note">收口修订第 {item.revision} 版：相关角色正在修改，修改后重新表决，旧票不沿用。</p>}{item.result&&item.status!=='unresolved'&&item.status!=='rejected'&&item.status!=='incomplete'?<div className="discussion-item-result"><span>{item.status==='active'?'未确认候选（非已通过）':parents.has(item.id)?'补法全部通过 · 已合并结论':'已形成结论'}</span><p>{item.result}</p></div>:<p className="discussion-item-note">{item.status==='incomplete'?'已保留修订记录和未完成原因，未产生已审核的最终交付。可先补充材料，再选择「接续会议」。':item.status==='unresolved'?(item.followUp?.kind==='remedies'?'讨论里已经提出补法。原候选和原票保留；必要子事项全部通过后才完成本项。':'已保留原因与下一步；只有条件发生变化后才复议。'):item.status==='active'?'当前正在讨论，尚未达到配置的同意比例。':item.kind==='synthesis'&&progress.items.every(value=>value.kind==='synthesis'||value.status==='completed'||value.status==='rejected'||value.status==='unresolved')?'最终收口只复议发生变化的事项；必交项仍受阻则交付未完成。其余范围经共同审核通过后才发布。':'等待前序事项完成后进入讨论。'}</p>}{!!item.mergedItems?.length&&<details className="discussion-item-details"><summary><ChevronRight size={14} aria-hidden="true"/>合并前记录 / 修订记录（{item.mergedItems.length}）</summary>{item.mergedItems.map((record,recordIndex)=><div className="discussion-item-result" key={`${record.id}-${recordIndex}`}><strong>{record.title}</strong><span>{record.status==='completed'?'历史已完成':record.status==='incomplete'?'历史交付未完成':record.status==='unresolved'?'历史待确认':record.status==='rejected'?'历史否决':record.status==='active'?'历史讨论中':'历史待讨论'}</span>{record.status==='rejected'&&<span>否决原因：{record.rejectionReason||'未记录否决原因'}</span>}{(record.status==='unresolved'||record.status==='incomplete')&&<span>{record.status==='incomplete'?'交付未完成原因：':'待确认原因：'}{record.convergence?.blocker||'尚未形成通过结论'}</span>}{record.result&&<p>{record.status==='rejected'?'被否决的候选结论（非已确认）：'+record.result:record.result}</p>}{record.voting&&<><span>历史表决：{record.status==='rejected'?'已否决':record.voting.passed?'已通过':'未通过'} · 门槛 {consensusThresholdLabel(record.voting.threshold)}</span>{record.voting.votes.map(vote=><p key={vote.roleId}>{discussionVoteText(vote,meeting.roleSnapshots.find(role=>role.id===vote.roleId)?.name??vote.roleId)}</p>)}</>}</div>)}</details>}</ItemDetails></div></li>})}</ol>:<div className="discussion-items-empty"><ListChecks size={28}/><strong>待讨论事项</strong><p>会议开始时确定需要讨论的事项，完成后会在对应事项下记录结论。</p></div>}{editor&&<DiscussionItemDialog item={editor.mode==='edit'?editor.item:undefined} onClose={()=>setEditor(null)} onSave={save}/>} {deleteIds.length>0&&<DiscussionDeleteDialog count={deleteIds.length} onClose={()=>setDeleteIds([])} onConfirm={remove}/>}</div>;
}
function DiscussionItemDialog({item,onClose,onSave}:{item?:DiscussionItem;onClose:()=>void;onSave:(title:string,deliveryRequirement?:DiscussionItem['deliveryRequirement'])=>Promise<void>}) {
  const [title,setTitle]=useState(item?.title??'');const [requirement,setRequirement]=useState<NonNullable<DiscussionItem['deliveryRequirement']>|''>(item?.deliveryRequirement??'');const [busy,setBusy]=useState(false);const [error,setError]=useState('');const dialog=useRef<HTMLDivElement>(null);
  useEffect(()=>{const previous=document.activeElement as HTMLElement|null;dialog.current?.querySelector<HTMLInputElement>('input')?.focus();function key(event:KeyboardEvent){if(event.key==='Escape'&&!busy){event.preventDefault();onClose();}}window.addEventListener('keydown',key);return()=>{window.removeEventListener('keydown',key);if(previous?.isConnected)previous.focus();};},[busy,onClose]);
  async function submit(event:FormEvent){event.preventDefault();if(!title.trim()||busy)return;setBusy(true);setError('');try{await onSave(title.trim(),requirement||undefined);}catch(reason){setError(reason instanceof Error?reason.message:'保存失败，请重试');setBusy(false);}}
  return <div className="modal-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget&&!busy)onClose();}}><div ref={dialog} className="discussion-item-dialog" role="dialog" aria-modal="true" aria-labelledby="discussion-item-dialog-title"><div className="discussion-item-dialog-header"><h2 id="discussion-item-dialog-title">{item?'修改讨论事项':'新增讨论事项'}</h2><button type="button" className="icon-button" aria-label="关闭" disabled={busy} onClick={onClose}><X size={17}/></button></div><form onSubmit={submit}><label className="field-label" htmlFor="discussion-item-title">讨论题目</label><input id="discussion-item-title" className="input" value={title} maxLength={500} disabled={busy} placeholder="例如：退款差异单的数据模型与结算口径" onChange={event=>setTitle(event.target.value)}/><label className="field-label" htmlFor="discussion-item-delivery">交付范围</label><select id="discussion-item-delivery" className="input" value={requirement} disabled={busy} onChange={event=>setRequirement(event.target.value as typeof requirement)}>{!item?.deliveryRequirement&&<option value="">未明确（未决时阻塞交付）</option>}<option value="required">必交事项或关键依赖</option><option value="optional">独立、非必交（未通过可明确排除）</option></select><p className="discussion-item-dialog-hint">{item?'修改后保留当前未开始队列位置。':'新增事项会排在当前讨论之后，作为未开始队列的第一项。'}</p>{error&&<p className="form-error" role="alert">{error}</p>}<div className="discussion-item-dialog-footer"><button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>取消</button><button type="submit" className="btn btn-primary" disabled={busy||!title.trim()}>{busy&&<LoaderCircle size={14} className="spin"/>}{item?'保存修改':'新增事项'}</button></div></form></div></div>;
}
function DiscussionDeleteDialog({count,onClose,onConfirm}:{count:number;onClose:()=>void;onConfirm:()=>Promise<void>}) {
  const [busy,setBusy]=useState(false);const [error,setError]=useState('');const dialog=useRef<HTMLDivElement>(null);
  useEffect(()=>{const previous=document.activeElement as HTMLElement|null;dialog.current?.querySelector<HTMLButtonElement>('[data-confirm]')?.focus();function key(event:KeyboardEvent){if(event.key==='Escape'&&!busy){event.preventDefault();onClose();}}window.addEventListener('keydown',key);return()=>{window.removeEventListener('keydown',key);if(previous?.isConnected)previous.focus();};},[busy,onClose]);
  async function confirm(){if(busy)return;setBusy(true);setError('');try{await onConfirm();}catch(reason){setError(reason instanceof Error?reason.message:'删除失败，请重试');setBusy(false);}}
  return <div className="modal-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget&&!busy)onClose();}}><div ref={dialog} className="discussion-delete-dialog" role="dialog" aria-modal="true" aria-labelledby="discussion-delete-title"><h2 id="discussion-delete-title">删除未开始事项</h2><p>确认删除选中的 {count} 个讨论事项？删除后可重新新增，但不会保留原顺序。</p>{error&&<p className="form-error" role="alert">{error}</p>}<div><button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>取消</button><button type="button" className="btn btn-delete" data-confirm disabled={busy} onClick={()=>void confirm()}>{busy&&<LoaderCircle size={14} className="spin"/>}确认删除</button></div></div></div>;
}
function MessageCard({message,role,notify}:{message:Message;role?:Role;notify:(text:string)=>void}) {
  if(message.kind==='system')return <div className={`system-message ${/掉线|失败|离线/.test(message.content)?'system-warning':''}`}><CircleHelp size={13}/><span>{discussionSystemMessage(message,role?.name)}</span></div>;
  return <article className={`message-card ${message.kind==='host'||message.kind==='moderator'?'host-message':''}`}><Avatar role={role} size="small">{message.kind==='host'?'我':message.kind==='moderator'?'主':undefined}</Avatar><div className="message-body"><div className="message-meta"><strong>{message.kind==='host'?'我':message.kind==='moderator'?'发起人':role?.name||'会议纪要'}</strong><span>{message.kind==='host'?'发起人':message.kind==='moderator'?'AI 主持人 · 默认模型':role?.title||'圆桌 AI'}</span><time>{dateTimeLabel(message.createdAt)}</time>{message.streaming&&<span className="stream-label"><AudioLines size={11}/>发言中</span>}{message.interrupted&&<span className="message-badge">已中断</span>}{message.failed&&<span className="message-badge failed">发言未完成</span>}</div>{message.thinking&&<details className="thinking-details"><summary><Lightbulb size={13}/>模型提供的思考摘要<ChevronDown size={12}/></summary><p>{message.thinking}</p></details>}<RichText text={message.content||(message.failed?'未收到完整发言。':message.interrupted?'发言已被发起人打断。':'正在准备发言…')}/>{message.streaming&&<span className="stream-cursor"/>}{!message.streaming&&message.content&&<button className="copy-message" title="复制发言" aria-label="复制发言" onClick={()=>void navigator.clipboard.writeText(message.content).then(()=>notify('发言已复制')).catch(()=>notify('复制失败，请手动选择文字'))}><Copy size={12}/></button>}</div></article>;
}
function ClarificationDialog({meeting,onClose,onAnswer}:{meeting:Meeting;onClose:()=>void;onAnswer:(answer:string)=>Promise<unknown>}) {
  const question=meeting.clarification!;const [choice,setChoice]=useState('');const [custom,setCustom]=useState('');const [busy,setBusy]=useState(false);const [error,setError]=useState('');const dialogRef=useRef<HTMLDivElement>(null);
  useEffect(()=>{dialogRef.current?.focus();const previous=document.activeElement as HTMLElement|null;function key(event:KeyboardEvent){if(event.key==='Escape')onClose();if(event.key==='Tab'&&dialogRef.current){const items=Array.from(dialogRef.current.querySelectorAll<HTMLElement>('button:not(:disabled),textarea,input'));const first=items[0],last=items[items.length-1];if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}}}window.addEventListener('keydown',key);return()=>{window.removeEventListener('keydown',key);previous?.focus();};},[]);
  async function submit(event:FormEvent){event.preventDefault();const answer=custom.trim()||choice;if(!answer)return setError('请选择一个方案，或填写你的决定');setBusy(true);setError('');try{await onAnswer(answer);onClose();}catch(reason){setError(reason instanceof Error?reason.message:'提交失败，请重试');}finally{setBusy(false);}}
  return <div className="modal-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget)onClose();}}><div className="clarification-dialog" role="dialog" aria-modal="true" aria-labelledby="clarification-title" tabIndex={-1} ref={dialogRef}><div className="clarification-header"><span className="clarification-icon"><CircleHelp size={25}/></span><h2 id="clarification-title">待业务决策</h2><button className="icon-button modal-close" aria-label="暂时关闭澄清" onClick={onClose}><X size={18}/></button></div><p className="clarification-by">{meeting.roleSnapshots.find(role=>role.id===question.roleId)?.name||'团队'} 提出了一个关键业务问题</p><form onSubmit={submit}><h3>{question.question}</h3>{question.context&&<p className="clarification-context">{question.context}</p>}<div className="clarification-options">{question.options.map((option,index)=><button type="button" key={index} className={choice===option&&!custom?'selected':''} aria-pressed={choice===option&&!custom} onClick={()=>{setChoice(option);setCustom('');}}><span>{String.fromCharCode(65+index)}</span>{option}<span className="choice-check">{choice===option&&!custom&&<Check size={14}/>}</span></button>)}</div><label className="field-label" htmlFor="custom-answer">或者，补充业务约束</label><textarea className="input" id="custom-answer" placeholder="补充业务约束、解释原因，或提出另一种业务方案…" value={custom} maxLength={20000} onChange={event=>setCustom(event.target.value)}/>{error&&<p className="form-error" role="alert">{error}</p>}<div className="clarification-footer"><span>关闭后会议仍等待你的业务决策。</span><button type="submit" className="btn btn-primary" disabled={busy||(!choice&&!custom.trim())}>{busy?<LoaderCircle className="spin" size={15}/>:<CheckCheck size={15}/>}确认业务决策并继续</button></div></form></div></div>;
}
