import test from 'node:test';
import assert from 'node:assert/strict';
import { AppService } from '../src/main/service';
import { Store } from '../src/main/store';

const codec = { encrypt: (value: string) => Buffer.from(value).toString('base64'), decrypt: (value: string) => Buffer.from(value, 'base64').toString() };
const frame = (content: string) => new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3_000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('condition timed out'); await new Promise(resolve => setTimeout(resolve, 2)); }
}

test('application routes visible moderator stream to default model and persists it independently of expert speech', async t => {
  const store = new Store(':memory:', codec), service = new AppService(store);
  let hostOutput: ReadableStreamDefaultController<Uint8Array> | undefined;
  const requests: { model: string; messages: { content: string }[] }[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)); requests.push(body);
    if (body.messages[0].content.includes('议程规划助手')) {
      assert.equal(body.model, 'host-model');
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(frame(JSON.stringify({ item: '首期范围', remainingItems: [] }))); controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); controller.close(); } }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (body.messages[0].content.includes('你是代表会议发起人的 AI 主持人')) {
      assert.equal(body.model, 'host-model');
      assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer host-key');
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        if (!hostOutput) { hostOutput = controller; return; }
        controller.enqueue(frame('继续核对会议范围。')); controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); controller.close();
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    assert.equal(body.model, 'expert-model');
    assert.ok(body.messages.some((message: { content: string }) => message.content.includes('现在讨论首期范围。')));
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(frame('建议明确首期范围并提供依据。')); controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); controller.close(); } }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  try {
    for (const [id, model, apiKey] of [['host', 'host-model', 'host-key'], ['expert', 'expert-model', 'expert-key']]) {
      await service.command({ type: 'model.save', model: { id, name: id, model, baseUrl: 'https://unused.test/v1', hasKey: false }, apiKey });
    }
    await service.command({ type: 'settings.save', settings: { ...service.getState().settings, defaultModelId: 'host', demoMode: false } });
    for (const id of ['product', 'architect']) {
      const role = service.getState().roles.find(value => value.id === id)!;
      await service.command({ type: 'role.save', role: { ...role, modelId: 'expert' } });
    }
    await service.command({ type: 'meeting.create', title: '主持集成验证', goal: '明确首期范围', roleIds: ['product', 'architect'], attachments: [], mode: 'live', maxTurns: 4, limitMinutes: 30 });
    await until(() => !!hostOutput);
    hostOutput!.enqueue(frame('现在讨论'));
    await until(() => service.getState().meetings[0].messages[0]?.content === '现在讨论');
    let meeting = service.getState().meetings[0];
    assert.equal(meeting.messages[0].kind, 'moderator'); assert.equal(meeting.messages[0].streaming, true);
    assert.equal(meeting.turn, 0); assert.equal(requests.some(request => request.model === 'expert-model'), false);
    hostOutput!.enqueue(frame('首期范围。')); hostOutput!.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); hostOutput!.close();
    await until(() => service.getState().meetings[0].turn > 0);
    await service.command({ type: 'meeting.end', id: meeting.id });
    await until(() => service.getState().meetings[0].status === 'completed');
    meeting = service.getState().meetings[0];
    assert.equal(meeting.messages[0].content, '现在讨论首期范围。'); assert.equal(meeting.messages[0].streaming, false);
    assert.equal(meeting.messages.find(message => message.kind === 'speech')?.roleId, 'product');
    assert.ok(meeting.turn > 0); assert.equal(meeting.messages.some(message => message.kind === 'host'), false);
    const saved = store.getState().meetings[0];
    assert.deepEqual(saved.messages, meeting.messages); assert.equal(saved.messages[0].kind, 'moderator');
  } finally { service.dispose(); store.close(); }
});