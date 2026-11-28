import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ApiError, api, fetchServiceCarriage } from '../lib';

const toolsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginRoot = resolve(toolsDir, '..', '..', '..', '..');
const launcher = join(pluginRoot, 'scripts', 'run-tool.mjs');

const SERVICE = '11111111-1111-4111-8111-111111111111';

// A service as Heroes returns it with canonical (Google place) locations.
// Contract: logic-heroes apps/api/src/modules/journeys/routes/services.ts `sendLocationCompatible`:
// a response that contains canonical locations is answered 409 `location_format_unsupported`
// unless the request carries `X-Heroes-Location-Format: google_v1`.
const canonicalService = {
  id: SERVICE,
  serviceKey: 'oceanfreight',
  participants: [
    { tenantKey: 'subsidiary', role: 'assigner' },
    { tenantKey: 'forwarder', role: 'assignee' },
  ],
  locations: [
    {
      role: 'origin',
      representation: 'google_v1',
      anyOf: [{ placeId: 'ChIJ-example-terminal', match: 'at' }],
    },
  ],
  carriage: null,
  carriageConsistency: null,
};

type Seen = { method?: string; url?: string; locationFormat?: string };

async function withContractServer(
  body: (context: { port: number; seen: Seen[] }) => Promise<void>,
): Promise<void> {
  const seen: Seen[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const locationFormat = request.headers['x-heroes-location-format'] as string | undefined;
    seen.push({ method: request.method, url: request.url, locationFormat });
    const send = (status: number, payload: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
    };
    if (request.method === 'GET' && request.url === `/api/services/${SERVICE}`) {
      if (locationFormat !== 'google_v1') {
        return send(409, {
          success: false,
          error: {
            code: 'location_format_unsupported',
            message:
              'This response contains canonical locations; retry with X-Heroes-Location-Format: google_v1',
            details: { supported: ['google_v1'] },
          },
        });
      }
      return send(200, { success: true, data: canonicalService });
    }
    if (request.url === `/api/services/${SERVICE}/strategies`) return send(200, { data: [] });
    if (request.url === `/api/services/${SERVICE}/events?limit=500&offset=0`) return send(200, { data: [] });
    if (request.url === `/api/services/${SERVICE}/assets/manifest`) return send(200, { data: { entries: [] } });
    if (request.url === '/api/catalog/asset-types') {
      return send(200, { data: { asset_types: [{ code: 'purchase_order', name: 'Purchase Order' }] } });
    }
    send(404, { success: false, error: 'not stubbed' });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await body({ port: address.port, seen });
  } finally {
    await new Promise<void>((resolveClose, rejectClose) =>
      server.close((error) => (error ? rejectClose(error) : resolveClose())),
    );
  }
}

function runTool(port: number, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const workspace = mkdtempSync(join(tmpdir(), 'heroes-location-format-'));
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

test('fetchServiceCarriage reads a canonical-location service by sending google_v1', async () => {
  await withContractServer(async ({ port, seen }) => {
    const view = await fetchServiceCarriage({ apiUrl: `http://127.0.0.1:${port}/api` }, 'test-only-key', SERVICE);
    assert.deepEqual(view, { carriage: null, carriageConsistency: null });
    assert.equal(seen[0].locationFormat, 'google_v1');
  });
});

test('a service read without the header surfaces the code and a hint naming google_v1', async () => {
  await withContractServer(async ({ port }) => {
    await assert.rejects(
      api({ apiUrl: `http://127.0.0.1:${port}/api` }, { method: 'GET', path: `/services/${SERVICE}`, apiKey: 'test-only-key' }),
      (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 409);
        assert.match(error.message, /location_format_unsupported/);
        assert.match(error.message, /bundled service reads already send it/);
        return true;
      },
    );
  });
});

test('callers can pass their own headers without losing the api key', async () => {
  await withContractServer(async ({ port, seen }) => {
    const data = await api<{ id: string }>(
      { apiUrl: `http://127.0.0.1:${port}/api` },
      {
        method: 'GET',
        path: `/services/${SERVICE}`,
        apiKey: 'test-only-key',
        headers: { 'X-Heroes-Location-Format': 'google_v1' },
      },
    );
    assert.equal(data.id, SERVICE);
    assert.equal(seen.length, 1);
  });
});

test('service-status prints a canonical-location service instead of failing with 409', async () => {
  await withContractServer(async ({ port, seen }) => {
    const result = await runTool(port, ['service-status.ts', SERVICE]);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.match(result.stdout, new RegExp(`Service ${SERVICE}`));
    const read = seen.find((request) => request.url === `/api/services/${SERVICE}`);
    assert.equal(read?.locationFormat, 'google_v1');
  });
});

test('link-service-assets dry run guards the target service with a google_v1 read', async () => {
  await withContractServer(async ({ port, seen }) => {
    const result = await runTool(port, [
      'link-service-assets.ts',
      SERVICE,
      '--asset',
      'purchase_order:purchase_order_number:PO-1',
      '--expect-assignee',
      'forwarder',
      '--dry-run',
    ]);
    assert.doesNotMatch(result.stderr, /location_format_unsupported/);
    const read = seen.find((request) => request.url === `/api/services/${SERVICE}`);
    assert.equal(read?.locationFormat, 'google_v1');
  });
});
