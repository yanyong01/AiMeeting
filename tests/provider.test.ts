import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { streamCompletion, listModels, ProviderError } from '../src/main/provider';

async function server(handler: (req: IncomingMessage, res: ServerResponse) => void, run: (url: string) => Promise<void>) {
  const app = createServer(handler);
  await new Promise<void>(resolve => app.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${(app.address() as AddressInfo).port}/v1`); }
  finally { app.closeAllConnections(); await new Promise<void>(resolve => app.close(() => resolve())); }
}
const config = (baseUrl: string) => ({ id: 'm', name: 'm', baseUrl, model: 'mock', hasKey: true });
test('model listing uses the configured base path, bearer key and bounded model IDs', async () => {
  await server((req, res) => {
    assert.equal(req.url, '/v1/models');
    assert.equal(req.headers.authorization, 'Bearer secret');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'alpha' }, { id: 'beta' }, { id: 'alpha' }, { id: 3 }, { id: 'x'.repeat(201) }] }));
  }, async url => assert.deepEqual(await listModels(url, 'secret'), ['alpha', 'beta']));
});

test('model listing rejects unsafe URLs, bad credentials and oversized responses without leaking secrets', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response('secret', { status: 401 }); });
  await assert.rejects(listModels('http://example.com/v1', 'secret'), /HTTPS/);
  assert.equal(calls, 0);
  await assert.rejects(listModels('https://example.com/v1', 'secret'), (error: any) => error.code === 'AUTH' && !error.message.includes('secret'));
  t.mock.restoreAll();
  await server((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('x'.repeat(1_100_000)); }, async url => {
    await assert.rejects(listModels(url, 'secret'), (error: any) => error.code === 'FORMAT');
  });
});
test('SSE supports split UTF8, CRLF, multiline data, reasoning and usage chunks', async () => {
  await server((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const bytes = Buffer.from(': heartbeat\r\ndata: {"choices":[\r\ndata: {"delta":{"content":"你好","reasoning_content":"公开摘要"}}]}\r\n\r\ndata: {"choices":[],"usage":{}}\n\ndata: [DONE]\n\n');
    for (const byte of bytes) res.write(Buffer.from([byte]));
    res.end();
  }, async url => {
    let streamed = '';
    const result = await streamCompletion(config(url), 'secret', [{ role: 'user', content: 'hello' }], { signal: new AbortController().signal, onDelta: text => { streamed += text; } });
    assert.deepEqual(result, { content: '你好', thinking: '公开摘要' });
    assert.equal(streamed, '你好');
  });
});

test('HTTP failures are classified and never echo upstream secrets', async () => {
  for (const [status, body, code] of [[401, 'secret invalid_api_key', 'AUTH'], [429, 'insufficient_quota secret', 'BALANCE'], [429, 'rate_limit secret', 'RATE_LIMIT'], [404, 'secret', 'MODEL'], [503, 'secret', 'NETWORK']] as const) {
    await server((_req, res) => { res.writeHead(status); res.end(body); }, async url => {
      await assert.rejects(streamCompletion(config(url), 'secret', [], { signal: new AbortController().signal, onDelta() {} }), error => {
        assert.ok(error instanceof ProviderError); assert.equal(error.code, code); assert.ok(!error.message.includes('secret')); return true;
      });
    });
  }
});

test('abort, total timeout, malformed and truncated streams are distinct', async () => {
  await server((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': idle\n\n'); }, async url => {
    await assert.rejects(streamCompletion(config(url), 'k', [], { signal: new AbortController().signal, onDelta() {}, timeoutMs: 30 }), (e: any) => e.code === 'TIMEOUT' && e.timeoutPhase === 'overall');
    const controller = new AbortController();
    const promise = streamCompletion(config(url), 'k', [], { signal: controller.signal, onDelta() {} });
    controller.abort();
    await assert.rejects(promise, (e: any) => e.code === 'ABORTED');
  });
  for (const data of ['data: nonsense\n\n', 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n']) {
    await server((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(data); }, async url => {
      await assert.rejects(streamCompletion(config(url), 'k', [], { signal: new AbortController().signal, onDelta() {} }), (e: any) => e.code === (data.includes('nonsense') ? 'FORMAT' : 'NETWORK'));
    });
  }
});

test('UTF8 decoder survives one-byte read boundaries and rejects invalid byte sequences', async t => {
  let bytes = Buffer.from('data: {"choices":[{"delta":{"content":"中文😀"}}]}\r\n\r\ndata: [DONE]\r\n\r\n');
  let index = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream<Uint8Array>({ pull(controller) {
    if (index === bytes.length) controller.close();
    else controller.enqueue(bytes.subarray(index, ++index));
  } }), { headers: { 'Content-Type': 'text/event-stream' } }));
  const result = await streamCompletion(config('https://test.invalid/v1'), 'key', [], { signal: new AbortController().signal, onDelta() {} });
  assert.equal(result.content, '中文😀');
  bytes = Buffer.from([0xff]); index = 0;
  await assert.rejects(streamCompletion(config('https://test.invalid/v1'), 'key', [], { signal: new AbortController().signal, onDelta() {} }), (e: any) => e.code === 'FORMAT');
});

function syntheticStream(t: test.TestContext) {
  let output: ReadableStreamDefaultController<Uint8Array>;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller;
      init?.signal?.addEventListener('abort', () => { try { controller.error(new DOMException('aborted', 'AbortError')); } catch {} }, { once: true });
    }
  }), { headers: { 'Content-Type': 'text/event-stream' } }));
  return (content?: string) => output.enqueue(new TextEncoder().encode(content === undefined ? ': heartbeat\n\n' : `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`));
}
const microtasks = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

test('first-token deadline remains 30 seconds despite SSE heartbeats', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const emit = syntheticStream(t);
  const promise = streamCompletion(config('https://test.invalid/v1'), 'key', [], { signal: new AbortController().signal, onDelta() {} });
  const rejected = assert.rejects(promise, (e: any) => e.code === 'TIMEOUT' && e.timeoutPhase === 'first-token');
  await microtasks();
  t.mock.timers.tick(29_999); emit(); await microtasks();
  t.mock.timers.tick(1); await rejected;
});

test('idle deadline is 20 seconds after content, and heartbeats cannot reset it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const emit = syntheticStream(t); let deltas = 0;
  const promise = streamCompletion(config('https://test.invalid/v1'), 'key', [], { signal: new AbortController().signal, onDelta() { deltas++; } });
  const rejected = assert.rejects(promise, (e: any) => e.code === 'TIMEOUT' && e.timeoutPhase === 'idle');
  await microtasks(); emit('one'); await microtasks(); assert.equal(deltas, 1);
  t.mock.timers.tick(19_999); emit(); await microtasks(); assert.equal(deltas, 1);
  t.mock.timers.tick(1); await rejected;
});

test('overall deadline stays at 180 seconds even with continuing deltas', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const emit = syntheticStream(t); let deltas = 0;
  const promise = streamCompletion(config('https://test.invalid/v1'), 'key', [], { signal: new AbortController().signal, onDelta() { deltas++; } });
  const rejected = assert.rejects(promise, (e: any) => e.code === 'TIMEOUT' && e.timeoutPhase === 'overall');
  await microtasks(); emit('start'); await microtasks();
  for (let i = 0; i < 17; i++) { t.mock.timers.tick(10_000); emit('next'); await microtasks(); }
  assert.equal(deltas, 18);
  t.mock.timers.tick(9_999); await microtasks();
  t.mock.timers.tick(1); await rejected;
});

test('explicit long-running deadlines allow slow first tokens and streaming gaps', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let output!: ReadableStreamDefaultController<Uint8Array>;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { output = controller; } }), { headers: { 'Content-Type': 'text/event-stream' } }));
  const promise = streamCompletion(config('https://test.invalid/v1'), 'key', [], {
    signal: new AbortController().signal,
    onDelta() {},
    timeoutMs: 300_000,
    firstTokenTimeoutMs: 90_000,
    idleTimeoutMs: 60_000
  } as never);
  let outcome = 'pending';
  void promise.then(() => { outcome = 'resolved'; }, () => { outcome = 'rejected'; });
  await microtasks();
  t.mock.timers.tick(30_000); await microtasks();
  assert.equal(outcome, 'pending');
  output.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"开始解析"}}]}\n\n'));
  await microtasks();
  t.mock.timers.tick(20_000); await microtasks();
  assert.equal(outcome, 'pending');
  output.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); output.close();
  assert.equal((await promise).content, '开始解析');
});
