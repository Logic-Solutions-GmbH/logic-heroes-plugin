import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const toolsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginRoot = resolve(toolsDir, '..', '..', '..', '..');
const launcher = join(pluginRoot, 'scripts', 'run-tool.mjs');

const SERVICE = '11111111-1111-4111-8111-111111111111';

type Recorded = { method?: string; url?: string; headers: IncomingMessage['headers'] };
type Reply = { status: number; body: unknown };

/** Stub of the two Heroes capability read models; `replies` maps a request path to its answer. */
async function withStub(
  replies: Record<string, Reply>,
  body: (context: { port: number; requests: Recorded[] }) => Promise<void>,
): Promise<void> {
  const requests: Recorded[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    const reply = replies[request.url ?? ''];
    response.writeHead(reply?.status ?? 404, { 'content-type': 'application/json' });
    response.end(JSON.stringify(reply?.body ?? { success: false, error: 'not stubbed' }));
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
  const workspace = mkdtempSync(join(tmpdir(), 'heroes-capabilities-'));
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

const SERVICE_PATH = `/api/services/${SERVICE}/capabilities`;
const RFQ_PATH = `/api/services/${SERVICE}/strategies/RFQ/capabilities`;

test('lists the operational actions available on the service', async () => {
  await withStub(
    { [SERVICE_PATH]: { status: 200, body: { success: true, data: { serviceId: SERVICE, actions: ['READ_SERVICE', 'ATTACH_ASSET'] } } } },
    async ({ port, requests }) => {
      const result = await runTool(port, ['service-capabilities.ts', SERVICE]);
      assert.equal(result.code, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /• READ_SERVICE/);
      assert.match(result.stdout, /• ATTACH_ASSET/);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, 'GET');
      assert.equal(requests[0].url, SERVICE_PATH);
      assert.equal(requests[0].headers['x-api-key'], 'test-only-key');
    },
  );
});

test('--strategy lists the steps the tenant may record and what each requires', async () => {
  await withStub(
    {
      [RFQ_PATH]: {
        status: 200,
        body: {
          success: true,
          data: {
            currentStep: 'REQUESTED',
            capabilities: [
              { step: 'QUOTED', requires: ['providerRef'] },
              { step: 'REJECTED', requires: [] },
            ],
          },
        },
      },
    },
    async ({ port, requests }) => {
      const result = await runTool(port, ['service-capabilities.ts', SERVICE, '--strategy', 'rfq']);
      assert.equal(result.code, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /currentStep\s+REQUESTED/);
      assert.match(result.stdout, /• QUOTED — requires a provider reference \(--provider-ref\)/);
      assert.match(result.stdout, /• REJECTED\n/);
      assert.deepEqual(requests.map((request) => request.url), [RFQ_PATH]);
    },
  );
});

test('--strategy with nothing recordable and no open instance says so', async () => {
  await withStub(
    { [RFQ_PATH]: { status: 200, body: { success: true, data: { currentStep: null, capabilities: [] } } } },
    async ({ port }) => {
      const result = await runTool(port, ['service-capabilities.ts', SERVICE, '--strategy', 'RFQ']);
      assert.equal(result.code, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /\(no open instance\)/);
      assert.match(result.stdout, /cannot record any step/);
    },
  );
});

test('--json prints machine-readable output for both forms', async () => {
  const data = { currentStep: 'QUOTED', capabilities: [{ step: 'COUNTERED', requires: [] }] };
  await withStub(
    {
      [SERVICE_PATH]: { status: 200, body: { success: true, data: { serviceId: SERVICE, actions: ['READ_SERVICE'] } } },
      [RFQ_PATH]: { status: 200, body: { success: true, data } },
    },
    async ({ port }) => {
      const service = await runTool(port, ['service-capabilities.ts', SERVICE, '--json']);
      assert.equal(service.code, 0, service.stderr);
      assert.deepEqual(JSON.parse(service.stdout), { serviceId: SERVICE, actions: ['READ_SERVICE'] });
      const strategy = await runTool(port, ['service-capabilities.ts', SERVICE, '--strategy', 'RFQ', '--json']);
      assert.equal(strategy.code, 0, strategy.stderr);
      assert.deepEqual(JSON.parse(strategy.stdout), { serviceId: SERVICE, strategyKey: 'RFQ', ...data });
    },
  );
});

test('a capability denial is surfaced with its code and exits non-zero', async () => {
  await withStub(
    {
      [SERVICE_PATH]: {
        status: 403,
        body: {
          success: false,
          error: { code: 'SERVICE_CAPABILITY_DENIED', message: 'Service capability READ_SERVICE denied: NOT_A_PARTY', details: { action: 'READ_SERVICE' } },
        },
      },
    },
    async ({ port }) => {
      const result = await runTool(port, ['service-capabilities.ts', SERVICE]);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr + result.stdout, /403 SERVICE_CAPABILITY_DENIED/);
    },
  );
});

test('404 on the service form explains it may be unknown or not shared', async () => {
  await withStub(
    { [SERVICE_PATH]: { status: 404, body: { success: false, error: { code: 'NOT_FOUND', message: 'Service not found' } } } },
    async ({ port }) => {
      const result = await runTool(port, ['service-capabilities.ts', SERVICE]);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr + result.stdout, /404/);
      assert.match(result.stderr + result.stdout, /not found, or this tenant has no capability/);
    },
  );
});

test('an unknown strategy key surfaces the API 400', async () => {
  await withStub(
    {
      [`/api/services/${SERVICE}/strategies/NOPE/capabilities`]: {
        status: 400,
        body: { success: false, error: { code: 'BAD_REQUEST', message: 'Invalid option: expected one of "RFQ"|"HANDSHAKE"' } },
      },
    },
    async ({ port }) => {
      const result = await runTool(port, ['service-capabilities.ts', SERVICE, '--strategy', 'nope']);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr + result.stdout, /400 BAD_REQUEST/);
    },
  );
});

test('missing service ID or a valueless --strategy fails before any request', async () => {
  await withStub({}, async ({ port, requests }) => {
    const none = await runTool(port, ['service-capabilities.ts']);
    assert.notEqual(none.code, 0);
    assert.match(none.stderr + none.stdout, /Usage: npx tsx service-capabilities\.ts/);
    const valueless = await runTool(port, ['service-capabilities.ts', SERVICE, '--strategy']);
    assert.notEqual(valueless.code, 0);
    assert.match(valueless.stderr + valueless.stdout, /--strategy needs a value/);
    assert.equal(requests.length, 0);
  });
});
