import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
import { commitVolatileAppSession, getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import {
  getActiveCatalog,
  getActiveCatalogRevision,
  getXdGatewayModels,
  markXdGatewayModelAccessUnknown,
  setAnthropicDiscoveredModels,
  setCustomProviderConfigs,
  setCustomProviders,
  setLocalCatalogOverrides,
  setXdGatewayModels,
} from '../../../desktop/src/main/maker-host/active-catalog.js';
import {
  publishClaudeCliLoginStatus,
  resetClaudeCliLoginStatusForTest,
} from '../../../desktop/src/main/maker-host/claude-native-cli-status.js';
import {
  readModelDisableOverrides,
  setModelsDisabled,
  setProviderDisabled,
} from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { setProviderRunLocation } from '../../../desktop/src/main/maker-host/provider-run-location-store.js';
import { createRemoteProviderAccessStore } from '../../../desktop/src/main/maker-host/remoteProviderAccessStoreCore.js';
import { createCustomProvider, deleteCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.js';
import { writeModelImageInputOverride } from '../../../desktop/src/main/maker-host/model-catalog-override-store.js';
import { createSubscriptionProvider, deleteCreatedSubscriptionProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { scrubSharedProviderCatalog } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';

const OWNER = 'owner-provider-list-cache';

async function createHostCatalogFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-provider-list-cache-')));
  configureUserDataDir(profileDir);
  const previousSession = getActiveAppSession();
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  const db = new Database(':memory:');
  db.exec(
    'CREATE TABLE custom_providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, runtimes TEXT NOT NULL, '
    + 'auth TEXT, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
  );
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, OWNER);
  resetClaudeCliLoginStatusForTest();
  setAnthropicDiscoveredModels([]);
  setXdGatewayModels([]);
  setCustomProviders([]);
  t.after(async () => {
    resetClaudeCliLoginStatusForTest();
    setAnthropicDiscoveredModels([]);
    setXdGatewayModels([]);
    setCustomProviders([]);
    setLocalCatalogOverrides({ version: 1, additions: {}, patches: {} });
    clearCurrentDbClient(client);
    commitVolatileAppSession(previousSession.mode, previousSession.dataOwnerId, true);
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

  let applyCount = 0;
  let readCount = 0;
  let fetchCount = 0;
  let gatewayModels = [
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
  });

  return {
    profileDir,
    credentials,
    config,
    remoteAccess,
    listProviders,
    setGatewayModels: (next: typeof gatewayModels) => { gatewayModels = next; },
    counts: () => ({ applyCount, readCount, fetchCount }),
    resetCounts: () => { applyCount = 0; readCount = 0; fetchCount = 0; },
  };
}

test('steady-state repeated and concurrent queries avoid redundant catalog rebuilds while reading fresh state', async t => {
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
  assert.deepEqual(f.counts(), { applyCount: 0, readCount: 10, fetchCount: 0 });
  assert.equal(getActiveCatalogRevision(), revAfterWarmup);

  f.resetCounts();
  const concurrent = await Promise.all(
    Array.from({ length: 6 }, () => f.listProviders({ gateway, ownerId: OWNER })),
  );
  assert.equal(concurrent.length, 6);
  assert.deepEqual(f.counts(), { applyCount: 0, readCount: 6, fetchCount: 0 });
  assert.equal(getActiveCatalogRevision(), revAfterWarmup);
});

test('live active-catalog comparison re-syncs after external mutations, catalog resets, and owner switches', async t => {
  const f = await createHostCatalogFixture(t);
  const gateway = { endpoint: 'https://gateway.example.test', credential: 'key-1' };

  await f.listProviders({ gateway, ownerId: OWNER });
  f.resetCounts();

  setCustomProviderConfigs([{
    id: 'external-vendor',
    name: 'External Vendor',
    runtimes: {
      'claude-code': { baseUrl: 'https://external.example.test/v1', wireProtocol: 'anthropic-messages', models: [{ id: 'ext-1', name: 'Ext 1' }] },
    },
    auth: { method: 'apiKey' },
  }]);
  assert.equal(getActiveCatalog().providers.some(p => p.id === 'external-vendor'), true);
  const afterExternalCustom = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterExternalCustom.providers.some(p => p.id === 'external-vendor'), false);
  assert.equal(getActiveCatalog().providers.some(p => p.id === 'external-vendor'), false);

  await createCustomProvider({
    id: 'owner-vendor',
    name: 'Owner Vendor',
    runtimes: {
      'claude-code': { baseUrl: 'https://owner.example.test/v1', wireProtocol: 'anthropic-messages', models: [{ id: 'own-1', name: 'Own 1' }] },
    },
    auth: { method: 'apiKey' },
  });
  const withOwnerVendor = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(withOwnerVendor.providers.some(p => p.id === 'owner-vendor'), true);

  setCustomProviders([]);
  assert.equal(getActiveCatalog().providers.some(p => p.id === 'owner-vendor'), false);
  const afterReset = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterReset.providers.some(p => p.id === 'owner-vendor'), true);

  setLocalCatalogOverrides({
    version: 1,
    additions: {},
    patches: {
      'xd:gpt-5': {
        agents: ['pi'],
        perAgent: { pi: { supportsImageInput: false } },
      },
    },
  });
  const revBeforeOverrideResync = getActiveCatalogRevision();
  await f.listProviders({ gateway, ownerId: OWNER });
  assert.ok(getActiveCatalogRevision() > revBeforeOverrideResync);

  setXdGatewayModels([{ id: 'mutated-external', name: 'Mutated', agents: ['claude-code'], availability: 'available' }]);
  f.resetCounts();
  const afterExternalModels = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(f.counts().applyCount, 1);
  assert.equal(afterExternalModels.providers.find(p => p.id === 'xd')?.models['claude-code']?.some(m => m.id === 'claude-sonnet-4-6'), true);

  const otherOwner = 'owner-provider-list-cache-second';
  configureHostOwner({ userDataDir: f.profileDir, ownerId: otherOwner });
  commitVolatileAppSession('cloud', otherOwner, true);
  const otherDb = new Database(':memory:');
  otherDb.exec(
    'CREATE TABLE custom_providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, runtimes TEXT NOT NULL, '
    + 'auth TEXT, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
  );
  const otherClient = createDbClientForHandle({ db: otherDb, drizzle: drizzle(otherDb, { schema }) });
  setCurrentDbClient(otherClient, otherOwner);
  const otherConfig = createHostProviderConfig({
    profileDir: f.profileDir,
    ownerId: otherOwner,
    credentials: f.credentials,
    openExternal: async () => {},
    gatewayConnected: () => true,
    getClaudeBinary: () => null,
    getCodexBinary: () => null,
    getPiBinary: () => null,
    isProfileHeld: () => false,
    profileHoldGeneration: () => 0,
  });
  t.after(async () => {
    await otherConfig.close().catch(() => undefined);
    clearCurrentDbClient(otherClient);
    await otherClient.dispose().catch(() => undefined);
    otherDb.close();
  });
  const otherViews = await otherConfig.publicViews(true);
  assert.equal(otherViews.some(p => p.id === 'owner-vendor'), false);
});

test('account removal, disable, re-login, default source switch, remote toggle, and model updates reflect immediately', async t => {
  const f = await createHostCatalogFixture(t);
  const gateway = { endpoint: 'https://gateway.example.test', credential: 'key-1' };

  const runLocationOf = (provider: ProviderView | undefined) => (provider as (ProviderView & { runLocation?: string }) | undefined)?.runLocation;
  const initial = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(initial.providers.find(p => p.id === 'anthropic')?.remoteInvocationEnabled, false);
  assert.equal(runLocationOf(initial.providers.find(p => p.id === 'anthropic')), undefined);

  await f.remoteAccess.setRemoteProviderInvocationEnabled('anthropic', true);
  const afterRemoteOn = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterRemoteOn.providers.find(p => p.id === 'anthropic')?.remoteInvocationEnabled, true);

  await f.remoteAccess.setRemoteProviderInvocationEnabled('anthropic', false);
  const afterRemoteOff = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterRemoteOff.providers.find(p => p.id === 'anthropic')?.remoteInvocationEnabled, false);

  setProviderDisabled('openai', true);
  const afterProviderDisable = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterProviderDisable.disabledProviders?.openai, true);

  setModelsDisabled('xd', ['gpt-5'], true);
  const afterModelDisable = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(
    afterModelDisable.providers.find(p => p.id === 'xd')?.models.codex?.find(m => m.id === 'gpt-5')?.disabled,
    true,
  );

  setProviderRunLocation('anthropic', 'remote-device-1');
  const afterSourceSwitch = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(runLocationOf(afterSourceSwitch.providers.find(p => p.id === 'anthropic')), 'remote-device-1');

  setProviderRunLocation('anthropic', null);
  const afterSourceReset = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(runLocationOf(afterSourceReset.providers.find(p => p.id === 'anthropic')), undefined);

  const subAccountId = `cindy-${createHash('sha256').update(OWNER).digest('hex').slice(0, 12)}-22222222-2222-4222-8222-222222222222`;
  await updatePool('anthropic', pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: subAccountId, paused: false, limit: 4, weight: 1 },
    ],
  }));
  const subProviderId = await createSubscriptionProvider('anthropic', subAccountId, 'Temp Account', () => 'bbbbbbbb');
  const afterSubAdd = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterSubAdd.providers.some(p => p.id === subProviderId), true);

  await updatePool('anthropic', pool => ({
    ...pool,
    accounts: pool.accounts.filter(account => account.id !== subAccountId),
  }));
  await deleteCreatedSubscriptionProvider(subProviderId);
  const afterSubRemove = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterSubRemove.providers.some(p => p.id === subProviderId), false);

  publishClaudeCliLoginStatus({ loggedIn: true, authMethod: 'claude.ai', email: 'alice@example.test' });
  const afterLogin = await f.listProviders({ gateway, ownerId: OWNER });
  assert.ok(afterLogin.providers.some(p => p.id === 'anthropic'));

  publishClaudeCliLoginStatus({ loggedIn: false, authMethod: 'none' });
  const afterLogout = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterLogout.providers.find(p => p.id === 'anthropic')?.connected, false);

  publishClaudeCliLoginStatus({ loggedIn: true, authMethod: 'claude.ai', email: 'bob@example.test' });
  await f.listProviders({ gateway, ownerId: OWNER });

  setAnthropicDiscoveredModels([
    { id: 'claude-opus-4-7', name: 'Claude Opus 4.7', contextWindow: 200_000, efforts: [], defaultEffort: null },
  ]);
  const afterDiscoveredModels = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(
    afterDiscoveredModels.providers.find(p => p.id === 'anthropic')?.models['claude-code']?.some(m => m.id === 'claude-opus-4-7'),
    true,
  );

  f.setGatewayModels([
    { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', agents: ['claude-code', 'pi'], availability: 'available', contextWindow: 200_000 },
    { id: 'gpt-5', name: 'GPT-5', agents: ['codex', 'pi'], availability: 'available', contextWindow: 200_000 },
    { id: 'new-gateway-model', name: 'New Gateway Model', agents: ['pi'], availability: 'available', contextWindow: 128_000 },
  ]);
  f.listProviders.invalidateModelsCache();
  const afterGatewayModelUpdate = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(
    afterGatewayModelUpdate.providers.find(p => p.id === 'xd')?.models.pi?.some(m => m.id === 'new-gateway-model'),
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
  const afterAdd = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterAdd.providers.some(p => p.id === 'vendor'), true);

  await deleteCustomProvider('vendor');
  const afterDelete = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(afterDelete.providers.some(p => p.id === 'vendor'), false);

  await writeModelImageInputOverride([{ providerId: 'xd', agent: 'pi', modelId: 'gpt-5' }], false, async () => {});
  const afterOverride = await f.listProviders({ gateway, ownerId: OWNER });
  assert.equal(
    afterOverride.providers.find(p => p.id === 'xd')?.models.pi?.find(m => m.id === 'gpt-5')?.supportsImageInput,
    false,
  );
});

test('different accounts never cross-leak, failures recover immediately, and mid-flight mutations are never served stale', async () => {
  let reads = 0;
  let currentOwner = 'owner-a';
  let appliedModels: unknown[] = [];
  let shouldRejectRead = false;
  let shouldFailFetch = false;
  let byokUnavailable = false;
  let fetchCalls = 0;
  let label = 'v1';
  let pauseFirstRead: (() => void) | null = null;
  const firstReadGate: { release: (() => void) | null } = { release: null };

  const catalog = createProviderCatalog({
    readProviders: async (_connected, onByokUnavailable) => {
      reads += 1;
      if (shouldRejectRead) throw new Error('transient db failure');
      if (byokUnavailable) onByokUnavailable();
      if (pauseFirstRead) {
        const notify = pauseFirstRead;
        pauseFirstRead = null;
        const snapshotLabel = label;
        notify();
        await new Promise<void>(resolve => { firstReadGate.release = resolve; });
        return [{
          id: 'anthropic',
          name: snapshotLabel,
          source: 'builtin',
          connected: true,
          models: { 'claude-code': [] },
          routing: {},
          auth: { method: 'oauth' },
          agents: ['claude-code'],
        } as never];
      }
      return [{
        id: 'anthropic',
        name: `${label} (${currentOwner})`,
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
    fetchModels: async ({ credential }) => {
      fetchCalls += 1;
      if (shouldFailFetch) throw new Error('upstream 503');
      return [{ id: `gw-${credential}` }];
    },
  });

  const gatewayA = { endpoint: 'https://gw.example.test', credential: 'cred-a' };
  const gatewayB = { endpoint: 'https://gw.example.test', credential: 'cred-b' };

  const resA = await catalog({ gateway: gatewayA, ownerId: 'owner-a', ownerGeneration: 1 });
  assert.equal(resA.providers[0]!.name, 'v1 (owner-a)');

  currentOwner = 'owner-b';
  const resB = await catalog({ gateway: gatewayB, ownerId: 'owner-b', ownerGeneration: 1 });
  assert.equal(resB.providers[0]!.name, 'v1 (owner-b)');

  const sharedPeerProjected = scrubSharedProviderCatalog(resB) as unknown as { providers: Record<string, unknown>[] };
  assert.deepEqual(resB.providers[0]!.subscriptionAccountKeys, ['secret-key-owner-b']);
  assert.equal('subscriptionAccountKeys' in sharedPeerProjected.providers[0]!, false);

  shouldFailFetch = true;
  catalog.invalidateModelsCache();
  const failedFetch = await catalog({ gateway: gatewayB, ownerId: 'owner-b', ownerGeneration: 1 });
  assert.ok(failedFetch.error);
  const fetchCountAfterFail = fetchCalls;

  shouldFailFetch = false;
  const recoveredFetch = await catalog({ gateway: gatewayB, ownerId: 'owner-b', ownerGeneration: 1 });
  assert.equal(recoveredFetch.error, undefined);
  assert.equal(fetchCalls, fetchCountAfterFail + 1);

  shouldRejectRead = true;
  await assert.rejects(catalog({ gateway: gatewayB, ownerId: 'owner-b', ownerGeneration: 1 }), /transient db failure/);

  shouldRejectRead = false;
  byokUnavailable = true;
  const degraded = await catalog({ gateway: gatewayB, ownerId: 'owner-b', ownerGeneration: 1 });
  assert.equal(degraded.byokReadUnavailable, true);

  byokUnavailable = false;
  const recoveredDegraded = await catalog({ gateway: gatewayB, ownerId: 'owner-b', ownerGeneration: 1 });
  assert.equal(recoveredDegraded.byokReadUnavailable, undefined);

  let enteredFirst!: () => void;
  const firstEntered = new Promise<void>(resolve => { enteredFirst = resolve; });
  pauseFirstRead = enteredFirst;
  label = 'before-mutation';
  const inFlightBefore = catalog({ gateway: gatewayB, ownerId: 'owner-b', ownerGeneration: 1 });
  await firstEntered;

  label = 'after-mutation';
  const arrivedAfterMutation = await catalog({ gateway: gatewayB, ownerId: 'owner-b', ownerGeneration: 1 });
  assert.equal(arrivedAfterMutation.providers[0]!.name, 'after-mutation (owner-b)');

  firstReadGate.release?.();
  const finishedBefore = await inFlightBefore;
  assert.equal(finishedBefore.providers[0]!.name, 'before-mutation');
  assert.ok(reads >= 8);
});
