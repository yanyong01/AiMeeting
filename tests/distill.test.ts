import test from 'node:test';
import assert from 'node:assert/strict';
import type { DistillSession, ModelConfig } from '../src/shared/types';
import { runDistillation, parseDistillationResult } from '../src/main/distill';

const sha = 'a'.repeat(40);
const model: ModelConfig = { id: 'model', name: 'local', baseUrl: 'https://model.test/v1', model: 'test', hasKey: true };
function session(content = '请帮我蒸馏同事'): DistillSession {
  return { id: crypto.randomUUID(), mode: 'colleague', attachments: [], working: false, messages: [{ id: 'u1', role: 'user', content }] };
}
function result() {
  return { skill: { name: '真实同事', description: 'description', content: '# 工作与人格\n根据材料判断', source: 'forged', version: 'forged', resources: { 'work.md': '工作规则', 'persona.md': '人格规则' } }, role: { name: '同事', title: '工程师', description: '说明', avatar: '同', color: 'sage', prompt: '按证据发言', skillIds: [], modelId: '' } };
}
function network(t: test.TestContext, answer: string, options: { failGithub?: boolean; invalidSha?: boolean; onModel?: (body: any) => void; abort?: AbortController } = {}) {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input); calls.push(url);
    if (url.startsWith('https://api.github.com/')) {
      if (options.failGithub) return new Response('', { status: 503 });
      return Response.json({ sha: options.invalidSha ? '../bad' : sha });
    }
    if (url.startsWith('https://raw.githubusercontent.com/')) {
      const path = url.split('/').slice(5).join('/');
      return new Response(`# Verified upstream ${path}\nCollect identity, preview, ask confirmation; extract work/persona or decision cases.`, { headers: { 'Content-Type': 'text/plain' } });
    }
    if (url.startsWith('https://model.test/')) {
      const body = JSON.parse(String(init?.body)); options.onModel?.(body);
      if (options.abort) { options.abort.abort(); throw new DOMException('aborted', 'AbortError'); }
      const packet = (text: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
      const content = body.messages[0].content.includes('材料摘要任务') ? '证据摘要：原文有一个明确决策。' : answer;
      return new Response(packet(content.slice(0, 15)) + packet(content.slice(15)) + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    }
    throw new Error('Unexpected URL');
  });
  return calls;
}

test('fenced JSON validates complete editable results and pins provenance', () => {
  const parsed = parseDistillationResult('说明\n```json\n' + JSON.stringify(result()) + '\n```', 'https://github.com/titanwings/distilly', sha, 'model');
  assert.equal(parsed.skill.version, sha); assert.equal(parsed.skill.source, 'https://github.com/titanwings/distilly');
  assert.equal(parsed.role.modelId, 'model'); assert.deepEqual(parsed.role.skillIds, []);
  assert.equal(parsed.skill.resources?.['work.md'], '工作规则');
});

test('malformed fields and unsafe generated resources are rejected', () => {
  for (const value of [null, {}, { ...result(), role: { ...result().role, prompt: 5 } }, { ...result(), skill: { ...result().skill, resources: { '../escape.md': 'x' } } }, { ...result(), role: { ...result().role, skillIds: ['untrusted-id'] } }]) {
    assert.throws(() => parseDistillationResult(JSON.stringify(value), 'source', sha, ''), /格式|字段|资源|路径|skillIds/);
  }
  assert.throws(() => parseDistillationResult('{bad}', 'source', sha, ''), /JSON/);
});

test('normal clarification loads actual pinned upstream workflow without generating result', async t => {
  const calls = network(t, '这位同事怎么称呼？基本信息可以跳过。');
  const s = session(); let changes = 0;
  await runDistillation(s, model, 'test-key', false, new AbortController().signal, () => changes++);
  assert.equal(s.messages.length, 2); assert.match(s.messages[1].content, /称呼/);
  assert.equal(s.result, undefined); assert.equal(s.error, undefined); assert.equal(s.working, false);
  assert.equal(s.version, sha); assert.ok(calls.some(p => p.includes(`/commits/dot-skill`)));
  assert.ok(calls.some(p => p.includes(`/${sha}/prompts/colleague/intake.md`))); assert.ok(changes >= 3);
});

test('generation after prior clarification retains conversation and streams editable result', async t => {
  let captured: any;
  network(t, '```json\n' + JSON.stringify(result()) + '\n```', { onModel: body => { captured = body; } });
  const s = session('阿川，是后端工程师，偏重数据');
  s.messages.push({ id: 'a1', role: 'assistant', content: '工作与人格概要已经确认。确认生成？' }, { id: 'u2', role: 'user', content: '确认' });
  const original = structuredClone(s.messages);
  await runDistillation(s, model, 'test-key', false, new AbortController().signal, () => {});
  assert.ok(s.result); assert.deepEqual(s.messages.slice(0, 3), original);
  assert.ok(captured.messages.some((m: any) => m.content.includes('阿川')));
  assert.match(captured.messages[0].content, /persona_analyzer.md/);
  assert.equal(s.result?.skill.version, sha); assert.equal(s.messages.at(-1)?.streaming, false);
});

test('negated generation remains a conversation and preserves earlier editable result', async t => {
  network(t, '好的，请补充具体的评审记录。');
  const s = session('不要生成，先澄清如何生成'); s.result = result();
  const previous = s.result;
  await runDistillation(s, model, 'test-key', false, new AbortController().signal, () => {});
  assert.equal(s.result, previous); assert.equal(s.error, undefined);
});

test('invalid generated JSON preserves the previous result and full streamed reply', async t => {
  network(t, '```json\n{"skill":{}}\n```');
  const s = session('请生成技能'); s.result = result(); const previous = s.result;
  await runDistillation(s, model, 'test-key', false, new AbortController().signal, () => {});
  assert.equal(s.result, previous); assert.match(s.error ?? '', /格式|字段/);
  assert.match(s.messages.at(-1)?.content ?? '', /skill/); assert.equal(s.working, false);
});

test('live GitHub failure is explicit and never falls back to a pretend skill', async t => {
  network(t, 'unused', { failGithub: true });
  const s = session(); s.mode = 'boss';
  await runDistillation(s, model, 'test-key', false, new AbortController().signal, () => {});
  assert.match(s.error ?? '', /GitHub/); assert.equal(s.result, undefined); assert.equal(s.version, undefined);
});

test('demo flow is explicitly labeled and generates only on request without network', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Demo must be offline'); });
  const s = session();
  await runDistillation(s, undefined, '', true, new AbortController().signal, () => {});
  assert.match(s.messages.at(-1)?.content ?? '', /流程演示/); assert.equal(s.result, undefined);
  s.messages.push({ id: 'u2', role: 'user', content: '现在生成技能' });
  await runDistillation(s, undefined, '', true, new AbortController().signal, () => {});
  const generated = (s as DistillSession).result;
  assert.match(generated?.skill.version ?? '', /demo/); assert.match(generated?.skill.content ?? '', /流程演示/);
});

test('pre-cancel and mid-stream cancel do not become offline errors or mutate the previous result', async t => {
  const controller = new AbortController(); controller.abort(); const s = session('生成技能');
  await runDistillation(s, model, 'key', false, controller.signal, () => {});
  assert.equal(s.error, undefined); assert.equal(s.working, false);
  const active = new AbortController(); network(t, '', { abort: active });
  s.result = result(); const previous = s.result;
  await runDistillation(s, model, 'key', false, active.signal, () => {});
  assert.equal(s.error, undefined); assert.equal(s.result, previous); assert.equal(s.working, false);
});

test('long materials are summarized in bounded chunks before final generation', async t => {
  const bodies: any[] = [];
  network(t, JSON.stringify(result()), { onModel: b => bodies.push(b) });
  const s = session('请生成技能');
  s.attachments = [{ id: 'large', name: 'large.md', size: 80_000, kind: 'md', text: '有证据的材料。'.repeat(12_000) }];
  await runDistillation(s, model, 'test-key', false, new AbortController().signal, () => {});
  assert.ok(s.result); assert.ok(bodies.length > 2);
  assert.ok(bodies.every(b => JSON.stringify(b.messages).length < 200_000));
  assert.match(JSON.stringify(bodies.at(-1).messages), /证据摘要/);
});

test('boss generation loads decision layer prompts and does not redistribute upstream resources', async t => {
  const requests: any[] = [];
  network(t, JSON.stringify(result()), { onModel: body => requests.push(body) });
  const s = session('请生成老板技能'); s.mode = 'boss';
  await runDistillation(s, model, 'test-key', false, new AbortController().signal, () => {});
  assert.ok(s.result); assert.match(requests.at(-1).messages[0].content, /decision_extractor.md/);
  assert.match(requests.at(-1).messages[0].content, /playbook_builder.md/);
  assert.ok(Object.keys(s.result!.skill.resources ?? {}).every(p => !p.startsWith('prompts/')));
});
test('session remains pinned across subsequent turns and cached text avoids re-download', async t => {
  const calls = network(t, '请补充一个具体例子。');
  const s = session(); s.source = 'https://github.com/titanwings/distilly'; s.version = 'c'.repeat(40);
  await runDistillation(s, model, 'key', false, new AbortController().signal, () => {});
  const count = calls.filter(url => url.includes('github')).length;
  s.messages.push({ id: 'u2', role: 'user', content: '阿川，补充了一个工作实例。' });
  await runDistillation(s, model, 'key', false, new AbortController().signal, () => {});
  assert.equal(s.version, 'c'.repeat(40));
  assert.equal(calls.filter(url => url.includes('github')).length, count);
  assert.ok(calls.filter(url => url.includes('raw.githubusercontent')).every(url => url.includes('/' + 'c'.repeat(40) + '/')));
});

test('a malformed commit never becomes a fake successful import', async t => {
  const now = Date.now(); t.mock.method(Date, 'now', () => now + 600_000);
  network(t, 'unused', { invalidSha: true });
  const s = session();
  await runDistillation(s, model, 'key', false, new AbortController().signal, () => {});
  assert.match(s.error ?? '', /commit SHA/); assert.equal(s.result, undefined);
});

test('older conversation is summarized in order while retaining a contiguous recent suffix', async t => {
  let finalMessages: any[] = [];
  network(t, '接下来确认工作概要。', { onModel: body => { if (!body.messages[0].content.includes('材料摘要任务')) finalMessages = body.messages; } });
  const s = session('old-1');
  s.messages.push({ id: 'a1', role: 'assistant', content: 'very-long-older-turn\n' + '材料'.repeat(20_000) }, { id: 'u2', role: 'user', content: 'new-2：实际称呼是小林' }, { id: 'a2', role: 'assistant', content: 'new-3：确认岗位' }, { id: 'u3', role: 'user', content: 'new-4：是架构师，请继续澄清' });
  await runDistillation(s, model, 'key', false, new AbortController().signal, () => {});
  assert.equal(s.error, undefined);
  assert.match(finalMessages[1].content, /此前对话摘要/);
  assert.deepEqual(finalMessages.slice(-3).map(m => m.content), ['new-2：实际称呼是小林', 'new-3：确认岗位', 'new-4：是架构师，请继续澄清']);
  assert.match(s.messages[1].content, /very-long-older-turn/);
});

test('superseding a run cancels the old request and discards late changes', async t => {
  network(t, '新一轮的澄清问题');
  const fixture = globalThis.fetch;
  let notifyStarted!: () => void, aborted = false, modelCalls = 0;
  const started = new Promise<void>(resolve => { notifyStarted = resolve; });
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).includes('model.test') || ++modelCalls > 1) return fixture(input, init);
    notifyStarted();
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { aborted = true; reject(new DOMException('cancelled', 'AbortError')); }, { once: true });
    });
  });
  const s = session();
  const first = runDistillation(s, model, 'key', false, new AbortController().signal, () => {});
  await started;
  s.messages.push({ id: 'u2', role: 'user', content: '先补充新信息，再澄清' });
  const second = runDistillation(s, model, 'key', false, new AbortController().signal, () => {});
  await Promise.all([first, second]);
  assert.equal(aborted, true); assert.equal(s.error, undefined); assert.equal(s.working, false);
  assert.equal(s.messages.at(-1)?.content, '新一轮的澄清问题');
  assert.ok(s.messages.filter(m => m.role === 'assistant').every(m => m.streaming === false));
});
test('GitHub 20-second timeout is reported clearly and is distinct from user cancellation', async t => {
  const deadline = new AbortController(); deadline.abort();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  t.mock.method(globalThis, 'fetch', async () => { throw new DOMException('deadline', 'TimeoutError'); });
  const s = session(); s.source = 'https://github.com/titanwings/distilly'; s.version = 'd'.repeat(40);
  await runDistillation(s, model, 'key', false, new AbortController().signal, () => {});
  assert.match(s.error ?? '', /GitHub.*20 秒/); assert.equal(s.result, undefined); assert.equal(s.working, false);
});

test('GitHub raw prompt text cannot be repackaged as a generated skill', async t => {
  const original = '# UPSTREAM PROMPT\n' + 'Runtime only prompt text. '.repeat(60);
  const generated = result(); generated.skill.content = original;
  network(t, JSON.stringify(generated)); const fixture = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes('raw.githubusercontent.com')) return new Response(original);
    return fixture(input, init);
  });
  const s = session('请生成技能'); s.source = 'https://github.com/titanwings/distilly'; s.version = 'e'.repeat(40);
  await runDistillation(s, model, 'key', false, new AbortController().signal, () => {});
  assert.match(s.error ?? '', /上游原文/); assert.equal(s.result, undefined);
});