import type { AuthState, Maker } from '@cindy/maker-core';
import { isProviderDisabled, type CatalogModel } from '@cindy/model-providers';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { setAnthropicDiscoveredModels, setDiscoveredCodexModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { mapCodexAppServerModelsToCatalog } from '../../../desktop/src/main/maker-host/codexModelMapping.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { mapAnthropicSdkModels } from '../../../desktop/src/main/maker-host/model-discovery/anthropicSdkModelsCore.js';
import { captureNativeProviderAuthorizationGeneration } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';

const log = createLogger('host-native-model-discovery');
const engines = { openai: 'codex', anthropic: 'claude-code' } as const;
type Provider = keyof typeof engines;
const RETRY_DELAYS_MS = [30_000, 120_000, 600_000] as const;

interface RetryTimerHandle {
  cancel(): void;
}

interface RetryOutcome {
  reason: 'failed' | 'empty' | 'superseded';
  errorType?: string;
}

interface DiscoveryPorts {
  maker: Pick<Maker, 'refreshAgentLocalModels'>;
  auth: Partial<Record<Provider, () => Promise<AuthState>>>;
  current(): boolean;
  holdGeneration(): number;
  changed(): void;
  enabled?(id: Provider): boolean;
  authorization?(id: Provider): string | null;
  retryTimer?(run: () => void, delayMs: number): RetryTimerHandle;
}

export function createHostNativeModelDiscovery(ports: DiscoveryPorts) {
  const authorization = ports.authorization ?? captureNativeProviderAuthorizationGeneration;
  const enabled = ports.enabled ?? (id => !isProviderDisabled(readModelDisableOverrides(), id));
  const scheduleTimer = ports.retryTimer ?? ((run: () => void, delayMs: number) => {
    const timer = setTimeout(run, delayMs);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  });
  const pending = new Map<Provider, { controller: AbortController; generation: number; done: Promise<void> }>();
  const retryTimers = new Map<Provider, { handle: RetryTimerHandle }>();
  let closed = false;
  let resumedGeneration: number | undefined;

  function cancelRetry(id: Provider) {
    const entry = retryTimers.get(id);
    if (!entry) return;
    retryTimers.delete(id);
    entry.handle.cancel();
  }

  function cancel(id: Provider) {
    cancelRetry(id);
    pending.get(id)?.controller.abort();
    pending.delete(id);
  }

  function clear(id: Provider) {
    cancel(id);
    if (id === 'openai') setDiscoveredCodexModels([]);
    else setAnthropicDiscoveredModels([]);
  }

  async function probe(id: Provider, generation: number, signal: AbortSignal): Promise<RetryOutcome | null> {
    const current = () => !closed && !signal.aborted && ports.current() && generation === ports.holdGeneration();
    let eligible = false;
    try {
      const readAuth = ports.auth[id];
      if (!readAuth || !current() || !enabled(id)) return null;
      const state = await readAuth();
      if (!current() || !state.authenticated || state.authSource !== 'oauth' || state.recoveryRequiredReason) return null;
      const binding = authorization(id);
      if (!binding || !enabled(id)) return null;
      eligible = true;
      const assertCurrent = () => {
        if (!current()) throw new Error('Native model discovery superseded');
      };
      let models: CatalogModel[] = [];
      const ok = await ports.maker.refreshAgentLocalModels(engines[id], {
        credentialMode: 'oauth-bearer', signal, assertCurrent, assertDeliveryCurrent: assertCurrent,
        ...(id === 'openai' ? {
          onModelsListed: async rows => { models = mapCodexAppServerModelsToCatalog(rows); },
        } : {
          onSupportedModels: rows => { models = mapAnthropicSdkModels(rows).map(entry => entry.model); },
        }),
      });
      if (!current() || !enabled(id)) return null;
      if (!ok || !models.length) return { reason: ok ? 'empty' : 'failed' };
      const nextBinding = authorization(id);
      if (!nextBinding || !enabled(id)) return null;
      if (binding !== nextBinding) return { reason: 'superseded' };
      if (id === 'openai') setDiscoveredCodexModels(models, { source: 'list' });
      else setAnthropicDiscoveredModels(models);
      ports.changed();
      return null;
    } catch (error) {
      const errorType = error instanceof Error ? error.name : typeof error;
      if (!current()) return null;
      if (eligible) return { reason: 'failed', errorType };
      log.warn('Native model discovery failed', { providerId: id, errorType });
      return null;
    }
  }

  function scheduleRetry(id: Provider, generation: number, attempt: number) {
    if (closed || attempt > RETRY_DELAYS_MS.length) return;
    cancelRetry(id);
    const delayMs = RETRY_DELAYS_MS[attempt - 1]!;
    const entry: { handle: RetryTimerHandle } = { handle: { cancel() {} } };
    entry.handle = scheduleTimer(() => {
      if (retryTimers.get(id) !== entry) return;
      retryTimers.delete(id);
      if (closed || !ports.current() || generation !== ports.holdGeneration() || pending.has(id) || !enabled(id)) return;
      void startProbe(id, generation, attempt).catch((error: unknown) => {
        log.warn('Native model discovery retry failed', {
          providerId: id,
          attempt,
          errorType: error instanceof Error ? error.name : typeof error,
        });
      });
    }, delayMs);
    retryTimers.set(id, entry);
  }

  function startProbe(id: Provider, generation: number, retryAttempt: number): Promise<void> {
    const controller = new AbortController();
    const done = (async () => {
      const outcome = await probe(id, generation, controller.signal);
      if (closed || controller.signal.aborted || !outcome) return;
      const errorType = outcome.errorType ?? outcome.reason;
      if (retryAttempt > 0) {
        log.warn('Native model discovery retry failed', { providerId: id, attempt: retryAttempt, errorType });
      } else if (outcome.reason === 'failed') {
        log.warn('Native model discovery failed', { providerId: id, errorType });
      }
      if (retryAttempt < RETRY_DELAYS_MS.length) scheduleRetry(id, generation, retryAttempt + 1);
    })().finally(() => {
      if (pending.get(id)?.controller === controller) pending.delete(id);
    });
    pending.set(id, { controller, generation, done });
    return done;
  }

  function refresh(id: Provider): Promise<void> {
    cancelRetry(id);
    if (closed || !ports.current()) return Promise.resolve();
    const generation = ports.holdGeneration();
    const previous = pending.get(id);
    if (previous?.generation === generation) return previous.done;
    previous?.controller.abort();
    return startProbe(id, generation, 0);
  }

  return {
    refresh,
    resume() {
      if (closed || !ports.current() || resumedGeneration === ports.holdGeneration()) return;
      resumedGeneration = ports.holdGeneration();
      void refresh('openai');
      void refresh('anthropic');
    },
    authChanged(id: Provider, authenticated: boolean, liveModelsApplied = false) {
      if (closed) return;
      if (authenticated && liveModelsApplied) return cancel(id);
      clear(id);
      if (authenticated) void refresh(id);
    },
    close() {
      if (closed) return;
      closed = true;
      clear('openai');
      clear('anthropic');
    },
  };
}
