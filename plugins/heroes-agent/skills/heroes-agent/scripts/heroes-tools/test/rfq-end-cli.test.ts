import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { RFQ_END_MOVES } from '../lib';

const toolsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginRoot = resolve(toolsDir, '..', '..', '..', '..');
const launcher = join(pluginRoot, 'scripts', 'run-tool.mjs');

const SERVICE = '11111111-1111-4111-8111-111111111111';

type Recorded = { method?: string; url?: string; headers?: IncomingMessage['headers']; body: any };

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

/** Stub following GET /services/:id/strategies (`data.instances`) and POST /services/:id/events. */
async function withStub(
  instances: ReturnType<typeof instance>[],
  body: (context: { port: number; requests: Recorded[] }) => Promise<void>,
  eventStatus = 201,
): Promise<void> {
  const requests: Recorded[] = [];
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: request.method, url: request.url, headers: request.headers, body: raw ? JSON.parse(raw) : undefined });
    const send = (status: number, payload: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
    };
    if (request.method === 'GET' && request.url === `/api/services/${SERVICE}/strategies`) {
      return send(200, { success: true, data: { instances } });
    }
    if (request.method === 'POST' && request.url === `/api/services/${SERVICE}/events`) {
      if (eventStatus !== 201) {
        return send(eventStatus, {
          success: false,
          error: { code: 'FORBIDDEN', message: 'Only the RFQ provider can record this step' },
        });
      }
      return send(201, { success: true, data: { id: 9001 } });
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
  const workspace = mkdtempSync(join(tmpdir(), 'heroes-rfq-end-'));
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

test('the ending table matches the RFQ registry and actor policy', () => {
  // logic-heroes registry.ts RFQ transitions; events.service.ts STRATEGY_EVENT_POLICIES.RFQ.pickActor
  assert.deepEqual(RFQ_END_MOVES.reject, {
    stepKey: 'REJECTED', actor: 'provider', from: ['REQUESTED', 'QUOTED', 'COUNTERED'],
  });
  assert.deepEqual(RFQ_END_MOVES.cancel, {
    stepKey: 'CANCELLED', actor: 'requester', from: ['REQUESTED', 'QUOTED', 'COUNTERED'],
  });
  assert.deepEqual(RFQ_END_MOVES.withdraw, {
    stepKey: 'WITHDRAWN', actor: 'provider', from: ['QUOTED', 'COUNTERED'],
  });
  assert.equal(Object.values(RFQ_END_MOVES).some((move) => move.stepKey === ('EXPIRED' as string)), false);
});

const LEGAL: [string, string, string][] = [
  ['reject', 'REQUESTED', 'REJECTED'],
  ['reject', 'QUOTED', 'REJECTED'],
  ['reject', 'COUNTERED', 'REJECTED'],
  ['cancel', 'REQUESTED', 'CANCELLED'],
  ['cancel', 'QUOTED', 'CANCELLED'],
  ['cancel', 'COUNTERED', 'CANCELLED'],
  ['withdraw', 'QUOTED', 'WITHDRAWN'],
  ['withdraw', 'COUNTERED', 'WITHDRAWN'],
];

for (const [step, from, stepKey] of LEGAL) {
  test(`end-quotation --step ${step} from ${from} records RFQ ${stepKey}`, async () => {
    await withStub([instance('RFQ', from)], async ({ port, requests }) => {
      const result = await runTool(port, ['end-quotation.ts', SERVICE, '--step', step]);
      assert.equal(result.code, 0, result.stderr || result.stdout);
      const [post] = posts(requests);
      assert.equal(post.url, `/api/services/${SERVICE}/events`);
      assert.deepEqual(post.body.strategy, { strategyKey: 'RFQ', stepKey });
      assert.match(result.stdout, new RegExp(`RFQ ${from} -> ${stepKey}`));
    });
  });
}

const ILLEGAL: [string, string][] = [['withdraw', 'REQUESTED']];

for (const [step, from] of ILLEGAL) {
  test(`end-quotation --step ${step} from ${from} is refused before any write`, async () => {
    await withStub([instance('RFQ', from)], async ({ port, requests }) => {
      const result = await runTool(port, ['end-quotation.ts', SERVICE, '--step', step]);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr + result.stdout, /legal only from QUOTED, COUNTERED/);
      assert.equal(posts(requests).length, 0);
    });
  });
}

test('--reason rides inline as the event payload and a custom name is honoured', async () => {
  await withStub([instance('RFQ', 'QUOTED')], async ({ port, requests }) => {
    const result = await runTool(port, [
      'end-quotation.ts', SERVICE, '--step', 'withdraw', '--reason', 'Space no longer available',
    ]);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const [post] = posts(requests);
    assert.equal(post.body.name, 'Quotation Withdrawn');
    assert.equal(post.body.payload, 'Space no longer available');
    assert.equal(post.body.payloadMeta.filename, 'withdraw-reason.txt');
  });
  await withStub([instance('RFQ', 'QUOTED')], async ({ port, requests }) => {
    await runTool(port, ['end-quotation.ts', SERVICE, '--step', 'reject', '--name', 'No capacity']);
    assert.equal(posts(requests)[0].body.name, 'No capacity');
  });
});

test('a missing or unknown --step fails before any request', async () => {
  await withStub([instance('RFQ', 'QUOTED')], async ({ port, requests }) => {
    const missing = await runTool(port, ['end-quotation.ts', SERVICE]);
    assert.notEqual(missing.code, 0);
    assert.match(missing.stderr + missing.stdout, /Usage: npx tsx end-quotation\.ts/);
    const unknown = await runTool(port, ['end-quotation.ts', SERVICE, '--step', 'expire']);
    assert.notEqual(unknown.code, 0);
    assert.match(unknown.stderr + unknown.stdout, /--step must be one of: reject, cancel, withdraw/);
    assert.equal(requests.length, 0);
  });
});

test('no open instance, a non-RFQ instance, and two open instances are all refused with no write', async () => {
  await withStub([instance('RFQ', 'ACCEPTED', '2026-11-27T11:00:00Z')], async ({ port, requests }) => {
    const result = await runTool(port, ['end-quotation.ts', SERVICE, '--step', 'cancel']);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr + result.stdout, /no open strategy instance/);
    assert.equal(posts(requests).length, 0);
  });
  await withStub([instance('HANDSHAKE', 'INITIATED')], async ({ port, requests }) => {
    const result = await runTool(port, ['end-quotation.ts', SERVICE, '--step', 'reject']);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr + result.stdout, /not an RFQ/);
    assert.equal(posts(requests).length, 0);
  });
  await withStub([instance('RFQ', 'QUOTED'), instance('HANDSHAKE', 'INITIATED')], async ({ port, requests }) => {
    const result = await runTool(port, ['end-quotation.ts', SERVICE, '--step', 'reject']);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr + result.stdout, /2 open strategy instances/);
    assert.equal(posts(requests).length, 0);
  });
});

test('a wrong-actor refusal from Heroes is surfaced and exits non-zero', async () => {
  await withStub([instance('RFQ', 'QUOTED')], async ({ port }) => {
    const result = await runTool(port, ['end-quotation.ts', SERVICE, '--step', 'reject']);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr + result.stdout, /403/);
    assert.match(result.stderr + result.stdout, /Only the RFQ provider can record this step/);
  }, 403);
});

test('--idempotency-key and --event-at are sent, and a rerun posts a byte-identical body', async () => {
  const at = '2026-11-28T09:30:00Z';
  await withStub([instance('RFQ', 'QUOTED')], async ({ port, requests }) => {
    const args = ['end-quotation.ts', SERVICE, '--step', 'withdraw', '--idempotency-key', `${SERVICE}-withdraw-1`, '--event-at', at];
    assert.equal((await runTool(port, args)).code, 0);
    assert.equal((await runTool(port, args)).code, 0);
    const [first, second] = posts(requests);
    assert.equal(first.headers?.['idempotency-key'], `${SERVICE}-withdraw-1`);
    assert.equal(first.body.eventAt, at);
    assert.deepEqual(first.body, second.body);
  });
});

test('without the flags no Idempotency-Key is sent', async () => {
  await withStub([instance('RFQ', 'QUOTED')], async ({ port, requests }) => {
    assert.equal((await runTool(port, ['end-quotation.ts', SERVICE, '--step', 'reject'])).code, 0);
    assert.equal(posts(requests)[0].headers?.['idempotency-key'], undefined);
  });
});

test('a key without --event-at is refused before any request', async () => {
  await withStub([instance('RFQ', 'QUOTED')], async ({ port, requests }) => {
    const result = await runTool(port, ['end-quotation.ts', SERVICE, '--step', 'reject', '--idempotency-key', 'k-1']);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr + result.stdout, /--idempotency-key needs --event-at/);
    assert.equal(requests.length, 0);
  });
});
