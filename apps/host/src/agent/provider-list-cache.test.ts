import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import { configureHostOwner } from './claude-auth.mjs';
import { createProviderCatalog } from './providers.mjs';
import { createHostProviderConfig } from './provider-config.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import {
  getActiveCatalog,
  getActiveCatalogRevision,
  getXdGatewayModels,
  markXdGatewayModelAccessUnknown,
  setCustomProviders,
  setXdGatewayModels,
} from '../../../desktop/src/main/maker-host/active-catalog.js';
import {
  onClaudeCliLoginStatusChange,
  peekClaudeCliLoginStatusRevision,
  publishClaudeCliLoginStatus,
  resetClaudeCliLoginStatusForTest,
} from '../../../desktop/src/main/maker-host/claude-native-cli-status.js';
import {
  getHostModelAccessStore,
  onProviderDisableChange,
  readModelDisableOverrides,
  setModelsDisabled,
  setProviderDisabled,
} from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { createRemoteProviderAccessStore } from '../../../desktop/src/main/maker-host/remoteProviderAccessStoreCore.js';
import { createCustomProvider, deleteCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.js';
import { writeModelImageInputOverride } from '../../../desktop/src/main/maker-host/model-catalog-override-store.js';
import { scrubSharedProviderCatalog } from '@cindy/device-link';

const OWNER = 'owner-provider-list-cache';

async function createHostCatalogFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-provider-list-cache-')));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  const db = new Database(':memory:');
  db.exec(
    'CREATE TABLE custom_providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, runtimes TEXT NOT NULL, '
    + 'auth TEXT, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
  );
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, OWNER);
  resetClaudeCliLoginStatusForTest();
  setXdGatewayModels([]);
  setCustomProviders([]);
  t.after(async () => {
    resetClaudeCliLoginStatusForTest();
    setXdGatewayModels([]);
    setCustomProviders([]);
    clearCurrentDbClient(client);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    await client.dispose().catch(() => undefined);
    db.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const credentials = await createCredentialStore({
    userDataDir: profileDir,
    codec: {
      encrypt: value => Buffer.from(value, 'utf8').toString('base64'),
      decrypt: value => Buffer.from(value, 'base64').toString('utf8'),
    },
  });
  const remoteAccess = createRemoteProviderAccessStore({
    withAvailabilityPolicyMutation: async (_providerId, work) => work(),
  });
  const config = createHostProviderConfig({
    profileDir,
    ownerId: OWNER,
    credentials,
    openExternal: async () => {},
    gatewayConnected: () => true,
    getClaudeBinary: () => null,
    getCodexBinary: () => null,
    getPiBinary: () => null,
    getRemoteProviderInvocationEnabled: id => remoteAccess.isRemoteProviderInvocationAllowed(id),
    isProfileHeld: () => false,
    profileHoldGeneration: () => 0,
  });
  t.after(async () => { await config.close().catch(() => undefined); });

  let clock = 1_000_000;
  let applyCount = 0;
  let readCount = 0;
  let fetchCount = 0;
  const gatewayModels = [
    { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', agents: ['claude-code', 'pi'], availability: 'available', contextWindow: 200_000 },
    { id: 'gpt-5', name: 'GPT-5', agents: ['codex', 'pi'], availability: 'available', contextWindow: 200_000 },
  ];

  const listProviders = createProviderCatalog({
    readProviders: async (connected, onByokUnavailable) => {
      readCount += 1;
      return config.publicViews(connected, { onByokUnavailable });
    },
    readDisabledProviders: () => readModelDisableOverrides().disabledProviders ?? {},
    readHiddenProviders: () => readModelDisableOverrides().hiddenProviders ?? {},
    applyModels: (models, options) => {
      applyCount += 1;
      setXdGatewayModels(models, options);
      getActiveCatalog();
    },
    markModelsUnknown: () => markXdGatewayModelAccessUnknown(),
    readModels: () => getXdGatewayModels(),
    fetchModels: async () => {
      fetchCount += 1;
      return gatewayModels;
    },
    readHoldGeneration: () => 0,
    isProfileHeld: () => false,
    resultCacheMs: 2_000,
    readSnapshotVersion: () => `${getActiveCatalogRevision()}:${peekClaudeCliLoginStatusRevision()}:${remoteAccess.remoteProviderAccessEpoch()}`,
    now: () => clock,
  });
  const offAccess = getHostModelAccessStore().onChanged(() => listProviders.invalidateResultCache());
  const offDisable = onProviderDisableChange(() => listProviders.invalidateResultCache());
  const offClaude = onClaudeCliLoginStatusChange(() => listProviders.invalidateResultCache());
  const offRemote = remoteAccess.onRemoteProviderAccessChanged(() => listProviders.invalidateResultCache());
  t.after(() => {
    offAccess();
    offDisable();
    offClaude();
    offRemote();
  });

  return {
    config,
    remoteAccess,
    listProviders,
    advanceClock: (ms: number) => { clock += ms; },
    counts: () => ({ applyCount, readCount, fetchCount }),
    resetCounts: () => { applyCount = 0; readCount = 0; fetchCount = 0; },
  };
}

test('steady-state repeated and concurrent queries avoid redundant catalog rebuilds and reads', async t => {
  const f = await createHostCatalogFixture(t);
  const gateway = { endpoint: 'https://gateway.example.test', credential: 'key-1' };

  const first = await f.listProviders({ gateway, ownerId: OWNER });
  assert.ok(first.providers.length > 0);
  const revAfterWarmup = getActiveCatalogRevision();
  f.resetCounts();

  for (let i = 0; i < 10; i += 1) {
    const res = await f.listProviders({ gateway, ownerId: OWNER });
    assert.equal(res.providers.length, first.providers.length);
  }
  assert.deepEqual(f.counts(), { applyCount: 0, readCount: 0, fetchCount: 0 });
  assert.equal(getActiveCatalogRevision(), revAfterWarmup);

  f.advanceClock(3_000);
  await f.listProviders({ gateway, ownerId: OWNER });
  assert.deepEqual(f.counts(), { applyCount: 0, readCount: 1, fetchCount: 0 });
  assert.equal(getActiveCatalogRevision(), revAfterWarmup);

  f.listProviders.invalidateResultCache();
  f.resetCounts();
  const concurrent = await Promise.all(
    Array.from({ length: 6 }, () => f.listProviders({ gateway, ownerId: OWNER })),
  );
  assert.equal(concurrent.length, 6);
  assert.deepEqual(f.counts(), { applyCount: 0, readCount: 1, fetchCount: 0 });
  assert.equal(getActiveCatalogRevision(), revAfterWarmup);

  concurrent[0]!.providers.push({ id: 'mutated' } as never);
  const afterMutation = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterMutation.providers.some(p => p.id === 'mutated'), false);
});

test('provider add/delete, model toggles, login/logout/switch, and permission changes are visible immediately', async t => {
  const f = await createHostCatalogFixture(t);
  const gateway = { endpoint: 'https://gateway.example.test', credential: 'key-1' };

  const initial = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(initial.providers.find(p => p.id === 'anthropic')?.remoteInvocationEnabled, false);
  assert.equal(initial.providers.some(p => p.id === 'custom-vendor'), false);

  await f.remoteAccess.setRemoteProviderInvocationEnabled('anthropic', true);
  const afterPerm = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterPerm.providers.find(p => p.id === 'anthropic')?.remoteInvocationEnabled, true);

  setProviderDisabled('openai', true);
  const afterProviderToggle = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterProviderToggle.disabledProviders?.openai, true);

  setModelsDisabled('xd', ['gpt-5'], true);
  const afterModelToggle = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(
    afterModelToggle.providers.find(p => p.id === 'xd')?.models.codex?.find(m => m.id === 'gpt-5')?.disabled,
    true,
  );

  await createCustomProvider({
    id: 'vendor',
    name: 'Custom Vendor',
    runtimes: {
      'claude-code': { baseUrl: 'https://vendor.example.test/v1', wireProtocol: 'anthropic-messages', models: [{ id: 'vendor-1', name: 'Vendor 1' }] },
    },
    auth: { method: 'apiKey' },
  });
  f.listProviders.invalidateResultCache();
  const afterAdd = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterAdd.providers.some(p => p.id === 'vendor'), true);

  await deleteCustomProvider('vendor');
  f.listProviders.invalidateResultCache();
  const afterDelete = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterDelete.providers.some(p => p.id === 'vendor'), false);

  await writeModelImageInputOverride([{ providerId: 'xd', agent: 'pi', modelId: 'gpt-5' }], false, async () => {});
  f.listProviders.invalidateResultCache();
  const afterOverride = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(
    afterOverride.providers.find(p => p.id === 'xd')?.models.pi?.find(m => m.id === 'gpt-5')?.supportsImageInput,
    false,
  );

  publishClaudeCliLoginStatus({ loggedIn: true, authMethod: 'claude.ai', email: 'alice@example.test' });
  const afterLogin = await f.listProviders({ gateway, ownerId: OWNER });
  assert.ok(afterLogin.providers.some(p => p.id === 'anthropic'));

  publishClaudeCliLoginStatus({ loggedIn: false, authMethod: 'none' });
  const afterLogout = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterLogout.providers.find(p => p.id === 'anthropic')?.connected, false);

  publishClaudeCliLoginStatus({ loggedIn: true, authMethod: 'claude.ai', email: 'bob@example.test' });
  f.resetCounts();
  await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(f.counts().readCount, 1);
});

test('different accounts, credentials, and caller permissions never leak cached results', async () => {
  let clock = 5_000;
  let reads = 0;
  let currentOwner = 'owner-a';
  let appliedModels: unknown[] = [];
  const catalog = createProviderCatalog({
    readProviders: async () => {
      reads += 1;
      return [{
        id: 'anthropic',
        name: `Claude (${currentOwner})`,
        source: 'builtin',
        connected: true,
        customIcon: 'data:image/png;base64,AAAA',
        subscriptionAccountKeys: [`secret-key-${currentOwner}`],
        models: { 'claude-code': [{ id: `model-${currentOwner}` }] },
        routing: {},
        auth: { method: 'oauth' },
        agents: ['claude-code'],
      } as never];
    },
    readDisabledProviders: () => ({ openai: true }),
    readHiddenProviders: () => ({ xai: true }),
    applyModels(models) { appliedModels = [...models]; },
    readModels: () => appliedModels,
    fetchModels: async ({ credential }) => [{ id: `gw-${credential}` }],
    resultCacheMs: 5_000,
    now: () => clock,
  });

  const gatewayA = { endpoint: 'https://gw.example.test', credential: 'cred-a' };
  const gatewayB = { endpoint: 'https://gw.example.test', credential: 'cred-b' };

  const resA = await catalog({ gateway: gatewayA, ownerId: 'owner-a', ownerGeneration: 1 });
  assert.equal(resA.providers[0]!.name, 'Claude (owner-a)');
  assert.equal(reads, 1);

  currentOwner = 'owner-b';
  const resB = await catalog({ gateway: gatewayB, ownerId: 'owner-b', ownerGeneration: 1 });
  assert.equal(resB.providers[0]!.name, 'Claude (owner-b)');
  assert.equal(reads, 2);

  const resOwner = await catalog({ gateway: gatewayB, ownerId: 'owner-b', ownerGeneration: 1 });
  assert.equal(reads, 2);
  const resOwnerGen2 = await catalog({ gateway: gatewayB, ownerId: 'owner-b', ownerGeneration: 2 });
  assert.equal(reads, 3);
  assert.equal(resOwnerGen2.ownerGeneration, 2);

  const sharedPeerProjected = scrubSharedProviderCatalog(resOwner) as {
    providers: Record<string, unknown>[];
  };
  assert.deepEqual(resOwner.providers[0]!.subscriptionAccountKeys, ['secret-key-owner-b']);
  assert.equal('subscriptionAccountKeys' in sharedPeerProjected.providers[0]!, false);
  assert.equal('customIcon' in sharedPeerProjected.providers[0]!, false);
  const cachedOwnerAgain = await catalog({ gateway: gatewayB, ownerId: 'owner-b', ownerGeneration: 2 });
  assert.equal(reads, 3);
  assert.deepEqual(cachedOwnerAgain.providers[0]!.subscriptionAccountKeys, ['secret-key-owner-b']);
  clock += 100;
});

test('failures, rejections, degraded BYOK reads, and mid-flight invalidations are never cached', async () => {
  let clock = 10_000;
  let shouldRejectRead = false;
  let shouldFailFetch = false;
  let byokUnavailable = false;
  let readCalls = 0;
  let fetchCalls = 0;
  let releaseFirstRead: (() => void) | null = null;
  let label = 'v1';

  const catalog = createProviderCatalog({
    readProviders: async (_connected, onByokUnavailable) => {
      readCalls += 1;
      if (shouldRejectRead) throw new Error('transient db failure');
      if (byokUnavailable) onByokUnavailable();
      if (releaseFirstRead) {
        const wait = releaseFirstRead;
        releaseFirstRead = null;
        await new Promise<void>(resolve => { wait(); setTimeout(resolve, 15); });
      }
      return [{ id: 'anthropic', name: label } as never];
    },
    applyModels() {},
    readModels: () => [],
    fetchModels: async () => {
      fetchCalls += 1;
      if (shouldFailFetch) throw new Error('upstream 503');
      return [{ id: 'm1' }];
    },
    resultCacheMs: 5_000,
    now: () => clock,
  });

  const gateway = { endpoint: 'https://gw.example.test', credential: 'cred' };

  shouldFailFetch = true;
  const failedFetch = await catalog({ gateway, ownerId: 'owner-x' });
  assert.ok(failedFetch.error);
  assert.equal(fetchCalls, 1);
  assert.equal(readCalls, 1);

  shouldFailFetch = false;
  const recoveredFetch = await catalog({ gateway, ownerId: 'owner-x' });
  assert.equal(recoveredFetch.error, undefined);
  assert.equal(fetchCalls, 2);
  assert.equal(readCalls, 2);

  catalog.invalidateResultCache();
  shouldRejectRead = true;
  await assert.rejects(catalog({ gateway, ownerId: 'owner-x' }), /transient db failure/);
  assert.equal(readCalls, 3);

  shouldRejectRead = false;
  const recoveredRead = await catalog({ gateway, ownerId: 'owner-x' });
  assert.equal(recoveredRead.providers[0]!.name, 'v1');
  assert.equal(readCalls, 4);

  catalog.invalidateResultCache();
  byokUnavailable = true;
  const degraded = await catalog({ gateway, ownerId: 'owner-x' });
  assert.equal(degraded.byokReadUnavailable, true);
  assert.equal(readCalls, 5);

  byokUnavailable = false;
  const afterDegraded = await catalog({ gateway, ownerId: 'owner-x' });
  assert.equal(afterDegraded.byokReadUnavailable, undefined);
  assert.equal(readCalls, 6);

  catalog.invalidateResultCache();
  let enteredFirst!: () => void;
  const firstEntered = new Promise<void>(resolve => { enteredFirst = resolve; });
  releaseFirstRead = enteredFirst;
  label = 'stale-in-flight';
  const inflight = catalog({ gateway, ownerId: 'owner-x' });
  await firstEntered;
  label = 'fresh-after-mutation';
  catalog.invalidateResultCache();
  const afterMutation = await catalog({ gateway, ownerId: 'owner-x' });
  await inflight;
  assert.equal(afterMutation.providers[0]!.name, 'fresh-after-mutation');
  const cachedFresh = await catalog({ gateway, ownerId: 'owner-x' });
  assert.equal(cachedFresh.providers[0]!.name, 'fresh-after-mutation');
  clock += 100;
});
