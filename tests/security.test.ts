import test from 'node:test';
import assert from 'node:assert/strict';
import { AppService } from '../src/main/service';
import { Store } from '../src/main/store';
import { streamCompletion } from '../src/main/provider';

const codec = { encrypt: (text: string) => Buffer.from(text).toString('base64'), decrypt: (text: string) => Buffer.from(text, 'base64').toString() };
const model = (baseUrl: string) => ({ id: 'security-model', name: 'Security fixture', baseUrl, model: 'fixture', hasKey: false });
const reply = 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n';

test('changing service origin requires a replacement credential and leaves rejected configuration intact', async () => {
  const store = new Store(':memory:', codec); const service = new AppService(store);
  try {
    await service.command({ type: 'model.save', model: model('https://a.example/v1'), apiKey: 'fixture-a' });
    await service.command({ type: 'model.save', model: model('https://a.example/v2') });
    assert.equal(store.getKey('security-model'), 'fixture-a');
    for (const apiKey of [undefined, '']) {
      await assert.rejects(service.command({ type: 'model.save', model: model('https://b.example/v1'), apiKey }), /重新.*密钥/);
      assert.equal(service.getState().models[0].baseUrl, 'https://a.example/v2');
      assert.equal(store.getKey('security-model'), 'fixture-a');
    }
    await service.command({ type: 'model.save', model: model('https://b.example/v1'), apiKey: 'fixture-b' });
    assert.equal(store.getKey('security-model'), 'fixture-b');
    assert.equal(service.getState().models[0].baseUrl, 'https://b.example/v1');
    assert.ok(!JSON.stringify(service.getState()).includes('fixture-b'));
  } finally { service.dispose(); store.close(); }
});

test('multi-model save validates all entries before storing and shares one protected credential', async () => {
  const store = new Store(':memory:', codec); const service = new AppService(store);
  try {
    const first = { ...model('https://a.example/v1'), id: 'one', model: 'alpha' };
    const second = { ...model('https://a.example/v1'), id: 'two', model: 'beta' };
    await assert.rejects(service.command({ type: 'model.saveMany', models: [first, { ...second, model: '' }], apiKey: 'secret' }), /模型名称/);
    assert.equal(service.getState().models.length, 0);
    assert.equal(store.getKey('one'), '');
    await service.command({ type: 'model.saveMany', models: [first, second], apiKey: 'secret' });
    assert.deepEqual(service.getState().models.map(item => item.model), ['alpha', 'beta']);
    assert.equal(store.getKey('one'), 'secret'); assert.equal(store.getKey('two'), 'secret');
    assert.ok(!JSON.stringify(service.getState()).includes('secret'));
    await service.command({ type: 'model.saveMany', models: [{ ...first, name: 'updated' }, { ...second, id: 'three', model: 'gamma' }], keySourceId: 'one' });
    assert.equal(store.getKey('three'), 'secret');
    await assert.rejects(service.command({ type: 'model.saveMany', models: [{ ...first, baseUrl: 'https://b.example/v1' }], keySourceId: 'one' }), /重新.*密钥/);
  } finally { service.dispose(); store.close(); }
});

test('model display name may be empty while the model identifier remains required', async () => {
  const store = new Store(':memory:', codec); const service = new AppService(store);
  try {
    await service.command({ type: 'model.save', model: { ...model('https://unnamed.example/v1'), id: 'unnamed', name: '', model: 'alpha' } });
    assert.equal(service.getState().models[0].name, '');
    assert.equal(service.getState().models[0].model, 'alpha');
  } finally { service.dispose(); store.close(); }
});

test('configuration rejects remote plaintext services and accepts explicit loopback adapters', async () => {
  const store = new Store(':memory:', codec); const service = new AppService(store);
  try {
    for (const url of ['http://example.com/v1', 'http://192.168.1.2/v1', 'http://localhost.example/v1', 'http://127.0.0.1.example/v1']) {
      await assert.rejects(service.command({ type: 'model.save', model: model(url), apiKey: 'fixture' }), /HTTPS/);
      assert.equal(store.getKey('security-model'), '');
    }
    for (const url of ['http://localhost:11434/v1', 'http://127.0.0.1:11434/v1', 'http://[::1]:11434/v1']) {
      await service.command({ type: 'model.save', model: model(url), apiKey: 'local-placeholder' });
      assert.equal(service.getState().models[0].baseUrl, url);
    }
  } finally { service.dispose(); store.close(); }
});

test('provider rejects legacy remote HTTP configuration before any network request', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response(reply, { headers: { 'Content-Type': 'text/event-stream' } }); });
  await assert.rejects(streamCompletion(model('http://example.com/v1'), 'fixture-key', [], { signal: new AbortController().signal, onDelta() {} }));
  assert.equal(calls, 0);
  for (const url of ['https://example.com/v1', 'http://localhost:11434/v1', 'http://127.0.0.1:11434/v1', 'http://[::1]:11434/v1']) {
    assert.equal((await streamCompletion(model(url), 'fixture-key', [], { signal: new AbortController().signal, onDelta() {} })).content, 'OK');
  }
  assert.equal(calls, 4);
});

test('SSE event budget rejects empty data-line amplification before reading the entire stream', async t => {
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream<Uint8Array>({ pull(controller) {
    reads++;
    if (reads <= 80) controller.enqueue(new TextEncoder().encode('data:\n'.repeat(1024)));
    else { controller.enqueue(new TextEncoder().encode(reply)); controller.close(); }
  } }), { headers: { 'Content-Type': 'text/event-stream' } }));
  await assert.rejects(streamCompletion(model('https://example.com/v1'), 'fixture-key', [], { signal: new AbortController().signal, onDelta() {} }), (error: any) => error.code === 'FORMAT');
  assert.ok(reads < 12, `must stop early, read ${reads} chunks`);
});
