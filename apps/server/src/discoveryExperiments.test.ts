import { createHash, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { discoveryExperimentRuns, orgMembers } from './db/schema.js';
import { loadDiscoveryFileSnapshot, renderDiscoveryFiles } from './discoveries/files.js';
import { auth, oauthLogin, startHarness, type Harness } from './test/harness.js';

let h: Harness;
let alice: { token: string; id: string; orgId: string };
let member: { token: string; id: string };
let outsider: { token: string; id: string };
let workspaceId: string;
let discoveryId: string;
let directory: string;
let machineId: string;
let memberMachineId: string;
let connectorInstanceId: string;
let memberConnectorInstanceId: string;

async function api(token: string, method: string, url: string, payload?: object) {
  const res = await h.app.inject({
    method: method as 'GET',
    url,
    headers: auth(token),
    ...(payload ? { payload } : {}),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON in tests
  return { status: res.statusCode, body: res.json() as Record<string, any> };
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const b64 = (text: string) => Buffer.from(text).toString('base64');

beforeAll(async () => {
  h = await startHarness();
  const a = await oauthLogin(h, 'github', 'alice', { providerUserId: '1', login: 'alice' });
  alice = { token: a.token, id: a.user.id, orgId: '' };
  alice.orgId = (await api(alice.token, 'GET', '/api/me')).body.orgs[0].id;
  const m = await oauthLogin(h, 'github', 'member', { providerUserId: '2', login: 'member' });
  member = { token: m.token, id: m.user.id };
  const o = await oauthLogin(h, 'github', 'outsider', { providerUserId: '3', login: 'outsider' });
  outsider = { token: o.token, id: o.user.id };
  await h.ctx.db
    .insert(orgMembers)
    .values({ orgId: alice.orgId, userId: member.id, role: 'member' });

  workspaceId = (
    await api(alice.token, 'POST', '/api/workspaces', {
      orgId: alice.orgId,
      name: 'brainwaves',
      repoUrl: 'github.com/acme/brainwaves',
    })
  ).body.workspace.id;
  expect(
    (
      await api(alice.token, 'PATCH', `/api/orgs/${alice.orgId}`, {
        brainwavesWorkspaceId: workspaceId,
      })
    ).status,
  ).toBe(200);
  const discovery = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/discoveries`, {
    title: 'Can scratch experiments preserve provenance?',
  });
  expect(discovery.status).toBe(201);
  discoveryId = discovery.body.discovery.id;
  directory = discovery.body.discovery.directory;

  connectorInstanceId = randomUUID();
  const machine = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/machines`, {
    name: 'scratch-box',
    platform: 'linux-x64',
    slots: 1,
    agents: [],
    repos: [],
    connectorInstanceId,
  });
  expect(machine.status).toBe(200);
  machineId = machine.body.machine.id;
  memberConnectorInstanceId = randomUUID();
  const memberMachine = await api(member.token, 'POST', `/api/orgs/${alice.orgId}/machines`, {
    name: 'member-scratch-box',
    platform: 'linux-x64',
    slots: 1,
    agents: [],
    repos: [],
    connectorInstanceId: memberConnectorInstanceId,
  });
  expect(memberMachine.status).toBe(200);
  memberMachineId = memberMachine.body.machine.id;
});

afterAll(async () => {
  await h.close();
});

describe('discovery experiment runs', () => {
  it('creates runs only from accepted proposals and keeps them private to the discovery', async () => {
    const proposed = await api(
      alice.token,
      'POST',
      `/api/discoveries/${discoveryId}/experiment-proposals`,
      {
        title: 'Tiny counter',
        hypothesis: 'A scratch command can transform an input file.',
        method: 'Read input and write output.',
      },
    );
    expect(proposed.status).toBe(201);
    const premature = await api(
      member.token,
      'POST',
      `/api/discoveries/${discoveryId}/experiment-runs`,
      {
        proposalId: proposed.body.proposal.id,
        command: 'cat input.txt > output.txt',
        inputFiles: [{ path: 'input.txt', content: 'one\n' }],
      },
    );
    expect(premature.status).toBe(409);
    expect(
      (
        await api(
          alice.token,
          'POST',
          `/api/discovery-experiment-proposals/${proposed.body.proposal.id}/accept`,
          {
            resolution: 'Small enough to run now.',
          },
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await api(alice.token, 'POST', `/api/discoveries/${discoveryId}/experiment-runs`, {
          proposalId: proposed.body.proposal.id,
          title: 'Counter baseline',
          machine: machineId,
          command: 'cat input.txt > output.txt',
          inputFiles: [{ path: 'input.txt', content: 'one\n' }],
        })
      ).status,
    ).toBe(201);
    expect(
      (await api(outsider.token, 'GET', `/api/discoveries/${discoveryId}/experiment-runs`)).status,
    ).toBe(404);
    const home = await api(member.token, 'GET', `/api/discoveries/${discoveryId}/home`);
    expect(home.body.experimentRuns).toHaveLength(1);
    expect(home.body.experimentRuns[0]).toMatchObject({
      discoveryId,
      machineId,
      title: 'Counter baseline',
      status: 'queued',
    });
  });

  it('assigns, claims, starts, completes, hashes, and mirrors a scratch experiment', async () => {
    const listed = await api(
      member.token,
      'GET',
      `/api/discoveries/${discoveryId}/experiment-runs`,
    );
    const runId = listed.body.runs[0].id as string;
    const beat = await api(alice.token, 'POST', `/api/machines/${machineId}/heartbeat`, {
      connectorInstanceId,
      activeExperimentRuns: [],
    });
    expect(beat.status).toBe(200);
    expect(beat.body.experimentRuns).toHaveLength(1);
    expect(beat.body.experimentRuns[0]).toMatchObject({
      inputFiles: [{ path: 'input.txt', contentBase64: b64('one\n') }],
    });
    expect(beat.body.experimentRuns[0].run).toMatchObject({ id: runId, status: 'queued' });

    expect(
      (
        await api(alice.token, 'POST', `/api/discovery-experiment-runs/${runId}/claim`, {
          connectorInstanceId: randomUUID(),
        })
      ).status,
    ).toBe(409);
    const claimed = await api(
      alice.token,
      'POST',
      `/api/discovery-experiment-runs/${runId}/claim`,
      {
        connectorInstanceId,
      },
    );
    expect(claimed.status).toBe(200);
    expect(claimed.body.run).toMatchObject({ status: 'claimed', machineId });

    const started = await api(
      alice.token,
      'POST',
      `/api/discovery-experiment-runs/${runId}/start`,
      {
        connectorInstanceId,
      },
    );
    expect(started.status).toBe(200);
    expect(started.body.run.status).toBe('running');

    const output = 'two\n';
    const completed = await api(
      alice.token,
      'POST',
      `/api/discovery-experiment-runs/${runId}/complete`,
      {
        connectorInstanceId,
        exitCode: 0,
        log: 'read one\nwrote two\n',
        artifacts: [
          {
            path: 'output.txt',
            sizeBytes: Buffer.byteLength(output),
            sha256: digest(output),
            contentBase64: b64(output),
            omitted: false,
          },
        ],
      },
    );
    expect(completed.status).toBe(200);
    expect(completed.body.run).toMatchObject({
      status: 'succeeded',
      exitCode: 0,
      endReason: 'completed',
    });

    const detail = await api(member.token, 'GET', `/api/discovery-experiment-runs/${runId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.artifacts).toEqual([
      expect.objectContaining({
        kind: 'input',
        path: 'input.txt',
        sha256: digest('one\n'),
        omitted: false,
      }),
      expect.objectContaining({
        kind: 'output',
        path: 'output.txt',
        sha256: digest(output),
        omitted: false,
      }),
    ]);
    expect(
      (await api(outsider.token, 'GET', `/api/discovery-experiment-runs/${runId}`)).status,
    ).toBe(404);

    const snapshot = await loadDiscoveryFileSnapshot(h.ctx.db, discoveryId);
    const files = renderDiscoveryFiles(snapshot!);
    const base = `${directory}/experiments/runs/${runId}`;
    expect(files[`${base}/inputs/input.txt`]).toEqual(Buffer.from('one\n'));
    expect(files[`${base}/outputs/output.txt`]).toEqual(Buffer.from(output));
    expect(files[`${base}/log.txt`]).toBe('read one\nwrote two\n');
    expect(files[`${base}/run.json`]).toContain('"status": "succeeded"');
    expect(files[`${base}/run.json`]).toContain('"sha256":');
    expect(files[`${directory}/experiments.md`]).toContain('Counter baseline');
  });

  it('cancel requests are delivered to the machine and cancellation preserves output provenance', async () => {
    const proposal = await api(
      alice.token,
      'POST',
      `/api/discoveries/${discoveryId}/experiment-proposals`,
      {
        title: 'Cancellable counter',
        hypothesis: 'Cancellation is explicit.',
        method: 'Run a long command.',
      },
    );
    await api(
      alice.token,
      'POST',
      `/api/discovery-experiment-proposals/${proposal.body.proposal.id}/accept`,
      { resolution: 'Accepted for scratch execution coverage.' },
    );
    const created = await api(
      member.token,
      'POST',
      `/api/discoveries/${discoveryId}/experiment-runs`,
      {
        proposalId: proposal.body.proposal.id,
        machine: memberMachineId,
        command: 'sleep 60',
      },
    );
    expect(created.status).toBe(201);
    const runId = created.body.run.id as string;
    await api(member.token, 'POST', `/api/discovery-experiment-runs/${runId}/claim`, {
      connectorInstanceId: memberConnectorInstanceId,
    });
    await api(member.token, 'POST', `/api/discovery-experiment-runs/${runId}/start`, {
      connectorInstanceId: memberConnectorInstanceId,
    });
    expect(
      (await api(member.token, 'POST', `/api/discovery-experiment-runs/${runId}/cancel`, {}))
        .status,
    ).toBe(200);

    const beat = await api(member.token, 'POST', `/api/machines/${memberMachineId}/heartbeat`, {
      connectorInstanceId: memberConnectorInstanceId,
      activeExperimentRuns: [runId],
    });
    expect(beat.body.experimentRuns[0].run.cancellationRequestedAt).toBeTruthy();
    const completed = await api(
      member.token,
      'POST',
      `/api/discovery-experiment-runs/${runId}/complete`,
      {
        connectorInstanceId: memberConnectorInstanceId,
        exitCode: null,
        error: 'cancelled',
        log: 'terminated\n',
        artifacts: [
          {
            path: 'partial.txt',
            sizeBytes: 7,
            sha256: digest('partial'),
            contentBase64: b64('partial'),
            omitted: false,
          },
        ],
      },
    );
    expect(completed.status).toBe(200);
    expect(completed.body.run).toMatchObject({ status: 'cancelled', endReason: 'cancelled' });
    const detail = await api(member.token, 'GET', `/api/discovery-experiment-runs/${runId}`);
    expect(detail.body.run.status).toBe('cancelled');
    expect(detail.body.artifacts).toEqual([
      expect.objectContaining({ kind: 'output', path: 'partial.txt' }),
    ]);
  });

  it('expires stale scratch runs without accepting late reports', async () => {
    const proposal = await api(
      alice.token,
      'POST',
      `/api/discoveries/${discoveryId}/experiment-proposals`,
      {
        title: 'Lease expiry',
        hypothesis: 'A dead machine cannot hold a slot forever.',
        method: 'Claim then disappear.',
      },
    );
    await api(
      alice.token,
      'POST',
      `/api/discovery-experiment-proposals/${proposal.body.proposal.id}/accept`,
      { resolution: 'Accepted for scratch execution coverage.' },
    );
    const created = await api(
      alice.token,
      'POST',
      `/api/discoveries/${discoveryId}/experiment-runs`,
      {
        proposalId: proposal.body.proposal.id,
        machine: machineId,
        command: 'sleep 60',
      },
    );
    const runId = created.body.run.id as string;
    await api(alice.token, 'POST', `/api/discovery-experiment-runs/${runId}/claim`, {
      connectorInstanceId,
    });
    await h.ctx.db
      .update(discoveryExperimentRuns)
      .set({ claimedAt: new Date(Date.now() - 10 * 60_000) })
      .where(eq(discoveryExperimentRuns.id, runId));
    const expired = await h.ctx.discoveryExperiments.expireStaleRuns();
    expect(expired.map((run) => run.id)).toContain(runId);
    expect(
      (
        await api(alice.token, 'POST', `/api/discovery-experiment-runs/${runId}/start`, {
          connectorInstanceId,
        })
      ).status,
    ).toBe(409);
    const detail = await api(alice.token, 'GET', `/api/discovery-experiment-runs/${runId}`);
    expect(detail.body.run).toMatchObject({ status: 'failed', endReason: 'lease_expired' });
  });
});
