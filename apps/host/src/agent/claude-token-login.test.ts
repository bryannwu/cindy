import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { configureHostOwner, readClaudeSubscriptionState } from './claude-auth.mjs';
import { createClaudeSubscriptionAuth } from './runtime.js';
import { createHostNativeModelDiscovery } from '../assembly/native-model-discovery.js';
import { createClaudeNativeCli } from '../../../desktop/src/main/maker-host/claude-native-cli.js';
import { peekClaudeCliLoginStatus, publishClaudeCliLoginStatus, resetClaudeCliLoginStatusForTest } from '../../../desktop/src/main/maker-host/claude-native-cli-status.js';
import { bindNativeProviderAuth, claimDetectedNativeProviderAuth, isNativeProviderAuthBound } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { hasClaudeNativeLogin, hasClaudeNativeLoginUnbound } from '../../../desktop/src/main/maker-host/claude-native-auth.js';
import { getActiveCatalog, setAnthropicDiscoveredModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { readClaudeCliLoginStatusBySpawn } from '@cindy/maker-core/claude-cli-login-status';

const OWNER = 'owner-host-claude-token';
const FAKE_TOKEN = `sk-ant-oat01-${'F'.repeat(95)}`;
const scriptTest = process.platform === 'win32'
  ? { skip: 'Fixture uses a POSIX executable script' }
  : {};

const ids = (provider: string, engine: 'claude-code') =>
  getActiveCatalog().providers.find(providerView => providerView.id === provider)?.models[engine]?.map(model => model.id) ?? [];

function fakeClaudeScript(recordPath: string): string {
  return `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || '', '.claude');
fs.appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
  args,
  descriptor: process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR ?? null,
  envToken: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
}) + '\\n');
const state = JSON.parse(fs.readFileSync(path.join(configDir, 'fake-state.json'), 'utf8'));
const skipSettings = args.includes('--setting-sources');
let source = null;
if (state.mode === 'ordinary') source = 'ordinary';
if (state.mode === 'descriptor' && process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR) {
  try {
    const fd = Number(process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR);
    const buffer = Buffer.alloc(4096);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (buffer.subarray(0, length).toString('utf8').trim() === state.token) source = 'descriptor';
  } catch {}
}
if (state.mode === 'settings' && !skipSettings) {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8'));
    if (settings.env?.CLAUDE_CODE_OAUTH_TOKEN === state.token) source = 'settings';
  } catch {}
}
const loggedIn = source !== null;
if (args.includes('--json')) {
  if (!loggedIn) process.stdout.write(JSON.stringify({ loggedIn: false, authMethod: 'none' }));
  else if (source === 'ordinary') process.stdout.write(JSON.stringify({
    loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty',
    email: 'fake@example.test', subscriptionType: 'max', orgName: 'Fake org', orgId: 'fake-org',
  }));
  else process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty' }));
} else if (args.includes('--text')) {
  if (source === 'descriptor') process.stdout.write('Auth token: CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR\\n');
  else if (source === 'settings') process.stdout.write('Auth token: CLAUDE_CODE_OAUTH_TOKEN\\n');
  else if (source === 'ordinary') process.stdout.write('Login method: Claude Max account\\nOrganization: Fake org\\nEmail: fake@example.test\\n');
  else process.stdout.write('');
}
`;
}

function fixture(t: TestContext, options: { bind?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-claude-token-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const configDir = path.join(home, '.claude');
  const profile = path.join(root, 'profile');
  for (const dir of [configDir, profile]) fs.mkdirSync(dir, { recursive: true });
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.HOME = process.env.USERPROFILE = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  resetClaudeCliLoginStatusForTest();
  setAnthropicDiscoveredModels([]);
  t.after(() => {
    resetClaudeCliLoginStatusForTest();
    setAnthropicDiscoveredModels([]);
  });
  if (options.bind !== false) bindNativeProviderAuth('anthropic', { sharedSystem: true });
  const record = path.join(root, 'claude-calls.jsonl');
  const binary = path.join(root, 'claude');
  fs.writeFileSync(binary, fakeClaudeScript(record), { mode: 0o755 });
  const setState = (mode: 'ordinary' | 'settings' | 'descriptor', token = FAKE_TOKEN) => {
    fs.writeFileSync(path.join(configDir, 'fake-state.json'), JSON.stringify({ mode, token }));
  };
  const writeToken = (mode: 'settings' | 'descriptor', token = FAKE_TOKEN) => {
    if (mode === 'descriptor') fs.writeFileSync(path.join(configDir, 'cindy-long-lived-token'), `${token}\n`, { mode: 0o600 });
    else fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: token } }));
  };
  const calls = () => fs.existsSync(record)
    ? fs.readFileSync(record, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as {
      args: string[]; descriptor: string | null; envToken: string | null;
    })
    : [];
  const env = { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home };
  return { root, home, configDir, profile, binary, setState, writeToken, calls, env };
}

function createDiscovery(profileDir: string, auth: ReturnType<typeof createClaudeSubscriptionAuth>) {
  const discovery = createHostNativeModelDiscovery({
    profileDir,
    codexHome: () => path.join(profileDir, 'codex'),
    isCurrent: () => true,
    isHeld: () => false,
    holdGeneration: () => 0,
    enabled: () => true,
  });
  discovery.attachRuntime({
    maker: {
      async refreshAgentLocalModels(kind, options) {
        assert.equal(kind, 'claude-code');
        const state = await auth.getState({ credentialMode: 'oauth-bearer' });
        if (!state.authenticated) return false;
        options?.onSupportedModels?.([{ value: 'sonnet', resolvedModel: 'claude-sonnet-9-7', supportsFastMode: true }]);
        return true;
      },
    },
    claudeAuth: () => auth.getState({ credentialMode: 'oauth-bearer' }),
  });
  return discovery;
}

test('Host startup reads ordinary login, settings token, and descriptor token as connected without leaking the token', { ...scriptTest, timeout: 60_000 }, async t => {
  for (const mode of ['ordinary', 'settings', 'descriptor'] as const) {
    await t.test(mode, async st => {
      const f = fixture(st);
      const token = `${FAKE_TOKEN}${mode}`;
      f.setState(mode, token);
      if (mode !== 'ordinary') f.writeToken(mode, token);

      const state = await readClaudeSubscriptionState({ binary: () => f.binary, env: f.env });

      assert.deepEqual(state, { cliLoggedIn: true, allowed: true, connected: true });
      assert.equal(peekClaudeCliLoginStatus()?.loggedIn, true);
      assert.ok(!JSON.stringify(state).includes(token));
      assert.ok(!JSON.stringify(peekClaudeCliLoginStatus()).includes(token));
      const calls = f.calls();
      assert.ok(calls.length > 0);
      assert.ok(!JSON.stringify(calls).includes(token));
      assert.ok(calls.every(call => call.envToken === null));
      assert.equal(calls[0]!.descriptor, mode === 'descriptor' ? '3' : null);
    });
  }
});

test('startup probe keeps a correct status and clears an invalid token', { ...scriptTest, timeout: 60_000 }, async t => {
  const f = fixture(t);
  f.setState('descriptor');
  f.writeToken('descriptor');
  publishClaudeCliLoginStatus({ loggedIn: true, authMethod: 'claude.ai', email: 'cached@example.test', subscriptionType: 'max' });

  const valid = await readClaudeSubscriptionState({ binary: f.binary, env: f.env });
  assert.deepEqual(valid, { cliLoggedIn: true, allowed: true, connected: true });
  assert.equal(peekClaudeCliLoginStatus()?.loggedIn, true);

  const unavailableBinary = await readClaudeSubscriptionState({ binary: () => null, env: f.env });
  assert.deepEqual(unavailableBinary, { cliLoggedIn: false, allowed: false, connected: true });
  assert.equal(peekClaudeCliLoginStatus()?.loggedIn, true);

  const failedProbe = await readClaudeSubscriptionState({ binary: path.join(f.root, 'missing-claude'), env: f.env });
  assert.equal(failedProbe.cliLoggedIn, false);
  assert.equal(peekClaudeCliLoginStatus()?.loggedIn, true);

  fs.writeFileSync(path.join(f.configDir, 'cindy-long-lived-token'), 'invalid-token\n', { mode: 0o600 });
  const invalid = await readClaudeSubscriptionState({ binary: () => f.binary, env: f.env });
  assert.deepEqual(invalid, { cliLoggedIn: false, allowed: false, connected: false });
  assert.equal(peekClaudeCliLoginStatus()?.loggedIn, false);
});

test('Host auth and native model discovery publish Claude models for ordinary, settings, and descriptor-only sign-in', { ...scriptTest, timeout: 60_000 }, async t => {
  for (const mode of ['ordinary', 'settings', 'descriptor'] as const) {
    await t.test(mode, async st => {
      const f = fixture(st);
      const token = `${FAKE_TOKEN}${mode}`;
      f.setState(mode, token);
      if (mode !== 'ordinary') f.writeToken(mode, token);
      const cli = createClaudeNativeCli({
        binaryPath: () => f.binary,
        resolveOutboundProxy: () => null,
        readStatus: readClaudeCliLoginStatusBySpawn,
      });
      st.after(() => cli.resetClaudeNativeCliForTest());
      const auth = createClaudeSubscriptionAuth(null, async () => null, cli);
      const status = await cli.refreshClaudeCliLoginStatus({ force: true });
      assert.equal(status.loggedIn, true);
      if (mode !== 'ordinary') assert.equal(status.storedLogin, false);

      if (mode === 'descriptor') {
        const before = f.calls().length;
        await assert.rejects(cli.readClaudeCliPlanUsage(), /claude stored login unavailable/);
        assert.equal(f.calls().length, before);
      }
      const discovery = createDiscovery(f.profile, auth);
      st.after(() => discovery.close());

      await discovery.refresh('anthropic');

      assert.ok(ids('anthropic', 'claude-code').includes('claude-sonnet-9-7'));
      assert.ok(!JSON.stringify(getActiveCatalog()).includes(token));
      assert.ok(!JSON.stringify(f.calls()).includes(token));
    });
  }
});

test('a fresh Host with only a descriptor token binds the account on claim and lists Claude models', { ...scriptTest, timeout: 60_000 }, async t => {
  const f = fixture(t, { bind: false });
  const token = `${FAKE_TOKEN}descriptor-only`;
  f.setState('descriptor', token);
  f.writeToken('descriptor', token);

  const beforeClaim = await readClaudeSubscriptionState({ binary: () => f.binary, env: f.env });
  assert.deepEqual(beforeClaim, { cliLoggedIn: true, allowed: false, connected: false });
  assert.equal(peekClaudeCliLoginStatus()?.loggedIn, true);
  assert.equal(isNativeProviderAuthBound('anthropic', { repair: false }), false);

  assert.equal(claimDetectedNativeProviderAuth('anthropic', hasClaudeNativeLoginUnbound), true);
  assert.equal(isNativeProviderAuthBound('anthropic', { repair: false }), true);
  assert.equal(hasClaudeNativeLogin(), true);

  const cli = createClaudeNativeCli({
    binaryPath: () => f.binary,
    resolveOutboundProxy: () => null,
    readStatus: readClaudeCliLoginStatusBySpawn,
  });
  t.after(() => cli.resetClaudeNativeCliForTest());
  const auth = createClaudeSubscriptionAuth(null, async () => null, cli);
  const discovery = createDiscovery(f.profile, auth);
  t.after(() => discovery.close());

  await discovery.refresh('anthropic');

  assert.ok(ids('anthropic', 'claude-code').includes('claude-sonnet-9-7'));
  assert.ok(!JSON.stringify(getActiveCatalog()).includes(token));
});
