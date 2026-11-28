import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ARRANGE_SHIPMENT_STRATEGIES, inlinePayloadFields, refusedPart, ApiError } from '../lib';

const toolsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginRoot = resolve(toolsDir, '..', '..', '..', '..');
const launcher = join(pluginRoot, 'scripts', 'run-tool.mjs');

type Recorded = { method?: string; url?: string; headers: IncomingMessage['headers']; body: string };
type Reply = { status: number; headers?: Record<string, string>; body: unknown };

const ARRANGED = {
  journeyId: '22222222-2222-4222-8222-222222222222',
  serviceId: '33333333-3333-4333-8333-333333333333',
  strategyKey: 'HANDSHAKE',
  stepKey: 'INITIATED',
  strategyInstanceId: '44444444-4444-4444-8444-444444444444',
  eventId: 501,
  targetTenantKey: 'globex',
};
const created = (extra: Partial<typeof ARRANGED> = {}, headers?: Record<string, string>): Reply => ({
  status: 201,
  headers,
  body: { success: true, data: { ...ARRANGED, ...extra } },
});

async function withWorkspace(
  handler: (request: Recorded) => Reply,
  body: (context: { workspace: string; port: number; requests: Recorded[] }) => Promise<void>,
): Promise<void> {
  const workspace = mkdtempSync(join(tmpdir(), 'heroes-atomic-'));
  const requests: Recorded[] = [];
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const recorded: Recorded = {
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: Buffer.concat(chunks).toString('latin1'),
    };
    requests.push(recorded);
    const reply = handler(recorded);
    response.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.headers ?? {}) });
    response.end(JSON.stringify(reply.body));
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await body({ workspace, port: address.port, requests });
  } finally {
    await new Promise<void>((resolveClose, rejectClose) =>
      server.close((error) => (error ? rejectClose(error) : resolveClose())),
    );
    rmSync(workspace, { recursive: true, force: true });
  }
}

/** A payload folder holding one file: small text rides inline, a pdf is uploaded as an attachment. */
function payloadFolder(workspace: string, file = 'request.txt', content = 'Standard terms'): string {
  const folder = join(workspace, `payload-${file}`);
  mkdirSync(folder);
  writeFileSync(join(folder, file), content);
  return folder;
}

function runTool(workspace: string, port: number, args: string[]): Promise<{ code: number | null; out: string; stdout: string }> {
  return new Promise((resolveProcess) => {
    const child = spawn(process.execPath, [launcher, ...args], {
      cwd: workspace,
      env: { ...process.env, API_URL: `http://127.0.0.1:${port}/api`, API_KEY: 'test-only-key' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (code) => resolveProcess({ code, out: stdout + stderr, stdout }));
  });
}

const ARRANGE = '/api/journeys/arrange-shipment';
const base = ['--target', 'globex', '--service-key', 'inland_transport', '--atomic'];
const json = (request: Recorded) => JSON.parse(request.body);

test('--atomic makes one request to arrange-shipment and none to the stepwise endpoints', async () => {
  await withWorkspace(() => created(), async ({ workspace, port, requests }) => {
    const result = await runTool(workspace, port, ['create-shipment.ts', payloadFolder(workspace), ...base]);
    assert.equal(result.code, 0, result.out);
    assert.deepEqual(requests.map((request) => `${request.method} ${request.url}`), [`POST ${ARRANGE}`]);
    assert.equal(requests[0].headers['x-api-key'], 'test-only-key');
    assert.equal(requests[0].headers['idempotency-key'], undefined);
    assert.deepEqual(json(requests[0]), {
      service: { serviceKey: 'inland_transport' },
      strategy: {
        strategyKey: 'HANDSHAKE',
        targetTenantKey: 'globex',
        name: 'Service Request',
        payload: 'Standard terms',
        payloadMeta: { contentType: 'text/plain', filename: 'request.txt', ext: 'txt' },
      },
    });
    assert.match(result.out, new RegExp(`journeyId\\s+${ARRANGED.journeyId}`));
    assert.match(result.out, new RegExp(`serviceId\\s+${ARRANGED.serviceId}`));
    assert.match(result.out, /strategy\s+HANDSHAKE INITIATED/);
    assert.match(result.out, /request\.txt \(inline\)/);
    assert.match(result.out, new RegExp(`accept-strategy\\.ts ${ARRANGED.serviceId}`));
  });
});

test('--role assignee sends a reverse request and says the target confirms', async () => {
  await withWorkspace(() => created(), async ({ workspace, port, requests }) => {
    const result = await runTool(workspace, port, ['create-shipment.ts', payloadFolder(workspace), ...base, '--role', 'assignee']);
    assert.equal(result.code, 0, result.out);
    assert.equal(json(requests[0]).strategy.role, 'assignee');
    assert.match(result.out, /globex \(assigner; confirms\)/);
    assert.match(result.out, /You will do this service\. Target tenant "globex" \(the assigner\)/);
  });
});

test('--strategy DIRECT_ASSIGNMENT is sent with its own default event name', async () => {
  await withWorkspace(
    () => created({ strategyKey: 'DIRECT_ASSIGNMENT', stepKey: 'ASSIGNED' }),
    async ({ workspace, port, requests }) => {
      const result = await runTool(workspace, port, ['create-shipment.ts', payloadFolder(workspace), ...base, '--strategy', 'direct_assignment']);
      assert.equal(result.code, 0, result.out);
      assert.equal(json(requests[0]).strategy.strategyKey, 'DIRECT_ASSIGNMENT');
      assert.equal(json(requests[0]).strategy.name, 'Service Assignment');
      assert.match(result.out, /strategy\s+DIRECT_ASSIGNMENT ASSIGNED/);
    },
  );
});

test('carriage, --name, --lo-code and --event-at travel in the one body', async () => {
  await withWorkspace(() => created(), async ({ workspace, port, requests }) => {
    const carriage = join(workspace, 'carriage.json');
    writeFileSync(carriage, JSON.stringify({ containerAllocation: 'none', vehicleType: 'truck', vehicleAllocation: 'exclusive' }));
    const result = await runTool(workspace, port, [
      'create-shipment.ts', payloadFolder(workspace), ...base,
      '--carriage', carriage, '--name', 'Pickup request', '--lo-code', 'DEHAM', '--event-at', '2026-11-28T09:30:00Z',
    ]);
    assert.equal(result.code, 0, result.out);
    const body = json(requests[0]);
    assert.equal(body.service.carriage.vehicleType, 'truck');
    assert.equal(body.strategy.name, 'Pickup request');
    assert.equal(body.strategy.loCode, 'DEHAM');
    assert.equal(body.strategy.eventAt, '2026-11-28T09:30:00Z');
  });
});

test('a payload that cannot ride inline is uploaded to the returned event afterwards', async () => {
  await withWorkspace(
    (request) => (request.url === ARRANGE ? created() : { status: 201, body: { data: { id: 9 } } }),
    async ({ workspace, port, requests }) => {
      const result = await runTool(workspace, port, [
        'create-shipment.ts', payloadFolder(workspace, 'request.pdf', 'synthetic transport request'), ...base,
      ]);
      assert.equal(result.code, 0, result.out);
      assert.deepEqual(requests.map((request) => request.url), [ARRANGE, '/api/events/attachments']);
      assert.equal(json(requests[0]).strategy.payload, undefined);
      assert.match(requests[1].body, /name="eventIds"\r\n\r\n501/);
      assert.match(requests[1].body, /filename="request\.pdf"/);
      assert.match(result.out, /request\.pdf \(multipart\)/);
    },
  );
});

test('collaborators are still added after an atomic create', async () => {
  await withWorkspace(
    (request) =>
      request.url === ARRANGE ? created() : { status: 201, body: { data: { id: 77, collaboratorTenantId: 5 } } },
    async ({ workspace, port, requests }) => {
      const result = await runTool(workspace, port, ['create-shipment.ts', payloadFolder(workspace), ...base, '--collaborator', 'carol']);
      assert.equal(result.code, 0, result.out);
      assert.deepEqual(requests.map((request) => request.url), [ARRANGE, `/api/services/${ARRANGED.serviceId}/collaborators`]);
      assert.deepEqual(json(requests[1]), { collaboratorTenantKey: 'carol' });
    },
  );
});

test('a rerun with the same --idempotency-key sends the same header and body; a replay is reported and skips the upload', async () => {
  let call = 0;
  await withWorkspace(
    () => created({}, ++call === 1 ? {} : { 'Idempotent-Replayed': 'true', 'X-Credits-Charged': '0', 'X-Credits-Status': 'free' }),
    async ({ workspace, port, requests }) => {
      const args = ['create-shipment.ts', payloadFolder(workspace, 'request.pdf', 'bytes'), ...base, '--idempotency-key', 'ship-2026-11-28-a'];
      const first = await runTool(workspace, port, args);
      assert.equal(first.code, 0, first.out);
      const second = await runTool(workspace, port, args);
      assert.equal(second.code, 0, second.out);
      const arranges = requests.filter((request) => request.url === ARRANGE);
      assert.equal(arranges.length, 2);
      for (const request of arranges) assert.equal(request.headers['idempotency-key'], 'ship-2026-11-28-a');
      assert.equal(arranges[0].body, arranges[1].body);
      assert.equal(requests.filter((request) => request.url === '/api/events/attachments').length, 1);
      assert.match(second.out, /replayed\s+Heroes returned the shipment already recorded/);
      assert.match(second.out, /upload was NOT repeated/);
      assert.match(second.out, /request\.pdf \(skipped-replay\)/);
      assert.match(second.out, /credits\s+0 credits charged \(free\)/);
    },
  );
});

test('a refusal names the part and says nothing was created or charged', async () => {
  await withWorkspace(
    () => ({
      status: 404,
      body: { success: false, error: { code: 'NOT_FOUND', message: 'Unknown service template: nope', details: { part: 'service' } } },
    }),
    async ({ workspace, port, requests }) => {
      const result = await runTool(workspace, port, ['create-shipment.ts', payloadFolder(workspace), ...base]);
      assert.notEqual(result.code, 0);
      assert.match(result.out, /404 NOT_FOUND: Unknown service template: nope/);
      assert.match(result.out, /Refused at the service part\. The arrangement is atomic: no journey, service or event was created and nothing was charged\./);
      assert.equal(requests.length, 1);
    },
  );
});

test('a definitive carriage refusal keeps exit 9 and needs no cleanup', async () => {
  await withWorkspace(
    () => ({
      status: 422,
      body: { success: false, error: { code: 'CARRIAGE_REQUIRED', message: 'carriage is required', details: { part: 'service' } } },
    }),
    async ({ workspace, port, requests }) => {
      const result = await runTool(workspace, port, ['create-shipment.ts', payloadFolder(workspace), ...base]);
      assert.equal(result.code, 9, result.out);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(printed.status, 'refused');
      assert.equal(printed.reason, 'CARRIAGE_REQUIRED');
      assert.equal(printed.part, 'service');
      assert.equal(printed.journeyId, null);
      assert.deepEqual(printed.failures, []);
      assert.deepEqual(requests.map((request) => request.method), ['POST']);
    },
  );
});

test('atomic-only flags without --atomic, and invalid values, are refused before any request', async () => {
  await withWorkspace(() => created(), async ({ workspace, port, requests }) => {
    const folder = payloadFolder(workspace);
    const stepwise = ['create-shipment.ts', folder, '--target', 'globex', '--service-key', 'inland_transport'];
    const cases: [string[], RegExp][] = [
      [[...stepwise, '--role', 'assignee'], /--role needs --atomic/],
      [[...stepwise, '--strategy', 'HANDSHAKE'], /--strategy needs --atomic/],
      [[...stepwise, '--idempotency-key', 'k'], /--idempotency-key needs --atomic/],
      [[...stepwise, '--atomic', '--journey-id', 'j-1'], /cannot be combined with --journey-id/],
      [[...stepwise, '--atomic', '--role', 'maker'], /--role must be assigner or assignee/],
      [[...stepwise, '--atomic', '--strategy', 'RFQ'], /--strategy must be one of: HANDSHAKE, DIRECT_ASSIGNMENT/],
      [[...stepwise, '--atomic', '--idempotency-key', 'k'.repeat(129)], /1-128 characters/],
      [[...stepwise, '--atomic', '--event-at', 'yesterday'], /--event-at must be an ISO-8601 instant/],
    ];
    for (const [args, pattern] of cases) {
      const result = await runTool(workspace, port, args);
      assert.notEqual(result.code, 0, args.join(' '));
      assert.match(result.out, pattern);
    }
    assert.equal(requests.length, 0);
  });
});

test('the stepwise path is unchanged without --atomic', async () => {
  await withWorkspace(
    (request) => {
      if (request.url === '/api/journeys') return { status: 201, body: { data: { id: 'journey-1' } } };
      if (request.url === '/api/services') return { status: 201, body: { data: { id: 'service-1' } } };
      if (request.url === '/api/services/service-1/events') return { status: 201, body: { data: { id: 71 } } };
      return { status: 404, body: {} };
    },
    async ({ workspace, port, requests }) => {
      const result = await runTool(workspace, port, ['create-shipment.ts', payloadFolder(workspace), '--target', 'globex', '--service-key', 'inland_transport']);
      assert.equal(result.code, 0, result.out);
      assert.deepEqual(requests.map((request) => request.url), ['/api/journeys', '/api/services', '/api/services/service-1/events']);
    },
  );
});

test('helpers: strategies match the endpoint, inline payload rule, refused part parsing', () => {
  assert.deepEqual([...ARRANGE_SHIPMENT_STRATEGIES], ['HANDSHAKE', 'DIRECT_ASSIGNMENT']);
  const text = { filename: 'a.txt', ext: 'txt', contentType: 'text/plain', data: Buffer.from('hi') };
  assert.equal(inlinePayloadFields(text)?.payload, 'hi');
  assert.equal(inlinePayloadFields({ ...text, data: Buffer.alloc(8193, 'a') }), undefined);
  assert.equal(inlinePayloadFields({ ...text, contentType: 'application/pdf' }), undefined);
  assert.equal(refusedPart(new ApiError(400, 'x', { error: { details: { part: 'strategy' } } })), 'strategy');
  assert.equal(refusedPart(new ApiError(400, 'x', { details: { part: 'journey' } })), 'journey');
  assert.equal(refusedPart(new ApiError(400, 'x', { error: { details: { part: 'other' } } })), undefined);
  assert.equal(refusedPart(new Error('x')), undefined);
});
