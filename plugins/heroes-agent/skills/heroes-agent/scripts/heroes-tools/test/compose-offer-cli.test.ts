import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const toolsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginRoot = resolve(toolsDir, '..', '..', '..', '..');
const launcher = join(pluginRoot, 'scripts', 'run-tool.mjs');

type RecordedRequest = {
  method?: string;
  url?: string;
  apiKey?: string;
  body: Buffer;
  locationFormat?: string;
  idempotencyKey?: string;
};

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

async function bodyOf(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function runTool(
  workspace: string,
  port: number,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveProcess) => {
    const child = spawn(process.execPath, [launcher, ...args], {
      cwd: workspace,
      env: { ...process.env, API_URL: `http://127.0.0.1:${port}/api`, API_KEY: 'test-only-key' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (code) => resolveProcess({ code, stdout, stderr }));
  });
}

/**
 * The Hapag-Lloyd door quote from references/offer.md: one OFFER, one ocean
 * service, three covered box sizes, a door origin AND a real load port.
 */
function hapagSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    reference: 'W241001250784',
    issuer: { tenantKey: 'hapag-lloyd' },
    recipient: { tenantKey: 'hj-schryver-de' },
    services: [
      {
        rowId: 'svc-1',
        serviceKey: 'oceanfreight',
        locations: [
          { code: 'DELEV', role: 'origin', sequence: 0 },
          { code: 'BEANR', role: 'port_of_loading', sequence: 1 },
          { code: 'DOCAU', role: 'transshipment', sequence: 2 },
          { code: 'KYGCM', role: 'port_of_discharge', sequence: 3 },
          { code: 'KYGCM', role: 'destination', sequence: 3 },
        ],
        timeframes: [{ kind: 'validity', dateFrom: '2024-10-16', dateTo: '2024-11-30' }],
        subtypes: ['20DC', '40DC', '40HC'],
        charges: [
          { chargeKey: 'ocean-freight', amount: 2063, currency: 'EUR' },
          {
            chargeKey: 'origin-fuel',
            amount: 103.5,
            currency: 'EUR',
            meta: { basis: '23% of origin-landfreight', of: 450 },
          },
        ],
      },
    ],
    ...overrides,
  };
}

function writeSpec(workspace: string, spec: Record<string, unknown>): string {
  const path = join(workspace, 'offer-spec.json');
  writeFileSync(path, JSON.stringify(spec, null, 2));
  return path;
}

function stagedDocument(workspace: string, filename = 'quote.pdf'): string {
  const folder = join(workspace, 'quote');
  mkdirSync(folder);
  writeFileSync(join(folder, filename), 'synthetic carrier quotation bytes');
  return folder;
}

const KNOWN_LOCODES = new Set(['DELEV', 'BEANR', 'DOCAU', 'KYGCM']);

interface StubOptions {
  /** Tenant keys that exist in the network. */
  tenants?: string[];
  /** Participants POST /services echoes back. Defaults to the pair that was sent. */
  participantsFor?: (body: Record<string, any>) => unknown[];
  /** Cargo subtypes `GET /catalog/asset-subtypes` returns. Defaults to the three box sizes. */
  assetSubtypes?: string[];
  journeyCreate?: (response: ServerResponse) => void;
  /** Answer for `GET /journeys/{id}` when resuming. */
  resumeJourney?: { type?: string } | 'not-found';
  /** Services already on the resume journey. */
  resumeJourneyServices?: unknown[];
  serviceCreate?: (response: ServerResponse) => void;
  advance?: (response: ServerResponse) => void;
  attachment?: (response: ServerResponse) => void;
  /** Answer for `POST /journeys/arrange-offer`; defaults to a 201 naming one service per requested row. */
  arrangeOffer?: (response: ServerResponse, sent: Record<string, any>) => void;
}

/** A Heroes stub that answers the reads compose-offer must do before any write. */
function heroesStub(requests: RecordedRequest[], options: StubOptions = {}) {
  const tenants = options.tenants ?? ['hapag-lloyd', 'hj-schryver-de'];
  let serviceCounter = 0;
  // Bodies of the services this stub created, so `GET /services/{id}` can read the relationships back.
  const createdServices = new Map<string, Record<string, any>>();
  // Idempotency-Key semantics of the meter: same key and body replays, same key and another body is a 409.
  const stored = new Map<string, { body: string; status: number; data: unknown }>();
  return createServer(async (request, response) => {
    const body = await bodyOf(request);
    requests.push({
      method: request.method,
      url: request.url,
      apiKey: request.headers['x-api-key'] as string | undefined,
      locationFormat: request.headers['x-heroes-location-format'] as string | undefined,
      idempotencyKey: request.headers['idempotency-key'] as string | undefined,
      body,
    });
    const url = request.url ?? '';
    const json = (status: number, data: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data }));
    };
    const idempotent = (status: number, make: () => unknown) => {
      const key = request.headers['idempotency-key'] as string | undefined;
      if (!key) return json(status, make());
      const scoped = `${request.url}\u0000${key}`;
      const earlier = stored.get(scoped);
      if (earlier && earlier.body !== body.toString('utf8')) {
        response.writeHead(409, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ success: false, code: 'IDEMPOTENCY_CONFLICT', error: 'Key reused' }));
      }
      if (earlier) {
        response.writeHead(earlier.status, { 'content-type': 'application/json', 'idempotent-replayed': 'true' });
        return response.end(JSON.stringify({ data: earlier.data }));
      }
      const data = make();
      stored.set(scoped, { body: body.toString('utf8'), status, data });
      return json(status, data);
    };

    if (url === '/api/catalog/services') {
      return json(200, { services: [{ serviceKey: 'oceanfreight' }, { serviceKey: 'airfreight' }] });
    }
    if (url === '/api/catalog/location-roles') {
      return json(200, {
        location_roles: [
          { code: 'origin', name: 'Origin', description: 'Start of the whole service' },
          { code: 'destination', name: 'Destination', description: 'End of the whole service' },
          { code: 'port_of_loading', name: 'Port of loading', description: 'Main leg load port' },
          { code: 'port_of_discharge', name: 'Port of discharge', description: 'Main leg discharge port' },
          { code: 'transshipment', name: 'Transshipment', description: 'Mid-water vessel change' },
          { code: 'depot', name: 'Depot', description: 'Depot' },
          { code: 'warehouse', name: 'Warehouse', description: 'Warehouse' },
        ],
      });
    }
    if (url === '/api/catalog/timeframe-kinds') {
      return json(200, {
        timeframe_kinds: [
          { code: 'validity', name: 'Validity', description: 'Offer validity window' },
          { code: 'departure_window', name: 'Departure window', description: 'Planned departure' },
          { code: 'arrival_deadline', name: 'Arrival deadline', description: 'Latest arrival' },
          { code: 'cargo_ready', name: 'Cargo ready', description: 'Cargo ready date' },
          { code: 'customs_clearance_by', name: 'Customs clearance by', description: 'Clearance deadline' },
          { code: 'planned_transit', name: 'Planned transit', description: 'Planned transit window' },
          { code: 'pickup_window', name: 'Pickup window', description: 'Pickup window' },
          { code: 'order_cutoff', name: 'Order cutoff', description: 'Order cut-off' },
          { code: 'dwell_time', name: 'Dwell time', description: 'Time spent at a location' },
        ],
      });
    }
    if (url === '/api/catalog/asset-types') {
      return json(200, { asset_types: [{ code: 'container' }] });
    }
    if (url === '/api/catalog/asset-subtypes?asset_type=container') {
      const subtypes = options.assetSubtypes ?? ['20DC', '40DC', '40HC'];
      return json(200, { asset_subtypes: subtypes.map((subtype) => ({ subtype })) });
    }
    if (url.startsWith('/api/locodes/')) {
      const code = decodeURIComponent(url.slice('/api/locodes/'.length));
      if (!KNOWN_LOCODES.has(code)) {
        response.writeHead(404, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ success: false, error: `Locode ${code} not found` }));
      }
      return json(200, { code, name: code });
    }
    if (url.startsWith('/api/tenants/by-provider-code/')) {
      const enrolled: Record<string, string> = { 'scac/HLCU': 'hapag-lloyd', 'scac/SCHR': 'hj-schryver-de' };
      const tenantKey = enrolled[url.slice('/api/tenants/by-provider-code/'.length)];
      if (!tenantKey) {
        response.writeHead(404, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ success: false, error: 'Tenant not found' }));
      }
      return json(200, { id: 96, tenantKey, name: tenantKey });
    }
    if (url.startsWith('/api/tenants/discover')) {
      const q = new URL(url, 'http://stub').searchParams.get('q') ?? '';
      return json(200, tenants.filter((key) => key.includes(q)).map((key, index) => ({
        id: index + 1, tenantKey: key, name: key,
      })));
    }
    if (url === '/api/journeys' && request.method === 'POST') {
      if (options.journeyCreate) return options.journeyCreate(response);
      return json(201, { id: 'offer-journey-1', type: 'OFFER' });
    }
    if (request.method === 'GET' && /^\/api\/journeys\/[^/]+$/.test(url)) {
      if (options.resumeJourney === 'not-found') {
        response.writeHead(404, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ success: false, error: 'Journey not found' }));
      }
      const id = url.slice('/api/journeys/'.length);
      return json(200, { id, type: options.resumeJourney?.type ?? 'OFFER' });
    }
    if (request.method === 'GET' && /^\/api\/journeys\/[^/]+\/services$/.test(url)) {
      return json(200, { services: options.resumeJourneyServices ?? [] });
    }
    const participantsOf = (sent: Record<string, any>) =>
      options.participantsFor
        ? options.participantsFor(sent)
        : [
            { id: 1, tenantId: 96, tenantKey: sent.participantTenantKeys?.issuer, role: 'issuer', references: [] },
            { id: 2, tenantId: 42, tenantKey: sent.participantTenantKeys?.recipient, role: 'recipient', references: [] },
          ];
    if (url === '/api/services' && request.method === 'POST') {
      if (options.serviceCreate) return options.serviceCreate(response);
      serviceCounter += 1;
      const sent = JSON.parse(body.toString('utf8'));
      return json(201, {
        id: `offer-service-${serviceCounter}`,
        serviceKey: sent.serviceKey,
        participants: participantsOf(sent),
      });
    }
    if (url === '/api/journeys/arrange-offer' && request.method === 'POST') {
      const sent = JSON.parse(body.toString('utf8'));
      if (options.arrangeOffer) return options.arrangeOffer(response, sent);
      return idempotent(201, () => ({
        journeyId: 'offer-journey-1',
        ownerTenantKey: 'hj-schryver-de',
        services: sent.services.map((service: Record<string, any>, index: number) => {
          serviceCounter += 1;
          const serviceId = `offer-service-${serviceCounter}`;
          createdServices.set(serviceId, service);
          return { index, ...(service.instanceKey ? { instanceKey: service.instanceKey } : {}), serviceId };
        }),
        advanced: [],
        skipped: [],
        relationships: [],
        replayed: false,
      }));
    }
    if (request.method === 'GET' && /^\/api\/services\/[^/]+$/.test(url)) {
      const id = url.slice('/api/services/'.length);
      // Ids a test minted itself (`id-of-…`) read back with the pair that was sent.
      const sent =
        createdServices.get(id) ??
        (id.startsWith('id-of-')
          ? { serviceKey: 'oceanfreight', participantTenantKeys: { issuer: 'hapag-lloyd', recipient: 'hj-schryver-de' } }
          : undefined);
      if (!sent) {
        response.writeHead(404, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ success: false, error: 'Service not found' }));
      }
      return json(200, { id: url.slice('/api/services/'.length), serviceKey: sent.serviceKey, participants: participantsOf(sent) });
    }
    if (request.method === 'POST' && url.endsWith('/strategy/advance')) {
      if (options.advance) return options.advance(response);
      return idempotent(200, () => ({
        count: 1,
        advanced: [{
          serviceId: 'offer-service-1', instanceId: 'instance-1', currentStep: 'QUOTED', eventId: 9001,
        }],
        skipped: [],
      }));
    }
    if (url === '/api/events/attachments' && request.method === 'POST') {
      if (options.attachment) return options.attachment(response);
      return json(201, { id: 501 });
    }
    if (request.method === 'DELETE') return json(200, {});
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ success: false, error: 'not stubbed' }));
  });
}

async function withStub(
  prefix: string,
  options: StubOptions,
  body: (context: {
    workspace: string;
    port: number;
    requests: RecordedRequest[];
  }) => Promise<void>,
): Promise<void> {
  const workspace = mkdtempSync(join(tmpdir(), prefix));
  const requests: RecordedRequest[] = [];
  const server = heroesStub(requests, options);
  try {
    const port = await listen(server);
    await body({ workspace, port, requests });
  } finally {
    await new Promise<void>((resolveClose, rejectClose) =>
      server.close((error) => (error ? rejectClose(error) : resolveClose())),
    );
    rmSync(workspace, { recursive: true, force: true });
  }
}

const writeRequests = (requests: RecordedRequest[]) =>
  requests.filter((request) => request.method !== 'GET');

test('composing a held quote files one OFFER with issuer/recipient, POL/POD and offer_charges', async () => {
  await withStub('heroes-compose-offer-', {}, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, hapagSpec());
    const attachment = stagedDocument(workspace);

    const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--attach', attachment]);
    assert.equal(result.code, 0, result.stderr || result.stdout);

    // Vocabularies come from the catalog reads; the OpenAPI document is never fetched.
    const urls = requests.map((request) => `${request.method} ${request.url}`);
    assert.ok(urls.includes('GET /api/catalog/location-roles'), urls.join('\n'));
    assert.ok(urls.includes('GET /api/catalog/timeframe-kinds'), urls.join('\n'));
    assert.equal(urls.some((url) => url.includes('openapi')), false);
    assert.equal(requests.every((request) => request.apiKey === 'test-only-key'), true);

    assert.deepEqual(writeRequests(requests).map((request) => `${request.method} ${request.url}`), [
      'POST /api/journeys',
      'POST /api/services',
      'POST /api/journeys/offer-journey-1/strategy/advance',
      'POST /api/events/attachments',
    ]);

    const [journeyBody, serviceBody, advanceRaw] = writeRequests(requests)
      .slice(0, 3)
      .map((request) => JSON.parse(request.body.toString('utf8')));

    assert.deepEqual(journeyBody, { type: 'OFFER' });

    // The OFFER relationship, stored as itself. No assignment role is invented.
    assert.deepEqual(serviceBody.participantTenantKeys, {
      issuer: 'hapag-lloyd',
      recipient: 'hj-schryver-de',
    });
    assert.equal('assigner' in serviceBody.participantTenantKeys, false);
    assert.equal('assignee' in serviceBody.participantTenantKeys, false);
    assert.equal(serviceBody.journeyId, 'offer-journey-1');
    assert.equal(serviceBody.serviceKey, 'oceanfreight');
    assert.deepEqual(serviceBody.locations, [
      { code: 'DELEV', role: 'origin', sequence: 0 },
      { code: 'BEANR', role: 'port_of_loading', sequence: 1 },
      { code: 'DOCAU', role: 'transshipment', sequence: 2 },
      { code: 'KYGCM', role: 'port_of_discharge', sequence: 3 },
      { code: 'KYGCM', role: 'destination', sequence: 3 },
    ]);
    // ISO strings on the wire, and one service covering three box sizes.
    assert.deepEqual(serviceBody.timeframes, [
      { kind: 'validity', dateFrom: '2024-10-16', dateTo: '2024-11-30' },
    ]);
    assert.deepEqual(serviceBody.subtypes, ['20DC', '40DC', '40HC']);

    assert.equal(advanceRaw.strategyKey, 'DIRECT_QUOTE');
    assert.equal(advanceRaw.stepKey, 'QUOTED');
    assert.equal(advanceRaw.targetTenantKey, 'hapag-lloyd');
    // `role` is the assignment-side hint; the recipient recording a held quote omits it.
    assert.equal('role' in advanceRaw, false);
    assert.equal(advanceRaw.name, 'Quotation W241001250784');
    assert.deepEqual(JSON.parse(advanceRaw.payload), {
      kind: 'offer_charges',
      schemaVersion: 2,
      journeyId: 'offer-journey-1',
      charges: [
        {
          serviceRowId: 'svc-1',
          heroesServiceId: 'offer-service-1',
          chargeKey: 'ocean-freight',
          amount: 2063,
          currency: 'EUR',
        },
        {
          serviceRowId: 'svc-1',
          heroesServiceId: 'offer-service-1',
          chargeKey: 'origin-fuel',
          amount: 103.5,
          currency: 'EUR',
          meta: { basis: '23% of origin-landfreight', of: 450 },
        },
      ],
    });

    const multipart = writeRequests(requests)[3].body.toString('latin1');
    assert.match(multipart, /name="eventIds"\r\n\r\n9001/);
    assert.match(multipart, /filename="quote.pdf"/);

    const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    assert.equal(printed.status, 'composed');
    assert.equal(printed.journeyId, 'offer-journey-1');
    assert.equal(printed.eventId, 9001);
    assert.deepEqual(printed.services, [
      { rowId: 'svc-1', serviceId: 'offer-service-1', serviceKey: 'oceanfreight' },
    ]);
    assert.doesNotMatch(result.stdout + result.stderr, /test-only-key/);
  });
});

test('a dry run prints the three wire bodies and writes nothing', async () => {
  await withStub('heroes-compose-offer-dry-', {}, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, hapagSpec());
    const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--dry-run']);

    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.deepEqual(writeRequests(requests), []);
    const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    assert.equal(printed.status, 'dry-run');
    assert.deepEqual(printed.journeyCreate.body, { type: 'OFFER' });
    assert.deepEqual(printed.serviceCreates[0].body.participantTenantKeys, {
      issuer: 'hapag-lloyd',
      recipient: 'hj-schryver-de',
    });
    assert.equal('carriage' in printed.serviceCreates[0].body, false);
    assert.equal(printed.advance.body.strategyKey, 'DIRECT_QUOTE');
    assert.equal(printed.advance.body.targetTenantKey, 'hapag-lloyd');
  });
});

test('a dry-run offer carries an FCL declaration in the exact service wire body', async () => {
  await withStub('heroes-compose-offer-carriage-', {}, async ({ workspace, port, requests }) => {
    const spec = hapagSpec();
    (spec.services as any[])[0].carriage = {
      containerAllocation: 'exclusive',
      vehicleType: 'vessel',
      vehicleAllocation: 'shared',
      handlingMethod: 'lift_on_lift_off',
    };
    const specPath = writeSpec(workspace, spec);
    const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--dry-run']);

    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.deepEqual(writeRequests(requests), []);
    const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    assert.deepEqual(printed.serviceCreates[0].body.carriage, {
      containerAllocation: 'exclusive',
      vehicleType: 'vessel',
      vehicleAllocation: 'shared',
      handlingMethod: 'lift_on_lift_off',
    });
  });
});

test('carriage on a non-transport offer service is refused before the first request', async () => {
  await withStub('heroes-compose-offer-carriage-key-', {}, async ({ workspace, port, requests }) => {
    const spec = hapagSpec();
    (spec.services as any[])[0].serviceKey = 'warehouse_handling';
    (spec.services as any[])[0].carriage = {
      containerAllocation: 'exclusive',
      vehicleType: 'vessel',
      vehicleAllocation: 'shared',
      handlingMethod: 'lift_on_lift_off',
    };
    const specPath = writeSpec(workspace, spec);
    const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);

    assert.equal(result.code, 4, result.stderr || result.stdout);
    assert.equal(requests.length, 0);
    const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    assert.equal(printed.reason, 'invalid_spec');
    assert.match(printed.issues.join('\n'), /carriage is not allowed.*warehouse_handling/);
  });
});

/** Four stops with distinct sequences, so route-stretch and per-location anchors can name them. */
function routedSpec(service: Record<string, unknown>): Record<string, unknown> {
  const base = hapagSpec();
  const first = (base.services as any[])[0];
  return {
    ...base,
    services: [
      {
        ...first,
        locations: [
          { code: 'DELEV', role: 'origin', sequence: 0 },
          { code: 'BEANR', role: 'port_of_loading', sequence: 1 },
          { code: 'DOCAU', role: 'transshipment', sequence: 2 },
          { code: 'KYGCM', role: 'port_of_discharge', sequence: 3 },
        ],
        charges: undefined,
        ...service,
      },
    ],
  };
}

const PARENT_SERVICE = '550e8400-e29b-41d4-a716-446655440000';

test('planned_transit stretches, relative timeframes and fulfilled_by reach POST /services as written', async () => {
  await withStub('heroes-compose-offer-parity-', {}, async ({ workspace, port, requests }) => {
    const relativeTimeframes = [
      {
        kind: 'arrival_deadline',
        anchorKind: 'pickup_window',
        offset: { value: 1, unit: 'working_day' },
        timeOfDay: { to: '10:00' },
      },
      { kind: 'order_cutoff', anchorKind: 'pickup_window', offset: { value: -1, unit: 'working_day' }, timeOfDay: { to: '16:00' } },
      { kind: 'dwell_time', duration: { value: 90, unit: 'minute' }, locationSequence: 1 },
    ];
    const relationships = [{ type: 'fulfilled_by', fromServiceId: PARENT_SERVICE }];
    const timeframes = [
      { kind: 'planned_transit', dateFrom: '2026-11-03', dateTo: '2026-12-12' },
      { kind: 'planned_transit', dateFrom: '2026-11-03', dateTo: '2026-11-28', fromSequence: 1, toSequence: 2 },
      { kind: 'planned_transit', dateFrom: '2026-11-30', dateTo: '2026-12-12', fromSequence: 2, toSequence: 3 },
    ];
    const specPath = writeSpec(workspace, routedSpec({ timeframes, relativeTimeframes, relationships }));

    const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);
    assert.equal(result.code, 0, result.stderr || result.stdout);

    const created = writeRequests(requests).find((request) => request.url === '/api/services');
    assert.ok(created);
    const sent = JSON.parse(created.body.toString('utf8'));
    assert.deepEqual(sent.timeframes, timeframes);
    assert.deepEqual(sent.relativeTimeframes, relativeTimeframes);
    assert.deepEqual(sent.relationships, relationships);
    // Not invented: a service that states none of them sends none of them.
    const plain = await runTool(workspace, port, ['compose-offer.ts', writeSpec(workspace, hapagSpec()), '--dry-run']);
    const body = JSON.parse(plain.stdout.slice(plain.stdout.indexOf('{'))).serviceCreates[0].body;
    for (const key of ['relativeTimeframes', 'relationships']) assert.equal(key in body, false);
    assert.deepEqual(body.timeframes, [{ kind: 'validity', dateFrom: '2024-10-16', dateTo: '2024-11-30' }]);
  });
});

test('timeframe, relative timeframe and relationship values Heroes would refuse stop the run before any request', async () => {
  const uuid = PARENT_SERVICE;
  const stretch = (extra: Record<string, unknown>) => ({
    timeframes: [{ kind: 'planned_transit', dateFrom: '2026-11-03', ...extra }],
  });
  const relative = (entry: Record<string, unknown>) => ({ relativeTimeframes: [entry] });
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['one-sided stretch', stretch({ fromSequence: 1 }), /both be set or both be omitted/],
    ['reversed stretch', stretch({ fromSequence: 2, toSequence: 1 }), /fromSequence must be lower than toSequence/],
    ['stretch to a stop that is not there', stretch({ fromSequence: 1, toSequence: 9 }), /toSequence must identify exactly one service location/],
    ['stretch bounds that are not integers', stretch({ fromSequence: 1, toSequence: '2' }), /must be integers/],
    ['anchor equal to kind', relative({ kind: 'order_cutoff', anchorKind: 'order_cutoff' }), /anchorKind must differ from kind/],
    ['dwell time without a duration', relative({ kind: 'dwell_time' }), /dwell_time requires a duration/],
    ['dwell time in days', relative({ kind: 'dwell_time', duration: { value: 1, unit: 'calendar_day' } }), /minute or hour for dwell_time/],
    ['unknown unit', relative({ kind: 'order_cutoff', offset: { value: 1, unit: 'week' } }), /offset\.unit must be one of minute, hour, calendar_day, working_day/],
    ['fractional offset', relative({ kind: 'order_cutoff', offset: { value: 1.5, unit: 'hour' } }), /offset\.value must be an integer/],
    ['zero duration', relative({ kind: 'dwell_time', duration: { value: 0, unit: 'hour' } }), /duration\.value must be a positive integer/],
    ['clock time with seconds', relative({ kind: 'order_cutoff', timeOfDay: { to: '16:00:00' } }), /timeOfDay\.to must be local wall-clock time HH:MM/],
    ['clock window backwards', relative({ kind: 'order_cutoff', timeOfDay: { from: '16:00', to: '09:00' } }), /timeOfDay\.from must be earlier than to/],
    ['a typo that Heroes would drop', relative({ kind: 'order_cutoff', ofset: { value: 1, unit: 'hour' } }), /\.ofset is not a field/],
    ['location sequence that is not a stop', relative({ kind: 'dwell_time', duration: { value: 1, unit: 'hour' }, locationSequence: 7 }), /locationSequence must identify exactly one service location/],
    ['both ends of a relationship', { relationships: [{ type: 'fulfilled_by', fromServiceId: uuid, toServiceId: uuid }] }, /exactly one of fromServiceId/],
    ['a relationship without an end', { relationships: [{ type: 'fulfilled_by' }] }, /exactly one of fromServiceId/],
    ['a relationship to something that is not an id', { relationships: [{ type: 'fulfilled_by', toServiceId: 'svc-1' }] }, /must be the UUID of an existing service/],
    ['an engine-owned relationship type', { relationships: [{ type: 'spawned_from', fromServiceId: uuid }] }, /spawned_from is engine-owned/],
  ];
  await withStub('heroes-compose-offer-parity-refused-', {}, async ({ workspace, port, requests }) => {
    for (const [name, service, message] of cases) {
      const specPath = writeSpec(workspace, routedSpec(service));
      const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--dry-run']);
      assert.equal(result.code, 4, `${name}: ${result.stderr || result.stdout}`);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(printed.reason, 'invalid_spec', name);
      assert.match(printed.issues.join('\n'), message, name);
    }
    // Structural refusals come before the first request, not only before the first write.
    assert.deepEqual(requests, []);
  });
});

test('a relative timeframe kind outside the fetched catalog is refused before any write', async () => {
  await withStub('heroes-compose-offer-parity-kind-', {}, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, routedSpec({
      relativeTimeframes: [{ kind: 'order_cutoff', anchorKind: 'pickup' }, { kind: 'cutoff' }],
    }));
    const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);
    assert.equal(result.code, 4, result.stderr || result.stdout);
    assert.deepEqual(writeRequests(requests), []);
    const issues = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'))).issues.join('\n');
    assert.match(issues, /relativeTimeframes\[0\]\.anchorKind "pickup" is not in GET \/catalog\/timeframe-kinds/);
    assert.match(issues, /relativeTimeframes\[1\]\.kind "cutoff" is not in GET \/catalog\/timeframe-kinds/);
  });
});

test('a location role outside the fetched catalog is refused before any write', async () => {
  await withStub('heroes-compose-offer-role-', {}, async ({ workspace, port, requests }) => {
    const spec = hapagSpec();
    (spec.services as any[])[0].locations[1].role = 'load_port';
    const specPath = writeSpec(workspace, spec);

    const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);
    assert.equal(result.code, 4);
    assert.deepEqual(writeRequests(requests), []);
    const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    assert.equal(printed.reason, 'invalid_spec');
    assert.match(printed.issues.join('\n'), /"load_port" is not in GET \/catalog\/location-roles/);
    assert.match(printed.issues.join('\n'), /port_of_loading/);
  });
});

test('a timeframe kind outside the fetched catalog is refused before any write', async () => {
  await withStub('heroes-compose-offer-kind-', {}, async ({ workspace, port, requests }) => {
    const spec = hapagSpec();
    (spec.services as any[])[0].timeframes[0].kind = 'valid until';
    const specPath = writeSpec(workspace, spec);

    const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);
    assert.equal(result.code, 4);
    assert.deepEqual(writeRequests(requests), []);
    const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    assert.match(printed.issues.join('\n'), /"valid until" is not in GET \/catalog\/timeframe-kinds/);
  });
});

test('an issuer outside the Heroes network stops the run instead of substituting a tenant', async () => {
  await withStub(
    'heroes-compose-offer-issuer-',
    { tenants: ['hj-schryver-de'] },
    async ({ workspace, port, requests }) => {
      const specPath = writeSpec(workspace, hapagSpec());
      const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);

      assert.equal(result.code, 5);
      assert.deepEqual(writeRequests(requests), []);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(printed.reason, 'issuer_not_in_network');
      assert.equal(printed.issuerTenantKey, 'hapag-lloyd');
    },
  );
});

test('an unresolvable SCAC stops the run rather than inventing an issuer', async () => {
  await withStub('heroes-compose-offer-scac-', {}, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(
      workspace,
      hapagSpec({ issuer: { providerCode: { type: 'scac', code: 'ZZZZ' } } }),
    );
    const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);

    assert.equal(result.code, 5);
    assert.deepEqual(writeRequests(requests), []);
    const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    assert.equal(printed.reason, 'issuer_not_in_network');
    assert.deepEqual(printed.providerCode, { type: 'scac', code: 'ZZZZ' });
  });
});

test('a service that comes back without the relationship rows is released, not remapped', async () => {
  await withStub(
    'heroes-compose-offer-stripped-',
    {
      // A Heroes that still strips issuer/recipient: 201, but only assignment rows.
      participantsFor: () => [
        { id: 1, tenantId: 42, tenantKey: 'hj-schryver-de', role: 'assigner', references: [] },
      ],
    },
    async ({ workspace, port, requests }) => {
      const specPath = writeSpec(workspace, hapagSpec());
      const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);

      assert.equal(result.code, 6);
      // Services first, then the journey this run minted. No advance was attempted.
      assert.deepEqual(writeRequests(requests).map((request) => `${request.method} ${request.url}`), [
        'POST /api/journeys',
        'POST /api/services',
        'DELETE /api/services/offer-service-1',
        'DELETE /api/journeys/offer-journey-1',
      ]);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(printed.reason, 'issuer_recipient_write_unavailable');
      assert.deepEqual(printed.expected, { issuer: 'hapag-lloyd', recipient: 'hj-schryver-de' });
      assert.deepEqual(printed.persisted, {});
      assert.deepEqual(printed.releasedServices, ['offer-service-1']);
      assert.equal(printed.releasedJourney, 'offer-journey-1');
      assert.match(printed.detail, /Do not remap issuer→assignee/);
    },
  );
});

test('a journey create whose outcome is unknown is never retried', async () => {
  await withStub(
    'heroes-compose-offer-lost-',
    {
      journeyCreate: (response) => {
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ success: false, message: 'upstream timeout' }));
      },
    },
    async ({ workspace, port, requests }) => {
      const specPath = writeSpec(workspace, hapagSpec());
      const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);

      assert.equal(result.code, 7);
      // Exactly one create attempt, and nothing after it.
      assert.deepEqual(writeRequests(requests).map((request) => `${request.method} ${request.url}`), [
        'POST /api/journeys',
      ]);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(printed.reason, 'journey_create_unconfirmed');
      assert.match(printed.nextStep, /Do NOT rerun this command/);
      assert.match(printed.nextStep, /--journey-id/);
    },
  );
});

test('an unresolvable place code is refused before any write', async () => {
  await withStub('heroes-compose-offer-locode-', {}, async ({ workspace, port, requests }) => {
    const spec = hapagSpec();
    (spec.services as any[])[0].locations[1].code = 'XXNOP';
    const specPath = writeSpec(workspace, spec);

    const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);
    assert.equal(result.code, 4);
    assert.deepEqual(writeRequests(requests), []);
    const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    assert.match(printed.issues.join('\n'), /unknown UN\/LOCODE "XXNOP"/);
  });
});

test('an advance whose outcome was lost keeps everything for reconciliation', async () => {
  await withStub(
    'heroes-compose-offer-advance-lost-',
    {
      advance: (response) => {
        response.writeHead(502, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ success: false, message: 'bad gateway' }));
      },
    },
    async ({ workspace, port, requests }) => {
      const specPath = writeSpec(workspace, hapagSpec());
      const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);

      assert.equal(result.code, 10);
      // Nothing is deleted: the transaction may have committed before the response
      // was lost, and compensating on a guess would erase a filed quote.
      assert.deepEqual(writeRequests(requests).map((request) => `${request.method} ${request.url}`), [
        'POST /api/journeys',
        'POST /api/services',
        'POST /api/journeys/offer-journey-1/strategy/advance',
      ]);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(printed.reason, 'advance_unconfirmed');
      assert.equal(printed.journeyId, 'offer-journey-1');
      assert.deepEqual(printed.serviceIds, ['offer-service-1']);
      assert.match(printed.nextStep, /Nothing was deleted/);
      assert.match(printed.nextStep, /Do not rerun this command/);
    },
  );
});

test('an advance the server refused releases the attempt whole', async () => {
  await withStub(
    'heroes-compose-offer-advance-refused-',
    {
      advance: (response) => {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ success: false, message: 'no service can take this step' }));
      },
    },
    async ({ workspace, port, requests }) => {
      const specPath = writeSpec(workspace, hapagSpec());
      const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);

      assert.equal(result.code, 9);
      assert.deepEqual(writeRequests(requests).map((request) => `${request.method} ${request.url}`), [
        'POST /api/journeys',
        'POST /api/services',
        'POST /api/journeys/offer-journey-1/strategy/advance',
        'DELETE /api/services/offer-service-1',
        'DELETE /api/journeys/offer-journey-1',
      ]);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(printed.reason, 'advance_rejected');
      assert.deepEqual(printed.releasedServices, ['offer-service-1']);
      assert.equal(printed.releasedJourney, 'offer-journey-1');
      assert.deepEqual(printed.failures, []);
    },
  );
});

test('server CARRIAGE_REQUIRED is exit 9 and releases the journey created by the run', async () => {
  await withStub(
    'heroes-compose-offer-carriage-required-',
    {
      serviceCreate: (response) => {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          success: false,
          error: { code: 'CARRIAGE_REQUIRED', message: 'A transport service needs carriage' },
        }));
      },
    },
    async ({ workspace, port, requests }) => {
      const specPath = writeSpec(workspace, hapagSpec());
      const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);

      assert.equal(result.code, 9, result.stderr || result.stdout);
      assert.deepEqual(writeRequests(requests).map((request) => `${request.method} ${request.url}`), [
        'POST /api/journeys',
        'POST /api/services',
        'DELETE /api/journeys/offer-journey-1',
      ]);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(printed.reason, 'service_create_rejected');
      assert.match(printed.detail, /CARRIAGE_REQUIRED/);
      assert.equal(printed.releasedJourney, 'offer-journey-1');
      assert.deepEqual(printed.releasedServices, []);
    },
  );
});

test('resuming on a caller-supplied journey releases services but never that journey', async () => {
  await withStub(
    'heroes-compose-offer-resume-',
    {
      serviceCreate: (response) => {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ success: false, message: 'Template "oceanfreight" is deprecated' }));
      },
    },
    async ({ workspace, port, requests }) => {
      const specPath = writeSpec(workspace, hapagSpec());
      const result = await runTool(workspace, port, [
        'compose-offer.ts', specPath, '--journey-id', 'caller-journey-9',
      ]);

      assert.equal(result.code, 9);
      // The resume journey was checked, never created, and never deleted.
      const urls = requests.map((request) => `${request.method} ${request.url}`);
      assert.ok(urls.includes('GET /api/journeys/caller-journey-9'));
      assert.ok(urls.includes('GET /api/journeys/caller-journey-9/services'));
      assert.deepEqual(writeRequests(requests).map((request) => `${request.method} ${request.url}`), [
        'POST /api/services',
      ]);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(printed.reason, 'service_create_rejected');
      assert.equal(printed.releasedJourney, null);
      assert.equal(printed.journeyId, 'caller-journey-9');
    },
  );
});

test('the resume journey service read asks for canonical locations; writes do not send the header', async () => {
  await withStub(
    'heroes-compose-offer-location-format-',
    {
      serviceCreate: (response) => {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ success: false, message: 'Template "oceanfreight" is deprecated' }));
      },
    },
    async ({ workspace, port, requests }) => {
      const specPath = writeSpec(workspace, hapagSpec());
      await runTool(workspace, port, ['compose-offer.ts', specPath, '--journey-id', 'caller-journey-9']);

      const read = requests.find((request) => request.url === '/api/journeys/caller-journey-9/services');
      assert.equal(read?.locationFormat, 'google_v1');
      for (const write of writeRequests(requests)) assert.equal(write.locationFormat, undefined);
    },
  );
});

test('a resume journey that is not an empty OFFER is refused before any service is created', async () => {
  await withStub(
    'heroes-compose-offer-resume-shipment-',
    { resumeJourney: { type: 'SHIPMENT' } },
    async ({ workspace, port, requests }) => {
      const specPath = writeSpec(workspace, hapagSpec());
      const result = await runTool(workspace, port, [
        'compose-offer.ts', specPath, '--journey-id', 'someone-elses-shipment',
      ]);

      assert.equal(result.code, 4);
      assert.deepEqual(writeRequests(requests), []);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(printed.reason, 'resume_journey_is_not_an_offer');
      assert.equal(printed.type, 'SHIPMENT');
    },
  );

  await withStub(
    'heroes-compose-offer-resume-busy-',
    { resumeJourneyServices: [{ id: 'older-service-1' }] },
    async ({ workspace, port, requests }) => {
      const specPath = writeSpec(workspace, hapagSpec());
      const result = await runTool(workspace, port, [
        'compose-offer.ts', specPath, '--journey-id', 'busy-offer-2',
      ]);

      assert.equal(result.code, 4);
      assert.deepEqual(writeRequests(requests), []);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(printed.reason, 'resume_journey_is_not_empty');
      assert.equal(printed.existingServices, 1);
    },
  );
});

test('a failed attachment keeps the recorded quote and names the re-attach step', async () => {
  await withStub(
    'heroes-compose-offer-attach-fail-',
    {
      attachment: (response) => {
        response.writeHead(413, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ success: false, message: 'file too large' }));
      },
    },
    async ({ workspace, port, requests }) => {
      const specPath = writeSpec(workspace, hapagSpec());
      const attachment = stagedDocument(workspace);
      const result = await runTool(workspace, port, [
        'compose-offer.ts', specPath, '--attach', attachment,
      ]);

      assert.equal(result.code, 8);
      // The quote is filed. Nothing is released for a missing document.
      assert.deepEqual(writeRequests(requests).map((request) => `${request.method} ${request.url}`), [
        'POST /api/journeys',
        'POST /api/services',
        'POST /api/journeys/offer-journey-1/strategy/advance',
        'POST /api/events/attachments',
      ]);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(printed.status, 'recorded');
      assert.equal(printed.reason, 'attachment_failed');
      assert.equal(printed.eventId, 9001);
      assert.match(printed.nextStep, /upload-attachment\.ts 9001/);
    },
  );
});

test('a date Heroes would reject fails in the dry run, not after the journey exists', async () => {
  // Heroes takes z.iso.date() or a Z-terminated z.iso.datetime(); a numeric offset and
  // an impossible calendar date are both refused there.
  for (const [dateFrom, dateTo] of [
    ['2024-10-16T00:00:00+02:00', '2024-11-30'],
    ['2024-02-31', '2024-11-30'],
  ]) {
    await withStub('heroes-compose-offer-date-', {}, async ({ workspace, port, requests }) => {
      const spec = hapagSpec();
      (spec.services as any[])[0].timeframes[0] = { kind: 'validity', dateFrom, dateTo };
      const specPath = writeSpec(workspace, spec);

      const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--dry-run']);
      assert.equal(result.code, 4, `${dateFrom} should not pass`);
      assert.deepEqual(writeRequests(requests), []);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.match(printed.issues.join('\n'), /must be an ISO date string/);
    });
  }
});

test('a provider code that resolves to the filing peer is refused, not filed', async () => {
  await withStub(
    'heroes-compose-offer-collapse-',
    { tenants: ['hj-schryver-de'] },
    async ({ workspace, port, requests }) => {
      const specPath = writeSpec(
        workspace,
        // The stub resolves any provider code to hj-schryver-de below.
        hapagSpec({ issuer: { providerCode: { type: 'scac', code: 'SCHR' } } }),
      );
      const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);

      assert.equal(result.code, 4);
      assert.deepEqual(writeRequests(requests), []);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(printed.reason, 'issuer_and_recipient_are_the_same_tenant');
      assert.deepEqual(printed.resolvedFrom, { type: 'scac', code: 'SCHR' });
    },
  );
});

test('an empty subtype catalog stops the run instead of approving every subtype', async () => {
  await withStub(
    'heroes-compose-offer-subtypes-',
    { assetSubtypes: [] },
    async ({ workspace, port, requests }) => {
      const specPath = writeSpec(workspace, hapagSpec());
      const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);

      assert.equal(result.code, 2);
      assert.deepEqual(writeRequests(requests), []);
      const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(printed.reason, 'catalog_unavailable');
      assert.match(printed.detail, /no subtype can be checked/);
    },
  );
});

test('a charge in an unknown currency is refused before any write', async () => {
  await withStub('heroes-compose-offer-currency-', {}, async ({ workspace, port, requests }) => {
    const spec = hapagSpec();
    (spec.services as any[])[0].charges[0].currency = 'EU';
    const specPath = writeSpec(workspace, spec);

    const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);
    assert.equal(result.code, 4);
    assert.deepEqual(requests, []);
    const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    assert.match(printed.issues.join('\n'), /currency must be an ISO 4217 code/);
  });
});

test('a percentage charge must arrive as a computed number, not an expression', async () => {
  await withStub('heroes-compose-offer-charge-', {}, async ({ workspace, port, requests }) => {
    const spec = hapagSpec();
    (spec.services as any[])[0].charges[1].amount = '23% of origin-landfreight';
    const specPath = writeSpec(workspace, spec);

    const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);
    assert.equal(result.code, 4);
    assert.deepEqual(requests, []);
    const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    assert.match(printed.issues.join('\n'), /amount must be a number/);
  });
});

// ---------------------------------------------------------------------------
// --atomic: the journey, its services and their relationships in one arrange-offer call
// ---------------------------------------------------------------------------

test('an atomic dry run previews one arrange-offer call and the quote step, and writes nothing', async () => {
  await withStub('heroes-compose-offer-arrange-dry-', {}, async ({ workspace, port, requests }) => {
    const spec = hapagSpec();
    (spec.services as any[])[0].carriage = {
      containerAllocation: 'exclusive',
      vehicleType: 'vessel',
      vehicleAllocation: 'shared',
      handlingMethod: 'lift_on_lift_off',
    };
    const specPath = writeSpec(workspace, spec);

    const stepwise = await runTool(workspace, port, ['compose-offer.ts', specPath, '--dry-run']);
    const atomic = await runTool(workspace, port, [
      'compose-offer.ts', specPath, '--dry-run', '--atomic', '--idempotency-key', 'quote-W241001250784',
    ]);
    assert.equal(stepwise.code, 0, stepwise.stderr || stepwise.stdout);
    assert.equal(atomic.code, 0, atomic.stderr || atomic.stdout);
    assert.deepEqual(writeRequests(requests), []);

    const before = JSON.parse(stepwise.stdout.slice(stepwise.stdout.indexOf('{')));
    const printed = JSON.parse(atomic.stdout.slice(atomic.stdout.indexOf('{')));
    assert.equal(printed.status, 'dry-run');
    assert.equal(printed.mode, 'arrange-offer');
    // One call replaces the journey create and every service create.
    assert.equal('journeyCreate' in printed, false);
    assert.equal('serviceCreates' in printed, false);
    assert.equal(printed.arrangeOffer.method, 'POST');
    assert.equal(printed.arrangeOffer.path, '/journeys/arrange-offer');
    assert.equal(printed.arrangeOffer.idempotencyKey, 'quote-W241001250784');

    // Each service is the POST /services body, minus the journey, plus the spec's rowId as instanceKey.
    const [service] = printed.arrangeOffer.body.services;
    const { journeyId: _journeyId, ...stepwiseService } = before.serviceCreates[0].body;
    assert.deepEqual(service, { instanceKey: 'svc-1', ...stepwiseService });
    assert.equal('journeyId' in service, false);
    assert.deepEqual(service.participantTenantKeys, { issuer: 'hapag-lloyd', recipient: 'hj-schryver-de' });
    assert.equal(service.carriage.vehicleType, 'vessel');
    // No strategy rides in the arrangement: the quote payload names the new service ids.
    assert.deepEqual(Object.keys(printed.arrangeOffer.body), ['services']);

    assert.equal(printed.advance.path, '/journeys/<journey-id>/strategy/advance');
    assert.equal(printed.advance.idempotencyKey, 'quote-W241001250784:advance');
    assert.deepEqual(printed.advance.body, before.advance.body);
  });
});

test('atomic flags that cannot work are refused before any request', async () => {
  await withStub('heroes-compose-offer-arrange-flags-', {}, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, hapagSpec());
    const cases: Array<[string[], RegExp]> = [
      [['--idempotency-key', 'k1', '--dry-run'], /--idempotency-key needs --atomic/],
      [['--atomic', '--journey-id', 'j-1', '--dry-run'], /--atomic cannot be combined with --journey-id/],
      [['--atomic', '--idempotency-key', 'k'.repeat(121), '--dry-run'], /at most 120 characters/],
      [['--atomic', '--idempotency-key', 'has space', '--dry-run'], /printable ASCII/],
    ];
    for (const [flags, message] of cases) {
      const result = await runTool(workspace, port, ['compose-offer.ts', specPath, ...flags]);
      assert.notEqual(result.code, 0, flags.join(' '));
      assert.match(result.stderr + result.stdout, message, flags.join(' '));
    }
    assert.deepEqual(requests, []);
  });
});

test('an atomic run is refused above the 50 services one arrange-offer call takes', async () => {
  await withStub('heroes-compose-offer-arrange-max-', {}, async ({ workspace, port, requests }) => {
    const base = hapagSpec();
    const service = (base.services as any[])[0];
    const many = Array.from({ length: 51 }, (_, index) => ({ ...service, rowId: `svc-${index + 1}` }));
    const specPath = writeSpec(workspace, { ...base, services: many });

    const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--atomic', '--dry-run']);
    assert.equal(result.code, 4, result.stderr || result.stdout);
    const printed = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    assert.equal(printed.reason, 'too_many_services_for_atomic');
    assert.equal(printed.max, 50);
    assert.deepEqual(requests, []);

    // The stepwise path has no such limit.
    const stepwise = await runTool(workspace, port, ['compose-offer.ts', specPath, '--dry-run']);
    assert.equal(stepwise.code, 0, stepwise.stderr || stepwise.stdout);
  });
});

const refusalBody = (code: string, message: string, details: Record<string, unknown>) =>
  JSON.stringify({ success: false, error: { code, message, details } });

function respond(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(body);
}

const printedOf = (result: { stdout: string }) => JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
const callsOf = (requests: RecordedRequest[]) => requests.map((request) => `${request.method} ${request.url}`);

function twoServiceSpec(): Record<string, unknown> {
  const base = hapagSpec();
  const first = (base.services as any[])[0];
  return {
    ...base,
    services: [
      first,
      {
        ...first,
        rowId: 'svc-2',
        serviceKey: 'airfreight',
        charges: [{ chargeKey: 'air-freight', amount: 5, currency: 'EUR' }],
      },
    ],
  };
}

test('an atomic run files the offer with one arrange-offer call, then the quote, then the document', async () => {
  await withStub('heroes-compose-offer-arrange-', {}, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, hapagSpec());
    const attachment = stagedDocument(workspace);

    const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--atomic', '--attach', attachment]);
    assert.equal(result.code, 0, result.stderr || result.stdout);

    // No POST /journeys and no POST /services: the arrangement made both.
    assert.deepEqual(writeRequests(requests).map((request) => `${request.method} ${request.url}`), [
      'POST /api/journeys/arrange-offer',
      'POST /api/journeys/offer-journey-1/strategy/advance',
      'POST /api/events/attachments',
    ]);
    assert.equal(requests.every((request) => request.apiKey === 'test-only-key'), true);
    assert.equal(requests.some((request) => request.idempotencyKey !== undefined), false);
    // The relationship is read back from the created service, as the stepwise path reads the create response.
    assert.ok(callsOf(requests).includes('GET /api/services/offer-service-1'));

    const arrangeBody = JSON.parse(writeRequests(requests)[0].body.toString('utf8'));
    assert.deepEqual(Object.keys(arrangeBody), ['services']);
    assert.equal(arrangeBody.services[0].instanceKey, 'svc-1');
    assert.deepEqual(arrangeBody.services[0].participantTenantKeys, {
      issuer: 'hapag-lloyd',
      recipient: 'hj-schryver-de',
    });
    assert.equal('journeyId' in arrangeBody.services[0], false);

    // The charges payload names the id the arrangement returned.
    const advanceBody = JSON.parse(writeRequests(requests)[1].body.toString('utf8'));
    assert.equal(advanceBody.strategyKey, 'DIRECT_QUOTE');
    assert.equal(JSON.parse(advanceBody.payload).charges[0].heroesServiceId, 'offer-service-1');
    assert.match(writeRequests(requests)[2].body.toString('latin1'), /name="eventIds"\r\n\r\n9001/);

    const printed = printedOf(result);
    assert.equal(printed.status, 'composed');
    assert.equal(printed.atomic, true);
    assert.equal(printed.replayed, false);
    assert.equal(printed.journeyId, 'offer-journey-1');
    assert.equal(printed.eventId, 9001);
    assert.deepEqual(printed.services, [{ rowId: 'svc-1', serviceId: 'offer-service-1', serviceKey: 'oceanfreight' }]);
    assert.doesNotMatch(result.stdout + result.stderr, /test-only-key/);
  });
});

test('an atomic run maps created ids back by instanceKey, whatever order Heroes answers in', async () => {
  const arrangeOffer = (response: ServerResponse, sent: Record<string, any>) =>
    respond(
      response,
      201,
      JSON.stringify({
        data: {
          journeyId: 'offer-journey-1',
          services: [...sent.services]
            .map((service: Record<string, any>, index: number) => ({
              index,
              instanceKey: service.instanceKey,
              serviceId: `id-of-${service.instanceKey}`,
            }))
            .reverse(),
          advanced: [],
          skipped: [],
          relationships: [],
          replayed: false,
        },
      }),
    );
  await withStub('heroes-compose-offer-arrange-keys-', { arrangeOffer }, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, twoServiceSpec());
    const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--atomic']);
    assert.equal(result.code, 0, result.stderr || result.stdout);

    const printed = printedOf(result);
    assert.deepEqual(printed.services, [
      { rowId: 'svc-1', serviceId: 'id-of-svc-1', serviceKey: 'oceanfreight' },
      { rowId: 'svc-2', serviceId: 'id-of-svc-2', serviceKey: 'airfreight' },
    ]);
    const advanceBody = JSON.parse(writeRequests(requests)[1].body.toString('utf8'));
    assert.deepEqual(
      JSON.parse(advanceBody.payload).charges.map((charge: any) => [charge.serviceRowId, charge.heroesServiceId]),
      [['svc-1', 'id-of-svc-1'], ['svc-1', 'id-of-svc-1'], ['svc-2', 'id-of-svc-2']],
    );
  });
});

test('a rerun with the same idempotency key replays: one offer, the quote once, no second upload', async () => {
  await withStub('heroes-compose-offer-arrange-key-', {}, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, hapagSpec());
    const attachment = stagedDocument(workspace);
    const args = ['compose-offer.ts', specPath, '--atomic', '--idempotency-key', 'quote-1', '--attach', attachment];

    const first = await runTool(workspace, port, args);
    assert.equal(first.code, 0, first.stderr || first.stdout);
    assert.equal(printedOf(first).replayed, false);
    const second = await runTool(workspace, port, args);
    assert.equal(second.code, 0, second.stderr || second.stdout);
    const replayed = printedOf(second);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.journeyId, 'offer-journey-1');
    assert.equal(replayed.attachment, null);
    assert.equal(replayed.attachmentSkipped, 'replayed_quote_step');
    assert.match(replayed.attachmentNextStep, /upload-attachment\.ts 9001/);

    const writes = writeRequests(requests);
    assert.deepEqual(
      writes.filter((request) => request.url?.endsWith('arrange-offer')).map((request) => request.idempotencyKey),
      ['quote-1', 'quote-1'],
    );
    assert.deepEqual(
      writes.filter((request) => request.url?.endsWith('/advance')).map((request) => request.idempotencyKey),
      ['quote-1:advance', 'quote-1:advance'],
    );
    // One upload, from the first run only.
    assert.equal(writes.filter((request) => request.url === '/api/events/attachments').length, 1);
  });
});

test('reusing a key for a different spec is refused as a conflict, with nothing created', async () => {
  await withStub('heroes-compose-offer-arrange-conflict-', {}, async ({ workspace, port }) => {
    const specPath = writeSpec(workspace, hapagSpec());
    const args = ['--atomic', '--idempotency-key', 'quote-2'];
    assert.equal((await runTool(workspace, port, ['compose-offer.ts', specPath, ...args])).code, 0);

    const other = writeSpec(workspace, twoServiceSpec());
    const result = await runTool(workspace, port, ['compose-offer.ts', other, ...args]);
    assert.equal(result.code, 4, result.stderr || result.stdout);
    assert.equal(printedOf(result).reason, 'idempotency_key_reused');
  });
});

test('a refused service names its part and row, and there is nothing to release', async () => {
  const arrangeOffer = (response: ServerResponse) =>
    respond(response, 409, refusalBody('CARRIAGE_REQUIRED', 'carriage is required', { part: 'service', index: 1 }));
  await withStub('heroes-compose-offer-arrange-refused-', { arrangeOffer }, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, twoServiceSpec());
    const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--atomic']);
    assert.equal(result.code, 9, result.stderr || result.stdout);
    const printed = printedOf(result);
    assert.equal(printed.reason, 'service_create_rejected');
    assert.equal(printed.part, 'service');
    assert.equal(printed.rowId, 'svc-2');
    assert.match(printed.detail, /Refused at the service part \(services\[1\]\)\. The arrangement is atomic/);
    assert.deepEqual(printed.releasedServices, []);
    assert.equal(printed.releasedJourney, null);
    assert.deepEqual(callsOf(writeRequests(requests)), ['POST /api/journeys/arrange-offer']);
  });
});

test('a refused journey part is a rejection before any write, exit 4', async () => {
  const arrangeOffer = (response: ServerResponse) =>
    respond(response, 403, refusalBody('FORBIDDEN', 'API key lacks journey.create', { part: 'journey' }));
  await withStub('heroes-compose-offer-arrange-journey-', { arrangeOffer }, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, hapagSpec());
    const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--atomic']);
    assert.equal(result.code, 4, result.stderr || result.stdout);
    assert.equal(printedOf(result).reason, 'journey_create_rejected');
    assert.deepEqual(callsOf(writeRequests(requests)), ['POST /api/journeys/arrange-offer']);
  });
});

test('a lost arrange-offer answer is exit 7, rerunnable only when a key was sent', async () => {
  const arrangeOffer = (response: ServerResponse) => respond(response, 500, JSON.stringify({ success: false, error: 'boom' }));
  await withStub('heroes-compose-offer-arrange-lost-', { arrangeOffer }, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, hapagSpec());
    const bare = await runTool(workspace, port, ['compose-offer.ts', specPath, '--atomic']);
    assert.equal(bare.code, 7, bare.stderr || bare.stdout);
    assert.match(printedOf(bare).nextStep, /Do NOT rerun/);
    assert.match(printedOf(bare).nextStep, /--idempotency-key/);

    const keyed = await runTool(workspace, port, ['compose-offer.ts', specPath, '--atomic', '--idempotency-key', 'k-7']);
    assert.equal(keyed.code, 7, keyed.stderr || keyed.stdout);
    assert.match(printedOf(keyed).nextStep, /Rerun this exact command with the same --idempotency-key/);
    assert.equal(requests.some((request) => request.method === 'DELETE'), false);
  });
});

test('a key whose first request is still running is unconfirmed, not a rejection', async () => {
  const arrangeOffer = (response: ServerResponse) =>
    respond(response, 409, JSON.stringify({ success: false, code: 'IDEMPOTENCY_IN_PROGRESS', error: 'Still running' }));
  await withStub('heroes-compose-offer-arrange-progress-', { arrangeOffer }, async ({ workspace, port }) => {
    const specPath = writeSpec(workspace, hapagSpec());
    const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--atomic', '--idempotency-key', 'k-9']);
    assert.equal(result.code, 7, result.stderr || result.stdout);
    assert.equal(printedOf(result).reason, 'journey_create_unconfirmed');
  });
});

test('arranged services that lack the issuer/recipient rows are released, not remapped', async () => {
  const participantsFor = () => [{ id: 1, tenantId: 42, tenantKey: 'hj-schryver-de', role: 'assigner', references: [] }];
  await withStub('heroes-compose-offer-arrange-roles-', { participantsFor }, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, hapagSpec());
    const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--atomic']);
    assert.equal(result.code, 6, result.stderr || result.stdout);
    const printed = printedOf(result);
    assert.equal(printed.reason, 'issuer_recipient_write_unavailable');
    assert.deepEqual(printed.releasedServices, ['offer-service-1']);
    assert.equal(printed.releasedJourney, 'offer-journey-1');
    assert.deepEqual(callsOf(requests.filter((request) => request.method === 'DELETE')), [
      'DELETE /api/services/offer-service-1',
      'DELETE /api/journeys/offer-journey-1',
    ]);
    assert.equal(callsOf(requests).some((call) => call.endsWith('/strategy/advance')), false);
  });
});

test('a quote step the server refused releases the arranged offer whole', async () => {
  const advance = (response: ServerResponse) => respond(response, 400, JSON.stringify({ success: false, error: 'bad quote' }));
  await withStub('heroes-compose-offer-arrange-advance-', { advance }, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, twoServiceSpec());
    const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--atomic']);
    assert.equal(result.code, 9, result.stderr || result.stdout);
    const printed = printedOf(result);
    assert.equal(printed.reason, 'advance_rejected');
    assert.deepEqual(printed.releasedServices, ['offer-service-1', 'offer-service-2']);
    assert.equal(printed.releasedJourney, 'offer-journey-1');
    assert.deepEqual(callsOf(requests.filter((request) => request.method === 'DELETE')), [
      'DELETE /api/services/offer-service-1',
      'DELETE /api/services/offer-service-2',
      'DELETE /api/journeys/offer-journey-1',
    ]);
  });
});

test('a lost quote-step answer keeps everything and names the same-key rerun', async () => {
  const advance = (response: ServerResponse) => respond(response, 502, JSON.stringify({ success: false, error: 'gateway' }));
  await withStub('heroes-compose-offer-arrange-advance-lost-', { advance }, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, hapagSpec());
    const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--atomic', '--idempotency-key', 'k-10']);
    assert.equal(result.code, 10, result.stderr || result.stdout);
    const printed = printedOf(result);
    assert.equal(printed.reason, 'advance_unconfirmed');
    assert.deepEqual(printed.serviceIds, ['offer-service-1']);
    assert.match(printed.nextStep, /Rerun this exact command with the same --idempotency-key/);
    assert.equal(requests.some((request) => request.method === 'DELETE'), false);
  });
});

test('an arrange-offer answer without a service id for every row is kept for reconciliation', async () => {
  const arrangeOffer = (response: ServerResponse) =>
    respond(response, 201, JSON.stringify({ data: { journeyId: 'offer-journey-1', services: [], replayed: false } }));
  await withStub('heroes-compose-offer-arrange-unreadable-', { arrangeOffer }, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, hapagSpec());
    const result = await runTool(workspace, port, ['compose-offer.ts', specPath, '--atomic']);
    assert.equal(result.code, 10, result.stderr || result.stdout);
    assert.equal(printedOf(result).reason, 'arrange_offer_response_unreadable');
    assert.equal(requests.some((request) => request.method === 'DELETE'), false);
  });
});

test('the stepwise path still makes the journey and service calls it always did', async () => {
  await withStub('heroes-compose-offer-stepwise-', {}, async ({ workspace, port, requests }) => {
    const specPath = writeSpec(workspace, hapagSpec());
    const result = await runTool(workspace, port, ['compose-offer.ts', specPath]);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.deepEqual(callsOf(writeRequests(requests)), [
      'POST /api/journeys',
      'POST /api/services',
      'POST /api/journeys/offer-journey-1/strategy/advance',
    ]);
    assert.equal('atomic' in printedOf(result), false);
  });
});
