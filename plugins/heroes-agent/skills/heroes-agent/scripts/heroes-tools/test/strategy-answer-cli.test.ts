import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { STRATEGY_ANSWERS } from '../lib';

const toolsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginRoot = resolve(toolsDir, '..', '..', '..', '..');
const launcher = join(pluginRoot, 'scripts', 'run-tool.mjs');

const SERVICE = '11111111-1111-4111-8111-111111111111';

type Instance = { strategyKey: string; currentStepKey: string; completedAt?: string | null };
type Recorded = { method?: string; url?: string; body: any };

function instance(strategyKey: string, currentStepKey: string, completedAt: string | null = null) {
  return {
    id: `instance-${strategyKey}`,
    serviceId: SERVICE,
    strategyKey,
    currentStepKey,
    startedAt: '2026-11-27T10:00:00Z',
    completedAt,
  };
}

/**
 * Stub that follows the API contract of GET /services/:id/strategies (`data.instances`, with
 * strategyKey/currentStepKey/completedAt), POST /services/:id/events and GET /services/requests.
 */
async function withStub(
  instances: Instance[],
  body: (context: { port: number; requests: Recorded[] }) => Promise<void>,
  requestsPayload: unknown[] = [],
): Promise<void> {
  const requests: Recorded[] = [];
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: request.method, url: request.url, body: raw ? JSON.parse(raw) : undefined });
    const send = (status: number, payload: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
    };
    if (request.method === 'GET' && request.url === `/api/services/${SERVICE}/strategies`) {
      return send(200, { success: true, data: { instances } });
    }
    if (request.method === 'POST' && request.url === `/api/services/${SERVICE}/events`) {
      return send(201, { success: true, data: { id: 9001 } });
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/services/requests')) {
      return send(200, { success: true, data: { requests: requestsPayload } });
    }
    send(404, { success: false, error: 'not stubbed' });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await body({ port: address.port, requests });
  } finally {
    await new Promise<void>((resolveClose, rejectClose) =>
      server.close((error) => (error ? rejectClose(error) : resolveClose())),
    );
  }
}

function runTool(port: number, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const workspace = mkdtempSync(join(tmpdir(), 'heroes-strategy-answer-'));
  return new Promise((resolveProcess) => {
    const child = spawn(process.execPath, [launcher, ...args], {
      cwd: workspace,
      env: { ...process.env, API_URL: `http://127.0.0.1:${port}/api`, API_KEY: 'test-only-key' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (code) => {
      rmSync(workspace, { recursive: true, force: true });
      resolveProcess({ code, stdout, stderr });
    });
  });
}

const posts = (requests: Recorded[]) => requests.filter((request) => request.method === 'POST');

test('the answer table matches the Heroes strategy registry', () => {
  // logic-heroes packages/services/src/journeys/strategies/registry.ts
  const steps = (key: string) => {
    const entry = STRATEGY_ANSWERS[key];
    return [entry.openStep, entry.accept.stepKey, entry.reject.stepKey];
  };
  assert.deepEqual(steps('HANDSHAKE'), ['INITIATED', 'ACCEPTED', 'REJECTED']);
  assert.deepEqual(steps('DIRECT_ASSIGNMENT'), ['ASSIGNED', 'CONFIRMED', 'DECLINED']);
  assert.deepEqual(steps('DIRECT_QUOTE'), ['QUOTED', 'ACCEPTED', 'REJECTED']);
  assert.equal(STRATEGY_ANSWERS.RFQ, undefined);
  assert.equal(STRATEGY_ANSWERS.HANDSHAKE.accept.providerRefRequired, true);
  assert.equal(STRATEGY_ANSWERS.DIRECT_ASSIGNMENT.accept.providerRefRequired, true);
  assert.equal(STRATEGY_ANSWERS.DIRECT_QUOTE.accept.providerRefRequired, false);
});

for (const [strategyKey, openStep, acceptStep, rejectStep] of [
  ['HANDSHAKE', 'INITIATED', 'ACCEPTED', 'REJECTED'],
  ['DIRECT_ASSIGNMENT', 'ASSIGNED', 'CONFIRMED', 'DECLINED'],
  ['DIRECT_QUOTE', 'QUOTED', 'ACCEPTED', 'REJECTED'],
] as const) {
  test(`accept-strategy answers an open ${strategyKey} with ${acceptStep}`, async () => {
    await withStub([instance(strategyKey, openStep)], async ({ port, requests }) => {
      const result = await runTool(port, ['accept-strategy.ts', SERVICE, '--provider-ref', 'PROV-1']);
      assert.equal(result.code, 0, result.stderr || result.stdout);
      const [post] = posts(requests);
      assert.equal(post.url, `/api/services/${SERVICE}/events`);
      assert.deepEqual(post.body.strategy, { strategyKey, stepKey: acceptStep, providerRef: 'PROV-1' });
      assert.match(result.stdout, new RegExp(`${strategyKey} ${openStep} -> ${acceptStep}`));
    });
  });

  test(`reject-strategy answers an open ${strategyKey} with ${rejectStep}`, async () => {
    await withStub([instance(strategyKey, openStep)], async ({ port, requests }) => {
      const result = await runTool(port, ['reject-strategy.ts', SERVICE, '--reason', 'No capacity']);
      assert.equal(result.code, 0, result.stderr || result.stdout);
      const [post] = posts(requests);
      assert.deepEqual(post.body.strategy, { strategyKey, stepKey: rejectStep });
      assert.equal(post.body.payload, 'No capacity');
    });
  });
}

test('HANDSHAKE and DIRECT_ASSIGNMENT acceptance without --provider-ref sends nothing', async () => {
  for (const [strategyKey, openStep] of [['HANDSHAKE', 'INITIATED'], ['DIRECT_ASSIGNMENT', 'ASSIGNED']]) {
    await withStub([instance(strategyKey, openStep)], async ({ port, requests }) => {
      const result = await runTool(port, ['accept-strategy.ts', SERVICE]);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr + result.stdout, /requires --provider-ref/);
      assert.equal(posts(requests).length, 0);
    });
  }
});

test('DIRECT_QUOTE acceptance needs no --provider-ref and sends none unless given', async () => {
  await withStub([instance('DIRECT_QUOTE', 'QUOTED')], async ({ port, requests }) => {
    const result = await runTool(port, ['accept-strategy.ts', SERVICE]);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.deepEqual(posts(requests)[0].body.strategy, { strategyKey: 'DIRECT_QUOTE', stepKey: 'ACCEPTED' });
  });
});

test('HANDSHAKE accept keeps its original event name', async () => {
  await withStub([instance('HANDSHAKE', 'INITIATED')], async ({ port, requests }) => {
    await runTool(port, ['accept-strategy.ts', SERVICE, '--provider-ref', 'P']);
    assert.equal(posts(requests)[0].body.name, 'Service Request Accepted');
  });
  await withStub([instance('HANDSHAKE', 'INITIATED')], async ({ port, requests }) => {
    await runTool(port, ['reject-strategy.ts', SERVICE]);
    assert.equal(posts(requests)[0].body.name, 'Service Request Rejected');
  });
});

test('a service with only completed instances is refused before any write', async () => {
  await withStub([instance('HANDSHAKE', 'ACCEPTED', '2026-11-27T11:00:00Z')], async ({ port, requests }) => {
    const result = await runTool(port, ['reject-strategy.ts', SERVICE]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr + result.stdout, /no open strategy instance/);
    assert.equal(posts(requests).length, 0);
  });
});

test('an open RFQ is refused and pointed at the quotation tools', async () => {
  await withStub([instance('RFQ', 'QUOTED')], async ({ port, requests }) => {
    const result = await runTool(port, ['accept-strategy.ts', SERVICE, '--provider-ref', 'P']);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr + result.stdout, /accept-quotation\.ts/);
    assert.equal(posts(requests).length, 0);
  });
});

test('an instance that has moved past the answerable step is refused', async () => {
  await withStub([instance('HANDSHAKE', 'EXPIRED')], async ({ port, requests }) => {
    const result = await runTool(port, ['reject-strategy.ts', SERVICE]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr + result.stdout, /legal only from HANDSHAKE\/INITIATED/);
    assert.equal(posts(requests).length, 0);
  });
});

test('--strategy turns a mismatch into a refusal', async () => {
  await withStub([instance('DIRECT_ASSIGNMENT', 'ASSIGNED')], async ({ port, requests }) => {
    const result = await runTool(port, ['accept-strategy.ts', SERVICE, '--provider-ref', 'P', '--strategy', 'HANDSHAKE']);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr + result.stdout, /not HANDSHAKE/);
    assert.equal(posts(requests).length, 0);
  });
  await withStub([instance('DIRECT_ASSIGNMENT', 'ASSIGNED')], async ({ port, requests }) => {
    const result = await runTool(port, ['accept-strategy.ts', SERVICE, '--provider-ref', 'P', '--strategy', 'DIRECT_ASSIGNMENT']);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.equal(posts(requests).length, 1);
  });
});

test('two open instances are refused instead of guessing', async () => {
  await withStub([instance('HANDSHAKE', 'INITIATED'), instance('DIRECT_ASSIGNMENT', 'ASSIGNED')], async ({ port, requests }) => {
    const result = await runTool(port, ['reject-strategy.ts', SERVICE]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr + result.stdout, /2 open strategy instances/);
    assert.equal(posts(requests).length, 0);
  });
});

test('list-requests names HANDSHAKE and DIRECT_ASSIGNMENT requests without assuming HANDSHAKE', async () => {
  const requestsPayload = [
    { serviceId: 'svc-1', strategyKey: 'HANDSHAKE', currentStepKey: 'INITIATED' },
    { serviceId: 'svc-2', strategyKey: 'DIRECT_ASSIGNMENT', currentStepKey: 'ASSIGNED' },
    { serviceId: 'svc-3', currentStepKey: 'INITIATED' },
  ];
  await withStub([], async ({ port, requests }) => {
    const result = await runTool(port, ['list-requests.ts', '--direction', 'incoming']);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.equal(requests[0].url, '/api/services/requests?direction=incoming');
    assert.match(result.stdout, /Open HANDSHAKE \/ DIRECT_ASSIGNMENT requests \(incoming\)/);
    assert.match(result.stdout, /svc-1 {3}HANDSHAKE \/ INITIATED/);
    assert.match(result.stdout, /svc-2 {3}DIRECT_ASSIGNMENT \/ ASSIGNED/);
    assert.match(result.stdout, /svc-3 {3}— \/ INITIATED/);
  }, requestsPayload);
});
