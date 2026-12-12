import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/main/store';
import { AppService } from '../src/main/service';
import { learningScope, learningEvidence, learningEvidenceForTarget, learningMessages, parseLearningLessons, makeLearningProposals, updateLearningTargets } from '../src/main/meeting-learning';
import type { AppState, Meeting, MeetingLearning } from '../src/shared/types';

const codec = { encrypt: (value: string) => Buffer.from(value).toString('base64'), decrypt: (value: string) => Buffer.from(value, 'base64').toString() };
function fixture() {
  const store = new Store(':memory:', codec);
  const state = store.getState();
  state.skills.push({ id: 'second', name: '额外技能', description: '', content: '保留原有检查。' });
  state.roles[0].skillIds = [state.skills[0].id, 'second'];
  state.roles[1].skillIds = [state.skills[0].id];
  state.roles[2].skillIds = ['second'];
  const meeting: Meeting = { id: 'meeting', title: '项目甲', goal: '', roleIds: state.roles.slice(0, 2).map(r => r.id), roleSnapshots: state.roles.slice(0, 2).map(r => ({ ...structuredClone(r), prompt: r.prompt + '\n[会议技能快照]\n混合正文', connection: 'online' })), attachments: [], messages: [{ id: 'host', kind: 'host', content: '本项目的交付必须先列出验收标准，再逐项验证。', thinking: '不应读取的私有推理', createdAt: 1 }], handQueue: [], clarification: null, decisions: [], summary: '纪要', summaries: ['纪要'], memory: '', status: 'completed', mode: 'live', turn: 1, pointer: 0, version: 1, coveredRoleIds: [], maxTurns: 40, limitMinutes: 30, createdAt: 1, updatedAt: 2, startedAt: 1, endedAt: 2 };
  state.meetings.push(meeting);
  return { store, state, meeting };
}
function proposal(state: AppState, meeting: Meeting, targetId = state.roles[0].id, kind: 'role' | 'skill' = 'role') {
  const targets = learningScope(state, meeting);
  const evidence = learningEvidence(meeting).flat();
  const optimizations = parseLearningLessons(JSON.stringify({ optimizations: [{ kind, targetId, optimizedPrompt: '保留现有职责；交付前列出验收标准并逐项验证。', reason: '发起人明确要求', evidence: [{ messageId: 'host', quote: '交付必须先列出验收标准' }] }] }), targets, evidence);
  return makeLearningProposals(optimizations, targets);
}
function run(state: AppState, meeting: Meeting) {
  const result: MeetingLearning = { id: 'run', status: 'ready', createdAt: 3, version: 1, proposals: [...proposal(state, meeting), ...proposal(state, meeting, 'second', 'skill')], progress: 1, total: 1 };
  meeting.learningRuns = [result];
  return result;
}

test('learning scope contains only participants and all snapshot skills, with shared skills deduplicated', () => {
  const { store, state, meeting } = fixture();
  try {
    state.roles[0].skillIds.push(state.skills[2].id);
    const targets = learningScope(state, meeting);
    assert.deepEqual(targets.filter(t => t.kind === 'role').map(t => t.targetId), meeting.roleIds);
    assert.deepEqual(targets.filter(t => t.kind === 'skill').map(t => t.targetId).sort(), [state.skills[0].id, 'second'].sort());
    assert.equal(targets[0].before, state.roles[0].prompt);
    assert.ok(!targets[0].before.includes('[会议技能快照]'));
  } finally { store.close(); }
});

test('evidence includes early corrections and excludes private reasoning, failed and interrupted output', () => {
  const { store, meeting } = fixture();
  try {
    for (let i = 0; i < 40; i++) meeting.messages.push({ id: `speech-${i}`, kind: 'speech', roleId: meeting.roleIds[0], content: '讨论'.repeat(400), createdAt: i + 2 });
    meeting.messages.push({ id: 'bad', kind: 'speech', content: '失败证据', failed: true, createdAt: 99 });
    meeting.messages.push({ id: 'partial', kind: 'speech', content: '中断证据', interrupted: true, createdAt: 100 });
    const chunks = learningEvidence(meeting);
    assert.ok(chunks.length > 1);
    assert.equal(chunks.flat()[0].messageId, 'host');
    assert.ok(!JSON.stringify(chunks).includes('私有推理'));
    assert.ok(!chunks.flat().some(e => ['bad', 'partial'].includes(e.messageId)));
  } finally { store.close(); }
});

test('target evidence samples its own speeches across the meeting and excludes unrelated skill speakers', () => {
  const { store, state, meeting } = fixture();
  try {
    const [first, second] = meeting.roleSnapshots;
    meeting.messages.push({ id: 'long-host', kind: 'host', content: '背景'.repeat(4_000), createdAt: 2 });
    meeting.messages.push({ id: 'early', kind: 'speech', roleId: first.id, content: '初期检查仍缺少验收步骤', createdAt: 3 });
    meeting.messages.push({ id: 'unrelated', kind: 'speech', roleId: second.id, content: '另一个角色独立的做法', createdAt: 4 });
    for (let i = 0; i < 20; i++) meeting.messages.push({ id: `middle-${i}`, kind: 'speech', roleId: first.id, content: `第${i}次检查：` + '具体讨论'.repeat(100), createdAt: i + 5 });
    meeting.messages.push({ id: 'late', kind: 'speech', roleId: first.id, content: '最终检查需要明确退出条件', createdAt: 26 });
    const evidence = learningEvidence(meeting).flat(), targets = learningScope(state, meeting);
    const roleEvidence = learningEvidenceForTarget(targets.find(t => t.kind === 'role' && t.targetId === first.id)!, evidence, meeting);
    assert.ok(roleEvidence.reduce((size, item) => size + item.content.length, 0) <= 6_000);
    assert.ok(roleEvidence.some(item => item.messageId === 'host'));
    assert.ok(roleEvidence.some(item => item.messageId === 'early'));
    assert.ok(roleEvidence.some(item => item.messageId === 'late'));
    assert.ok(!roleEvidence.some(item => item.messageId === 'unrelated'));
    const skillEvidence = learningEvidenceForTarget(targets.find(t => t.kind === 'skill' && t.targetId === 'second')!, evidence, meeting);
    assert.ok(skillEvidence.some(item => item.messageId === 'late'));
    assert.ok(!skillEvidence.some(item => item.messageId === 'unrelated'));
    const sharedEvidence = learningEvidenceForTarget(targets.find(t => t.kind === 'skill' && t.targetId === state.skills[0].id)!, evidence, meeting);
    assert.ok(sharedEvidence.some(item => item.messageId === 'unrelated'));
    const prompt = learningMessages(meeting, [targets[0]], roleEvidence)[0].content;
    assert.match(prompt, /实际发言.*现有提示词/);
    assert.match(prompt, /不足以归因/);
  } finally { store.close(); }
});

test('rejects unrelated targets, fabricated quotations, missing evidence and excessive output', () => {
  const { store, state, meeting } = fixture();
  try {
    const targets = learningScope(state, meeting), evidence = learningEvidence(meeting).flat();
    const base = { kind: 'role', targetId: state.roles[0].id, optimizedPrompt: '经验', reason: '依据', evidence: [{ messageId: 'host', quote: '交付必须先列出验收标准' }] };
    assert.throws(() => parseLearningLessons(JSON.stringify({ optimizations: [{ ...base, targetId: state.roles[2].id }] }), targets, evidence), /优化目标不在本场参会角色及关联技能范围内/);
    assert.throws(() => parseLearningLessons(JSON.stringify({ optimizations: [{ ...base, evidence: [] }] }), targets, evidence), /优化建议缺少有效来源/);
    assert.throws(() => parseLearningLessons(JSON.stringify({ optimizations: [{ ...base, evidence: [{ messageId: 'host', quote: '从未说过的话' }] }] }), targets, evidence), /优化引文不匹配.*host/);
    assert.throws(() => parseLearningLessons(JSON.stringify({ optimizations: [{ ...base, optimizedPrompt: 'x'.repeat(40_001) }] }), targets, evidence), /优化建议内容或长度无效/);
    assert.deepEqual(parseLearningLessons('{"optimizations":[]}', targets, evidence), []);
  } finally { store.close(); }
});

test('selective application preserves unrelated prompts, metadata and meeting snapshots; rollback restores content', () => {
  const { store, state, meeting } = fixture();
  try {
    const result = run(state, meeting), outside = structuredClone(state.roles[2]), snapshots = structuredClone(meeting.roleSnapshots);
    updateLearningTargets(state, meeting, result.id, result.proposals.map(p => p.id));
    assert.equal(state.roles[0].prompt, result.proposals[0].after);
    assert.equal(state.skills.find(s => s.id === 'second')!.content, result.proposals[1].after);
    assert.ok(!state.roles[0].prompt.includes('会后经验'));
    assert.ok(!state.roles[0].prompt.includes('会议案例'));
    assert.ok(!state.skills.find(s => s.id === 'second')!.content.includes('会后经验'));
    assert.ok(!state.skills.find(s => s.id === 'second')!.content.includes('会议案例'));
    assert.deepEqual(state.roles[2], outside);
    assert.deepEqual(meeting.roleSnapshots, snapshots);
    assert.equal(state.roles[0].learningBase, result.proposals[0].before);
    assert.throws(() => updateLearningTargets(state, meeting, result.id, [result.proposals[0].id]));
    updateLearningTargets(state, meeting, result.id, result.proposals.map(p => p.id), true);
    assert.equal(state.roles[0].prompt, result.proposals[0].before);
    assert.equal(result.proposals[0].status, 'reverted');
  } finally { store.close(); }
});

test('edited optimization content applies atomically and can be reverted', () => {
  const { store, state, meeting } = fixture();
  try {
    const result = run(state, meeting), [role, skill] = result.proposals;
    const original = JSON.stringify(state);
    assert.throws(() => updateLearningTargets(state, meeting, result.id, [role.id], false, [{ id: skill.id, after: '未选择' }]), /未选择/);
    assert.throws(() => updateLearningTargets(state, meeting, result.id, [role.id, skill.id], false, [{ id: role.id, after: '用户调整后的内容' }, { id: skill.id, after: '' }]), /无效/);
    assert.throws(() => updateLearningTargets(state, meeting, result.id, [role.id], false, [{ id: role.id, after: '新增会后经验' }]), /不得包含会后经验/);
    assert.equal(JSON.stringify(state), original);
    const edited = role.before + '\n用户调整后的内容';
    updateLearningTargets(state, meeting, result.id, [role.id], false, [{ id: role.id, after: edited }]);
    assert.equal(state.roles[0].prompt, edited);
    assert.equal(role.after, edited);
    updateLearningTargets(state, meeting, result.id, [role.id], true);
    assert.equal(state.roles[0].prompt, role.before);
  } finally { store.close(); }
});

test('batch conflict or invalid selection changes nothing, and rollback never overwrites subsequent edits', () => {
  const { store, state, meeting } = fixture();
  try {
    const result = run(state, meeting);
    state.skills.find(s => s.id === 'second')!.content = '手工编辑';
    const before = JSON.stringify(state);
    assert.throws(() => updateLearningTargets(state, meeting, result.id, result.proposals.map(p => p.id)), /已修改|冲突/);
    assert.equal(JSON.stringify(state), before);
    assert.throws(() => updateLearningTargets(state, meeting, result.id, [result.proposals[0].id, 'fake']));
    assert.equal(JSON.stringify(state), before);
    updateLearningTargets(state, meeting, result.id, [result.proposals[0].id]);
    state.roles[0].prompt += '\n新的手动约束';
    assert.throws(() => updateLearningTargets(state, meeting, result.id, [result.proposals[0].id], true), /已修改|冲突/);
  } finally { store.close(); }
});

test('learning history survives persistence, and client saves cannot erase the clean export baseline', async () => {
  const { store, state, meeting } = fixture();
  const result = run(state, meeting);
  updateLearningTargets(state, meeting, result.id, [result.proposals[0].id]);
  store.saveState(state);
  const service = new AppService(store);
  try {
    const role = service.getState().roles[0];
    const clean = role.learningBase;
    delete role.learningBase;
    role.prompt += '\n手动编辑';
    await service.command({ type: 'role.save', role });
    assert.equal(service.getState().roles[0].learningBase, clean);
    assert.equal(store.getState().meetings[0].learningRuns![0].proposals[0].status, 'applied');
  } finally { service.dispose(); store.close(); }
});
import { MeetingEngine } from '../src/main/engine';
import { ProviderError } from '../src/main/provider';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3_000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('condition timed out'); await new Promise(resolve => setTimeout(resolve, 2)); }
}
function liveService(completion: ConstructorParameters<typeof AppService>[1], configure?: (state: AppState, meeting: Meeting, keys: Map<string, string>) => void) {
  const { store, state, meeting } = fixture();
  state.models.push({ id: 'model', name: '测试模型', model: 'mock', baseUrl: 'https://unused.test/v1', hasKey: true });
  state.settings.defaultModelId = 'model';
  meeting.roleSnapshots.forEach(role => { role.modelId = 'model'; });
  const keys = new Map([['model', 'test-key']]);
  configure?.(state, meeting, keys); store.saveState(state);
  store.saveModelSettings(state.models, state.settings.defaultModelId, keys);
  const service = new AppService(store, completion);
  return { store, service, meetingId: meeting.id };
}
const validResponse = (targetId: string, kind = 'role') => ({ content: JSON.stringify({ optimizations: [{ kind, targetId, optimizedPrompt: '保留现有职责；交付前列出验收标准并逐项验证。', reason: '发起人的明确要求', evidence: [{ messageId: 'host', quote: '交付必须先列出验收标准' }] }] }), thinking: '' });

test('service generates drafts without writing prompts, and can selectively apply and revert through commands', async () => {
  let requests = 0;
  const { store, service, meetingId } = liveService(async (_model, _key, messages) => {
    requests++;
    const context = JSON.parse(messages[1].content);
    assert.ok(context.target);
    if (context.target.kind === 'skill') return { content: '{"optimizations":[]}', thinking: '' };
    return validResponse(context.target.targetId, context.target.kind);
  });
  try {
    const before = service.getState();
    await service.command({ type: 'meeting.learning.generate', id: meetingId });
    await until(() => service.getState().meetings[0].learningRuns?.[0].status === 'ready');
    const state = service.getState(), result = state.meetings[0].learningRuns![0];
    assert.equal(requests, 4);
    assert.deepEqual(state.roles, before.roles);
    assert.equal(result.proposals.length, 2);
    assert.ok(result.tasks?.every(task => task.evidence?.some(source => source.messageId === 'host')));
    assert.ok(result.tasks?.every(task => task.modelName === '测试模型'));
    await service.command({ type: 'meeting.learning.apply', id: meetingId, runId: result.id, proposalIds: [result.proposals[0].id] });
    assert.equal(service.getState().roles.find(role => role.id === result.proposals[0].targetId)!.prompt, result.proposals[0].after);
    assert.ok(!service.getState().roles.find(role => role.id === result.proposals[0].targetId)!.prompt.includes('会后经验'));
    assert.ok(!service.getState().roles.find(role => role.id === result.proposals[0].targetId)!.prompt.includes('会议案例'));
    await service.command({ type: 'meeting.learning.revert', id: meetingId, runId: result.id, proposalIds: [result.proposals[0].id] });
    assert.equal(service.getState().roles.find(role => role.id === result.proposals[0].targetId)!.prompt, result.proposals[0].before);
  } finally { service.dispose(); store.close(); }
});

test('role and skill learning tasks prefer the configured models of their associated roles', async () => {
  const calls = new Map<string, string>();
  let firstRoleId = '', secondRoleId = '', sharedSkillId = '';
  const { store, service, meetingId } = liveService(async (model, _key, messages) => {
    const { target } = JSON.parse(messages[1].content);
    calls.set(`${target.kind}:${target.targetId}`, model.id);
    return { content: '{"optimizations":[]}', thinking: '' };
  }, (state, meeting, keys) => {
    [firstRoleId, secondRoleId] = meeting.roleIds;
    sharedSkillId = state.skills[0].id;
    state.models.push(
      { ...state.models.at(-1)!, id: 'role-model-a', name: '角色模型 A', model: 'mock-a' },
      { ...state.models.at(-1)!, id: 'role-model-b', name: '角色模型 B', model: 'mock-b' },
    );
    meeting.roleSnapshots[0].modelId = 'role-model-a';
    meeting.roleSnapshots[1].modelId = 'role-model-b';
    keys.set('role-model-a', 'test-key-a');
    keys.set('role-model-b', 'test-key-b');
  });
  try {
    await service.command({ type: 'meeting.learning.generate', id: meetingId });
    await until(() => service.getState().meetings[0].learningRuns?.[0].status === 'ready');
    assert.equal(calls.get(`role:${firstRoleId}`), 'role-model-a');
    assert.equal(calls.get(`role:${secondRoleId}`), 'role-model-b');
    assert.equal(calls.get(`skill:${sharedSkillId}`), 'role-model-a');
  } finally { service.dispose(); store.close(); }
});

test('independent targets use at most two models concurrently and only the failed target is retried', async () => {
  const calls: { targetId: string; modelId: string }[] = [];
  let active = 0, peak = 0, fail!: () => void;
  let firstTarget = '', secondTarget = '';
  const { store, service, meetingId } = liveService(async (model, _key, messages) => {
    const { target, evidence } = JSON.parse(messages[1].content);
    calls.push({ targetId: target.targetId, modelId: model.id });
    assert.ok(target);
    assert.ok(target.existingPrompt.length <= 4_000);
    assert.ok(evidence.reduce((n: number, item: { content: string }) => n + item.content.length, 0) <= 6_000);
    peak = Math.max(peak, ++active);
    try {
      if (target.targetId === firstTarget && model.id === 'model') await new Promise((_, reject) => { fail = () => reject(new ProviderError('TIMEOUT', 'first-token')); });
      if ([firstTarget, secondTarget].includes(target.targetId)) return validResponse(target.targetId, target.kind);
      return { content: '{"optimizations":[]}', thinking: '' };
    } finally { active--; }
  }, (state, meeting, keys) => {
    [firstTarget, secondTarget] = meeting.roleIds;
    state.models.push({ ...state.models.at(-1)!, id: 'backup', name: '备用模型', model: 'mock-2' });
    meeting.roleSnapshots[1].modelId = 'backup';
    keys.set('backup', 'test-backup-key');
  });
  const current = () => service.getState().meetings[0].learningRuns![0];
  try {
    await service.command({ type: 'meeting.learning.generate', id: meetingId });
    await until(() => !!fail && current().proposals.some(item => item.targetId === secondTarget));
    assert.equal(current().status, 'generating');
    assert.equal(peak, 2);
    assert.deepEqual(calls.slice(0, 2), [{ targetId: firstTarget, modelId: 'model' }, { targetId: secondTarget, modelId: 'backup' }]);
    const success = current().proposals.find(item => item.targetId === secondTarget)!;
    await service.command({ type: 'meeting.learning.apply', id: meetingId, runId: current().id, proposalIds: [success.id] });
    fail();
    await until(() => current().status !== 'generating');
    const failed = current().tasks!.find(item => item.targetId === firstTarget)!;
    assert.equal(current().status, 'partial');
    assert.equal(failed.status, 'failed');
    assert.ok(failed.evidence?.some(source => source.messageId === 'host'));
    assert.equal(failed.modelName, '测试模型');
    assert.equal(failed.timeoutPhase, 'first-token');
    const count = calls.length;
    await service.command({ type: 'meeting.learning.retry', id: meetingId, runId: current().id, taskId: failed.id });
    await until(() => current().status === 'ready');
    assert.deepEqual(calls.slice(count), [{ targetId: firstTarget, modelId: 'backup' }]);
    assert.equal(current().tasks!.find(item => item.targetId === firstTarget)!.modelName, '备用模型');
    assert.equal(current().proposals.find(item => item.id === success.id)?.status, 'applied');
    assert.equal(current().proposals.find(item => item.targetId === firstTarget)?.status, 'draft');
  } finally { fail?.(); service.dispose(); store.close(); }
});


test('a retry waits in the queue when all learning slots are occupied', async () => {
  let retryMeetingId = '';
  let retryTaskId = '';
  let calls = 0;
  const gates: (() => void)[] = [];
  const { store, service, meetingId } = liveService(async () => {
    calls++;
    if (calls <= 2) await new Promise<void>(resolve => gates.push(resolve));
    return { content: '{"optimizations":[]}', thinking: '' };
  }, (state, meeting) => {
    meeting.roleSnapshots = [{ ...meeting.roleSnapshots[0], skillIds: [] }];
    meeting.roleIds = [meeting.roleSnapshots[0].id];
    const prepare = (id: string) => {
      const copy = structuredClone(meeting);
      copy.id = id;
      copy.title = id;
      return copy;
    };
    const second = prepare('meeting-2');
    const third = prepare('meeting-3');
    retryMeetingId = third.id;
    const target = third.roleSnapshots[0];
    third.learningRuns = [{ id: 'retry-run', status: 'partial', createdAt: 3, version: third.version, proposals: [], progress: 0, total: 1, tasks: [{ id: 'retry-task', kind: 'role', targetId: target.id, name: target.name, status: 'failed', error: '上次超时' }] }];
    retryTaskId = 'retry-task';
    state.meetings.push(second, third);
  });
  try {
    await service.command({ type: 'meeting.learning.generate', id: meetingId });
    await service.command({ type: 'meeting.learning.generate', id: 'meeting-2' });
    await until(() => gates.length === 2);

    const queued = await service.command({ type: 'meeting.learning.retry', id: retryMeetingId, runId: 'retry-run', taskId: retryTaskId });
    const queuedRun = queued.meetings.find(item => item.id === retryMeetingId)!.learningRuns![0];
    assert.equal(queuedRun.status, 'generating');
    assert.equal(queuedRun.tasks![0].status, 'pending');
    assert.equal(calls, 2);

    gates.splice(0).forEach(release => release());
    await until(() => calls === 3 && service.getState().meetings.find(item => item.id === retryMeetingId)!.learningRuns![0].status === 'ready');
    assert.equal(service.getState().meetings.find(item => item.id === retryMeetingId)!.learningRuns![0].tasks![0].status, 'ready');
  } finally { service.dispose(); store.close(); }
});

test('a failed learning request leaves the completed meeting and its prompts intact', async () => {
  const { store, service, meetingId } = liveService(async () => { throw new ProviderError('AUTH'); });
  try {
    const before = service.getState();
    await service.command({ type: 'meeting.learning.generate', id: meetingId });
    await until(() => service.getState().meetings[0].learningRuns?.[0].status === 'failed');
    const state = service.getState();
    assert.equal(state.meetings[0].status, 'completed');
    assert.equal(state.meetings[0].summary, before.meetings[0].summary);
    assert.deepEqual(state.roles, before.roles);
    assert.match(state.meetings[0].learningRuns![0].error!, /认证失败/);
  } finally { service.dispose(); store.close(); }
});

for (const action of ['meeting.learning.cancel', 'meeting.continue', 'meeting.restart', 'meeting.delete'] as const) {
  test(`${action} invalidates a late learning completion`, async () => {
    const pending: { signal: AbortSignal; resolve: (value: ReturnType<typeof validResponse>) => void }[] = [];
    const { store, service, meetingId } = liveService(async (_model, _key, _messages, options) => {
      return new Promise(resolve => { pending.push({ signal: options.signal, resolve }); });
    });
    try {
      const role = service.getState().roles[0];
      await service.command({ type: 'meeting.learning.generate', id: meetingId });
      if (action === 'meeting.continue' || action === 'meeting.restart') {
        // Keep the newly resumed engine local to this test; no external request is allowed.
        const internal = (service as unknown as { state: AppState }).state;
        internal.meetings[0].mode = 'demo';
      }
      await service.command({ type: action, id: meetingId });
      assert.ok(pending.length > 0 && pending.every(request => request.signal.aborted));
      for (const request of pending) request.resolve(validResponse(role.id));
      await new Promise(done => setTimeout(done, 5));
      assert.equal(service.getState().roles[0].prompt, role.prompt);
      if (action !== 'meeting.delete') assert.equal(service.getState().meetings[0].learningRuns![0].status, 'cancelled');
    } finally { service.dispose(); store.close(); }
  });
}

test('store failure rolls back the entire selected application in memory as well as SQLite', async () => {
  const { store, state, meeting } = fixture();
  const result = run(state, meeting);
  store.saveState(state);
  const service = new AppService(store);
  const save = store.saveState.bind(store);
  try {
    const before = service.getState();
    store.saveState = () => { throw new Error('simulated disk failure'); };
    await assert.rejects(service.command({ type: 'meeting.learning.apply', id: meeting.id, runId: result.id, proposalIds: result.proposals.map(item => item.id) }), /disk failure/);
    assert.deepEqual(service.getState(), before);
    assert.deepEqual(store.getState().meetings[0].learningRuns, before.meetings[0].learningRuns);
  } finally { store.saveState = save; service.dispose(); store.close(); }
});

test('competing meetings cannot overwrite an already updated shared skill', () => {
  const { store, state, meeting } = fixture();
  try {
    const first = run(state, meeting), secondMeeting = structuredClone(meeting);
    secondMeeting.id = 'other'; state.meetings.push(secondMeeting);
    const second = secondMeeting.learningRuns![0]; second.id = 'other-run';
    updateLearningTargets(state, meeting, first.id, [first.proposals[1].id]);
    assert.throws(() => updateLearningTargets(state, secondMeeting, second.id, [second.proposals[1].id]), /冲突/);
  } finally { store.close(); }
});

test('on restart interrupted learning is recoverable and applied history is preserved', () => {
  const { store, state, meeting } = fixture();
  const first = run(state, meeting);
  updateLearningTargets(state, meeting, first.id, [first.proposals[0].id]);
  meeting.learningRuns!.push({ id: 'interrupted', status: 'generating', createdAt: 4, version: 1, proposals: [], progress: 0, total: 2 });
  store.saveState(state);
  const service = new AppService(store);
  try {
    const runs = service.getState().meetings[0].learningRuns!;
    assert.equal(runs[0].proposals[0].status, 'applied');
    assert.equal(runs[1].status, 'cancelled');
    assert.match(runs[1].error!, /重启/);
  } finally { service.dispose(); store.close(); }
});

test('completion callback fires for model or fallback summary and callback failure does not undo completion', async () => {
  for (const success of [true, false]) {
    const { store, meeting } = fixture(); meeting.status = 'paused';
    let completed = 0;
    const engine = new MeetingEngine(meeting, {
      getModel: () => ({ id: 'mock', name: 'mock', model: 'mock', baseUrl: 'https://unused.test/v1', hasKey: true }), getKey: () => 'test-key', getSkills: () => [], onChange() {},
      completion: async () => { if (!success) throw new ProviderError('NETWORK'); return { content: '成功纪要', thinking: '' }; },
      onCompleted: () => { completed++; throw new Error('learning failure'); },
    });
    try {
      engine.end(); await until(() => meeting.status !== 'concluding');
      assert.equal(meeting.status, 'completed');
      assert.equal(completed, 1);
      if (!success) assert.match(meeting.summary, /本地记录/);
    } finally { engine.dispose(); store.close(); }
  }
});

test('demo meetings automatically skip learning without fabricating professional improvements', async () => {
  const { store, state, meeting } = fixture(); meeting.status = 'paused'; meeting.mode = 'demo';
  store.saveState(state);
  const service = new AppService(store, async () => { throw new Error('must not call a model'); });
  try {
    await service.command({ type: 'meeting.end', id: meeting.id });
    await until(() => service.getState().meetings[0].status === 'completed');
    assert.equal(service.getState().meetings[0].learningRuns![0].status, 'skipped');
    assert.deepEqual(service.getState().roles, store.getState().roles);
  } finally { service.dispose(); store.close(); }
});

test('bundled export uses clean prompt baselines and omits learned records and model secrets', () => {
  const directory = mkdtempSync(join(tmpdir(), 'roundtable-learning-export-'));
  const { store: fixtureStore, state, meeting } = fixture();
  fixtureStore.close();
  const result = run(state, meeting);
  updateLearningTargets(state, meeting, result.id, result.proposals.map(item => item.id));
  mkdirSync(join(directory, 'scripts')); mkdirSync(join(directory, 'data'));
  const store = new Store(join(directory, 'data', 'roundtable.sqlite'), codec);
  try {
    store.saveState(state);
    store.saveModelSettings([{ id: 'model', name: 'Private', model: 'never-export-this-model', baseUrl: 'https://unused.test/v1', hasKey: true }], 'model', new Map([['model', 'never-export-this-key']]));
    copyFileSync('scripts/export-bundled-config.mjs', join(directory, 'scripts', 'export-bundled-config.mjs'));
    execFileSync(process.execPath, [join(directory, 'scripts', 'export-bundled-config.mjs')], { env: { ...process.env, ROUNDTABLE_DATA_DIR: join(directory, 'data') } });
    const json = readFileSync(join(directory, 'dist', 'seed', 'bundled-config.json'), 'utf8'), exported = JSON.parse(json);
    assert.equal(exported.roles.find((role: { id: string }) => role.id === result.proposals[0].targetId).prompt, result.proposals[0].before);
    assert.equal(exported.skills.find((skill: { id: string }) => skill.id === 'second').content, result.proposals[1].before);
    assert.ok(!json.includes('会后经验'));
    assert.ok(!json.includes('never-export-this'));
    assert.ok(!json.includes('learningRuns'));
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});


test('new meetings use applied full prompt replacements without appending meeting cases', async () => {
  const { store, state, meeting } = fixture();
  const result = run(state, meeting);
  updateLearningTargets(state, meeting, result.id, result.proposals.map(item => item.id));
  store.saveState(state);
  const service = new AppService(store);
  try {
    const createdState = await service.command({ type: 'meeting.create', title: '提示词替换验证', goal: '验证新会议读取已应用的完整提示词', roleIds: meeting.roleIds, attachments: [], maxTurns: 40, limitMinutes: 30, mode: 'demo' });
    const created = createdState.meetings.find(item => item.id !== meeting.id)!;
    const snapshot = created.roleSnapshots.find(role => role.id === state.roles[0].id)!;
    assert.ok(snapshot.prompt.includes(result.proposals[0].after));
    assert.ok(!snapshot.prompt.includes('会后经验'));
    assert.ok(!snapshot.prompt.includes('会议案例'));
    assert.deepEqual(createdState.meetings.find(item => item.id === meeting.id)!.roleSnapshots, meeting.roleSnapshots);
  } finally { service.dispose(); store.close(); }
});


