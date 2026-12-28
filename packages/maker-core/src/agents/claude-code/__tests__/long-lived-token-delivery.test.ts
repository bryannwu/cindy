import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps, DeviceHostedSession } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { Logger } from '../../../interfaces/logger.js';

const sdkMock = vi.hoisted(() => ({
  forkSession: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: sdkMock.forkSession,
  query: sdkMock.query,
}));

import { ClaudeCodeAgent } from '../index.js';

const TOKEN = `sk-ant-oat01-${'F'.repeat(95)}`;
const tempDirs: string[] = [];
const liveHandles: Awaited<ReturnType<ClaudeCodeAgent['startSession']>>[] = [];

function createNoopLogger(): Logger {
  const logger: Logger = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() {
      return logger;
    },
  };
  return logger;
}

function createFakeQuery() {
  return {
    [Symbol.asyncIterator]() {
      return { next: () => new Promise<IteratorResult<unknown>>(() => {}) };
    },
    setPermissionMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    mcpServerStatus: vi.fn(async () => []),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
  };
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-long-lived-token-'));
  tempDirs.push(dir);
  return dir;
}

async function startSession(hosted: boolean, configDir: string, workingDir: string) {
  sdkMock.query.mockReturnValue(createFakeQuery());
  const auth: AuthAdapter = {
    async getState() {
      return { authenticated: true, authSource: 'oauth' };
    },
    async triggerLogin() {
      return { authenticated: true };
    },
    async logout() {},
    async getAuthEnv() {
      return { CLAUDE_CONFIG_DIR: configDir };
    },
  };
  const deps: AgentDeps = {
    auth,
    runtimeConfig: {},
    binaryPath: process.execPath,
    logger: createNoopLogger(),
  };
  const deviceHosted: DeviceHostedSession | undefined = hosted ? {
    workingDir,
    extraDirs: [],
    writableDirs: [],
    platform: process.platform,
    shell: 'sh',
    isGitRepo: false,
    tunnelUrl: 'http://127.0.0.1:4000/t/tok/',
    tunnelToken: 'tok',
    mcpServers: [],
  } : undefined;
  const handle = await new ClaudeCodeAgent(deps).startSession({
    sessionId: 'token-delivery',
    model: 'claude-sonnet-4-6',
    workingDir,
    permissionMode: 'acceptEdits',
    ...(deviceHosted ? { deviceHosted } : {}),
  });
  liveHandles.push(handle);
  const options = sdkMock.query.mock.calls.at(-1)?.[0]?.options as Record<string, unknown> | undefined;
  if (!options) throw new Error('expected sdk query options');
  return options;
}

async function descriptorSeenByChild(options: Record<string, unknown>, workingDir: string) {
  const spawn = options.spawnClaudeCodeProcess as ((spawnOptions: {
    command: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
    signal: AbortSignal;
  }) => ReturnType<typeof import('node:child_process').spawn>) | undefined;
  expect(typeof spawn).toBe('function');
  const script = `
const fs = require('node:fs');
let token = '';
let descriptor = null;
try {
  descriptor = process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR ?? null;
  if (descriptor !== null) {
    const fd = Number(descriptor);
    const buffer = Buffer.alloc(4096);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    token = buffer.subarray(0, length).toString('utf8').trim();
  }
} catch {}
process.stdout.write(JSON.stringify({ descriptor, token }));
`;
  const child = spawn!({
    command: process.execPath,
    args: ['-e', script],
    cwd: workingDir,
    env: options.env as Record<string, string>,
    signal: new AbortController().signal,
  });
  const output = await new Promise<string>((resolve, reject) => {
    let stdout = '';
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.once('error', reject);
    child.once('close', () => resolve(stdout));
  });
  return JSON.parse(output) as { descriptor: string | null; token: string };
}

afterEach(async () => {
  await Promise.all(liveHandles.splice(0).map(handle => handle.close()));
  sdkMock.query.mockReset();
  await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe('Claude Code long-lived token delivery', () => {
  it.each([false, true])('hands the descriptor token to local and hosted Claude processes without exposing it (hosted: %s)', async hosted => {
    const root = await makeTempDir();
    const configDir = path.join(root, 'claude');
    const workingDir = path.join(root, 'work');
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(workingDir, { recursive: true });
    await fs.writeFile(path.join(configDir, 'cindy-long-lived-token'), `${TOKEN}\n`, { mode: 0o600 });

    const options = await startSession(hosted, configDir, workingDir);

    expect(options.settingSources).toEqual(hosted ? ['project', 'local'] : ['user', 'project', 'local']);
    expect(JSON.stringify(options.env)).not.toContain(TOKEN);
    expect(JSON.stringify(options.args ?? [])).not.toContain(TOKEN);
    const seen = await descriptorSeenByChild(options, workingDir);
    expect(seen.descriptor).toBe('3');
    expect(seen.token).toBe(TOKEN);
  });

  it.each([false, true])('keeps a settings-only token out of the hosted process while local user settings still apply (hosted: %s)', async hosted => {
    const root = await makeTempDir();
    const configDir = path.join(root, 'claude');
    const workingDir = path.join(root, 'work');
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(workingDir, { recursive: true });
    await fs.writeFile(path.join(configDir, 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } }));

    const options = await startSession(hosted, configDir, workingDir);

    expect(options.settingSources).toEqual(hosted ? ['project', 'local'] : ['user', 'project', 'local']);
    expect(JSON.stringify(options.env)).not.toContain(TOKEN);
    const seen = await descriptorSeenByChild(options, workingDir);
    expect(seen.descriptor).toBeNull();
    expect(seen.token).toBe('');
  });
});
