import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { LIST_PAGE_SIZE, MAX_LIST_PAGES, apiList } from '../lib';

const toolsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginRoot = resolve(toolsDir, '..', '..', '..', '..');
const launcher = join(pluginRoot, 'scripts', 'run-tool.mjs');

const SERVICE = '11111111-1111-4111-8111-111111111111';

type Page = { rows: unknown[]; pagination?: Record<string, unknown> };

/** Stub of GET /services/:id/events that answers by the requested `offset`, like Heroes does. */
async function withEventsStub(
  pages: Record<string, Page>,
  body: (context: { port: number; urls: string[] }) => Promise<void>,
): Promise<void> {
  const urls: string[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://stub');
    urls.push(`${url.pathname}${url.search}`);
    const send = (payload: unknown) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
    };
    if (url.pathname === `/api/services/${SERVICE}/events`) {
      const page = pages[url.searchParams.get('offset') ?? '0'] ?? { rows: [] };
      return send({ success: true, data: page.rows, ...(page.pagination ? { meta: { pagination: page.pagination } } : {}) });
    }
    if (url.pathname === `/api/services/${SERVICE}/strategies`) return send({ data: { instances: [] } });
    if (url.pathname === `/api/services/${SERVICE}`) return send({ data: { id: SERVICE } });
    if (url.pathname === `/api/services/${SERVICE}/assets/manifest`) return send({ data: { entries: [] } });
    if (/^\/api\/events\/\d+\/attachments$/.test(url.pathname)) return send({ data: { attachments: [] } });
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{}');
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await body({ port: address.port, urls });
  } finally {
    await new Promise<void>((resolveClose, rejectClose) =>
      server.close((error) => (error ? rejectClose(error) : resolveClose())),
    );
  }
}

function runStatus(port: number): Promise<{ code: number | null; out: string }> {
  const workspace = mkdtempSync(join(tmpdir(), 'heroes-paging-'));
  return new Promise((resolveProcess) => {
    const child = spawn(process.execPath, [launcher, 'service-status.ts', SERVICE], {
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

const ev = (id: number) => ({ id, name: `Event ${id}`, eventType: 'ACT' });
const eventUrls = (urls: string[]) => urls.filter((url) => url.includes('/events?'));

test('service-status reads every page of events by following nextOffset', async () => {
  await withEventsStub(
    {
      '0': { rows: [ev(1), ev(2)], pagination: { limit: 500, offset: 0, total: 3, nextOffset: 2 } },
      '2': { rows: [ev(3)], pagination: { limit: 500, offset: 2, total: 3, nextOffset: null } },
    },
    async ({ port, urls }) => {
      const result = await runStatus(port);
      assert.equal(result.code, 0, result.out);
      assert.deepEqual(eventUrls(urls), [
        `/api/services/${SERVICE}/events?limit=${LIST_PAGE_SIZE}&offset=0`,
        `/api/services/${SERVICE}/events?limit=${LIST_PAGE_SIZE}&offset=2`,
      ]);
      for (const id of [1, 2, 3]) assert.match(result.out, new RegExp(`\\[${id}\\] .*Event ${id}`));
      // attachments are read for events from every page, not only the first
      assert.ok(urls.includes('/api/events/3/attachments'));
    },
  );
});

test('an unpaged response (no pagination metadata) is the whole list and is read once', async () => {
  await withEventsStub({ '0': { rows: [ev(1), ev(2)] } }, async ({ port, urls }) => {
    const result = await runStatus(port);
    assert.equal(result.code, 0, result.out);
    assert.equal(eventUrls(urls).length, 1);
    assert.match(result.out, /\[2\] .*Event 2/);
  });
});

test('a single page with nextOffset null (or paging params ignored by the server) stops after one read', async () => {
  await withEventsStub(
    { '0': { rows: [ev(1)], pagination: { limit: null, offset: 0, total: 1, nextOffset: null } } },
    async ({ port, urls }) => {
      const result = await runStatus(port);
      assert.equal(result.code, 0, result.out);
      assert.equal(eventUrls(urls).length, 1);
    },
  );
});

test('a nextOffset that does not advance is an error, not an endless loop', async () => {
  await withEventsStub(
    { '0': { rows: [ev(1)], pagination: { limit: 500, offset: 0, total: 9, nextOffset: 0 } } },
    async ({ port, urls }) => {
      const result = await runStatus(port);
      assert.notEqual(result.code, 0);
      assert.match(result.out, /reported nextOffset 0 after offset 0; stopping instead of looping/);
      assert.equal(eventUrls(urls).length, 1);
    },
  );
});

test('apiList reads object-shaped lists under itemsKey and reports total and page count', async () => {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://stub');
    const offset = Number(url.searchParams.get('offset'));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        data: {
          services: offset === 0 ? [{ id: 'a' }, { id: 'b' }] : [{ id: 'c' }],
          pagination: { limit: 500, offset, total: 3, nextOffset: offset === 0 ? 2 : null },
        },
      }),
    );
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const result = await apiList<{ id: string }>(
      { apiUrl: `http://127.0.0.1:${address.port}/api` } as any,
      { path: '/services', apiKey: 'test-only-key', itemsKey: 'services', query: { status: 'open' } },
    );
    assert.deepEqual(result.items.map((item) => item.id), ['a', 'b', 'c']);
    assert.equal(result.pages, 2);
    assert.equal(result.total, 3);
    await assert.rejects(
      apiList({ apiUrl: `http://127.0.0.1:${address.port}/api` } as any, { path: '/services', apiKey: 'test-only-key' }),
      /expected a list/,
    );
  } finally {
    await new Promise<void>((resolveClose, rejectClose) =>
      server.close((error) => (error ? rejectClose(error) : resolveClose())),
    );
  }
  assert.equal(LIST_PAGE_SIZE, 500);
  assert.ok(MAX_LIST_PAGES > 1);
});
