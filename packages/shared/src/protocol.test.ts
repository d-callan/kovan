import { describe, expect, it } from 'vitest';
import {
  ClientMessageSchema,
  CreateInviteSchema,
  machineCapabilityProblem,
  normalizeRepoUrl,
  type Machine,
} from './protocol.js';
import { DelegateMachineSchema, StartTaskSchema } from './sessions.js';

describe('normalizeRepoUrl', () => {
  it('matches https, ssh and scp-style remotes of the same repo', () => {
    const expected = 'github.com/kovan-dev/kovan';
    expect(normalizeRepoUrl('https://github.com/kovan-dev/kovan.git')).toBe(expected);
    expect(normalizeRepoUrl('git@github.com:kovan-dev/kovan.git')).toBe(expected);
    expect(normalizeRepoUrl('ssh://git@GitHub.com/kovan-dev/kovan')).toBe(expected);
    expect(normalizeRepoUrl('https://github.com/kovan-dev/kovan/')).toBe(expected);
    // The stored form itself, as another system may already have it.
    expect(normalizeRepoUrl('GitHub.com/kovan-dev/kovan')).toBe(expected);
    expect(normalizeRepoUrl(expected)).toBe(expected);
  });

  it('rejects things that are not remotes', () => {
    expect(normalizeRepoUrl('not a url')).toBeNull();
    expect(normalizeRepoUrl('kovan/kovan')).toBeNull();
    expect(normalizeRepoUrl('github.com')).toBeNull();
  });
});

describe('machineCapabilityProblem', () => {
  const machine = (agents: Machine['agents']): Machine =>
    ({
      id: 'm1',
      name: 'laptop',
      platform: 'linux-x64',
      slots: 2,
      running: 0,
      agents,
      repos: [],
      online: true,
      lastSeenAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      keyName: null,
      ownerId: 'u1',
      ownerName: 'alice',
      access: 'personal',
      connectorVersion: null,
      activeConnectorInstanceId: null,
      scope: 'workspace',
    }) as Machine;

  it('requires the exact configured harness and model without exposing account details', () => {
    const m = machine([
      {
        name: 'claude-code',
        version: '2.1',
        ready: true,
        works: true,
        models: ['sonnet'],
        resume: false,
      },
    ]);
    expect(machineCapabilityProblem(m, {})).toBeNull();
    expect(machineCapabilityProblem(m, { executable: true })).toBeNull();
    expect(machineCapabilityProblem(m, { harness: 'claude-code', model: 'sonnet' })).toBeNull();
    expect(machineCapabilityProblem(m, { harness: 'claude-code', model: 'opus' })).toContain(
      'model opus',
    );
    expect(machineCapabilityProblem(m, { harness: 'devin' })).toContain('does not advertise');
  });

  it('requires a ready configured resumable harness for planning work', () => {
    const plain = machine([
      { name: 'claude-code', version: '2.1', ready: true, works: true, models: [], resume: false },
    ]);
    const resumable = machine([
      { name: 'antigravity', version: '1.0', ready: true, works: true, models: [], resume: true },
    ]);
    expect(machineCapabilityProblem(plain, { resume: true })).toContain('resumable');
    expect(machineCapabilityProblem(resumable, { resume: true })).toBeNull();
    expect(machineCapabilityProblem(machine([]), { executable: true })).toContain(
      'no ready harness',
    );
    expect(machineCapabilityProblem(machine([]), {})).toBeNull();
  });
});

describe('CreateInviteSchema', () => {
  it('needs a GitHub username or an email', () => {
    expect(CreateInviteSchema.safeParse({ role: 'editor' }).success).toBe(false);
    expect(CreateInviteSchema.safeParse({ role: 'editor', githubLogin: 'octo-cat' }).success).toBe(
      true,
    );
    expect(CreateInviteSchema.safeParse({ role: 'editor', githubLogin: '-bad' }).success).toBe(
      false,
    );
  });
});

describe('ClientMessageSchema', () => {
  it('parses known messages and rejects unknown types', () => {
    expect(ClientMessageSchema.safeParse({ type: 'subscribe', workspaceId: 'w1' }).success).toBe(
      true,
    );
    expect(ClientMessageSchema.safeParse({ type: 'shutdown' }).success).toBe(false);
  });
});

describe('machine execution choice schema', () => {
  it('rejects a model without its harness instead of silently ignoring it', () => {
    const start = {
      title: 'Work',
      branch: null,
      machine: 'auto',
      machineHarness: null,
      machineModel: 'sonnet',
    };
    expect(StartTaskSchema.safeParse(start).success).toBe(false);
    expect(
      DelegateMachineSchema.safeParse({
        machine: 'auto',
        instructions: 'Do it.',
        machineHarness: null,
        machineModel: 'sonnet',
      }).success,
    ).toBe(false);
  });
});
