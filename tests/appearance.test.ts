import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/main/store';
import { AppService } from '../src/main/service';
import { DEFAULT_MEETING_GLOBAL_PROMPT } from '../src/shared/defaults';

const codec = { encrypt: (value: string) => value, decrypt: (value: string) => value };

test('legacy settings acquire appearance defaults without changing model or runtime settings', () => {
  const store = new Store(':memory:', codec);
  try {
    const state = store.getState();
    state.settings = { defaultModelId: '', demoMode: false, maxConcurrentMeetings: 2 } as typeof state.settings;
    store.saveState(state);
    assert.deepEqual(store.getState().settings, { defaultModelId: '', defaultMeetingGlobalPrompt: DEFAULT_MEETING_GLOBAL_PROMPT, consensusThreshold: 2 / 3, demoMode: false, maxConcurrentMeetings: 2, theme: 'light', fontFamily: 'system', fontSize: 16 });
  } finally { store.close(); }
});

test('appearance changes persist across restart and older settings updates preserve them', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'roundtable-appearance-'));
  const file = join(directory, 'state.sqlite');
  let store = new Store(file, codec);
  let service = new AppService(store);
  try {
    await service.command({ type: 'settings.save', settings: { ...service.getState().settings, theme: 'ocean', fontFamily: 'serif', fontSize: 20 } } as never);
    service.dispose(); store.close();
    store = new Store(file, codec); service = new AppService(store);
    assert.equal(service.getState().settings.theme, 'ocean');
    assert.equal(service.getState().settings.fontFamily, 'serif');
    assert.equal(service.getState().settings.fontSize, 20);
    await service.command({ type: 'settings.save', settings: { defaultModelId: '', demoMode: true, maxConcurrentMeetings: 1 } } as never);
    assert.equal(service.getState().settings.theme, 'ocean');
    assert.equal(service.getState().settings.fontFamily, 'serif');
    assert.equal(service.getState().settings.fontSize, 20);
    assert.equal(service.getState().settings.maxConcurrentMeetings, 1);
  } finally { service.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('invalid theme and font size are rejected atomically at the IPC boundary', async () => {
  const store = new Store(':memory:', codec);
  const service = new AppService(store);
  try {
    const before = service.getState().settings;
    for (const change of [{ theme: 'unknown' }, { theme: null }, { fontFamily: 'unknown' }, { fontFamily: null }, { fontSize: 0 }, { fontSize: 15 }, { fontSize: '20' }, { fontSize: 1000 }]) {
      await assert.rejects(service.command({ type: 'settings.save', settings: { ...before, ...change } } as never));
      assert.deepEqual(service.getState().settings, before);
    }
    for (const theme of ['light', 'deep-space', 'forest', 'ocean', 'sunset', 'lavender']) {
      await service.command({ type: 'settings.save', settings: { ...before, theme } } as never);
      assert.equal(service.getState().settings.theme, theme);
    }
    for (const fontFamily of ['system', 'serif', 'mono', 'rounded']) {
      await service.command({ type: 'settings.save', settings: { ...before, fontFamily } } as never);
      assert.equal(service.getState().settings.fontFamily, fontFamily);
    }
    for (const fontSize of [13, 14, 16, 18, 20, 22]) {
      await service.command({ type: 'settings.save', settings: { ...before, fontSize } } as never);
      assert.equal(service.getState().settings.fontSize, fontSize);
    }
  } finally { service.dispose(); store.close(); }
});
