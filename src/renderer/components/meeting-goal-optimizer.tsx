import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, Sparkles, X } from 'lucide-react';
import { MEETING_GOAL_MAX_LENGTH } from '../../shared/defaults';
import type { Meeting } from '../../shared/types';

export function MeetingGoalOptimizer({ original, mode, onClose, onConfirm }: {
  original: string; mode: Meeting['mode']; onClose: () => void; onConfirm: (draft: string) => void;
}) {
  const [draft, setDraft] = useState(original);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const running = useRef(false);
  const editedDuringGeneration = useRef(false);
  const live = mode === 'live';

  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    editor.current?.focus();
    let closed = false;
    // Strict Mode replays setup and cleanup before the first microtask runs.
    if (live) queueMicrotask(() => { if (!closed) void generate(); });
    return () => {
      closed = true;
      if (running.current) {
        running.current = false;
        void window.roundtable.cancelMeetingGoalOptimization().catch(() => {});
      }
      modal?.close();
    };
  }, []);

  async function generate() {
    if (!live || running.current) return;
    running.current = true;
    editedDuringGeneration.current = false;
    setGenerating(true);
    setError('');
    try {
      const result = await window.roundtable.optimizeMeetingGoal({ goal: original, mode });
      if (running.current && !editedDuringGeneration.current) setDraft(result);
    } catch (error) {
      if (running.current) setError(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '优化失败，请重试');
    } finally {
      if (running.current) {
        running.current = false;
        setGenerating(false);
      }
    }
  }

  function dismiss() {
    dialog.current?.close();
    onClose();
  }

  return <dialog ref={dialog} className="end-meeting-dialog meeting-goal-dialog"
    aria-labelledby="meeting-goal-optimizer-title" aria-describedby={live ? undefined : 'meeting-goal-optimizer-hint'}
    onCancel={event => { event.preventDefault(); dismiss(); }}
    onClick={event => { if (event.target === event.currentTarget) dismiss(); }}>
    <div className="end-meeting-titlebar">
      <h2 id="meeting-goal-optimizer-title">优化背景与讨论目标</h2>
      <button className="icon-button" type="button" aria-label="关闭优化弹窗" onClick={dismiss}><X size={19}/></button>
    </div>
    <div className="meeting-goal-dialog-body">
      {!live && <p id="meeting-goal-optimizer-hint" className="meeting-goal-dialog-hint">体验模式不会联网生成。你可以手动编辑，或返回将运行模式切换到「真实大模型」。</p>}
      <textarea ref={editor} id="meeting-goal-draft" aria-label="优化草稿" className="input" rows={10} maxLength={MEETING_GOAL_MAX_LENGTH}
        value={draft} onChange={event => { editedDuringGeneration.current = true; setDraft(event.target.value); }}/>
      {generating && <p role="status" className="meeting-goal-dialog-hint">正在优化背景与讨论目标…</p>}
      {error && <p role="alert" className="meeting-goal-dialog-error">{error}</p>}
    </div>
    <div className="end-meeting-footer meeting-goal-dialog-actions">
      <button type="button" className="btn btn-secondary" title="重新优化" aria-label="重新优化"
        disabled={!live || generating} onClick={() => void generate()}>
        {generating ? <LoaderCircle size={16} className="spin" aria-hidden="true"/> : <Sparkles size={16} aria-hidden="true"/>}
      </button>
      <button type="button" className="btn btn-primary" disabled={!draft.trim()} onClick={() => { onConfirm(draft); dismiss(); }}>确定</button>
    </div>
  </dialog>;
}
