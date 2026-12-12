import { useRef, useState, type Ref } from 'react';
import { ArrowDown, ArrowUp, LoaderCircle, RotateCcw, Sparkles, Square } from 'lucide-react';
import type { AppState, Command, LearningProposal, Meeting, MeetingLearning, ModelConfig } from '../../shared/types';
import { learningDiffLines, type DiffLine } from './learning-diff';
import './meeting-learning.css';

const statusLabels = { generating: '正在优化提示词', partial: '部分完成', ready: '建议已生成', failed: '生成失败', cancelled: '已停止', skipped: '已跳过' };
const taskStatusLabels = { pending: '排队中', generating: '生成中', ready: '已完成', failed: '失败', cancelled: '已停止' };
type DiffRefs = { before?: HTMLPreElement | null; after?: HTMLPreElement | null };

function evidenceSourceLabel(meeting: Meeting, source: { kind: string; roleId?: string; messageId: string }): string {
  if (source.kind === 'host') return '发起人消息';
  if (source.kind === 'consensus') return '已通过讨论事项';
  const role = source.roleId ? meeting.roleSnapshots.find(item => item.id === source.roleId) : undefined;
  return role ? `角色正式发言：${role.name}${role.title ? `（${role.title}）` : ''}` : '角色正式发言';
}

export function learningStatusText(run: MeetingLearning): string {
  return statusLabels[run.status] + (run.status === 'generating' ? `（${run.progress}/${run.total} 段）` : '');
}

export function MeetingLearningPanel({ meeting, models = [], onCommand, notify, panelRef }: { meeting: Meeting; models?: ModelConfig[]; onCommand: (command: Command) => Promise<AppState>; notify: (text: string) => void; panelRef: Ref<HTMLElement> }) {
  const runs = meeting.learningRuns ?? [];
  const [chosenRun, setChosenRun] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [, refreshDiff] = useState(0);
  const editedAfter = useRef<Record<string, string>>({});
  const diffRefs = useRef<Record<string, DiffRefs>>({});
  const diffCursors = useRef<Record<string, number>>({});
  const run = runs.find(item => item.id === chosenRun) ?? runs.at(-1);
  if (meeting.status !== 'completed' && !runs.length) return null;
  const generating = runs.some(item => item.status === 'generating');
  const canApply = meeting.status === 'completed' && run?.version === meeting.version && ['ready', 'partial', 'generating'].includes(run.status);
  const drafts = run?.proposals.filter(item => item.status === 'draft') ?? [];
  const applied = run?.proposals.filter(item => item.status === 'applied') ?? [];
  const selectableProposals = run?.proposals.filter(item => item.status !== 'reverted') ?? [];
  const proposalAfter = (proposal: LearningProposal) => editedAfter.current[proposal.id] ?? proposal.after;
  const jumpToDiff = (proposalId: string, count: number, direction: -1 | 1) => {
    if (!count) return;
    const current = diffCursors.current[proposalId] ?? (direction === 1 ? -1 : 0);
    const next = (current + direction + count) % count;
    diffCursors.current[proposalId] = next;
    const refs = diffRefs.current[proposalId];
    requestAnimationFrame(() => {
      [refs?.before, refs?.after].forEach(container => {
        const target = container?.querySelector<HTMLElement>(`[data-diff-index="${next}"]`);
        if (target && container) container.scrollTo({ top: container.scrollTop + target.getBoundingClientRect().top - container.getBoundingClientRect().top - container.clientHeight / 3, behavior: 'smooth' });
      });
    });
    refreshDiff(value => value + 1);
  };
  const act = async (command: Command, message: string) => {
    setBusy(true);
    try { await onCommand(command); setSelected([]); if (command.type === 'meeting.learning.generate') { editedAfter.current = {}; diffCursors.current = {}; setChosenRun(''); } notify(message); }
    catch (error) { notify(error instanceof Error ? error.message : '操作失败，请重试'); }
    finally { setBusy(false); }
  };
  const diffHeading = (proposal: LearningProposal, label: string, count: number) => {
    const cursor = diffCursors.current[proposal.id] ?? -1;
    return <div className="learning-diff-heading"><h4>{label}</h4><div className="learning-diff-navigation"><span aria-live="polite">{count ? `${cursor + 1}/${count}` : '无差异'}</span><button type="button" className="icon-button" title="上一个差异" aria-label="上一个差异" disabled={!count} onClick={() => jumpToDiff(proposal.id, count, -1)}><ArrowUp size={13}/></button><button type="button" className="icon-button" title="下一个差异" aria-label="下一个差异" disabled={!count} onClick={() => jumpToDiff(proposal.id, count, 1)}><ArrowDown size={13}/></button></div></div>;
  };
  const renderDiff = (proposal: LearningProposal) => {
    const after = proposalAfter(proposal), diff = learningDiffLines(proposal.before, after), refs = diffRefs.current[proposal.id] ?? (diffRefs.current[proposal.id] = {}), editable = canApply && proposal.status === 'draft';
    const lines = (parts: DiffLine[]) => parts.map((part, index) => part.changed ? <mark key={index} data-diff-index={part.index}>{part.text}</mark> : <span key={index}>{part.text}</span>);
    return <div className="learning-diff">
      <div>{diffHeading(proposal, '修改前', diff.count)}<pre ref={element => { refs.before = element; }}>{lines(diff.before)}</pre></div>
      <div>{diffHeading(proposal, '修改后', diff.count)}<pre key={`${proposal.id}:${after}`} ref={element => { refs.after = element; }} contentEditable={editable} suppressContentEditableWarning role={editable ? 'textbox' : undefined} aria-multiline={editable ? true : undefined} aria-label={editable ? '修改后的优化内容，可直接编辑' : '修改后的优化内容'} onPaste={event => { if (!editable) return; event.preventDefault(); const text = event.clipboardData.getData('text/plain'); const selection = window.getSelection(); if (!selection?.rangeCount) return; const range = selection.getRangeAt(0); range.deleteContents(); const node = document.createTextNode(text); range.insertNode(node); range.setStartAfter(node); range.collapse(true); selection.removeAllRanges(); selection.addRange(range); editedAfter.current[proposal.id] = event.currentTarget.innerText; diffCursors.current[proposal.id] = -1; }} onInput={event => { editedAfter.current[proposal.id] = event.currentTarget.innerText; diffCursors.current[proposal.id] = -1; }} onBlur={event => { editedAfter.current[proposal.id] = event.currentTarget.innerText; refreshDiff(value => value + 1); }}>{lines(diff.after)}</pre></div>
    </div>;
  };
  return <section ref={panelRef} tabIndex={-1} className="meeting-learning" aria-label="会后角色与技能优化">
    <div className="learning-heading">
      <div><h3><Sparkles size={17}/>会后优化</h3><p>根据会议反馈生成角色和技能提示词的完整替换建议；生成不会自动写入。</p></div>
      <div className="learning-actions">
        {generating ? <button className="btn btn-secondary" disabled={busy} onClick={() => void act({ type: 'meeting.learning.cancel', id: meeting.id }, '已停止会后优化')}><Square size={13}/>停止生成</button>
          : <button className="btn btn-secondary" disabled={busy || meeting.status !== 'completed' || meeting.mode === 'demo' || runs.length >= 20} onClick={() => void act({ type: 'meeting.learning.generate', id: meeting.id }, '已开始生成会后优化建议')}><Sparkles size={14}/>{runs.length ? '重新生成' : '生成优化建议'}</button>}
      </div>
    </div>
    <p className="learning-note">请先人工检查每项“修改前/修改后”的完整提示词，确认无误后点击“一键应用替换”。生成建议不会自动写入；应用后只影响后续新会议，已存在的会议快照保持不变。共享技能只更新一次，其他引用它的角色也会使用新版。</p>
    {runs.length > 1 && <label className="learning-run-picker">优化记录<select aria-label="优化记录" value={run?.id ?? ''} onChange={event => { setChosenRun(event.target.value); setSelected([]); }}>{[...runs].reverse().map((item, index) => <option key={item.id} value={item.id}>第 {runs.length - index} 批 · {new Date(item.createdAt).toLocaleString()} · {statusLabels[item.status]}</option>)}</select></label>}
    {run ? <>
      <p className="learning-status" role="status">{run.status === 'generating' && <LoaderCircle size={14} className="spin"/>}{learningStatusText(run)}{run.error && `：${run.error}`}</p>
      {run.tasks && <div className="learning-tasks" aria-label="逐项优化进度">{run.tasks.map(task => <div className="learning-task" key={task.id}><span><strong>{task.name}</strong><small>{task.kind === 'role' ? '角色' : '技能'} · {taskStatusLabels[task.status]}{task.modelName || (task.modelId ? models.find(model => model.id === task.modelId)?.name || task.modelId : '') ? ` · ${task.modelName || models.find(model => model.id === task.modelId)?.name || task.modelId}` : ''}</small></span>{task.status === 'failed' && <><span className="learning-task-error">{task.error}{task.timeoutPhase ? `（${task.timeoutPhase === 'first-token' ? '首包' : task.timeoutPhase === 'idle' ? '流间隔' : '总时限'}超时）` : ''}</span><button className="text-button" disabled={busy || generating} onClick={() => void act({ type: 'meeting.learning.retry', id: meeting.id, runId: run.id, taskId: task.id }, `已重新生成${task.name}`)}>重试</button></>}{task.evidence?.length ? <details className="learning-task-evidence"><summary>查看本次提供的证据（{task.evidence.length} 条）</summary>{task.evidence.map((source, index) => <blockquote key={`${task.id}:${source.messageId}:${index}`}><p>{source.content}</p><small>来源：{source.kind === 'host' ? '发起人消息' : source.kind === 'speech' ? evidenceSourceLabel(meeting, source) : '已通过讨论事项'} · {source.messageId}</small></blockquote>)}</details> : null}</div>)}</div>}
      {run.status === 'ready' && !run.proposals.length && <p className="learning-note">未发现有充分依据且不重复的改进内容，本次无需修改。</p>}
      {run.proposals.length > 0 && <>
        <div className="learning-selection">
          <label className="learning-select-all">
            <input type="checkbox" aria-label="全选会后优化" checked={selectableProposals.length > 0 && selectableProposals.every(item => selected.includes(item.id))} disabled={busy || !selectableProposals.length} onChange={event => setSelected(event.target.checked ? selectableProposals.map(item => item.id) : [])}/>
            <span>全选</span>
          </label>
          <span>已选 {selected.length} 项</span>
          <button className="btn btn-primary" disabled={busy || !canApply || !drafts.some(item => selected.includes(item.id))} onClick={() => void act({ type: 'meeting.learning.apply', id: meeting.id, runId: run.id, proposalIds: drafts.filter(item => selected.includes(item.id)).map(item => item.id), proposalUpdates: drafts.filter(item => selected.includes(item.id)).map(item => ({ id: item.id, after: proposalAfter(item) })) }, '已应用所选优化，后续新会议生效')}>一键应用替换</button>
          <button className="btn btn-secondary" disabled={busy || !applied.some(item => selected.includes(item.id))} onClick={() => void act({ type: 'meeting.learning.revert', id: meeting.id, runId: run.id, proposalIds: applied.filter(item => selected.includes(item.id)).map(item => item.id) }, '已撤回所选优化')}><RotateCcw size={13}/>撤回所选</button>
        </div>
        {!canApply && drafts.length > 0 && <p className="learning-note">会议已继续或初始化，这批待应用建议已失效；完成会议后请重新生成。已应用条目仍可选择撤回。</p>}
        <div className="learning-proposals">{run.proposals.map(proposal => <article className="learning-proposal" key={proposal.id}>
          <div className="learning-proposal-heading"><label className="learning-proposal-title"><input type="checkbox" aria-label={`选择${proposal.name}优化`} checked={selected.includes(proposal.id)} disabled={busy || proposal.status === 'reverted'} onChange={event => setSelected(values => event.target.checked ? [...values, proposal.id] : values.filter(id => id !== proposal.id))}/><strong>{proposal.name}</strong><span>{proposal.kind === 'role' ? '角色' : '技能'}</span></label><div className="learning-proposal-actions">{proposal.status === 'draft' && <button type="button" className="text-button" disabled={busy || !canApply} onClick={() => void act({ type: 'meeting.learning.apply', id: meeting.id, runId: run.id, proposalIds: [proposal.id], proposalUpdates: [{ id: proposal.id, after: proposalAfter(proposal) }] }, `已应用${proposal.name}优化，后续新会议生效`)}>应用</button>}{proposal.status === 'applied' && <button type="button" className="text-button" disabled={busy} onClick={() => void act({ type: 'meeting.learning.revert', id: meeting.id, runId: run.id, proposalIds: [proposal.id] }, `已撤回${proposal.name}优化`)}><RotateCcw size={13}/>撤回</button>}<span className="learning-proposal-status">{proposal.status === 'draft' ? '待应用' : proposal.status === 'applied' ? '已应用' : '已撤回'}</span></div></div>
          <p className="learning-reason">{proposal.reason}</p>
          <details><summary>查看依据（{proposal.evidence.length} 条）</summary>{proposal.evidence.map((source, index) => <blockquote key={index}><p>{source.quote}</p><small>来源：{source.messageId.startsWith('item:') ? '已通过讨论事项' : meeting.messages.find(item => item.id === source.messageId)?.kind === 'host' ? '发起人明确表达' : meeting.roleSnapshots.find(role => role.id === meeting.messages.find(item => item.id === source.messageId)?.roleId) ? `角色正式发言：${meeting.roleSnapshots.find(role => role.id === meeting.messages.find(item => item.id === source.messageId)?.roleId)?.name}` : '角色讨论（不代表已验证）'} · {source.messageId}</small></blockquote>)}</details>
          <details><summary>查看修改前后</summary>{renderDiff(proposal)}</details>
        </article>)}</div>
      </>}
    </> : <p className="learning-note">会议完成后自动生成建议；历史会议可手动生成。没有充分依据时不修改。</p>}
  </section>;
}

