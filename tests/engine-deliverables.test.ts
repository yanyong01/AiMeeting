import test from 'node:test';
import assert from 'node:assert/strict';
import type { Meeting } from '../src/shared/types';
import { DEFAULT_ROLES } from '../src/shared/defaults';
import { MeetingEngine, buildContext, type EngineOptions } from '../src/main/engine';
import { ensureSynthesisItem } from '../src/main/meeting-deliverables';

function meeting(): Meeting {
  const role = { ...structuredClone(DEFAULT_ROLES[0]), modelId: 'model', connection: 'online' as const };
  const now = Date.now();
  const value: Meeting = { id: 'meeting', title: '开发评审', goal: '形成桌面会议开发需求及功能清单', roleIds: [role.id], roleSnapshots: [role], attachments: [], messages: [], handQueue: [], clarification: null, decisions: ['仅支持桌面端'], discussionItems: [{ id: 'done', title: '范围', status: 'completed', result: '仅支持桌面端' }, { id: 'active', title: '验收标准', status: 'active' }], summary: '', summaries: [], memory: '', status: 'running', mode: 'live', turn: 0, pointer: 0, version: 0, coveredRoleIds: [], maxTurns: 30, limitMinutes: 30, createdAt: now, updatedAt: now, startedAt: now };
  ensureSynthesisItem(value); return value;
}
async function until(check: () => boolean) { const deadline = Date.now() + 3000; while (!check()) { if (Date.now() > deadline) throw new Error('timeout'); await new Promise(resolve => setTimeout(resolve, 2)); } }
function options(completion: NonNullable<EngineOptions['completion']>): EngineOptions { return { getModel: () => ({ id: 'model', name: '模型', baseUrl: 'https://unused.test/v1', model: 'mock', hasKey: true }), getKey: () => '', getSkills: () => [], onChange() {}, completion, timings: { countdown: 1000, handInterval: 1000 } }; }
const files = [{ name: '技术开发需求.md', content: '# 需求\n仅支持桌面端\n创建会议需可验收。' }, { name: '功能清单.csv', content: '功能,优先级,验收\n创建会议,P0,保存后可读取' }];

test('ordinary false hasNext cannot skip final synthesis; approved complete files are reviewed and saved together', async () => {
  const state = meeting(); let candidates = 0; let artifactVotes = 0;
  const auditRefs = () => state.messages.filter(message => message.discussionItemId === 'active' && message.kind === 'system' && /当前事项已获|候选结论（逐一收集|：同意$/.test(message.content)).map(message => message.id);
  const assertAudit = (context: string) => {
    const refs = auditRefs(); assert.equal(refs.length, 3);
    for (const id of refs) assert.ok(context.includes('消息ID=' + id));
    assert.match(context, /1\/1 票同意/);
  };
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    const last = messages.at(-1)!.content;
    const active = state.discussionItems!.find(item => item.status === 'active');
    if (last.includes('逐一确认候选结论')) { if (active?.kind === 'synthesis') { assert.match(last, /技术开发需求.md/); assert.match(last, /创建会议,P0/); assertAudit(messages[0].content); artifactVotes++; } return { content: JSON.stringify({ agree: true, conclusion: active?.kind === 'synthesis' ? '全部前序结论已汇总，交付需求和功能清单。' : '创建会议保存后可读取。' }), thinking: '' }; }
    if (last.includes('所有在线角色已回应')) {
      candidates++;
      if (active?.kind === 'synthesis') { assert.match(messages[0].content, /仅支持桌面端/); assert.match(last, /原始会议目的/); assertAudit(last); }
      return { content: JSON.stringify({ consensus: true, item: active!.title, conclusion: active?.kind === 'synthesis' ? '全部前序结论已汇总，交付需求和功能清单。' : '创建会议保存后可读取。', hasNext: false, remainingItems: [], ...(active?.kind === 'synthesis' ? { artifacts: files } : {}) }), thinking: '' };
    }
    return { content: '核对已确认范围及验收。', thinking: '' };
  }));
  try {
    engine.start(); await until(() => state.status === 'concluding');
    assert.equal(candidates, 2); assert.equal(artifactVotes, 1);
    assert.equal(state.discussionItems!.at(-1)!.kind, 'synthesis'); assert.equal(state.discussionItems!.at(-1)!.status, 'completed');
    assert.equal(state.generatedAttachments!.length, 2); assert.equal(state.generatedAttachments![0].discussionItemId, state.discussionItems!.at(-1)!.id);
    assert.equal(state.discussionItems![0].result, '仅支持桌面端');
  } finally { engine.dispose(); }
});

test('missing final artifacts stay active while persistent rejection ends explicitly incomplete without approved files', async () => {
  for (const mode of ['missing', 'rejected'] as const) {
    const state = meeting(); state.discussionItems![1].status = 'completed'; state.discussionItems!.at(-1)!.status = 'active';
    let checked = false;
    const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
      const last = messages.at(-1)!.content;
      if (last.includes('逐一确认候选结论')) { checked = true; return { content: JSON.stringify({ agree: false, conclusion: '交付总结', reason: '需求未覆盖验收' }), thinking: '' }; }
      if (last.includes('所有在线角色已回应')) { if (mode === 'missing') checked = true; return { content: JSON.stringify({ consensus: true, item: state.discussionItems!.at(-1)!.title, conclusion: '交付总结', hasNext: false, remainingItems: [], ...(mode === 'rejected' ? { artifacts: files } : {}) }), thinking: '' }; }
      if (checked && mode === 'missing') queueMicrotask(() => engine.pause());
      return { content: '核对成果正文。', thinking: '' };
    }));
    try {
      engine.start(); await until(() => state.status === (mode === 'missing' ? 'paused' : 'completed'));
      assert.equal(state.generatedAttachments?.length ?? 0, 0);
      const final = state.discussionItems!.at(-1)!;
      if (mode === 'missing') assert.equal(final.status, 'active');
      else {
        assert.equal(final.status, 'incomplete');
        assert.ok(final.mergedItems?.some(record => /需求未覆盖验收/.test(record.rejectionReason ?? '')));
        assert.match(state.summary, /交付未完成/);
      }
    }
    finally { engine.dispose(); }
  }
});

test('cancelling during artifact review cannot persist stale files or a stale completed item', async () => {
  const state = meeting(); state.discussionItems![1].status = 'completed'; state.discussionItems!.at(-1)!.status = 'active';
  let reviewing = false; let release!: () => void;
  const engine = new MeetingEngine(state, options(async (_model, _key, messages) => {
    const last = messages.at(-1)!.content;
    if (last.includes('逐一确认候选结论')) { reviewing = true; await new Promise<void>(resolve => { release = resolve; }); return { content: JSON.stringify({ agree: true, conclusion: '交付总结' }), thinking: '' }; }
    if (last.includes('所有在线角色已回应')) return { content: JSON.stringify({ consensus: true, item: state.discussionItems!.at(-1)!.title, conclusion: '交付总结', artifacts: files, remainingItems: [] }), thinking: '' };
    return { content: '核对成果正文。', thinking: '' };
  }));
  try { engine.start(); await until(() => reviewing); engine.pause(); release(); await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(state.generatedAttachments?.length ?? 0, 0); assert.equal(state.discussionItems!.at(-1)!.status, 'active'); }
  finally { engine.dispose(); }
});

test('synthesis context includes all prior items and is explicitly allowed to summarize other subjects', () => {
  const state = meeting(); state.discussionItems![1].status = 'completed'; state.discussionItems!.at(-1)!.status = 'active';
  const text = buildContext(state, state.roleSnapshots[0], [])[0].content;
  assert.match(text, /允许引用、汇总全部前序事项/); assert.match(text, /形成桌面会议开发需求/); assert.match(text, /仅支持桌面端/); assert.match(text, /验收标准/);
});
