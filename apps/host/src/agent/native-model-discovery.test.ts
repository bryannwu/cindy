import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AuthState, CodexModelListItem, Maker } from '@cindy/maker-core';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { bindNativeProviderAuth, unbindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostNativeModelDiscovery } from './native-model-discovery.js';

const codexModel: CodexModelListItem = {
  id: 'gpt-host-test', model: 'gpt-host-test', displayName: 'Host test', description: '',
  hidden: false, supportedReasoningEfforts: [], defaultReasoningEffort: 'medium',
  additionalSpeedTiers: [], serviceTiers: [], isDefault: true,
};
const claudeModel = { value: 'sonnet', resolvedModel: 'claude-sonnet-9-7', supportsFastMode: true };

function ids(provider: string, engine: 'claude-code' | 'codex') {
  return getActiveCatalog().providers.find(p => p.id === provider)?.models[engine]?.map(model => model.id) ?? [];
}

function fakeRetryTimers() {
  let nextId = 1;
  const timers = new Map<number, { run: () => void; delayMs: number }>();
  return {
    retryTimer(run: () => void, delayMs: number) {
      const id = nextId++;
      timers.set(id, { run, delayMs });
      return { cancel() { timers.delete(id); } };
    },
    pending() { return [...timers.values()]; },
    delays() { return [...timers.values()].map(timer => timer.delayMs); },
    fireNext() {
      const entry = timers.entries().next().value;
      if (!entry) throw new Error('no pending retry timer');
      timers.delete(entry[0]);
      entry[1].run();
    },
    clear() { timers.clear(); },
  };
}

function fixture(t: TestContext, refreshAgentLocalModels: Maker['refreshAgentLocalModels']) {
  const state = {
    current: true, hold: 0, binding: 'initial', disabled: '', changes: 0,
    auth: { authenticated: true, authSource: 'oauth' } as AuthState,
  };
  const timers = fakeRetryTimers();
  const discovery = createHostNativeModelDiscovery({
    maker: { refreshAgentLocalModels },
    auth: { openai: async () => state.auth, anthropic: async () => state.auth },
    current: () => state.current, holdGeneration: () => state.hold,
    enabled: id => id !== state.disabled, authorization: () => state.binding || null,
    changed() { state.changes++; },
    retryTimer: timers.retryTimer,
  });
  t.after(() => { discovery.close(); timers.clear(); });
  return { state, discovery, timers };
}

async function settle() {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
}

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return;
    await settle();
  }
  assert.fail('condition was not reached');
}

test('startup coalesces native OAuth probes and publishes both engines in the active catalog', async t => {
  const calls: string[] = [];
  const { discovery, state } = fixture(t, async (kind, options) => {
    calls.push(kind);
    if (options?.credentialMode !== 'oauth-bearer') return false;
    await options.onModelsListed?.([codexModel, { ...codexModel, model: 'hidden', hidden: true }]);
    options.onSupportedModels?.([claudeModel]);
    return true;
  });
  discovery.resume();
  await Promise.all([discovery.refresh('openai'), discovery.refresh('anthropic')]);
  assert.deepEqual(calls.sort(), ['claude-code', 'codex']);
  discovery.resume();
  discovery.authChanged('openai', true, true);
  await Promise.resolve();
  assert.equal(calls.length, 2);
  assert.equal(state.changes, 2);
  assert.ok(ids('openai', 'codex').includes(codexModel.id));
  assert.ok(!ids('openai', 'codex').includes('hidden'));
  assert.ok(ids('anthropic', 'claude-code').includes(claudeModel.resolvedModel));
  discovery.authChanged('anthropic', false);
  assert.ok(!ids('anthropic', 'claude-code').includes(claudeModel.resolvedModel));
  assert.ok(ids('openai', 'codex').includes(codexModel.id));
  discovery.close();
  assert.ok(!ids('openai', 'codex').includes(codexModel.id));
});

test('disabled, unbound, gateway and held profiles never launch discovery', async t => {
  const calls: string[] = [];
  const { state, discovery } = fixture(t, async kind => { calls.push(kind); return true; });
  state.current = false;
  await discovery.refresh('openai');
  state.current = true;
  state.disabled = 'anthropic';
  await discovery.refresh('anthropic');
  state.binding = '';
  await discovery.refresh('openai');
  state.binding = 'restored';
  state.auth = { authenticated: true, authSource: 'api-key' };
  await discovery.refresh('openai');
  state.auth = { authenticated: false };
  await discovery.refresh('openai');
  assert.deepEqual(calls, []);
});

test('one unavailable engine and empty or unsuccessful results preserve the working snapshot', async t => {
  let attempt = 0;
  const { state, discovery } = fixture(t, async (kind, options) => {
    if (kind === 'codex') throw new Error('unavailable');
    attempt++;
    options?.onSupportedModels?.(attempt === 2 ? [] : [{ ...claudeModel, resolvedModel: attempt === 1
      ? claudeModel.resolvedModel : 'claude-opus-9-9' }]);
    return attempt < 3;
  });
  await Promise.all([discovery.refresh('openai'), discovery.refresh('anthropic')]);
  await discovery.refresh('anthropic');
  await discovery.refresh('anthropic');
  assert.equal(state.changes, 1);
  assert.ok(ids('anthropic', 'claude-code').includes(claudeModel.resolvedModel));
});

test('stale results cannot cross owner, profile, authorization, logout or shutdown boundaries', async t => {
  let invalidate: () => void;
  const { state, discovery } = fixture(t, async (_kind, options) => {
    await options?.onModelsListed?.([codexModel]);
    invalidate();
    return true;
  });
  for (invalidate of [
    () => { state.hold++; },
    () => { state.binding = 'replaced'; },
    () => { state.current = false; },
    () => discovery.authChanged('openai', false),
    () => discovery.close(),
  ]) {
    state.current = true;
    await discovery.refresh('openai');
    assert.equal(state.changes, 0);
    assert.ok(!ids('openai', 'codex').includes(codexModel.id));
  }
});

test('the real owner binding gates discovery and revocation during a probe blocks publication', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'host-native-catalog-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'catalog-owner' });
  let probes = 0;
  let changes = 0;
  const discovery = createHostNativeModelDiscovery({
    maker: {
      async refreshAgentLocalModels(_kind, options) {
        probes++;
        await options?.onModelsListed?.([codexModel]);
        if (probes === 1) unbindNativeProviderAuth('openai', { revoked: true });
        return true;
      },
    },
    auth: { openai: async () => ({ authenticated: true, authSource: 'oauth' }) },
    current: () => true, holdGeneration: () => 0, changed() { changes++; },
  });
  try {
    await discovery.refresh('openai');
    assert.equal(probes, 0);
    bindNativeProviderAuth('openai');
    await discovery.refresh('openai');
    assert.equal(probes, 1);
    assert.equal(changes, 0);
    bindNativeProviderAuth('openai');
    await discovery.refresh('openai');
    assert.equal(changes, 1);
    assert.ok(ids('openai', 'codex').includes(codexModel.id));
  } finally {
    discovery.close();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    rmSync(profile, { recursive: true, force: true });
  }
});

test('a failed startup probe retries after 30 seconds and stops after success', async t => {
  let claudeAttempts = 0;
  const { discovery, timers } = fixture(t, async (kind, options) => {
    if (kind === 'codex') {
      await options?.onModelsListed?.([codexModel]);
      return true;
    }
    claudeAttempts++;
    if (claudeAttempts === 1) throw new Error('network not ready');
    options?.onSupportedModels?.([claudeModel]);
    return true;
  });

  discovery.resume();
  await waitFor(() => claudeAttempts === 1 && timers.pending().length === 1);
  assert.deepEqual(timers.delays(), [30_000]);

  timers.fireNext();
  await waitFor(() => ids('anthropic', 'claude-code').includes(claudeModel.resolvedModel));

  assert.equal(claudeAttempts, 2);
  assert.equal(timers.pending().length, 0);
});

test('retries use 30 seconds, 2 minutes and 10 minutes, then stop after three retries', async t => {
  let attempts = 0;
  const { discovery, timers } = fixture(t, async (kind, options) => {
    if (kind === 'codex') return false;
    attempts++;
    options?.onSupportedModels?.([]);
    return true;
  });

  await discovery.refresh('anthropic');
  assert.equal(attempts, 1);
  for (const [index, delayMs] of [30_000, 120_000, 600_000].entries()) {
    assert.deepEqual(timers.delays(), [delayMs]);
    timers.fireNext();
    await waitFor(() => attempts === index + 2 && (index === 2 || timers.pending().length === 1));
  }

  assert.equal(attempts, 4);
  assert.equal(timers.pending().length, 0);
});

test('logout, disable, close and owner change cancel pending retries', async t => {
  const fail = async (kind: string, options: { onSupportedModels?: (rows: unknown[]) => void }) => {
    if (kind === 'codex') return false;
    options?.onSupportedModels?.([]);
    return true;
  };

  await t.test('logout', async st => {
    const { discovery, timers } = fixture(st, fail);
    await discovery.refresh('anthropic');
    assert.equal(timers.pending().length, 1);
    discovery.authChanged('anthropic', false);
    assert.equal(timers.pending().length, 0);
  });

  await t.test('disable', async st => {
    let calls = 0;
    const { state, discovery, timers } = fixture(st, async (kind, options) => {
      calls++;
      return fail(kind, options);
    });
    await discovery.refresh('anthropic');
    assert.equal(calls, 1);
    assert.equal(timers.pending().length, 1);
    state.disabled = 'anthropic';
    await discovery.refresh('anthropic');
    assert.equal(calls, 1);
    assert.equal(timers.pending().length, 0);
  });

  await t.test('close', async st => {
    const { discovery, timers } = fixture(st, fail);
    await discovery.refresh('anthropic');
    assert.equal(timers.pending().length, 1);
    discovery.close();
    assert.equal(timers.pending().length, 0);
  });

  await t.test('owner change', async st => {
    let calls = 0;
    const { state, discovery, timers } = fixture(st, async (kind, options) => {
      calls++;
      return fail(kind, options);
    });
    await discovery.refresh('anthropic');
    assert.equal(calls, 1);
    assert.equal(timers.pending().length, 1);
    state.current = false;
    await discovery.refresh('anthropic');
    assert.equal(timers.pending().length, 0);
    state.current = true;
    await settle();
    assert.equal(calls, 1);
  });
});

test('a retry after a binding-generation discard re-reads binding and publishes', async t => {
  let calls = 0;
  const { state, discovery, timers } = fixture(t, async (kind, options) => {
    if (kind === 'codex') {
      calls++;
      await options?.onModelsListed?.([codexModel]);
      if (calls === 1) state.binding = 'replaced';
      return true;
    }
    return false;
  });

  await discovery.refresh('openai');
  assert.equal(calls, 1);
  assert.ok(!ids('openai', 'codex').includes(codexModel.id));
  assert.deepEqual(timers.delays(), [30_000]);

  timers.fireNext();
  await waitFor(() => ids('openai', 'codex').includes(codexModel.id));
  assert.equal(calls, 2);
  assert.equal(state.changes, 1);
  assert.equal(timers.pending().length, 0);
});

test('a new refresh cancels a pending retry and the same provider never probes twice at once', async t => {
  let calls = 0;
  let release: (() => void) | undefined;
  const { discovery, timers } = fixture(t, async (kind, options) => {
    if (kind !== 'codex') return false;
    calls++;
    if (calls === 1) throw new Error('temporary');
    if (calls === 2) {
      await new Promise<void>(resolve => { release = resolve; });
      await options?.onModelsListed?.([codexModel]);
      return true;
    }
    await options?.onModelsListed?.([codexModel]);
    return true;
  });

  await discovery.refresh('openai');
  assert.equal(calls, 1);
  assert.equal(timers.pending().length, 1);

  const first = discovery.refresh('openai');
  await waitFor(() => calls === 2);
  const second = discovery.refresh('openai');
  assert.equal(calls, 2);
  assert.equal(timers.pending().length, 0);
  release?.();
  await Promise.all([first, second]);
  assert.equal(calls, 2);
  assert.ok(ids('openai', 'codex').includes(codexModel.id));
});
