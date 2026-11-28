import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { describeLifecycle } from '../lib';

const toolsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginRoot = resolve(toolsDir, '..', '..', '..', '..');
const launcher = join(pluginRoot, 'scripts', 'run-tool.mjs');

const SERVICE = '11111111-1111-4111-8111-111111111111';

type Recorded = { method?: string; url?: string; headers: IncomingMessage['headers']; body: string };
type Reply = { status: number; body: unknown };

async function withStub(
  handler: (request: Recorded) => Reply,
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
      body: Buffer.concat(chunks).toString('utf8'),
    };
    requests.push(recorded);
    const reply = handler(recorded);
    response.writeHead(reply.status, { 'content-type': 'application/json' });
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

function runTool(port: number, args: string[]): Promise<{ code: number | null; out: string }> {
  const workspace = mkdtempSync(join(tmpdir(), 'heroes-lifecycle-'));
  return new Promise((resolveProcess) => {
    const child = spawn(process.execPath, [launcher, ...args], {
      cwd: workspace,
      env: { ...process.env, API_URL: `http://127.0.0.1:${port}/api`, API_KEY: 'test-only-key' },
    });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    child.on('close', (code) => {
      rmSync(workspace, { recursive: true, force: true });
      resolveProcess({ code, out });
    });
  });
}

const ok = (data: unknown): Reply => ({ status: 200, body: { success: true, data } });
const fail = (status: number, code: string, message: string, details: unknown = {}): Reply => ({
  status,
  body: { success: false, error: { code, message, details } },
});

/** Stub for service-status: the service read carries the given lifecycle (omitted when `undefined`). */
function statusHandler(lifecycle: unknown) {
  return (request: Recorded): Reply => {
    // pathname only: the events read may carry paging parameters (limit/offset)
    const path = new URL(request.url ?? '/', 'http://stub').pathname;
    if (path === `/api/services/${SERVICE}`) {
      return ok({ id: SERVICE, ...(lifecycle === undefined ? {} : { lifecycle }) });
    }
    if (path === `/api/services/${SERVICE}/strategies`) return ok({ instances: [] });
    if (path === `/api/services/${SERVICE}/events`) return ok([]);
    if (path === `/api/services/${SERVICE}/assets/manifest`) return ok({ entries: [] });
    return { status: 404, body: {} };
  };
}

const open = { status: 'open', endedAt: null, endReason: null, endedByTenantId: null };
const closed = { status: 'closed', endedAt: '2026-11-27T10:00:00Z', endReason: 'assigner', endedByTenantId: 42 };
const completed = { status: 'completed', endedAt: '2026-11-26T08:00:00Z', endReason: 'last_milestone', endedByTenantId: null };

// --- service-status ---------------------------------------------------------------------------------------------

test('service-status renders open, closed, completed, OFFER (null) and unreported lifecycles', async () => {
  const cases: [unknown, RegExp[]][] = [
    [open, [/Lifecycle.*\n\s+status\s+open/]],
    [closed, [/status\s+closed/, /endedAt\s+2026-11-27T10:00:00Z/, /endReason\s+assigner \(closed by its assigner\)/, /endedByTenantId\s+42/, /only its assigner can reopen/]],
    [completed, [/status\s+completed/, /last_milestone \(completed automatically/]],
    [null, [/not applicable: a reusable OFFER service/]],
    [undefined, [/not reported by this API version/]],
  ];
  for (const [lifecycle, patterns] of cases) {
    await withStub(statusHandler(lifecycle), async ({ port }) => {
      const result = await runTool(port, ['service-status.ts', SERVICE]);
      assert.equal(result.code, 0, result.out);
      for (const pattern of patterns) assert.match(result.out, pattern);
    });
  }
});

test('describeLifecycle never reports an ending for an open service', () => {
  assert.deepEqual(describeLifecycle(open as any), ['status           open']);
});

// --- close / reopen ---------------------------------------------------------------------------------------------

test('close-service POSTs /close with no body and reports the change', async () => {
  await withStub(
    () => ok({ serviceId: SERVICE, statusChanged: true, lifecycle: closed, eventId: 901 }),
    async ({ port, requests }) => {
      const result = await runTool(port, ['close-service.ts', SERVICE]);
      assert.equal(result.code, 0, result.out);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, 'POST');
      assert.equal(requests[0].url, `/api/services/${SERVICE}/close`);
      assert.equal(requests[0].body, '');
      assert.equal(requests[0].headers['x-api-key'], 'test-only-key');
      assert.match(result.out, /statusChanged\s+true/);
      assert.match(result.out, /eventId\s+901/);
      assert.match(result.out, /status\s+closed/);
    },
  );
});

test('a repeat close is a reported no-op, not an error', async () => {
  await withStub(
    () => ok({ serviceId: SERVICE, statusChanged: false, lifecycle: closed, eventId: null }),
    async ({ port }) => {
      const result = await runTool(port, ['close-service.ts', SERVICE]);
      assert.equal(result.code, 0, result.out);
      assert.match(result.out, /statusChanged\s+false/);
      assert.match(result.out, /No change: nothing was written/);
      assert.doesNotMatch(result.out, /eventId/);
    },
  );
});

test('reopen-service POSTs /reopen and --json prints the response', async () => {
  const data = { serviceId: SERVICE, statusChanged: true, lifecycle: open, eventId: 902 };
  await withStub(
    () => ok(data),
    async ({ port, requests }) => {
      const result = await runTool(port, ['reopen-service.ts', SERVICE, '--json']);
      assert.equal(result.code, 0, result.out);
      assert.equal(requests[0].url, `/api/services/${SERVICE}/reopen`);
      assert.deepEqual(JSON.parse(result.out), data);
    },
  );
});

test('a non-assigner gets the 403 surfaced and nothing else is called', async () => {
  await withStub(
    () => fail(403, 'SERVICE_CAPABILITY_DENIED', 'Service capability CLOSE_SERVICE denied: NOT_ASSIGNER', { action: 'CLOSE_SERVICE' }),
    async ({ port, requests }) => {
      const result = await runTool(port, ['close-service.ts', SERVICE]);
      assert.notEqual(result.code, 0);
      assert.match(result.out, /403 SERVICE_CAPABILITY_DENIED/);
      assert.equal(requests.length, 1);
    },
  );
});

test('reopen refused while the completion rule holds explains why and lists the evidence', async () => {
  await withStub(
    () => fail(409, 'SERVICE_COMPLETION_CONDITION_HOLDS', 'Service cannot be reopened', { evidenceMilestoneIds: ['m-1', 'm-2'], rule: 'last_milestone' }),
    async ({ port }) => {
      const result = await runTool(port, ['reopen-service.ts', SERVICE]);
      assert.notEqual(result.code, 0);
      assert.match(result.out, /409 SERVICE_COMPLETION_CONDITION_HOLDS/);
      assert.match(result.out, /would complete again at once/);
      assert.match(result.out, /Evidence: m-1, m-2/);
    },
  );
});

test('an OFFER service is reported as outside the lifecycle', async () => {
  await withStub(
    () => fail(409, 'SERVICE_LIFECYCLE_NOT_APPLICABLE', 'Offer services have no lifecycle', { serviceId: SERVICE }),
    async ({ port }) => {
      const result = await runTool(port, ['close-service.ts', SERVICE]);
      assert.notEqual(result.code, 0);
      assert.match(result.out, /reusable OFFER service/);
    },
  );
});

test('a missing service ID fails before any request', async () => {
  await withStub(() => ok({}), async ({ port, requests }) => {
    for (const tool of ['close-service.ts', 'reopen-service.ts']) {
      const result = await runTool(port, [tool]);
      assert.notEqual(result.code, 0);
      assert.match(result.out, new RegExp(`Usage: npx tsx ${tool.replace('.', '\\.')}`));
    }
    assert.equal(requests.length, 0);
  });
});

// --- SERVICE_CLOSED on a write ----------------------------------------------------------------------------------

test('a write refused with 409 SERVICE_CLOSED names the cause and the way forward', async () => {
  await withStub(
    () => fail(409, 'SERVICE_CLOSED', 'Service is closed', { serviceId: SERVICE, operation: 'start_handshake' }),
    async ({ port }) => {
      const result = await runTool(port, ['accept-quotation.ts', SERVICE]);
      assert.notEqual(result.code, 0);
      assert.match(result.out, /409 SERVICE_CLOSED/);
      assert.match(result.out, /closed by its assigner.*\(start handshake\)/);
      assert.match(result.out, /reopen-service\.ts; ask the human/);
    },
  );
});
