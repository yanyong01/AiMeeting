import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/main/store';
import { AppService } from '../src/main/service';
import { DEFAULT_MEETING_GLOBAL_PROMPT, DEFAULT_ROLES, DEFAULT_SKILLS } from '../src/shared/defaults';

const codec = { encrypt: (s: string) => Buffer.from(s).toString('base64'), decrypt: (s: string) => Buffer.from(s, 'base64').toString() };
test('store persists separate secrets and isolates returned snapshots', () => {
  const store = new Store(':memory:', codec);
  try {
    const state = store.getState();
    state.models.push({ id: "model'; DROP TABLE entities;--", name: 'test', model: 'x', baseUrl: 'https://example.test/v1', hasKey: false });
    store.saveModelSettings(state.models, '', new Map([[state.models[0].id, 'private-key']]));
    const next = store.getState();
    assert.equal(next.models[0].hasKey, true);
    assert.equal(store.getKey(next.models[0].id), 'private-key');
    assert.ok(!JSON.stringify(next).includes('private-key'));
    next.roles[0].name = 'mutated';
    assert.notEqual(store.getState().roles[0].name, 'mutated');
    store.saveModelSettings([], '');
    assert.equal(store.getKey(next.models[0].id), '');
  } finally { store.close(); }
});

test('fresh stores can seed bundled roles, skills and meeting prompts', () => {
  const store = new Store(':memory:', codec, {
    roles: [{ id: 'bundled-role', name: '内置角色', title: '项目负责人', description: '随包提供', avatar: '内', color: 'sage', prompt: '内置角色提示词', skillIds: ['bundled-skill'], modelId: '' }],
    skills: [{ id: 'bundled-skill', name: '内置技能', description: '随包提供', content: '内置技能提示词' }],
    settings: { defaultMeetingGlobalPrompt: '随包会议提示词' },
  });
  try {
    const state = store.getState();
    assert.equal(state.roles[0].prompt, '内置角色提示词');
    assert.equal(state.skills[0].content, '内置技能提示词');
    assert.equal(state.settings.defaultMeetingGlobalPrompt, '随包会议提示词');
    assert.equal(state.models.length, 0);
    assert.equal(state.meetings.length, 0);
  } finally { store.close(); }
});

test('packaged stores sync bundled prompts over untouched source defaults', () => {
  const directory = mkdtempSync(join(tmpdir(), 'roundtable-bundled-prompts-'));
  const file = join(directory, 'state.sqlite');
  let store = new Store(file, codec);
  store.close();
  store = new Store(file, codec, {
    roles: [{ ...DEFAULT_ROLES[1], prompt: '开发版架构师提示词' }, { id: 'bundled-role', name: '新增角色', title: '新增', description: '新增', avatar: '新', color: 'sage', prompt: '新增角色提示词', skillIds: [], modelId: '' }],
    skills: [{ ...DEFAULT_SKILLS[1], content: '开发版系统设计提示词' }, { id: 'bundled-skill', name: '新增技能', description: '新增', content: '新增技能提示词' }],
    settings: { defaultMeetingGlobalPrompt: '开发版会议提示词' },
  });
  try {
    const state = store.getState();
    assert.equal(state.roles.find(role => role.id === DEFAULT_ROLES[1].id)?.prompt, '开发版架构师提示词');
    assert.equal(state.roles.find(role => role.id === 'bundled-role')?.prompt, '新增角色提示词');
    assert.equal(state.skills.find(skill => skill.id === DEFAULT_SKILLS[1].id)?.content, '开发版系统设计提示词');
    assert.equal(state.skills.find(skill => skill.id === 'bundled-skill')?.content, '新增技能提示词');
    assert.equal(state.settings.defaultMeetingGlobalPrompt, '开发版会议提示词');
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('default roles have their dedicated skills after service initialization', () => {
  const store = new Store(':memory:', codec);
  const service = new AppService(store);
  try {
    const state = service.getState();
    for (const [roleId, skillId] of [['product', 'requirements'], ['architect', 'architecture'], ['frontend', 'frontend'], ['backend', 'backend'], ['qa', 'testing'], ['security', 'security']] as const) {
      assert.ok(state.skills.some(skill => skill.id === skillId));
      assert.ok(state.roles.find(role => role.id === roleId)?.skillIds.includes(skillId));
    }
  } finally { service.dispose(); store.close(); }
});

test('new meetings use the shared default global prompt when none is provided', async () => {
  const store = new Store(':memory:', codec);
  const service = new AppService(store);
  try {
    const state = await service.command({ type: 'meeting.create', title: '默认提示词', goal: '验证默认会议规则', roleIds: ['product', 'architect'], attachments: [], maxTurns: 1, limitMinutes: 30, mode: 'demo' });
    assert.equal(state.meetings[0].globalPrompt, DEFAULT_MEETING_GLOBAL_PROMPT);
  } finally { service.dispose(); store.close(); }
});

test('new meetings default to 60 minutes and keep an explicit 30-minute limit', async () => {
  for (const limitMinutes of [undefined, 30]) {
    const store = new Store(':memory:', codec);
    const service = new AppService(store);
    try {
      const state = await service.command({ type: 'meeting.create', title: '时长上限', goal: '验证新会议时长', roleIds: ['product', 'architect'], attachments: [], maxTurns: 1, mode: 'demo', ...(limitMinutes === undefined ? {} : { limitMinutes }) });
      assert.equal(state.meetings[0].limitMinutes, limitMinutes ?? 60);
      assert.equal(store.getState().meetings[0].limitMinutes, limitMinutes ?? 60);
    } finally { service.dispose(); store.close(); }
  }
});

test('service rejects invalid renderer commands without partial writes', async () => {
  const store = new Store(':memory:', codec);
  const service = new AppService(store);
  try {
    const before = service.getState();
    await assert.rejects(service.command({ type: 'meeting.create', title: 'x', goal: 'y', roleIds: ['product', 'product'], attachments: [], maxTurns: 40, limitMinutes: 30, mode: 'demo' }));
    await assert.rejects(service.command({ type: 'settings.save', settings: { ...before.settings, maxConcurrentMeetings: 0 } }));
    await assert.rejects(service.command({ type: 'unknown' } as never));
    assert.equal(service.getState().meetings.length, 0);
    assert.deepEqual(service.getState().settings, before.settings);
  } finally { service.dispose(); store.close(); }
});
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

test('saved meeting global prompt becomes the persistent default without changing existing meetings', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'roundtable-global-prompt-'));
  const file = join(directory, 'state.sqlite');
  let store = new Store(file, codec);
  let service = new AppService(store);
  try {
    await service.command({ type: 'settings.save', settings: { ...service.getState().settings, defaultMeetingGlobalPrompt: '第一版全局提示词' } });
    const first = await service.command({ type: 'meeting.create', title: '第一次会议', goal: '验证提示词快照', roleIds: ['product', 'architect'], attachments: [], maxTurns: 1, limitMinutes: 30, mode: 'demo' });
    const firstId = first.meetings[0].id;
    assert.equal(first.meetings[0].globalPrompt, '第一版全局提示词');

    await service.command({ type: 'settings.save', settings: { ...service.getState().settings, defaultMeetingGlobalPrompt: '第二版全局提示词' } });
    assert.equal(service.getState().meetings.find(meeting => meeting.id === firstId)?.globalPrompt, '第一版全局提示词');
    service.dispose();
    store.close();

    store = new Store(file, codec);
    service = new AppService(store);
    assert.equal(service.getState().settings.defaultMeetingGlobalPrompt, '第二版全局提示词');
    const second = await service.command({ type: 'meeting.create', title: '第二次会议', goal: '验证重启后的默认值', roleIds: ['product', 'architect'], attachments: [], maxTurns: 1, limitMinutes: 30, mode: 'demo' });
    assert.equal(second.meetings.find(meeting => meeting.title === '第二次会议')?.globalPrompt, '第二版全局提示词');
    assert.equal(second.meetings.find(meeting => meeting.id === firstId)?.globalPrompt, '第一版全局提示词');
  } finally {
    service.dispose();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('legacy settings receive the built-in meeting prompt and invalid prompt updates are rejected atomically', async () => {
  const store = new Store(':memory:', codec);
  const legacy = store.getState();
  delete (legacy.settings as Partial<typeof legacy.settings>).defaultMeetingGlobalPrompt;
  store.saveState(legacy);
  const service = new AppService(store);
  try {
    assert.equal(service.getState().settings.defaultMeetingGlobalPrompt, DEFAULT_MEETING_GLOBAL_PROMPT);
    const before = service.getState().settings;
    await assert.rejects(service.command({ type: 'settings.save', settings: { ...before, defaultMeetingGlobalPrompt: 'x'.repeat(20_001) } }));
    assert.deepEqual(service.getState().settings, before);
  } finally { service.dispose(); store.close(); }
});

test('disk stores round-trip encrypted .env credentials, entity updates and soft deletion', () => {
  const directory = mkdtempSync(join(tmpdir(), 'roundtable-store-'));
  const file = join(directory, 'state.sqlite');
  const key = randomBytes(32);
  const secureCodec = {
    encrypt(s: string) { const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, iv); return Buffer.concat([iv, cipher.update(s), cipher.final(), cipher.getAuthTag()]).toString('base64'); },
    decrypt(s: string) { const bytes = Buffer.from(s, 'base64'); const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); decipher.setAuthTag(bytes.subarray(-16)); return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString(); }
  };
  let store = new Store(file, secureCodec);
  try {
    const state = store.getState();
    state.models.push({ id: 'disk', name: 'Disk', baseUrl: 'https://example.test/v1', model: 'disk', hasKey: true });
    store.saveModelSettings(state.models, '', new Map([['disk', 'never-return-this-api-key']]));
    state.roles[0].name = '持久角色';
    state.skills = [];
    store.saveState(state); store.close();
    for (const name of readdirSync(directory)) assert.ok(!readFileSync(join(directory, name)).includes(Buffer.from('never-return-this-api-key')));
    store = new Store(file, secureCodec);
    assert.equal(store.getKey('disk'), 'never-return-this-api-key');
    assert.ok(store.getState().roles.some(role => role.name === '持久角色'));
    assert.deepEqual(store.getState().skills, []);
    assert.ok(!JSON.stringify(store.getState()).includes('never-return-this-api-key'));
  } finally {
    store.close();
    assert.ok(directory.startsWith(join(tmpdir(), 'roundtable-store-')));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('restart pauses unfinished meetings, clears streams and preserves unresolved clarification', async () => {
  const store = new Store(':memory:', codec);
  let service = new AppService(store);
  try {
    await service.command({ type: 'meeting.create', title: '恢复会议', goal: '验证重启', roleIds: ['product', 'architect'], attachments: [], maxTurns: 40, limitMinutes: 30, mode: 'demo' });
    service.dispose();
    const saved = store.getState();
    saved.meetings[0].status = 'concluding'; saved.meetings[0].autoEndAt = Date.now() + 15_000;
    saved.meetings[0].messages.push({ id: 'stream', content: 'partial', streaming: true, kind: 'speech', createdAt: 1 });
    saved.meetings[0].clarification = { id: 'clarify', roleId: 'product', question: 'pending?', context: '', options: [] };
    store.saveState(saved);
    service = new AppService(store);
    const recovered = service.getState().meetings[0];
    assert.equal(recovered.status, 'paused'); assert.equal(recovered.autoEndAt, undefined);
    assert.ok(recovered.messages.every(message => !message.streaming)); assert.equal(recovered.clarification?.id, 'clarify');
    await assert.rejects(service.command({ type: 'meeting.resume', id: recovered.id }), /澄清/);
  } finally { service.dispose(); store.close(); }
});

test('restart cancels unfinished attachment briefing instead of preserving streaming state', async () => {
  const store = new Store(':memory:', codec);
  let service = new AppService(store);
  try {
    const created = await service.command({ type: 'meeting.create', title: '解析恢复', goal: '验证附件解析恢复', roleIds: ['product', 'architect'], attachments: [{ id: 'brief', name: '需求.md', size: 10, kind: 'md', text: '需求正文' }], maxTurns: 1, limitMinutes: 30, mode: 'demo' });
    service.dispose();
    const saved = store.getState();
    const meeting = saved.meetings.find(value => value.id === created.meetings[0].id)!;
    meeting.status = 'running';
    meeting.briefingStatus = 'streaming';
    meeting.briefingProgress = { current: 1, total: 2, fileName: '需求.md' };
    meeting.briefingFiles = [{ attachmentId: 'brief', name: '需求.md', status: 'streaming', content: '部分结果' }];
    store.saveState(saved);
    service = new AppService(store);
    const recovered = service.getState().meetings.find(value => value.id === meeting.id)!;
    assert.equal(recovered.status, 'paused');
    assert.equal(recovered.briefingStatus, 'cancelled');
    assert.equal(recovered.briefingProgress, undefined);
    assert.equal(recovered.briefingFiles?.[0]?.status, 'cancelled');
    assert.match(recovered.briefingError ?? '', /应用已重启/);
  } finally { service.dispose(); store.close(); }
});

test('meeting capacity, frozen role order, subscriptions and independent records', async () => {
  const store = new Store(':memory:', codec); const service = new AppService(store);
  try {
    await service.command({ type: 'settings.save', settings: { ...service.getState().settings, defaultModelId: '', demoMode: true, maxConcurrentMeetings: 1 } });
    const state = await service.command({ type: 'meeting.create', title: 'FIRST', goal: 'first context', roleIds: ['architect', 'product'], attachments: [], maxTurns: 40, limitMinutes: 30, mode: 'demo' });
    const id = state.meetings[0].id;
    assert.deepEqual(state.meetings[0].roleIds, ['architect', 'product']);
    assert.equal(state.meetings[0].messages[0].kind, 'moderator');
    for (let i = 0; !service.getState().meetings[0].messages.some(message => message.kind === 'speech') && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(service.getState().meetings[0].messages.find(message => message.kind === 'speech')?.roleId, 'architect');
    await assert.rejects(service.command({ type: 'meeting.create', title: 'SECOND', goal: 'second', roleIds: ['product', 'architect'], attachments: [], maxTurns: 40, limitMinutes: 30, mode: 'demo' }), /上限/);
    await service.command({ type: 'meeting.pause', id });
    const role = { ...service.getState().roles.find(role => role.id === 'architect')!, name: 'NEW NAME' };
    await service.command({ type: 'role.save', role });
    assert.notEqual(service.getState().meetings[0].roleSnapshots[0].name, 'NEW NAME');
    const next = await service.command({ type: 'meeting.create', title: 'SECOND', goal: 'second context', roleIds: ['product', 'architect'], attachments: [], maxTurns: 40, limitMinutes: 30, mode: 'demo' });
    await service.command({ type: 'meeting.pause', id: next.meetings[0].id });
    let notified = 0;
    const unsubscribe = service.subscribe(snapshot => { notified++; snapshot.meetings.length = 0; });
    await service.command({ type: 'skill.save', skill: { id: 'saved', name: 'Saved', description: '', content: 'body' } });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(notified > 0); assert.equal(service.getState().meetings.length, 2); unsubscribe();
    await service.command({ type: 'meeting.delete', id });
    assert.equal(store.getState().meetings.length, 1);
  } finally { service.dispose(); store.close(); }
});

test('stream snapshots are throttled and SQLite is not written for each token', async t => {
  const store = new Store(':memory:', codec); const service = new AppService(store);
  const saves = t.mock.method(store, 'saveState');
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.messages[0]?.content.includes('议程规划助手')) {
      const content = JSON.stringify({ item: '明确首期交付范围', remainingItems: [] });
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (body.messages.at(-1)?.content.includes('正在发言的新段落')) return new Response('data: {"choices":[{"delta":{"content":"{\\"raise\\":false}"}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      output = controller;
      init?.signal?.addEventListener('abort', () => { try { controller.error(new DOMException('aborted', 'AbortError')); } catch {} }, { once: true });
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  try {
    await service.command({ type: 'model.save', model: { id: 'm', name: 'test', baseUrl: 'https://test.invalid/v1', model: 'test', hasKey: false }, apiKey: 'secret' });
    await service.command({ type: 'settings.save', settings: { ...service.getState().settings, defaultModelId: 'm', demoMode: false, maxConcurrentMeetings: 3 } });
    let publishes = 0; const unsubscribe = service.subscribe(() => { publishes++; });
    const created = await service.command({ type: 'meeting.create', title: 'Streaming', goal: 'test', roleIds: ['product', 'architect'], attachments: [], maxTurns: 1, limitMinutes: 30, mode: 'live' });
    const id = created.meetings[0].id;
    for (let i = 0; !output && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.ok(output);
    const before = saves.mock.callCount(); const started = Date.now();
    for (let i = 0; i < 60; i++) {
      output.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"流"}}]}\n\n'));
      await new Promise(resolve => setTimeout(resolve, 3));
    }
    const current = service.getState().meetings[0];
    assert.equal(current.messages[0].content.length, 60);
    assert.ok(publishes <= Math.ceil((Date.now() - started) / 80) + 2, `published ${publishes} times`);
    assert.ok(saves.mock.callCount() - before <= Math.ceil((Date.now() - started) / 800), `saved ${saves.mock.callCount() - before} times`);
    await service.command({ type: 'meeting.pause', id });
    assert.equal(store.getState().meetings[0].messages[0].content.length, 60); unsubscribe();
  } finally { service.dispose(); store.close(); }
});

test('distillation saves edited skills and roles together, cancellation preserves records', async () => {
  const store = new Store(':memory:', codec); const service = new AppService(store);
  try {
    const created = await service.command({ type: 'distill.create', mode: 'colleague' });
    const id = created.distillSessions[0].id;
    const state = await service.command({ type: 'distill.save', id, skill: { name: '编辑后的技能', description: 'edited', content: '# edited by user' }, role: { name: '编辑后的同事', title: '工程师', description: 'edited', avatar: '同', color: 'sage', prompt: '用户编辑后的提示词', skillIds: [], modelId: '' } });
    const skill = state.skills.find(skill => skill.name === '编辑后的技能')!;
    const role = state.roles.find(role => role.name === '编辑后的同事')!;
    assert.ok(role.skillIds.includes(skill.id));
    await service.command({ type: 'distill.cancel', id });
    assert.equal(service.getState().distillSessions[0].working, false);
    assert.ok(store.getState().skills.some(value => value.id === skill.id));
    assert.ok(store.getState().roles.some(value => value.id === role.id));
    assert.equal(store.getState().distillSessions[0].result?.skill.content, '# edited by user');
  } finally { service.dispose(); store.close(); }
});

test('service calls the real distillation module, persists demo results and isolates cancelled runs', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('demo cannot call external services'); });
  const store = new Store(':memory:', codec); const service = new AppService(store);
  const settled = async (id: string) => {
    const deadline = Date.now() + 3_000;
    while (service.getState().distillSessions.find(session => session.id === id)?.working) {
      if (Date.now() > deadline) throw new Error('distillation did not settle');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  try {
    const created = await service.command({ type: 'distill.create', mode: 'colleague' });
    const id = created.distillSessions[0].id;
    await service.command({ type: 'distill.send', id, content: '介绍一下蒸馏流程', attachments: [] });
    await service.command({ type: 'distill.cancel', id });
    await service.command({ type: 'distill.send', id, content: '现在生成技能，围绕灰度发布', attachments: [] });
    await settled(id);
    const session = service.getState().distillSessions.find(session => session.id === id)!;
    assert.equal(session.error, undefined); assert.ok(session.result); assert.equal(session.working, false);
    assert.match(session.result.skill.version ?? '', /demo/);
    assert.ok(session.messages.every(message => !message.streaming));
    assert.ok(store.getState().distillSessions.find(value => value.id === id)?.result);
    const result = structuredClone(session.result); result.skill.content += '\n用户补充的验收条件';
    await service.command({ type: 'distill.save', id, ...result });
    assert.ok(store.getState().skills.some(skill => skill.content.includes('用户补充的验收条件')));
  } finally { service.dispose(); store.close(); }
});

test('connection tests enforce busy concurrency and disposal cancels active requests', async t => {
  const store = new Store(':memory:', codec); const service = new AppService(store);
  let active = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    active++;
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      init?.signal?.addEventListener('abort', () => { active--; controller.error(new DOMException('aborted', 'AbortError')); }, { once: true });
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  let pending: Promise<unknown>[] = [];
  try {
    for (const id of ['m1', 'm2', 'm3']) await service.command({ type: 'model.save', model: { id, name: id, baseUrl: 'https://test.invalid/v1', model: id, hasKey: false }, apiKey: 'k' });
    pending = [service.command({ type: 'model.test', id: 'm1' }), service.command({ type: 'model.test', id: 'm2' })];
    await assert.rejects(service.command({ type: 'model.test', id: 'm3' }), /繁忙/);
    assert.equal(active, 2); service.dispose();
    await Promise.all(pending); assert.equal(active, 0);
  } finally { service.dispose(); await Promise.allSettled(pending); store.close(); }
});


test('service publishes streamed minutes with one identity and persists the final message', async t => {
  const store = new Store(':memory:', codec); const service = new AppService(store);
  const saves = t.mock.method(store, 'saveState');
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      if (body.messages.at(-1)?.content.includes('请生成会议纪要')) output = controller;
      init?.signal?.addEventListener('abort', () => { try { controller.error(new DOMException('aborted', 'AbortError')); } catch {} }, { once: true });
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const waitUntil = async (predicate: () => boolean) => {
    const deadline = Date.now() + 3_000;
    while (!predicate()) { assert.ok(Date.now() < deadline, 'summary state timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
  };
  const snapshots: { id: string; content: string; streaming?: boolean }[] = [];
  try {
    await service.command({ type: 'model.save', model: { id: 'm', name: 'test', baseUrl: 'https://test.invalid/v1', model: 'test', hasKey: false }, apiKey: 'secret' });
    await service.command({ type: 'settings.save', settings: { ...service.getState().settings, defaultModelId: 'm', demoMode: false, maxConcurrentMeetings: 3 } });
    const created = await service.command({ type: 'meeting.create', title: 'Minutes', goal: 'stream', roleIds: ['product', 'architect'], attachments: [], maxTurns: 40, limitMinutes: 30, mode: 'live' });
    const id = created.meetings[0].id;
    await service.command({ type: 'meeting.pause', id });
    service.subscribe(state => {
      const message = state.meetings[0].messages.find(item => item.kind === 'summary');
      if (message) snapshots.push({ id: message.id, content: message.content, streaming: message.streaming });
    });
    const ending = await service.command({ type: 'meeting.end', id });
    const placeholder = ending.meetings[0].messages.find(item => item.kind === 'summary');
    assert.ok(placeholder); assert.equal(placeholder.streaming, true);
    await waitUntil(() => !!output);
    const baseline = saves.mock.callCount();
    for (let i = 0; i < 60; i++) output!.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"流"}}]}\n\n'));
    await waitUntil(() => snapshots.some(item => item.streaming && item.content.length === 60));
    assert.ok(saves.mock.callCount() - baseline < 5, 'stream deltas must not each write SQLite');
    assert.ok(snapshots.length < 10, 'stream snapshots must be coalesced');
    output!.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); output!.close();
    await waitUntil(() => service.getState().meetings[0].status === 'completed');
    const persisted = store.getState().meetings[0];
    const summaries = persisted.messages.filter(item => item.kind === 'summary');
    assert.equal(summaries.length, 1); assert.equal(summaries[0].id, placeholder.id);
    assert.equal(summaries[0].streaming, false); assert.ok(summaries[0].content.startsWith('## 参会成员及身份')); assert.ok(summaries[0].content.includes('\n\n' + '流'.repeat(60))); assert.match(summaries[0].content, /共识状态（引擎核验）/);
    assert.equal(persisted.summary, summaries[0].content); assert.deepEqual(persisted.summaries, [persisted.summary]);
    assert.ok(snapshots.every(item => item.id === placeholder.id));
  } finally { service.dispose(); store.close(); }
});
