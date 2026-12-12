import { CONSENSUS_THRESHOLDS, consensusThresholdLabel } from '../../shared/consensus';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  ArrowLeft, ArrowRight, BookOpen, Check, CheckCircle2, ChevronDown, CircleHelp, Copy, Download,
  ExternalLink, FileText, FlaskConical, History, KeyRound, LoaderCircle,
  MessageSquare, Moon, Palette, PanelLeftClose, PanelLeftOpen, Paperclip, Pencil, Plus, Send, Settings2, ShieldCheck, Sun, Waves, Leaf,
  Sparkles, Square, Trash2, Upload, Users, X, AlertCircle, Server,
} from 'lucide-react';
import type { AppState, Attachment, Command, DistillSession, ModelConfig, Role, Skill } from '../../shared/types';
import { DEFAULT_ROLES, MEETING_GOAL_OPTIMIZER_SKILL_ID } from '../../shared/defaults';
import './settings.css';

type SettingsTab = 'roles' | 'skills' | 'models' | 'distill' | 'appearance';
type SettingsPanelProps = {
  state: AppState;
  onBack: () => void;
  sidebarCollapsed: boolean;
  onCommand: (command: Command) => Promise<AppState>;
  onPickFiles: () => Promise<Attachment[]>;
  onImportSkill: () => Promise<Skill | null>;
  onExportSkill: (id: string) => Promise<boolean>;
  onOpenExternal: (url: string) => Promise<void>;
  initialTab?: SettingsTab;
};
type Feedback = { kind: 'success' | 'error'; message: string };
type RunAction = <T>(key: string, action: () => Promise<T>, onSuccess?: (result: T) => void) => Promise<void>;
type Editor = { kind: 'role'; value: Role } | { kind: 'skill'; value: Skill } | { kind: 'model'; value: ModelConfig };
type DeleteTarget = { kind: 'role' | 'skill' | 'model'; id: string; name: string };

const TABS = [
  { id: 'appearance', label: '外观', icon: Palette },
  { id: 'roles', label: '角色管理', icon: Users },
  { id: 'skills', label: '技能库', icon: BookOpen },
  { id: 'models', label: '模型与运行', icon: Server },
  { id: 'distill', label: '蒸馏工作室', icon: FlaskConical },
] as const;
const COLORS = [
  { id: 'sage', label: '鼠尾草绿' }, { id: 'blue', label: '雾蓝' },
  { id: 'peach', label: '浅桃' }, { id: 'lavender', label: '淡紫' },
  { id: 'sand', label: '暖沙' }, { id: 'rose', label: '蔷薇粉' },
];
const DISTILL_MODES = {
  colleague: { label: '同事技能', subtitle: '提炼工作方法', repo: 'titanwings/distilly', url: 'https://github.com/titanwings/distilly' },
  boss: { label: '老板思维', subtitle: '提炼决策标准', repo: 'vogtsw/boss-skills', url: 'https://github.com/vogtsw/boss-skills' },
};

function IndustryFilter({ label, items, value, onChange }: { label: string; items: { industry?: string }[]; value: string; onChange: (value: string) => void }) {
  const industries = [...new Set([...items.map(item => item.industry || '未分类'), ...(value ? [value] : [])])];
  return <select className="settings-input settings-industry-filter" aria-label={label} value={value} onChange={event => onChange(event.target.value)}><option value="">全部行业</option>{industries.map(industry => <option key={industry} value={industry}>{industry}</option>)}</select>;
}

function IndustryField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return <Field label="所属行业"><input className="settings-input" maxLength={40} value={value} placeholder="例如：软件开发、金融、教育" onChange={event => onChange(event.target.value)} /></Field>;
}

function Loading({ active }: { active?: boolean }) {
  return active ? <LoaderCircle size={15} className="settings-spin" aria-label="处理中" /> : null;
}
function modelLabel(model?: Pick<ModelConfig, 'name' | 'model'>) {
  if (!model) return '';
  const name = model.name.trim();
  const identifier = model.model.trim();
  return name ? `${name} · ${identifier}` : identifier || '未选择模型';
}
function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className="settings-field"><span className="settings-label">{label}</span>{children}{hint && <span className="settings-hint">{hint}</span>}</label>;
}
function Avatar({ role, small = false }: { role: Role; small?: boolean }) {
  const color = COLORS.some(item => item.id === role.color) ? role.color : 'sage';
  return <span className={`settings-avatar settings-color-${color}${small ? ' settings-avatar-small' : ''}`} aria-hidden="true">{role.avatar || role.name.slice(0, 1)}</span>;
}
function EmptyState({ title }: { title: string }) {
  return <div className="settings-empty"><p>{title}</p></div>;
}
function Modal({ title, description, busy, onClose, children }: { title: string; description?: string; busy: boolean; onClose: () => void; children: ReactNode }) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  closeRef.current = onClose;
  busyRef.current = busy;
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    const focusable = () => Array.from(dialog?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]') ?? []).filter(element => !element.hidden && element.getClientRects().length > 0);
    (focusable().find(element => element.matches('input, textarea')) ?? dialog)?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!busyRef.current) closeRef.current();
      }
      if (event.key !== 'Tab') return;
      const items = focusable();
      const first = items[0];
      const last = items.at(-1);
      if (!first) { event.preventDefault(); dialog?.focus(); return; }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
        event.preventDefault(); last?.focus();
      } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog)) {
        event.preventDefault(); first.focus();
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => { document.removeEventListener('keydown', onKeyDown); if (previous?.isConnected) previous.focus(); };
  }, []);
  return <div className="settings-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="settings-modal" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={description ? descriptionId : undefined} tabIndex={-1} ref={dialogRef}>
      <div className="settings-modal-heading"><div><h2 id={titleId}>{title}</h2>{description && <p id={descriptionId}>{description}</p>}</div><button type="button" className="settings-icon-button" aria-label="关闭弹窗" title="关闭（Esc）" onClick={onClose} disabled={busy}><X size={19} /></button></div>
      {children}
    </div>
  </div>;
}

export function SettingsPanel({ state, onBack, sidebarCollapsed, onCommand, onPickFiles, onImportSkill, onExportSkill, onOpenExternal, initialTab = 'roles' }: SettingsPanelProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [promptRole, setPromptRole] = useState<Role | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [roleIndustry, setRoleIndustry] = useState('');
  const [skillIndustry, setSkillIndustry] = useState('');
  const [pending, setPending] = useState<Set<string>>(new Set());
  const inFlight = useRef(new Set<string>());
  const panelId = useId();
  const contentRef = useRef<HTMLDivElement>(null);
  const busy = pending.size > 0;
  const visibleRoles = state.roles.filter(role => !roleIndustry || (role.industry || '未分类') === roleIndustry);
  const visibleSkills = state.skills.filter(skill => !skillIndustry || (skill.industry || '未分类') === skillIndustry);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(null), 3000);
    return () => clearTimeout(timer);
  }, [feedback]);
  useEffect(() => { setTab(initialTab); }, [initialTab]);
  useEffect(() => { contentRef.current?.scrollTo(0, 0); }, [tab]);
  const notify = (message: string) => setFeedback({ kind: 'success', message });
  const run: RunAction = async (key, action, onSuccess) => {
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    setPending(new Set(inFlight.current));
    setFeedback(null);
    try { const result = await action(); onSuccess?.(result); }
    catch (error) { setFeedback({ kind: 'error', message: error instanceof Error ? error.message : '操作未完成，请稍后重试。' }); }
    finally { inFlight.current.delete(key); setPending(new Set(inFlight.current)); }
  };
  function newRole(): Role {
    return { id: crypto.randomUUID(), industry: roleIndustry === '未分类' ? '' : roleIndustry, name: '', title: '', description: '', avatar: '新', color: 'sage', prompt: '', modelId: state.settings.defaultModelId, skillIds: [] };
  }
  function deletionRisk(target: DeleteTarget) {
    if (target.kind === 'role') {
      const count = state.meetings.filter(meeting => meeting.roleIds.includes(target.id) || meeting.roleSnapshots.some(role => role.id === target.id)).length;
      return count ? `有 ${count} 场会议引用此角色。请确认历史会议与进行中的讨论是否仍需使用该角色。` : '此角色目前没有会议引用。删除后将无法在新会议中选择。';
    }
    if (target.kind === 'skill') {
      const count = state.roles.filter(role => role.skillIds.includes(target.id)).length;
      return count ? `有 ${count} 个角色绑定此技能，删除可能影响这些角色后续的能力配置，请确认后继续。` : '此技能目前没有角色引用。删除前可先导出备份。';
    }
    const isDefault = state.settings.defaultModelId === target.id;
    const count = state.roles.filter(role => role.modelId === target.id || (!role.modelId && isDefault)).length;
    const meetingCount = state.meetings.filter(meeting => meeting.roleSnapshots.some(role => role.modelId === target.id)).length;
    return `${count} 个角色${isDefault ? '选定或跟随' : '选定'}此模型，${meetingCount} 场会议引用此模型。${isDefault ? '它同时是当前默认模型。' : ''}删除后请核对默认模型与角色配置，避免后续调用失败。`;
  }
  async function saveEditor(value: Role | Skill | ModelConfig, apiKey?: string, modelIds?: string[]) {
    if (!editor) return;
    const command: Command = editor.kind === 'role'
      ? { type: 'role.save', role: value as Role }
      : editor.kind === 'skill'
        ? { type: 'skill.save', skill: value as Skill }
        : modelIds && modelIds.length > 1
          ? { type: 'model.saveMany', models: modelIds.map((id, index) => ({ ...value as ModelConfig, id: index ? crypto.randomUUID() : value.id, model: id })), ...(apiKey?.trim() ? { apiKey: apiKey.trim() } : {}), ...(state.models.some(item => item.id === value.id) ? { keySourceId: value.id } : {}) }
          : { type: 'model.save', model: value as ModelConfig, ...(apiKey?.trim() ? { apiKey: apiKey.trim() } : {}) };
    await run('editor.save', () => onCommand(command), () => { setEditor(null); notify('已保存，配置已更新。'); });
  }
  const currentTab = TABS.find(item => item.id === tab)!;
  return <section className={`settings-root${sidebarCollapsed ? ' settings-sidebar-collapsed' : ''}`} aria-label="配置中心">
    <aside id={`${panelId}-sidebar`} className="settings-sidebar" aria-label="配置导航">
      <button type="button" className="settings-sidebar-title settings-sidebar-back" onClick={onBack} aria-label="返回会议"><ArrowLeft size={16} /><span>配置中心</span></button>
      <div className="settings-tabs" role="tablist" aria-label="配置分类" aria-orientation="vertical">
        {TABS.map(({ id, label, icon: Icon }) => <button key={id} type="button" id={`${panelId}-${id}-tab`} role="tab" aria-selected={tab === id} aria-controls={`${panelId}-${id}-panel`} tabIndex={tab === id ? 0 : -1} className={`settings-tab${tab === id ? ' settings-tab-active' : ''}`} onClick={() => setTab(id)} onKeyDown={event => {
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const index = TABS.findIndex(item => item.id === id);
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + TABS.length) % TABS.length;
          setTab(TABS[next].id);
          document.getElementById(`${panelId}-${TABS[next].id}-tab`)?.focus();
        }}><Icon size={17} />{label}{id === 'roles' || id === 'skills' || id === 'models' ? <span className="settings-tab-count">{state[id].length}</span> : null}</button>)}
      </div>
    </aside>
    {feedback && <div className={`settings-toast settings-toast-${feedback.kind}`} role={feedback.kind === 'error' ? 'alert' : 'status'}><span>{feedback.kind === 'error' ? <AlertCircle size={18} /> : <CheckCircle2 size={18} />}{feedback.message}</span><button type="button" className="settings-icon-button" onClick={() => setFeedback(null)} aria-label="关闭提示"><X size={16} /></button></div>}
    <div id={`${panelId}-${tab}-panel`} role="tabpanel" aria-labelledby={`${panelId}-${tab}-tab`} tabIndex={0} className="settings-tab-panel" aria-label={currentTab.label} ref={contentRef}>
      {tab === 'roles' && <>
        <div className="settings-section-heading"><div className="settings-heading-title"><h2>角色管理</h2><IndustryFilter label="角色行业筛选" items={state.roles} value={roleIndustry} onChange={setRoleIndustry} /></div><button type="button" className="settings-btn settings-btn-primary" disabled={busy} onClick={() => setEditor({ kind: 'role', value: newRole() })}><Plus size={16} /> 新建角色</button></div>
        <div className="settings-card-grid settings-role-grid">{visibleRoles.map(role => <article className="settings-card settings-role-card" key={role.id} role="button" tabIndex={0} aria-label={`查看${role.name}的角色提示词`} onClick={() => setPromptRole(role)} onKeyDown={event => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); setPromptRole(role); } }}>
          <div className="settings-card-top"><div className="settings-role-identity"><Avatar role={role} /><div className="settings-role-name"><div className="settings-role-heading"><h3 title={role.name}>{role.name}</h3><span className="settings-tag settings-role-industry" title={role.industry || '未分类'}>{role.industry || '未分类'}</span></div><span title={role.title}>{role.title}</span></div></div></div>
          <p className="settings-card-description">{role.description || '暂无介绍'}</p>
          <div className="settings-tags">{role.skillIds.map(id => <span key={id} className="settings-tag"><Sparkles size={11} />{state.skills.find(skill => skill.id === id)?.name ?? '技能已移除'}</span>)}{!role.skillIds.length && <span className="settings-subtle">尚未绑定技能</span>}</div>
          <div className="settings-card-footer" onClick={event => event.stopPropagation()}><div className="settings-model-caption"><span className="settings-status-dot" />{modelLabel(state.models.find(model => model.id === (role.modelId || state.settings.defaultModelId))) || (state.settings.demoMode ? '体验模式 · 模拟讨论' : '待配置模型')}</div><div className="settings-inline-actions"><button type="button" className="settings-icon-button" title={`编辑${role.name}`} aria-label={`编辑${role.name}`} disabled={busy} onClick={() => setEditor({ kind: 'role', value: { ...role, skillIds: [...role.skillIds] } })}><Pencil size={15} /></button><button type="button" className="settings-icon-button" title={`复制${role.name}`} aria-label={`复制${role.name}`} disabled={busy} onClick={() => void run(`role.copy:${role.id}`, () => onCommand({ type: 'role.save', role: { ...role, id: crypto.randomUUID(), name: `${role.name}（副本）`, skillIds: [...role.skillIds] } }), () => notify('角色已复制，可以继续编辑。'))}><Copy size={15} /></button><button type="button" className="settings-icon-button settings-danger" title={`删除${role.name}`} aria-label={`删除${role.name}`} disabled={busy} onClick={() => setDeleteTarget({ kind: 'role', id: role.id, name: role.name })}><Trash2 size={15} /></button></div></div>
        </article>)}</div>
        {!visibleRoles.length && <EmptyState title={roleIndustry ? "该行业暂无角色" : "暂无角色"} />}
      </>}
      {tab === 'skills' && <>
        <div className="settings-section-heading"><div className="settings-heading-title"><h2>技能库</h2><IndustryFilter label="技能行业筛选" items={state.skills} value={skillIndustry} onChange={setSkillIndustry} /></div><div className="settings-inline-actions"><button type="button" className="settings-btn settings-btn-secondary" disabled={busy} onClick={() => void run('skill.import', onImportSkill, skill => { if (skill) notify(`已导入技能「${skill.name}」。`); })}><Loading active={pending.has('skill.import')} /><Upload size={15} /> 导入技能</button><button type="button" className="settings-btn settings-btn-primary" disabled={busy} onClick={() => setEditor({ kind: 'skill', value: { id: crypto.randomUUID(), industry: skillIndustry === '未分类' ? '' : skillIndustry, name: '', description: '', content: '' } })}><Plus size={16} /> 新建技能</button></div></div>
        <button type="button" className="settings-btn settings-btn-secondary settings-studio-link" onClick={() => setTab('distill')}><FlaskConical size={16} /> 蒸馏技能与角色 <ArrowRight size={15} /></button>
        <div className="settings-card-grid settings-skill-grid">{visibleSkills.map(skill => <article className="settings-card settings-skill-card" key={skill.id}><div className="settings-card-top"><h3 title={skill.name}>{skill.name}</h3><span className="settings-tag settings-skill-industry" title={skill.industry || '未分类'}>{skill.industry || '未分类'}</span><span className="settings-badge settings-badge-neutral">{state.roles.filter(role => role.skillIds.includes(skill.id)).length} 个角色使用</span></div><p className="settings-card-description" title={skill.description || '暂无技能说明'}>{skill.description || '暂无技能说明'}</p>{skill.source && <div className="settings-skill-source" title={skill.source}>来源：{skill.source}{skill.version ? ` · ${skill.version}` : ''}</div>}<div className="settings-card-footer"><button type="button" className="settings-icon-button" title={`编辑${skill.name}提示词`} aria-label={`编辑${skill.name}提示词`} disabled={busy} onClick={() => setEditor({ kind: 'skill', value: { ...skill } })}><Pencil size={16} /></button><div className="settings-inline-actions"><button type="button" className="settings-icon-button" title={`导出${skill.name}`} aria-label={`导出${skill.name}`} disabled={busy} onClick={() => void run(`skill.export:${skill.id}`, () => onExportSkill(skill.id), exported => { if (exported) notify('技能已导出。'); })}>{pending.has(`skill.export:${skill.id}`) ? <Loading active /> : <Download size={16} />}</button>{skill.id !== MEETING_GOAL_OPTIMIZER_SKILL_ID && <button type="button" className="settings-icon-button settings-danger" title={`删除${skill.name}`} aria-label={`删除${skill.name}`} disabled={busy} onClick={() => setDeleteTarget({ kind: 'skill', id: skill.id, name: skill.name })}><Trash2 size={15} /></button>}</div></div></article>)}</div>
        {!visibleSkills.length && <EmptyState title={skillIndustry ? "该行业暂无技能" : "暂无技能"} />}
      </>}
      {tab === 'models' && <>
        <div className="settings-section-heading"><h2>模型与运行</h2><button type="button" className="settings-btn settings-btn-primary" disabled={busy} onClick={() => setEditor({ kind: 'model', value: { id: crypto.randomUUID(), name: '', baseUrl: '', model: '', hasKey: false } })}><Plus size={16} /> 添加模型</button></div>
        <RuntimeSettings state={state} busy={busy} onSave={settings => void run('settings.save', () => onCommand({ type: 'settings.save', settings }), () => notify('运行设置已生效。'))} />
        <div className="settings-card-grid settings-model-grid">{state.models.map(model => {
          const isDefault = state.settings.defaultModelId === model.id;
          const label = modelLabel(model);
          return <article className="settings-card settings-model-card" key={model.id}>
            <div className="settings-card-top"><span className="settings-model-symbol"><Server size={22} /></span><div className="settings-model-identity"><h3 title={label}>{label}</h3><span className="settings-model-identifier">{model.model}</span></div>{isDefault && <span className="settings-badge"><Check size={12} /> 默认</span>}</div>
            <div className="settings-key-state"><KeyRound size={14} />{model.hasKey ? '已保存密钥 · 不回显' : '尚未配置密钥'}</div>
            <span className="settings-model-base-url" title={model.baseUrl}><ExternalLink size={12} />{model.baseUrl}</span>
            <div className="settings-card-footer"><div className="settings-inline-actions">
              <button type="button" className="settings-icon-button" title={isDefault ? '当前默认' : '设为默认'} aria-label={isDefault ? '当前默认' : '设为默认'} disabled={busy || isDefault} onClick={() => void run('settings.save', () => onCommand({ type: 'settings.save', settings: { ...state.settings, defaultModelId: model.id } }), () => notify(`已将「${label}」设为默认。`))}>{isDefault ? <CheckCircle2 size={15} /> : <Check size={15} />}</button>
              <button type="button" className="settings-icon-button" title={`编辑${label}配置`} aria-label={`编辑${label}配置`} disabled={busy} onClick={() => setEditor({ kind: 'model', value: { ...model } })}><Pencil size={15} /></button>
              <button type="button" className="settings-icon-button" title="测试连接" aria-label="测试连接" disabled={busy} onClick={() => void run(`model.test:${model.id}`, () => onCommand({ type: 'model.test', id: model.id }), result => notify(result.notice || '连接测试已完成，请查看模型响应。'))}>{pending.has(`model.test:${model.id}`) ? <Loading active /> : <FlaskConical size={14} />}</button>
              <button type="button" className="settings-icon-button settings-danger" disabled={busy} title={`删除${label}`} aria-label={`删除${label}`} onClick={() => setDeleteTarget({ kind: 'model', id: model.id, name: label })}><Trash2 size={15} /></button>
            </div></div>
          </article>;
        })}</div>
        {!state.models.length && <EmptyState title="暂无模型，可添加模型或开启体验模式。" />}
        <div className="settings-footnote"><KeyRound size={15} /> 密钥由桌面端安全保存；同一服务留空保留，更换服务来源需重新输入。</div>
      </>}
      {tab === 'appearance' && <AppearanceSettings settings={state.settings} busy={busy} onSave={settings => void run('settings.save', () => onCommand({ type: 'settings.save', settings }), () => notify('外观已保存。'))} />}
      {tab === 'distill' && <DistillStudio state={state} onCommand={onCommand} onPickFiles={onPickFiles} onOpenExternal={onOpenExternal} run={run} pending={pending} notify={notify} onNavigate={setTab} />}
    </div>
    {editor && <Modal title={editor.kind === 'role' ? `${state.roles.some(role => role.id === editor.value.id) ? '编辑' : '新建'}角色` : editor.kind === 'skill' ? '编辑技能' : '模型配置'} busy={busy} onClose={() => setEditor(null)}>
      <EntityEditor key={`${editor.kind}:${editor.value.id}`} editor={editor} state={state} busy={busy} onSave={saveEditor} onCancel={() => setEditor(null)} />
    </Modal>}
     {promptRole && <Modal title={`${promptRole.name}的角色提示词`} description="点击角色卡片查看当前提示词内容。" busy={false} onClose={() => setPromptRole(null)}>
       <div className="settings-role-preview"><Avatar role={promptRole} /><div><strong>{promptRole.name}</strong><span>{promptRole.title}{promptRole.industry ? ` · ${promptRole.industry}` : ''}</span></div></div>
       <div className="settings-prompt-viewer"><pre>{promptRole.prompt || '该角色尚未填写提示词。'}</pre></div>
       <div className="settings-form-footer"><button type="button" className="settings-btn settings-btn-primary" onClick={() => setPromptRole(null)}>关闭</button></div>
     </Modal>}
    {deleteTarget && <Modal title={`删除「${deleteTarget.name}」？`} description="此操作无法撤销，请先核对引用与备份。" busy={busy} onClose={() => setDeleteTarget(null)}><div className="settings-delete-warning"><AlertCircle size={21} /><p>{deletionRisk(deleteTarget)}</p></div><div className="settings-form-footer"><button type="button" className="settings-btn settings-btn-secondary" disabled={busy} onClick={() => setDeleteTarget(null)}>保留</button><button type="button" className="settings-btn settings-btn-danger" disabled={busy} onClick={() => void run('entity.delete', () => onCommand({ type: `${deleteTarget.kind}.delete`, id: deleteTarget.id }), () => { setDeleteTarget(null); notify('已删除，请核对相关配置。'); })}><Loading active={busy} /><Trash2 size={15} /> 确认删除</button></div></Modal>}
  </section>;
}

function EntityEditor({ editor, state, busy, onSave, onCancel }: { editor: Editor; state: AppState; busy: boolean; onSave: (value: Role | Skill | ModelConfig, apiKey?: string, modelIds?: string[]) => Promise<void>; onCancel: () => void }) {
  const [role, setRole] = useState<Role>(() => editor.kind === 'role' ? editor.value : DEFAULT_ROLES[0]);
  const [skill, setSkill] = useState<Skill>(() => editor.kind === 'skill' ? editor.value : { id: '', name: '', description: '', content: '' });
  const [model, setModel] = useState<ModelConfig>(() => editor.kind === 'model' ? editor.value : { id: '', name: '', baseUrl: '', model: '', hasKey: false });
  const [apiKey, setApiKey] = useState('');
  const [error, setError] = useState('');
  const [promptWriterOpen, setPromptWriterOpen] = useState(false);
  const [promptDraft, setPromptDraft] = useState('');
  const [promptError, setPromptError] = useState('');
  const [promptGenerating, setPromptGenerating] = useState(false);
  const [availableModels, setAvailableModels] = useState<string[] | null>(null);
  // 勾选和手动输入共用模型标识，保存时拆分，避免回填后把多个 ID 当成一个模型。
  const selectedModels = [...new Set(model.model.split(/[,，]/).map(value => value.trim()).filter(Boolean))];
  const [customModel, setCustomModel] = useState('');
  const [listOpen, setListOpen] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  async function fetchModels() {
    setFetchingModels(true); setError(''); setListOpen(false);
    try {
      const list = await window.roundtable.listModels(model.baseUrl.trim(), apiKey.trim(), model.hasKey ? model.id : undefined);
      setAvailableModels(list); setListOpen(!!list.length);
      if (!list.length) setError('服务未返回模型，请手动填写模型标识。');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '获取模型列表失败，请手动填写。'); }
    finally { setFetchingModels(false); }
  }
  function openPromptWriter(kind: 'role' | 'skill') {
    setPromptDraft(kind === 'role' ? role.prompt : skill.content); setPromptError(''); setPromptWriterOpen(true);
  }
  async function generatePrompt() {
    setPromptGenerating(true); setPromptError('');
    try {
      const result = editor.kind === 'role'
        ? await window.roundtable.generateRolePrompt({
          name: role.name.trim(), title: role.title.trim(), description: role.description.trim(), industry: role.industry?.trim(),
          skills: state.skills.filter(item => role.skillIds.includes(item.id)).map(item => item.name), currentPrompt: role.prompt.trim(), modelId: role.modelId || state.settings.defaultModelId,
        })
        : await window.roundtable.generateSkillPrompt({
          name: skill.name.trim(), description: skill.description.trim(), industry: skill.industry?.trim(), currentPrompt: skill.content.trim(), modelId: state.settings.defaultModelId,
        });
      setPromptDraft(result);
    } catch (cause) { setPromptError(cause instanceof Error ? cause.message : '提示词生成失败，请稍后重试。'); }
    finally { setPromptGenerating(false); }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    if (editor.kind === 'role') {
      if (![role.name, role.title, role.avatar, role.description, role.prompt].every(value => value.trim())) { setError('请完整填写角色名称、职称、头像、介绍与提示词。'); return; }
      if (!/^[^\s]{1,2}$/u.test(role.avatar.trim())) { setError('头像请填写 1–2 个字符，可使用中文或英文。'); return; }
      void onSave({ ...role, name: role.name.trim(), title: role.title.trim(), avatar: role.avatar.trim(), description: role.description.trim(), prompt: role.prompt.trim() });
    } else if (editor.kind === 'skill') {
      if (![skill.name, skill.description, skill.content].every(value => value.trim())) { setError('请填写技能名称、说明与提示词内容。'); return; }
      void onSave({ ...skill, name: skill.name.trim(), description: skill.description.trim(), content: skill.content.trim() });
    } else {
      const ids = [...new Set([...selectedModels, customModel.trim()].filter(Boolean))];
      if (!model.baseUrl.trim() || !ids.length) { setError('请填写接口地址与模型标识。'); return; }
      try { const url = new URL(model.baseUrl.trim()); if (!['http:', 'https:'].includes(url.protocol)) throw new Error(); }
      catch { setError('接口地址须为完整的 HTTP 或 HTTPS 地址。'); return; }
      void onSave({ ...model, name: model.name.trim(), baseUrl: model.baseUrl.trim(), model: ids[0] }, apiKey, ids);
    }
  }
  return <><form className="settings-editor-form" onSubmit={submit}><fieldset className="settings-fieldset" disabled={busy}>
    {editor.kind === 'role' && <>
      <IndustryField value={role.industry || ''} onChange={industry => setRole({ ...role, industry })} /><div className="settings-role-preview"><Avatar role={role} /><div><strong>{role.name || '新角色'}</strong><span>{role.title || '待填写职称'}</span></div></div>
      <div className="settings-form-grid"><Field label="角色名称"><input className="settings-input" required maxLength={40} value={role.name} onChange={event => setRole({ ...role, name: event.target.value })} placeholder="例如：林知" /></Field><Field label="职称"><input className="settings-input" required maxLength={60} value={role.title} onChange={event => setRole({ ...role, title: event.target.value })} placeholder="例如：产品经理" /></Field></div>
      <div className="settings-form-grid"><Field label="头像文字（1–2 字符）"><input className="settings-input" required maxLength={2} value={role.avatar} onChange={event => setRole({ ...role, avatar: event.target.value })} /></Field><Field label="头像配色"><select className="settings-input" value={role.color} onChange={event => setRole({ ...role, color: event.target.value })}>{!COLORS.some(color => color.id === role.color) && <option value={role.color}>现有配色</option>}{COLORS.map(color => <option key={color.id} value={color.id}>{color.label}</option>)}</select></Field></div>
      <Field label="角色介绍"><textarea className="settings-input" required rows={2} value={role.description} onChange={event => setRole({ ...role, description: event.target.value })} placeholder="职责与专长" /></Field>
        <div className="settings-field settings-prompt-field"><div className="settings-field-heading"><span className="settings-label">角色提示词</span><button type="button" className="settings-prompt-button" title="AI 编写提示词" aria-label="AI 编写提示词" onClick={() => openPromptWriter('role')}><Sparkles size={15} /></button></div><textarea className="settings-input settings-code-input" required rows={6} value={role.prompt} onChange={event => setRole({ ...role, prompt: event.target.value })} /><span className="settings-hint">说明职责、工作方式，以及需要遵守的边界。</span></div>
      <Field label="使用模型"><select className="settings-input" value={role.modelId} onChange={event => setRole({ ...role, modelId: event.target.value })}><option value="">跟随默认模型{state.settings.demoMode ? ' / 体验模式' : ''}</option>{role.modelId && !state.models.some(item => item.id === role.modelId) && <option value={role.modelId}>原模型已移除，请重新选择</option>}{state.models.map(item => <option key={item.id} value={item.id}>{modelLabel(item)}</option>)}</select></Field>
      <fieldset className="settings-skill-picker"><legend>绑定技能</legend>{state.skills.length ? <div className="settings-check-grid">{state.skills.map(item => <label key={item.id} className={`settings-check-option${role.skillIds.includes(item.id) ? ' settings-check-selected' : ''}`}><input type="checkbox" checked={role.skillIds.includes(item.id)} onChange={event => setRole({ ...role, skillIds: event.target.checked ? [...role.skillIds, item.id] : role.skillIds.filter(id => id !== item.id) })} /><span>{item.name}</span></label>)}</div> : <p className="settings-hint">暂无技能，可稍后绑定。</p>}</fieldset>
    </>}
    {editor.kind === 'skill' && <><IndustryField value={skill.industry || ''} onChange={industry => setSkill({ ...skill, industry })} /><Field label="技能名称"><input className="settings-input" required maxLength={80} value={skill.name} onChange={event => setSkill({ ...skill, name: event.target.value })} /></Field><Field label="技能说明"><textarea className="settings-input" required rows={2} value={skill.description} onChange={event => setSkill({ ...skill, description: event.target.value })} /></Field><div className="settings-field settings-prompt-field"><div className="settings-field-heading"><span className="settings-label">提示词内容</span><button type="button" className="settings-prompt-button" title="AI 优化提示词" aria-label="AI 优化提示词" onClick={() => openPromptWriter('skill')}><Sparkles size={15} /></button></div><textarea className="settings-input settings-code-input" required rows={12} value={skill.content} onChange={event => setSkill({ ...skill, content: event.target.value })} /><span className="settings-hint">支持纯文本和 Markdown，保留原有来源与资源。</span></div></>}
    {editor.kind === 'model' && <>
      <Field label="模型名称" hint="可留空；留空时默认使用已选择的模型标识。"><input className="settings-input" value={model.name} onChange={event => setModel({ ...model, name: event.target.value })} placeholder="例如：团队主力模型（可留空）" /></Field>
      <Field label="接口地址（Base URL）" hint="包含服务商要求的版本路径，如 /v1。"><input className="settings-input" type="url" required placeholder="https://api.example.com/v1" value={model.baseUrl} onChange={event => { setModel({ ...model, baseUrl: event.target.value }); setAvailableModels(null); setCustomModel(''); setListOpen(false); }} spellCheck={false} /></Field>
      <Field label="API 密钥" hint={model.hasKey ? '留空保留已有密钥；更换服务来源须重新输入。' : '密钥由桌面端安全保存，不回显。'}><input className="settings-input" type="password" autoComplete="new-password" value={apiKey} onChange={event => setApiKey(event.target.value)} placeholder={model.hasKey ? '已保存密钥 · 留空保持不变' : '输入 API 密钥（本地无认证可填 local）'} spellCheck={false} /></Field>
      <div className="settings-field"><label className="settings-label" htmlFor="settings-model-id">模型标识（Model）</label><div className="settings-model-input-wrap">
        <input id="settings-model-id" className="settings-input settings-model-input" placeholder="手动填写模型 ID，多个用逗号分隔" value={model.model} onChange={event => setModel({ ...model, model: event.target.value })} spellCheck={false} />
        <button type="button" className="settings-model-list-button" title={availableModels === null ? '获取模型列表' : '展开模型列表'} aria-label={availableModels === null ? '获取模型列表' : '展开模型列表'} aria-expanded={listOpen} disabled={fetchingModels || !model.baseUrl.trim()} onClick={() => { if (availableModels !== null) setListOpen(value => !value); else void fetchModels(); }}>{fetchingModels ? <Loading active /> : <ChevronDown size={15} />}</button>
        {availableModels !== null && listOpen && <div className="settings-model-options" role="group" aria-label="可选模型">{availableModels.length ? availableModels.map(id => <label key={id} className="settings-model-option"><input type="checkbox" checked={selectedModels.includes(id)} onChange={event => setModel({ ...model, model: (event.target.checked ? [...new Set([...selectedModels, id])] : selectedModels.filter(value => value !== id)).join(', ') })} /><span title={id}>{id}</span></label>) : <p className="settings-model-empty">服务未返回模型，请手动填写。</p>}<div className="settings-model-custom"><span>自定义模型</span><input className="settings-input" value={customModel} onChange={event => setCustomModel(event.target.value)} placeholder="输入模型标识" spellCheck={false} /></div></div>}
      </div>{availableModels !== null && <span className="settings-hint">已选 {new Set([...selectedModels, customModel.trim()].filter(Boolean)).size} 个模型，保存后分别生成模型卡。</span>}</div>
    </>}
    {error && <p className="settings-form-error" role="alert"><AlertCircle size={15} />{error}</p>}
    <div className="settings-form-footer"><button type="button" className="settings-btn settings-btn-secondary" onClick={onCancel}>取消</button><button type="submit" className="settings-btn settings-btn-primary"><Loading active={busy} /><Check size={16} /> 保存{editor.kind === 'role' ? '角色' : editor.kind === 'skill' ? '技能' : '模型'}</button></div>
   </fieldset></form>{(editor.kind === 'role' || editor.kind === 'skill') && promptWriterOpen && <Modal title={editor.kind === 'role' ? 'AI 编写角色提示词' : 'AI 优化技能提示词'} description={editor.kind === 'role' ? '根据当前角色资料生成草稿，应用前可以继续修改。' : '根据技能名称、说明和当前内容生成优化草稿，应用前可以继续修改。'} busy={promptGenerating} onClose={() => setPromptWriterOpen(false)}>
      <div className="settings-prompt-context">{editor.kind === 'role' ? <><span>{role.name || '新角色'}</span><span>{role.title || '待填写职称'}</span><span>{role.industry || '未分类'}</span></> : <><span>{skill.name || '新技能'}</span><span>{skill.industry || '未分类'}</span></>}</div>
     <textarea className="settings-input settings-code-input" rows={12} value={promptDraft} onChange={event => setPromptDraft(event.target.value)} placeholder="点击“生成”创建提示词，也可以直接编辑。" />
     {promptError && <p className="settings-form-error" role="alert"><AlertCircle size={15} />{promptError}</p>}
      <div className="settings-form-footer"><button type="button" className="settings-btn settings-btn-secondary" disabled={promptGenerating} onClick={generatePrompt}><Loading active={promptGenerating} /><Sparkles size={15} /> {promptDraft ? (editor.kind === 'role' ? '重新生成' : '重新优化') : '生成'}</button><button type="button" className="settings-btn settings-btn-primary" disabled={promptGenerating || !promptDraft.trim()} onClick={() => { if (editor.kind === 'role') setRole({ ...role, prompt: promptDraft.trim() }); else setSkill({ ...skill, content: promptDraft.trim() }); setPromptWriterOpen(false); }}><Check size={15} /> 应用到{editor.kind === 'role' ? '角色' : '技能'}</button></div>
   </Modal>}
  </>
}

function AppearanceSettings({ settings, busy, onSave }: { settings: AppState['settings']; busy: boolean; onSave: (settings: AppState['settings']) => void }) {
  const themes = [
    { value: 'light', label: '浅色', description: '清爽明亮', icon: Sun },
    { value: 'deep-space', label: '深空', description: '沉浸夜间', icon: Moon },
    { value: 'forest', label: '森林', description: '自然沉静', icon: Leaf },
    { value: 'ocean', label: '海洋', description: '清凉专注', icon: Waves },
    { value: 'sunset', label: '落日', description: '温暖柔和', icon: Sun },
    { value: 'lavender', label: '薰衣草', description: '柔和雅致', icon: Palette },
  ] as const;
  const fontSizes = [
    { value: 13, label: '小 · 13' }, { value: 14, label: '紧凑 · 14' }, { value: 16, label: '标准 · 16' },
    { value: 18, label: '大 · 18' }, { value: 20, label: '特大 · 20' }, { value: 22, label: '超大 · 22' },
  ] as const;
  const fontFamilies = [
    { value: 'system', label: '系统黑体', description: 'Segoe UI / 微软雅黑' },
    { value: 'rounded', label: '圆润无衬线', description: 'Trebuchet MS / 微软雅黑' },
    { value: 'serif', label: '人文衬线', description: 'Georgia / 宋体' },
    { value: 'mono', label: '等宽字体', description: 'Cascadia Code / Consolas' },
  ] as const;
  return <div className="settings-appearance">
    <div className="settings-section-heading"><h2>外观</h2></div>
    <section className="settings-card settings-appearance-section" aria-label="主题">
      <h3>主题</h3>
      <div className="settings-theme-options" role="group" aria-label="选择主题">
        {themes.map(({ value, label, icon: Icon }) => <button type="button" key={value} className={`settings-theme-card settings-theme-${value}`} aria-pressed={settings.theme === value} disabled={busy} onClick={() => { if (settings.theme !== value) onSave({ ...settings, theme: value }); }}>
          <span className="settings-theme-preview" aria-hidden="true"><span className="settings-theme-preview-title">圆桌 AI</span><span>讨论内容</span><span className="settings-theme-preview-line" /></span>
          <span className="settings-theme-label"><Icon size={17} /><span><strong>{label}</strong><small>{themes.find(theme => theme.value === value)?.description}</small></span>{settings.theme === value && <Check size={16} aria-hidden="true" />}</span>
        </button>)}
      </div>
    </section>
    <section className="settings-card settings-appearance-section" aria-label="字体">
      <h3>字体</h3>
      <div className="settings-font-options" role="group" aria-label="选择字体">
        {fontFamilies.map(({ value, label, description }) => <button type="button" key={value} className={`settings-font-card settings-font-${value}`} aria-pressed={settings.fontFamily === value} disabled={busy} onClick={() => { if (settings.fontFamily !== value) onSave({ ...settings, fontFamily: value }); }}><strong>圆桌 AI</strong><span>{label}</span><small>{description}</small>{settings.fontFamily === value && <Check size={15} aria-hidden="true" />}</button>)}
      </div>
    </section>
    <section className="settings-card settings-appearance-section" aria-label="字体大小">
      <Field label="字体大小"><select className="settings-input settings-font-select" value={settings.fontSize} disabled={busy} onChange={event => { const option = fontSizes.find(item => item.value === Number(event.target.value)); if (option && option.value !== settings.fontSize) onSave({ ...settings, fontSize: option.value }); }}>{fontSizes.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}</select></Field>
      <p className="settings-font-sample">圆桌 AI · 清晰地讨论，记录每一个想法。<br />Aa Bb Cc 0123456789</p>
    </section>
  </div>;
}

function RuntimeSettings({ state, busy, onSave }: { state: AppState; busy: boolean; onSave: (settings: AppState['settings']) => void }) {
  const concurrencyFormId = useId();
  const consensusId = useId();
  const consensusHelpId = useId();
  const demoDescription = state.settings.demoMode ? '已开启 · 使用模拟回复，不调用真实模型' : '已关闭 · 新会议使用真实模型';
  const [concurrency, setConcurrency] = useState(String(state.settings.maxConcurrentMeetings));
  const [error, setError] = useState('');
  useEffect(() => { setConcurrency(String(state.settings.maxConcurrentMeetings)); }, [state.settings.maxConcurrentMeetings]);
  return <div className="settings-card settings-runtime"><div className="settings-runtime-title"><Settings2 size={17} /><h3>运行偏好</h3><button type="submit" form={concurrencyFormId} className="settings-btn settings-btn-secondary settings-btn-small" disabled={busy || concurrency === String(state.settings.maxConcurrentMeetings)}>保存</button></div><div className="settings-runtime-grid">
    <div className="settings-runtime-item"><div><strong>体验模式</strong><span title={demoDescription}>{demoDescription}</span></div><label className="settings-switch"><input type="checkbox" aria-label="体验模式" checked={state.settings.demoMode} disabled={busy} onChange={event => onSave({ ...state.settings, demoMode: event.target.checked })} /><span className="settings-switch-track" /></label></div>
    <div className="settings-field">
      <div className="settings-runtime-field-label">
        <label className="settings-label" htmlFor={consensusId}>默认事项通过比例</label>
        <button type="button" className="settings-runtime-help" aria-label="默认事项通过比例说明" aria-describedby={consensusHelpId}><CircleHelp size={14} aria-hidden="true" /></button>
        <span className="settings-runtime-tooltip" id={consensusHelpId} role="tooltip">用于后续新会议；同意须达到有效票的 2/3 或更严格比例，按有效票向上取整；弃权不计入分子或分母，全部弃权不通过。明确反对占有效票严格超过 90% 时事项标记为否决、记录原因并继续推进；恰好 90% 不否决。</span>
      </div>
      <select id={consensusId} className="settings-input" disabled={busy} value={state.settings.consensusThreshold} onChange={event => onSave({ ...state.settings, consensusThreshold: Number(event.target.value) })}>{CONSENSUS_THRESHOLDS.map(value => <option key={value} value={value}>{consensusThresholdLabel(value)}{value === 2 / 3 ? '（默认）' : ''}</option>)}</select>
    </div>
    <Field label="默认模型"><select className="settings-input" disabled={busy} value={state.settings.defaultModelId} onChange={event => onSave({ ...state.settings, defaultModelId: event.target.value })}><option value="">未指定默认模型</option>{state.settings.defaultModelId && !state.models.some(model => model.id === state.settings.defaultModelId) && <option value={state.settings.defaultModelId}>原默认模型已移除</option>}{state.models.map(model => <option key={model.id} value={model.id}>{modelLabel(model)}</option>)}</select></Field>
    <form id={concurrencyFormId} onSubmit={event => { event.preventDefault(); const value = Number(concurrency); if (!Number.isInteger(value) || value < 1 || value > 8) { setError('并发会议数必须是 1–8 的整数。'); return; } setError(''); onSave({ ...state.settings, maxConcurrentMeetings: value }); }}><Field label="并发会议数（1–8）"><input className="settings-input" type="number" min={1} max={8} step={1} required value={concurrency} disabled={busy} onChange={event => { setConcurrency(event.target.value); setError(''); }} /></Field>{error && <p className="settings-form-error" role="alert">{error}</p>}</form>
  </div></div>;
}

function DistillStudio({ state, onCommand, onPickFiles, onOpenExternal, run, pending, notify, onNavigate }: { state: AppState; onCommand: SettingsPanelProps['onCommand']; onPickFiles: SettingsPanelProps['onPickFiles']; onOpenExternal: SettingsPanelProps['onOpenExternal']; run: RunAction; pending: Set<string>; notify: (message: string) => void; onNavigate: (tab: SettingsTab) => void }) {
  const [mode, setMode] = useState<'colleague' | 'boss'>('colleague');
  const [selectedIds, setSelectedIds] = useState<Partial<Record<'colleague' | 'boss', string>>>({});
  const [historyCollapsed, setHistoryCollapsed] = useState(false);
  const [deleteSession, setDeleteSession] = useState<DistillSession | null>(null);
  const sessions = state.distillSessions.filter(session => session.mode === mode);
  const session = sessions.find(item => item.id === selectedIds[mode]) ?? sessions[0];
  const source = DISTILL_MODES[mode];
  const createSession = () => void run('distill.create', async () => {
    const previousIds = new Set(state.distillSessions.map(item => item.id));
    const result = await onCommand({ type: 'distill.create', mode });
    // 新会话 ID 由桌面端生成，必须从返回快照识别，避免选中旧会话。
    const created = result.distillSessions.find(item => item.mode === mode && !previousIds.has(item.id));
    if (!created) throw new Error('未找到新建的蒸馏会话，请刷新后重试。');
    return created;
  }, created => setSelectedIds(current => ({ ...current, [mode]: created.id })));
  return <div className="settings-studio">
    <div className="settings-section-heading"><h2>蒸馏工作室</h2><button type="button" className="settings-btn settings-btn-primary" disabled={pending.has('distill.create')} onClick={createSession}><Loading active={pending.has('distill.create')} /><Plus size={16} /> 新建蒸馏</button></div>
    <div className="settings-distill-modes" role="group" aria-label="蒸馏方式">{(['colleague', 'boss'] as const).map(item => <button type="button" key={item} aria-pressed={mode === item} className={`settings-mode-card${mode === item ? ' settings-mode-active' : ''}`} onClick={() => setMode(item)}><span className="settings-mode-symbol">{item === 'colleague' ? <Users size={21} /> : <Sparkles size={21} />}</span><span><strong>{DISTILL_MODES[item].label}</strong><span>{DISTILL_MODES[item].subtitle}</span></span>{mode === item && <CheckCircle2 size={17} className="settings-mode-check" />}</button>)}</div>
    <div className="settings-source-bar"><span><ShieldCheck size={14} /> 方法来源</span><button type="button" className="settings-text-button" disabled={pending.has('distill.source')} onClick={() => void run('distill.source', () => onOpenExternal(source.url))}>{source.repo}<ExternalLink size={13} /></button></div>
    <div className={`settings-studio-layout${historyCollapsed ? ' settings-history-collapsed' : ''}`}><aside className="settings-history" aria-label="蒸馏历史会话"><div className="settings-history-title">{!historyCollapsed && <><History size={15} /><h3>历史会话</h3><span>{sessions.length}</span></>}<button type="button" className="settings-icon-button" aria-label={historyCollapsed ? '展开蒸馏历史' : '收起蒸馏历史'} title={historyCollapsed ? '展开蒸馏历史' : '收起蒸馏历史'} aria-expanded={!historyCollapsed} onClick={() => setHistoryCollapsed(value => !value)}>{historyCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}</button></div>{!historyCollapsed && <div className="settings-history-list">{sessions.map((item, index) => {
      const title = item.messages.find(message => message.role === 'user')?.content || `新的${source.label}蒸馏 ${sessions.length - index}`;
      return <div key={item.id} className={`settings-history-row${item.id === session?.id ? ' settings-history-active' : ''}`}><button type="button" className="settings-history-item" aria-current={item.id === session?.id ? 'true' : undefined} onClick={() => setSelectedIds(current => ({ ...current, [mode]: item.id }))}><MessageSquare size={15} /><span><strong>{title}</strong><span>{item.working ? '正在提炼…' : item.result ? '已生成结果' : `${item.messages.length} 条对话`}</span></span>{item.working && <Loading active />}</button><button type="button" className="settings-history-delete settings-icon-button" aria-label={`删除蒸馏会话：${title}`} title="删除会话" onClick={() => setDeleteSession(item)}><Trash2 size={14} /></button></div>;
    })}{!sessions.length && <p className="settings-history-empty">暂无会话</p>}</div>}</aside>
      <div className="settings-distill-main">{session ? <DistillConversation key={session.id} session={session} state={state} onCommand={onCommand} onPickFiles={onPickFiles} run={run} pending={pending} notify={notify} onNavigate={onNavigate} /> : <div className="settings-studio-welcome"><p>分享工作经历或添加材料，生成技能与角色。</p><button type="button" className="settings-btn settings-btn-primary" onClick={createSession} disabled={pending.has('distill.create')}><Loading active={pending.has('distill.create')} /> 开始{source.label}蒸馏 <ArrowRight size={16} /></button></div>}</div>
    </div>
    {deleteSession && <Modal title="删除蒸馏会话" description="删除该历史会话及对话记录？已保存的技能和角色会保留。" busy={pending.has(`distill.delete:${deleteSession.id}`)} onClose={() => setDeleteSession(null)}><div className="settings-form-footer"><button type="button" className="settings-btn settings-btn-secondary" disabled={pending.has(`distill.delete:${deleteSession.id}`)} onClick={() => setDeleteSession(null)}>取消</button><button type="button" className="settings-btn settings-btn-danger" disabled={pending.has(`distill.delete:${deleteSession.id}`)} onClick={() => void run(`distill.delete:${deleteSession.id}`, () => onCommand({ type: 'distill.delete', id: deleteSession.id }), () => { setDeleteSession(null); notify('蒸馏会话已删除'); })}><Trash2 size={15} />删除会话</button></div></Modal>}
  </div>;
}

function DistillConversation({ session, state, onCommand, onPickFiles, run, pending, notify, onNavigate }: { session: DistillSession; state: AppState; onCommand: SettingsPanelProps['onCommand']; onPickFiles: SettingsPanelProps['onPickFiles']; run: RunAction; pending: Set<string>; notify: (message: string) => void; onNavigate: (tab: SettingsTab) => void }) {
  const [content, setContent] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const messagesRef = useRef<HTMLDivElement>(null);
  const followMessages = useRef(true);
  const submitRef = useRef<HTMLFormElement>(null);
  const sendKey = `distill.send:${session.id}`;
  const pickKey = `distill.pick:${session.id}`;
  const cancelKey = `distill.cancel:${session.id}`;
  const sending = pending.has(sendKey);
  const picking = pending.has(pickKey);
  const working = session.working || sending;
  const lastMessage = session.messages.at(-1);
  const result = session.result;
  const savedSkill = result && state.skills.find(skill => result.role.skillIds.includes(skill.id) && skill.content === result.skill.content);
  const alreadySaved = !!savedSkill && !!result && state.roles.some(role => role.name === result.role.name && role.prompt === result.role.prompt && role.skillIds.includes(savedSkill.id));
  useEffect(() => {
    if (followMessages.current && messagesRef.current) messagesRef.current.scrollTop = messagesRef.current.scrollHeight;
  }, [session.messages.length, lastMessage?.content, working]);
  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (working || picking || (!content.trim() && !attachments.length)) return;
    followMessages.current = true;
    void run(sendKey, () => onCommand({ type: 'distill.send', id: session.id, content: content.trim() || '请结合附件材料继续提炼技能与角色。', attachments }), () => { setContent(''); setAttachments([]); });
  }
  return <>
    <div className="settings-conversation-heading"><span className="settings-skill-symbol"><FlaskConical size={18} /></span><div><h3>{DISTILL_MODES[session.mode].label}蒸馏</h3></div>{working && <span className="settings-badge" role="status"><Loading active /> 生成中</span>}</div>
    <div className={`settings-messages${session.messages.length ? '' : ' settings-messages-empty'}`} role="log" aria-label="蒸馏对话" aria-live="polite" aria-relevant="additions text" ref={messagesRef} onScroll={() => { const element = messagesRef.current; if (element) followMessages.current = element.scrollHeight - element.scrollTop - element.clientHeight < 100; }}>
      {!session.messages.length && <div className="settings-chat-intro"><p>{session.mode === 'colleague' ? '描述一项工作：目标、步骤和结果。' : '描述一次决策：取舍、标准和原因。'}</p></div>}
      {session.messages.map(message => <article className={`settings-message settings-message-${message.role}`} key={message.id}><span className="settings-message-avatar">{message.role === 'user' ? '你' : <Sparkles size={16} />}</span><div className="settings-message-body"><span className="settings-message-name">{message.role === 'user' ? '我' : '蒸馏助手'}{message.streaming && <span className="settings-streaming-label">正在输出</span>}</span><div className="settings-message-content">{message.content}{message.streaming && <span className="settings-cursor" aria-hidden="true" />}</div></div></article>)}
      {working && !lastMessage?.streaming && <div className="settings-thinking" role="status"><Loading active /><span>正在梳理方法与关键判断…</span></div>}
    </div>
    {session.error && <div className="settings-session-error" role="alert"><AlertCircle size={16} /><span>{session.error}</span></div>}
    {!!session.attachments.length && <details className="settings-session-attachments"><summary><Paperclip size={13} /> 会话材料 · {session.attachments.length} 份</summary><div>{session.attachments.map(item => <span className="settings-tag" key={item.id}><FileText size={12} />{item.name}</span>)}</div></details>}
    <form className="settings-composer" onSubmit={send} ref={submitRef} aria-label="发送蒸馏消息"><Field label="分享你的经验" hint="Ctrl / ⌘ + Enter 发送，Enter 换行；发送“确认生成”生成技能与角色。"><textarea className="settings-input settings-composer-input" rows={3} value={content} disabled={working} onChange={event => setContent(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) { event.preventDefault(); submitRef.current?.requestSubmit(); } }} placeholder="描述工作经历或决策…" /></Field>
      {!!attachments.length && <div className="settings-attachment-list">{attachments.map(item => <span className="settings-attachment" key={item.id}><FileText size={14} /><span title={item.name}>{item.name}</span><small>{item.size < 1024 ? `${item.size} B` : `${Math.ceil(item.size / 1024)} KB`}</small><button type="button" className="settings-icon-button" aria-label={`移除附件${item.name}`} disabled={working} onClick={() => setAttachments(current => current.filter(file => file.id !== item.id))}><X size={13} /></button></span>)}</div>}
      <div className="settings-composer-actions"><button type="button" className="settings-btn settings-btn-secondary settings-btn-small" disabled={working || picking} onClick={() => void run(pickKey, onPickFiles, files => setAttachments(current => { const ids = new Set(current.map(item => item.id)); return [...current, ...files.filter(item => !ids.has(item.id))]; }))}>{picking ? <Loading active /> : <Paperclip size={15} />} 添加材料</button>{working ? <button type="button" className="settings-btn settings-btn-secondary" disabled={pending.has(cancelKey)} onClick={() => void run(cancelKey, () => onCommand({ type: 'distill.cancel', id: session.id }), () => notify('已停止生成，已有对话会保留。'))}><Loading active={pending.has(cancelKey)} /><Square size={13} /> 停止生成</button> : <button type="submit" className="settings-btn settings-btn-primary" disabled={picking || (!content.trim() && !attachments.length)}><Send size={15} /> 发送并提炼</button>}</div>
    </form>
    {session.result && <DistillResult key={session.id} result={session.result} sessionId={session.id} defaultModelId={state.settings.defaultModelId} working={working} pending={pending.has(`distill.save:${session.id}`)} alreadySaved={alreadySaved} onSave={(skill, role, onSaved) => void run(`distill.save:${session.id}`, () => onCommand({ type: 'distill.save', id: session.id, skill, role }), () => { notify('技能与角色已保存，可以在配置中心继续使用。'); onSaved(); })} onNavigate={onNavigate} />}
  </>;
}

function DistillResult({ result, sessionId, defaultModelId, working, pending, alreadySaved, onSave, onNavigate }: { result: NonNullable<DistillSession['result']>; sessionId: string; defaultModelId: string; working: boolean; pending: boolean; alreadySaved: boolean; onSave: (skill: Omit<Skill, 'id'>, role: Omit<Role, 'id'>, onSaved: () => void) => void; onNavigate: (tab: SettingsTab) => void }) {
  const [skill, setSkill] = useState(result.skill);
  const [role, setRole] = useState(() => ({ ...result.role, modelId: result.role.modelId || defaultModelId }));
  const [savedLocally, setSaved] = useState(false);
  const saved = savedLocally || alreadySaved;
  const [error, setError] = useState('');
  const signature = JSON.stringify(result);
  const initialModel = useRef(defaultModelId);
  // 快照流刷新不覆盖用户草稿，只有生成结果本身改变时才同步。
  useEffect(() => { setSkill(result.skill); setRole({ ...result.role, modelId: result.role.modelId || initialModel.current }); setError(''); }, [sessionId, signature]);
  useEffect(() => { if (working) setSaved(false); }, [working]);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (![skill.name, skill.description, skill.content, role.name, role.title, role.description, role.prompt].every(value => value.trim())) { setError('请完整填写技能与角色的所有必填内容。'); return; }
    setError('');
    onSave({ ...skill, name: skill.name.trim(), description: skill.description.trim(), content: skill.content.trim() }, { ...role, name: role.name.trim(), title: role.title.trim(), description: role.description.trim(), prompt: role.prompt.trim() }, () => setSaved(true));
  }
  return <form className="settings-distill-result" onSubmit={submit}>
    <div className="settings-result-heading"><h3>蒸馏结果</h3></div>
    <fieldset className="settings-fieldset" disabled={working || pending || saved}>
      <div className="settings-result-columns"><section><h4><BookOpen size={15} /> 技能草稿</h4><Field label="技能名称"><input className="settings-input" required value={skill.name} onChange={event => setSkill({ ...skill, name: event.target.value })} /></Field><Field label="技能说明"><textarea className="settings-input" rows={2} required value={skill.description} onChange={event => setSkill({ ...skill, description: event.target.value })} /></Field><Field label="技能提示词"><textarea className="settings-input settings-code-input" rows={8} required value={skill.content} onChange={event => setSkill({ ...skill, content: event.target.value })} /></Field></section><section><h4><Users size={15} /> 角色草稿</h4><div className="settings-form-grid"><Field label="角色名称"><input className="settings-input" required value={role.name} onChange={event => setRole({ ...role, name: event.target.value })} /></Field><Field label="角色职称"><input className="settings-input" required value={role.title} onChange={event => setRole({ ...role, title: event.target.value })} /></Field></div><Field label="角色介绍"><textarea className="settings-input" rows={2} required value={role.description} onChange={event => setRole({ ...role, description: event.target.value })} /></Field><Field label="角色提示词"><textarea className="settings-input settings-code-input" rows={8} required value={role.prompt} onChange={event => setRole({ ...role, prompt: event.target.value })} /></Field></section></div>
      {error && <p className="settings-form-error" role="alert">{error}</p>}
      <div className="settings-result-footer"><button type="submit" className="settings-btn settings-btn-primary"><Loading active={pending} /><Check size={16} />{saved ? '已保存技能与角色' : '保存技能与角色'}</button></div>
    </fieldset>
    {saved && <div className="settings-saved-links" role="status"><span><CheckCircle2 size={16} /> 已保存技能与角色</span><button type="button" className="settings-text-button" onClick={() => onNavigate('skills')}>查看技能 <ArrowRight size={14} /></button><button type="button" className="settings-text-button" onClick={() => onNavigate('roles')}>查看角色 <ArrowRight size={14} /></button></div>}
  </form>;
}





