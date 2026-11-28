import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  ApiError,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  assertIdempotencyKey,
  formatCredits,
  idempotencyFlags,
  parseResponseMeta,
} from '../lib';

const toolsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginRoot = resolve(toolsDir, '..', '..', '..', '..');
const launcher = join(pluginRoot, 'scripts', 'run-tool.mjs');

type Recorded = { method?: string; url?: string; headers: IncomingMessage['headers']; body: string };
type Reply = { status: number; headers?: Record<string, string>; body: unknown };
type Handler = (request: Recorded, index: number) => Reply;

async function withStub(
  handler: Handler,
  body: (context: { port: number; requests: Recorded[] }) => Promise<void>,
): Promise<void> {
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
    const reply = handler(recorded, requests.length - 1);
    response.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.headers ?? {}) });
    response.end(JSON.stringify(reply.body));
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

function runTool(port: number, args: string[], cwd?: string): Promise<{ code: number | null; out: string }> {
  const workspace = cwd ?? mkdtempSync(join(tmpdir(), 'heroes-contract-'));
  return new Promise((resolveProcess) => {
    const child = spawn(process.execPath, [launcher, ...args], {
      cwd: workspace,
      env: { ...process.env, API_URL: `http://127.0.0.1:${port}/api`, API_KEY: 'test-only-key' },
    });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    child.on('close', (code) => {
      if (!cwd) rmSync(workspace, { recursive: true, force: true });
      resolveProcess({ code, out });
    });
  });
}

const EVENT_PATH = '/api/services/svc-1/events';
const created: Reply = { status: 201, body: { success: true, data: { id: 7 } } };
const AT = '2026-11-28T09:30:00Z';

// --- pure helpers -----------------------------------------------------------------------------------------------

test('parseResponseMeta reads credits headers and the replay marker; absent headers mean not reported', () => {
  const meta = parseResponseMeta(
    new Headers({
      'X-Credits-Charged': '3',
      'X-Credits-Status': 'charged',
      'X-Credits-Balance': '1200',
      'X-Credits-Mode': 'visible',
      'X-Usage-Event-Id': 'ue-1',
      'X-Meter-Key': 'events.create',
      'X-Meter-Version': '9',
      'Idempotent-Replayed': 'true',
    }),
  );
  assert.deepEqual(meta, {
    replayed: true,
    credits: {
      charged: 3, status: 'charged', balance: 1200, mode: 'visible',
      usageEventId: 'ue-1', meterKey: 'events.create', meterVersion: '9',
    },
  });
  assert.equal(formatCredits(meta), '3 credits charged (charged) balance 1200 [events.create]');
  assert.deepEqual(parseResponseMeta(new Headers()), { replayed: false });
  assert.equal(formatCredits({ replayed: false }), undefined);
  assert.equal(parseResponseMeta(new Headers({ 'X-Credits-Charged': 'abc' })).credits?.charged, undefined);
});

test('idempotency keys are validated: length, characters, and the matching --event-at', () => {
  assert.equal(assertIdempotencyKey('a'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH)).length, 128);
  assert.throws(() => assertIdempotencyKey('a'.repeat(129)), /1-128 characters/);
  assert.throws(() => assertIdempotencyKey(''), /1-128 characters/);
  assert.throws(() => assertIdempotencyKey('has space'), /printable ASCII/);
  assert.deepEqual(idempotencyFlags({}), { idempotencyKey: undefined, eventAt: undefined });
  assert.deepEqual(idempotencyFlags({ 'idempotency-key': 'k-1', 'event-at': AT }), { idempotencyKey: 'k-1', eventAt: AT });
  assert.throws(() => idempotencyFlags({ 'idempotency-key': 'k-1' }), /needs --event-at/);
  assert.throws(() => idempotencyFlags({ 'idempotency-key': true, 'event-at': AT }), /needs a value/);
  assert.throws(() => idempotencyFlags({ 'event-at': '2026-11-28T09:30:00' }), /with Z or an offset/);
  assert.throws(() => idempotencyFlags({ 'event-at': '2026-13-45T99:99:99Z' }), /with Z or an offset/);
});

// --- idempotency through the launcher ---------------------------------------------------------------------------

test('--idempotency-key is sent as a header and --event-at pins the body; a rerun is byte-identical', async () => {
  await withStub(() => created, async ({ port, requests }) => {
    const args = ['counter-quotation.ts', 'svc-1', '--message', 'USD 8,000', '--idempotency-key', 'svc-1-counter-1', '--event-at', AT];
    assert.equal((await runTool(port, args)).code, 0);
    assert.equal((await runTool(port, args)).code, 0);
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.equal(request.url, EVENT_PATH);
      assert.equal(request.headers['idempotency-key'], 'svc-1-counter-1');
      assert.equal(JSON.parse(request.body).eventAt, AT);
    }
    assert.equal(requests[0].body, requests[1].body);
  });
});

test('without the flags no Idempotency-Key is sent and eventAt defaults to now', async () => {
  await withStub(() => created, async ({ port, requests }) => {
    assert.equal((await runTool(port, ['accept-quotation.ts', 'svc-1'])).code, 0);
    assert.equal(requests[0].headers['idempotency-key'], undefined);
    assert.ok(Number.isFinite(Date.parse(JSON.parse(requests[0].body).eventAt)));
  });
});

test('a key without --event-at, or an over-long key, is refused before any request', async () => {
  await withStub(() => created, async ({ port, requests }) => {
    const noAt = await runTool(port, ['reject-strategy.ts', 'svc-1', '--idempotency-key', 'k-1']);
    assert.notEqual(noAt.code, 0);
    assert.match(noAt.out, /--idempotency-key needs --event-at/);
    const long = await runTool(port, ['quote-request.ts', 'svc-1', '--provider-ref', 'R', '--idempotency-key', 'k'.repeat(129), '--event-at', AT]);
    assert.notEqual(long.code, 0);
    assert.match(long.out, /1-128 characters/);
    assert.equal(requests.length, 0);
  });
});

test('a replayed event is reported and a multipart upload is not repeated', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'heroes-contract-replay-'));
  mkdirSync(join(workspace, 'quote'));
  writeFileSync(join(workspace, 'quote', 'quote.pdf'), 'synthetic quote bytes');
  try {
    await withStub(
      () => ({ ...created, headers: { 'Idempotent-Replayed': 'true', 'X-Credits-Charged': '0', 'X-Credits-Status': 'free' } }),
      async ({ port, requests }) => {
        const result = await runTool(
          port,
          ['counter-quotation.ts', 'svc-1', 'quote', '--idempotency-key', 'k-1', '--event-at', AT],
          workspace,
        );
        assert.equal(result.code, 0, result.out);
        assert.deepEqual(requests.map((request) => request.url), [EVENT_PATH]);
        assert.match(result.out, /replayed\s+Heroes returned the event already recorded/);
        assert.match(result.out, /upload was NOT repeated/);
        assert.match(result.out, /quote\.pdf \(skipped-replay\)/);
        assert.match(result.out, /credits\s+0 credits charged \(free\)/);
      },
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('credits headers are printed on an event write when present and silent when absent', async () => {
  await withStub(
    () => ({ ...created, headers: { 'X-Credits-Charged': '2', 'X-Credits-Status': 'charged', 'X-Credits-Balance': '98', 'X-Meter-Key': 'events.create' } }),
    async ({ port }) => {
      const result = await runTool(port, ['accept-quotation.ts', 'svc-1']);
      assert.match(result.out, /credits\s+2 credits charged \(charged\) balance 98 \[events\.create\]/);
    },
  );
  await withStub(() => created, async ({ port }) => {
    const result = await runTool(port, ['accept-quotation.ts', 'svc-1']);
    assert.doesNotMatch(result.out, /credits\s/);
    assert.doesNotMatch(result.out, /replayed/);
  });
});

// --- error mapping, one request each: nothing is retried ----------------------------------------------------------

test('402 names the billing refusal, the numbers, and says retrying will not help', async () => {
  await withStub(
    () => ({
      status: 402,
      headers: { 'X-Credits-Status': 'rejected' },
      body: { success: false, error: { code: 'PAYMENT_REQUIRED', message: 'Not enough credits', details: { balanceCredits: -50, estimatedCredits: 4 } } },
    }),
    async ({ port, requests }) => {
      const result = await runTool(port, ['accept-quotation.ts', 'svc-1']);
      assert.notEqual(result.code, 0);
      assert.match(result.out, /402 PAYMENT_REQUIRED: Not enough credits/);
      assert.match(result.out, /did not run or charge it \(balance -50 credits, estimated cost 4 credits\)/);
      assert.match(result.out, /Retrying will not help/);
      assert.equal(requests.length, 1);
    },
  );
  for (const code of ['BALANCE_NEGATIVE', 'PRICE_UNAVAILABLE']) {
    await withStub(
      () => ({ status: 402, body: { success: false, error: { code, message: 'refused' } } }),
      async ({ port }) => {
        const result = await runTool(port, ['accept-quotation.ts', 'svc-1']);
        assert.match(result.out, new RegExp(`402 ${code}`));
        assert.match(result.out, /Retrying will not help/);
      },
    );
  }
});

test('429 prints the wait from X-RateLimit-Reset and is not retried', async () => {
  const reset = Math.floor(Date.now() / 1000) + 40;
  await withStub(
    () => ({
      status: 429,
      headers: { 'X-RateLimit-Limit': '60', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(reset) },
      body: { success: false, error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests', details: { retryAfter: 999 } } },
    }),
    async ({ port, requests }) => {
      const result = await runTool(port, ['accept-quotation.ts', 'svc-1']);
      assert.notEqual(result.code, 0);
      assert.match(result.out, /429 RATE_LIMIT_EXCEEDED: Too many requests/);
      const wait = Number(/Wait (\d+)s before rerunning/.exec(result.out)?.[1]);
      assert.ok(wait >= 36 && wait <= 40, `wait was ${wait}`);
      assert.match(result.out, /does not retry automatically/);
      assert.equal(requests.length, 1);
    },
  );
  await withStub(
    () => ({ status: 429, body: { success: false, error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests', details: { retryAfter: 12 } } } }),
    async ({ port }) => {
      const result = await runTool(port, ['accept-quotation.ts', 'svc-1']);
      assert.match(result.out, /Wait 12s before rerunning/);
    },
  );
});

test('413 on the multipart upload names the limit', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'heroes-contract-413-'));
  mkdirSync(join(workspace, 'quote'));
  writeFileSync(join(workspace, 'quote', 'quote.pdf'), 'synthetic quote bytes');
  try {
    await withStub(
      (request) =>
        request.url === EVENT_PATH
          ? created
          : { status: 413, body: { success: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds the documented limit', details: { maxBytes: 52428800 } } } },
      async ({ port, requests }) => {
        const result = await runTool(port, ['counter-quotation.ts', 'svc-1', 'quote'], workspace);
        assert.notEqual(result.code, 0);
        assert.match(result.out, /Attachment upload failed: 413 PAYLOAD_TOO_LARGE: Request body exceeds the documented limit/);
        assert.match(result.out, /limit 52428800 bytes, 50 MiB/);
        assert.match(result.out, /nothing was recorded/);
        assert.equal(requests.length, 2);
      },
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('idempotency refusals map to actionable hints', async () => {
  const cases: [number, string, RegExp][] = [
    [409, 'IDEMPOTENCY_CONFLICT', /already used with a different request/],
    [409, 'IDEMPOTENCY_IN_PROGRESS', /still running/],
    [503, 'IDEMPOTENCY_UNAVAILABLE', /rerunning it is safe/],
  ];
  for (const [status, code, hint] of cases) {
    await withStub(
      () => ({ status, body: { success: false, error: { code, message: 'x' } } }),
      async ({ port }) => {
        const result = await runTool(port, ['accept-quotation.ts', 'svc-1', '--idempotency-key', 'k-1', '--event-at', AT]);
        assert.notEqual(result.code, 0);
        assert.match(result.out, new RegExp(`${status} ${code}`));
        assert.match(result.out, hint);
      },
    );
  }
});

test('ApiError carries retryAfterSeconds for callers that want to wait', () => {
  const error = new ApiError(429, '429 x', undefined, 12);
  assert.equal(error.retryAfterSeconds, 12);
  assert.equal(new ApiError(500, '500').retryAfterSeconds, undefined);
});
