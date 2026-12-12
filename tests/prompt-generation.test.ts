import test from 'node:test';
import assert from 'node:assert/strict';
import { AppService } from '../src/main/service';
import { Store } from '../src/main/store';

const codec = { encrypt: (value: string) => value, decrypt: (value: string) => value };

test('demo skill prompt optimization uses the skill context and returns editable prompt content', async () => {
  const store = new Store(':memory:', codec);
  const service = new AppService(store);
  try {
    await service.command({ type: 'settings.save', settings: { ...service.getState().settings, demoMode: true } });
    const result = await service.generateSkillPrompt({
      name: '产品验收', description: '验证功能是否符合需求', industry: '软件开发', currentPrompt: '先检查需求，再记录问题',
    });
    assert.match(result, /产品验收/);
    assert.match(result, /软件开发/);
    assert.match(result, /执行要求/);
  } finally {
    service.dispose();
    store.close();
  }
});
