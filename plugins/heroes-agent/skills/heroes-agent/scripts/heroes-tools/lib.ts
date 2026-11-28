/**
 * Shared helpers for the Logic Heroes peer Workspace scripts.
 *
 * Zero runtime dependencies — uses only Node built-ins (fetch, FormData, Blob,
 * fs, path), all available on Node 18+. Vendored from `heroes-demo-kit` and
 * trimmed to the single-peer model: one Workspace = one Heroes identity = one
 * API key. Maker/taker is a per-move fact (see docs/adr/0002), never a
 * per-identity one, so there is exactly one key to configure — no maker/taker
 * split.
 */
import {
  readFileSync,
  readdirSync,
  statSync,
  existsSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { join, extname } from 'node:path';

// ---------------------------------------------------------------------------
// Config & environment
// ---------------------------------------------------------------------------

export interface Config {
  apiUrl: string;
  /** This peer's own Heroes API key. Undefined until set — see requireApiKey(). */
  apiKey?: string;
}

/**
 * Minimal `.env` parser so we don't need the `dotenv` dependency.
 *
 * Reads, in order of precedence (first hit wins per key): `self/.env` then
 * `.env`, both relative to the current working directory. `self/.env` is the
 * canonical location a peer Workspace documents (config lives beside identity in
 * `self/`); the root `.env` remains supported for a flat layout.
 *
 * Deliberately overrides any value already in `process.env`, rather than
 * deferring to it: each peer folder is meant to be a completely isolated
 * identity, so this folder's own file must always win over anything a shell
 * happened to inherit (a stale `export`, a different peer's `.env` sourced
 * earlier in the same terminal, a shared profile). Isolation lives in the
 * filesystem, not in whichever env var got set first.
 */
function loadDotEnv(): void {
  const setFromFile = new Set<string>();
  for (const rel of ['self/.env', '.env']) {
    const path = join(process.cwd(), rel);
    if (!existsSync(path)) continue;
    for (const rawLine of readFileSync(path, 'utf8').split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      // self/.env is read first, so it wins over .env for the same key; but
      // either always wins over whatever the shell already had — see the
      // isolation note above.
      if (setFromFile.has(key)) continue;
      process.env[key] = value;
      setFromFile.add(key);
    }
  }
}

export function loadConfig(): Config {
  loadDotEnv();
  return {
    apiUrl: (process.env.API_URL ?? 'http://localhost:3401/api').replace(/\/$/, ''),
    apiKey: process.env.API_KEY,
  };
}

/**
 * This peer's own Heroes API key. Every network-calling script needs it; local
 * file-only scripts (ingest-rates, find-rate) never call this, so they work
 * without any key configured.
 */
export function requireApiKey(config: Config): string {
  if (config.apiKey) return config.apiKey;
  throw new Error(
    'No API_KEY set. Open self/.env and fill in this peer\'s Heroes API key.',
  );
}

// ---------------------------------------------------------------------------
// HTTP client
// ---------------------------------------------------------------------------

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public body?: unknown,
    /** Seconds Heroes asked the caller to wait (429 only), when it said so. */
    public retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Read a stable Heroes error code from either supported error envelope. */
export function apiErrorCode(error: unknown): string | undefined {
  if (!(error instanceof ApiError) || !error.body || typeof error.body !== 'object') return undefined;
  const body = error.body as Record<string, unknown>;
  if (typeof body.code === 'string') return body.code;
  const nested = body.error;
  if (nested && typeof nested === 'object' && typeof (nested as Record<string, unknown>).code === 'string') {
    return (nested as Record<string, unknown>).code as string;
  }
  return undefined;
}

interface ApiOptions {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  apiKey: string;
  body?: unknown;
  query?: Record<string, string | undefined>;
  /** Extra request headers. `x-api-key` and `content-type` are always set by the client. */
  headers?: Record<string, string>;
  /**
   * Sent as `Idempotency-Key` (POST only). Heroes honours it on event creation, batch advance, and
   * arrange-offer/shipment: a repeat with the same key and body replays the stored response instead of
   * doing the work twice. See `assertIdempotencyKey`.
   */
  idempotencyKey?: string;
}

/** Longest `Idempotency-Key` Heroes accepts (apps/api `meter.ts` MAX_IDEMPOTENCY_KEY_LENGTH); longer is 422. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

/** Fail before any request when a key is one Heroes would refuse or a header cannot carry. */
export function assertIdempotencyKey(key: string): string {
  if (key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new Error(`Idempotency key must be 1-${MAX_IDEMPOTENCY_KEY_LENGTH} characters (got ${key.length}). Nothing was sent.`);
  }
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new Error('Idempotency key may contain only printable ASCII without spaces. Nothing was sent.');
  }
  return key;
}

/**
 * Read `--idempotency-key <key>` and `--event-at <ISO-8601>` from parsed flags, validated before any request.
 *
 * Heroes replays a stored response only when the key AND the body match (apps/api `meter.ts` hashes path + body),
 * and every event carries a required `eventAt`. A default `now` would differ on each run and turn a safe rerun
 * into 409 IDEMPOTENCY_CONFLICT, so a key must come with an explicit `--event-at` that the rerun repeats.
 */
export function idempotencyFlags(flags: Record<string, string | boolean>): {
  idempotencyKey?: string;
  eventAt?: string;
} {
  const key = flags['idempotency-key'];
  const at = flags['event-at'];
  if (key !== undefined && typeof key !== 'string') throw new Error('--idempotency-key needs a value. Nothing was sent.');
  if (at !== undefined && typeof at !== 'string') throw new Error('--event-at needs a value. Nothing was sent.');
  if (at !== undefined && !(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(at) && !Number.isNaN(Date.parse(at)))) {
    throw new Error('--event-at must be an ISO-8601 instant with Z or an offset, e.g. 2026-11-28T09:30:00Z. Nothing was sent.');
  }
  if (key !== undefined && at === undefined) {
    throw new Error(
      '--idempotency-key needs --event-at <ISO-8601 with Z/offset>: a rerun must repeat the same body, including the ' +
        'timestamp, or Heroes answers 409 IDEMPOTENCY_CONFLICT. Nothing was sent.',
    );
  }
  return { idempotencyKey: key === undefined ? undefined : assertIdempotencyKey(key), eventAt: at };
}

/** What Heroes' meter reports in response headers (apps/api `meter.ts`, docs/usage-credits/request-path.md section 3). */
export interface ResponseMeta {
  /** `Idempotent-Replayed: true`: Heroes returned the stored response of an earlier request with this key. */
  replayed: boolean;
  /**
   * `X-Credits-*`. Heroes sends these only for accounts whose credits are visible, so absence means
   * "not reported", not "free".
   */
  credits?: {
    charged?: number;
    status?: string;
    balance?: number;
    mode?: string;
    usageEventId?: string;
    meterKey?: string;
    meterVersion?: string;
  };
}

function headerNumber(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

export function parseResponseMeta(headers: Headers): ResponseMeta {
  const replayed = headers.get('idempotent-replayed')?.toLowerCase() === 'true';
  const credits = {
    charged: headerNumber(headers, 'x-credits-charged'),
    status: headers.get('x-credits-status') ?? undefined,
    balance: headerNumber(headers, 'x-credits-balance'),
    mode: headers.get('x-credits-mode') ?? undefined,
    usageEventId: headers.get('x-usage-event-id') ?? undefined,
    meterKey: headers.get('x-meter-key') ?? undefined,
    meterVersion: headers.get('x-meter-version') ?? undefined,
  };
  const present = Object.values(credits).some((value) => value !== undefined);
  return present ? { replayed, credits } : { replayed };
}

/** One line for output, e.g. `0 credits charged (free), balance 1200 [events.create]`. */
export function formatCredits(meta: ResponseMeta): string | undefined {
  const c = meta.credits;
  if (!c) return undefined;
  const parts = [
    c.charged !== undefined ? `${c.charged} credits charged` : undefined,
    c.status ? `(${c.status})` : undefined,
    c.balance !== undefined ? `balance ${c.balance}` : undefined,
    c.meterKey ? `[${c.meterKey}]` : undefined,
  ].filter(Boolean);
  return parts.join(' ') || undefined;
}

/**
 * Heroes answers 409 `location_format_unsupported` when a service read would contain a canonical
 * (Google place) location and the caller did not send this header. Reads that return a service
 * must send it so a counterparty's canonical locations cannot break them.
 * Source: logic-heroes apps/api/src/modules/journeys/routes/services.ts (`sendLocationCompatible`).
 */
export const LOCATION_FORMAT_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'X-Heroes-Location-Format': 'google_v1',
});

export const LOCATION_FORMAT_UNSUPPORTED = 'location_format_unsupported';

const LOCATION_FORMAT_HINT =
  'This service carries canonical (Google place) locations. Read it with the ' +
  '"X-Heroes-Location-Format: google_v1" header; the bundled service reads already send it.';

function apiErrorDetail(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (!value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    const parts = value.map(apiErrorDetail).filter((part): part is string => !!part);
    return parts.length ? parts.join('; ') : undefined;
  }
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ['message', 'error', 'summary', 'detail', 'details', 'title']) {
    const part = apiErrorDetail(record[key]);
    if (part && !parts.includes(part)) parts.push(part);
  }
  return parts.length ? parts.join(': ') : undefined;
}

function errorDetails(json: any): Record<string, unknown> {
  const details = json?.error?.details ?? json?.details;
  return details && typeof details === 'object' ? (details as Record<string, unknown>) : {};
}

/**
 * Turn a Heroes failure into an actionable hint. Sources: logic-heroes apps/api `meter.ts` (402, idempotency
 * 409/503), `rate-limit.ts` (429), `body-limit.ts` (413). None of these is retried automatically: a 402 will not
 * clear by retrying, a 429 needs the stated wait, and a blind retry of a write is what an Idempotency-Key is for.
 */
function errorHint(
  status: number,
  code: string,
  json: any,
  headers: Headers,
): { hint?: string; retryAfterSeconds?: number } {
  const details = errorDetails(json);
  if (code === LOCATION_FORMAT_UNSUPPORTED) return { hint: LOCATION_FORMAT_HINT };
  if (status === 402) {
    const numbers = [
      typeof details.balanceCredits === 'number' ? `balance ${details.balanceCredits} credits` : undefined,
      typeof details.estimatedCredits === 'number' ? `estimated cost ${details.estimatedCredits} credits` : undefined,
    ].filter(Boolean);
    return {
      hint:
        'Heroes refused this request for billing reasons and did not run or charge it' +
        (numbers.length ? ` (${numbers.join(', ')})` : '') +
        '. Retrying will not help: tell the human so a billing administrator can settle the account.',
    };
  }
  if (status === 429) {
    const reset = headerNumber(headers, 'x-ratelimit-reset');
    const fromHeader = reset !== undefined ? Math.max(0, Math.ceil(reset - Date.now() / 1000)) : undefined;
    const fromBody = typeof details.retryAfter === 'number' ? Math.max(0, Math.ceil(details.retryAfter)) : undefined;
    const wait = fromHeader ?? fromBody;
    return {
      retryAfterSeconds: wait,
      hint:
        wait !== undefined
          ? `Rate limited by Heroes. Wait ${wait}s before rerunning; this tool does not retry automatically.`
          : 'Rate limited by Heroes. Wait before rerunning; this tool does not retry automatically.',
    };
  }
  if (status === 413) {
    const max = typeof details.maxBytes === 'number' ? details.maxBytes : undefined;
    return {
      hint:
        'The request body is larger than Heroes accepts' +
        (max !== undefined ? ` (limit ${max} bytes, ${(max / 1024 / 1024).toFixed(0)} MiB)` : '') +
        '. Shrink or split the payload; nothing was recorded.',
    };
  }
  if (code === 'SERVICE_CLOSED') {
    const operation = typeof details.operation === 'string' ? ` (${details.operation.replace(/_/g, ' ')})` : '';
    return {
      hint:
        `The service was closed by its assigner, so Heroes refuses new scope${operation}. Nothing was changed. ` +
        'Only the assigner can continue, by reopening it with reopen-service.ts; ask the human before doing so.',
    };
  }
  if (code === 'SERVICE_LIFECYCLE_NOT_APPLICABLE') {
    return {
      hint:
        'This is a reusable OFFER service. Offers have no open/completed/closed lifecycle; they follow their quote and ' +
        'acceptance strategy instead.',
    };
  }
  if (code === 'SERVICE_COMPLETION_CONDITION_HOLDS') {
    const evidence = [details.evidenceMilestoneIds, details.childServiceIds]
      .filter(Array.isArray)
      .flat()
      .map(String);
    return {
      hint:
        'The service still satisfies its automatic completion rule, so it would complete again at once. ' +
        (evidence.length ? `Evidence: ${evidence.join(', ')}. ` : '') +
        'Only the assigner can remove the closing milestone instances; that is a human decision. Nothing was changed.',
    };
  }
  if (code === 'IDEMPOTENCY_CONFLICT') {
    return { hint: 'This Idempotency-Key was already used with a different request. Use a new key for a different request.' };
  }
  if (code === 'IDEMPOTENCY_IN_PROGRESS') {
    return {
      hint:
        'A request with this Idempotency-Key is still running. Wait a moment and rerun the same command with the same key, ' +
        'or check service-status.ts first.',
    };
  }
  if (code === 'IDEMPOTENCY_UNAVAILABLE') {
    return { hint: 'Heroes could not check the Idempotency-Key and did not run the request, so rerunning it is safe.' };
  }
  return {};
}

/** Build the error for a non-2xx Heroes response, shared by JSON calls and the multipart upload. */
function buildApiError(res: Response, text: string, json: any, prefix = ''): ApiError {
  // The API returns rich messages (e.g. "Only the target tenant can accept
  // or reject a handshake request") — surface them verbatim. Heroes also
  // sends a `code` field (`SERVICE_COLLABORATION_CONFLICT`); include it so
  // CLI callers can name the refusal without reading the body.
  const code =
    (typeof json?.code === 'string' ? json.code.trim() : '') ||
    (typeof json?.error?.code === 'string' ? json.error.code.trim() : '');
  const detail =
    apiErrorDetail(json?.message ?? json?.error ?? json) ??
    (text && !json ? text : undefined) ??
    res.statusText;
  const { hint, retryAfterSeconds } = errorHint(res.status, code, json, res.headers);
  const parts = [code, detail, hint].filter((part) => !!part);
  const message = parts
    .filter((part, index) => index === 0 || !code || !part.includes(code))
    .join(': ');
  return new ApiError(res.status, `${prefix}${res.status} ${message}`, json, retryAfterSeconds);
}

/** Call a JSON endpoint and return both the HTTP status and the unwrapped `data` field. */
async function requestJson<T>(
  config: Config,
  opts: ApiOptions,
): Promise<{ status: number; data: T; headers: Headers; envelopeMeta?: any }> {
  if (opts.idempotencyKey !== undefined) {
    if (opts.method !== 'POST') throw new Error('An Idempotency-Key only applies to POST requests.');
    assertIdempotencyKey(opts.idempotencyKey);
  }
  const url = new URL(config.apiUrl + opts.path);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, v);
  }

  const res = await fetch(url, {
    method: opts.method,
    headers: {
      ...(opts.headers ?? {}),
      ...(opts.idempotencyKey !== undefined ? { 'Idempotency-Key': opts.idempotencyKey } : {}),
      'x-api-key': opts.apiKey,
      ...(opts.body ? { 'content-type': 'application/json' } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });

  const text = await res.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }

  if (!res.ok) throw buildApiError(res, text, json);

  return {
    status: res.status,
    data: (json?.data ?? json) as T,
    headers: res.headers,
    envelopeMeta: json?.meta,
  };
}

/** Call a JSON endpoint and return the unwrapped `data` field. */
export async function api<T = any>(config: Config, opts: ApiOptions): Promise<T> {
  const { data } = await requestJson<T>(config, opts);
  return data;
}

/** `pagination` as Heroes reports it on every list response (apps/api `lib/pagination.ts`). */
export interface ListPagination {
  limit: number | null;
  offset: number;
  total: number;
  nextOffset: number | null;
}

/** Largest page Heroes serves (`LIST_PAGE_MAX`); a larger `limit` is a 400 once paging is enforced. */
export const LIST_PAGE_SIZE = 500;
/** Safety stop: 1000 pages of 500 is 500k rows, far past anything a service holds. */
export const MAX_LIST_PAGES = 1000;

/**
 * Read a whole list, following `pagination.nextOffset` page by page.
 *
 * Heroes serves list endpoints in pages of at most 500 rows, and a later API release will stop answering an
 * unpaged request in full, so a plain `api()` read would silently return only the first page. The page is
 * reported in `meta.pagination` when `data` is a bare array (events, milestones) and in `data.pagination` when
 * `data` is an object (services); set `itemsKey` for the latter. A response with no pagination at all (an
 * endpoint that does not page, or `list-paging` still observed and the parameters ignored) is the whole list.
 * Throws rather than loop if the server does not advance the offset.
 */
export async function apiList<T = any>(
  config: Config,
  opts: { path: string; apiKey: string; query?: Record<string, string | undefined>; headers?: Record<string, string>; itemsKey?: string },
): Promise<{ items: T[]; pages: number; total?: number }> {
  const items: T[] = [];
  let offset = 0;
  let pages = 0;
  let total: number | undefined;
  for (;;) {
    const { data, envelopeMeta } = await requestJson<any>(config, {
      method: 'GET',
      path: opts.path,
      apiKey: opts.apiKey,
      headers: opts.headers,
      query: { ...(opts.query ?? {}), limit: String(LIST_PAGE_SIZE), offset: String(offset) },
    });
    pages++;
    const rows = opts.itemsKey ? data?.[opts.itemsKey] : data;
    if (!Array.isArray(rows)) {
      throw new Error(`Unexpected response from ${opts.path}: expected a list${opts.itemsKey ? ` under "${opts.itemsKey}"` : ''}.`);
    }
    items.push(...(rows as T[]));
    const pagination: Partial<ListPagination> | undefined = envelopeMeta?.pagination ?? data?.pagination;
    if (typeof pagination?.total === 'number') total = pagination.total;
    const next = pagination?.nextOffset;
    if (next === null || next === undefined) break;
    if (typeof next !== 'number' || !Number.isInteger(next) || next <= offset) {
      throw new Error(`${opts.path} reported nextOffset ${String(next)} after offset ${offset}; stopping instead of looping. Nothing was lost: re-run, or report this to Heroes.`);
    }
    if (pages >= MAX_LIST_PAGES) {
      throw new Error(`${opts.path} has more than ${MAX_LIST_PAGES} pages; stopping.`);
    }
    offset = next;
  }
  return { items, pages, total };
}

/** Like `api`, but also returns what the response headers say (credits charged, idempotent replay). */
export async function apiWithMeta<T = any>(
  config: Config,
  opts: ApiOptions,
): Promise<{ data: T; meta: ResponseMeta }> {
  const { data, headers } = await requestJson<T>(config, opts);
  return { data, meta: parseResponseMeta(headers) };
}

export interface JourneyReleaseResult {
  releasedJourney: string | null;
  failures: string[];
}

/**
 * Release a journey minted by the current command without hiding the outcome
 * that prompted cleanup. A failed release is returned for reconciliation.
 */
export async function releaseCreatedJourney(
  config: Config,
  args: { journeyId: string; apiKey: string; createdJourney: boolean },
): Promise<JourneyReleaseResult> {
  if (!args.createdJourney) return { releasedJourney: null, failures: [] };
  try {
    await api(config, {
      method: 'DELETE',
      path: `/journeys/${args.journeyId}`,
      apiKey: args.apiKey,
    });
    return { releasedJourney: args.journeyId, failures: [] };
  } catch (error) {
    return {
      releasedJourney: null,
      failures: [
        `journey ${args.journeyId}: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

export interface ServiceCollaborator {
  id: number;
  serviceId: string;
  collaboratorTenantId: number;
  grantedByTenantId: number;
  createdAt: string;
  updatedAt: string;
}

export interface AddedServiceCollaborator extends ServiceCollaborator {
  /** True when Heroes answered 201; false when the same collaboration was already active (200). */
  created: boolean;
  tenantKey: string;
}

/**
 * POST /services/:serviceId/collaborators with `{ collaboratorTenantKey }`.
 * OpenAPI: https://api.logicheroes.network/openapi (`info.version` 0.1.270).
 */
export async function addServiceCollaborator(
  config: Config,
  args: { serviceId: string; apiKey: string; tenantKey: string },
): Promise<AddedServiceCollaborator> {
  const tenantKey = args.tenantKey.trim();
  if (!tenantKey) {
    throw new Error('collaborator tenant key requires a value');
  }
  const { status, data } = await requestJson<ServiceCollaborator>(config, {
    method: 'POST',
    path: `/services/${args.serviceId}/collaborators`,
    apiKey: args.apiKey,
    body: { collaboratorTenantKey: tenantKey },
  });
  return { ...data, created: status === 201, tenantKey };
}

// ---------------------------------------------------------------------------
// Assets: declare once, bind to a service manifest
// ---------------------------------------------------------------------------
//
// OpenAPI: https://api.logicheroes.network/openapi (`info.version` 0.1.282).
//   GET  /assets/{ref_id}                 look up by any external reference
//   POST /assets                          { type, name, externalRef: { refType, refId } }
//                                         200 = existing asset returned, 201 = created
//   GET  /services/{id}/assets/manifest   manifest entries (asset + role)
//   POST /services/{id}/assets/manifest   { entries: [{ assetId, role }] },
//                                         idempotent on (service, asset, role)
// None of these is deprecated. POST /services/{id}/assets (cargo-only binding)
// is not used because it cannot express the document role.

/** `externalRef.refType` values accepted by POST /assets (OpenAPI 0.1.282). */
export const ASSET_REF_TYPES = [
  'container_number', 'plate_number', 'imo', 'mmsi', 'plane_number', 'air_waybill',
  'barcode', 'qr_code', 'custom_ref', 'document_number', 'booking_number',
  'master_bill_number', 'house_bill_number', 'master_awb_number', 'house_awb_number',
  'delivery_order_number', 'purchase_order_number', 'shipment_file_number',
  'transport_order_number',
] as const;
export type AssetRefType = (typeof ASSET_REF_TYPES)[number];

export const MANIFEST_ROLES = ['cargo', 'transport', 'document'] as const;
export type ManifestRole = (typeof MANIFEST_ROLES)[number];

const TRANSPORT_ASSET_TYPES = new Set(['vessel', 'plane', 'truck', 'train', 'barge', 'trailer']);
const CARGO_ASSET_TYPES = new Set(['container', 'box', 'pallet', 'cargo']);

/**
 * Manifest role implied by an asset-type code: vehicles are transport, load
 * units are cargo, every other catalog type (purchase_order, hbl, mbl, booking,
 * customs_declaration, …) is a document. `--role` overrides this.
 */
export function defaultManifestRole(assetType: string): ManifestRole {
  if (TRANSPORT_ASSET_TYPES.has(assetType)) return 'transport';
  if (CARGO_ASSET_TYPES.has(assetType)) return 'cargo';
  return 'document';
}

export interface AssetSpec {
  type: string;
  refType: AssetRefType;
  refId: string;
  name?: string;
}

/** Parse `<assetType>:<refType>:<refId>`; the refId may itself contain colons. */
export function parseAssetSpec(spec: string): AssetSpec {
  const [type, refType, ...rest] = spec.split(':');
  const refId = rest.join(':').trim();
  if (!type?.trim() || !refType?.trim() || !refId) {
    throw new Error(`--asset "${spec}" must be <assetType>:<refType>:<refId>, e.g. purchase_order:purchase_order_number:4774010356`);
  }
  if (!(ASSET_REF_TYPES as readonly string[]).includes(refType.trim())) {
    throw new Error(`--asset "${spec}": unknown refType "${refType}". Use one of: ${ASSET_REF_TYPES.join(', ')}`);
  }
  return { type: type.trim(), refType: refType.trim() as AssetRefType, refId };
}

export interface HeroesAsset {
  id: number;
  type?: string;
  name?: string;
  externalRefs: { refType: string; refId: string }[];
  raw: unknown;
}

function asRecord(value: unknown): Record<string, any> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : undefined;
}

/** Normalise the asset payloads Heroes returns (`{asset}` wrapper or bare asset; camel or snake refs). */
export function normaliseAsset(value: unknown): HeroesAsset {
  const outer = asRecord(value) ?? {};
  const asset = asRecord(outer.asset) ?? outer;
  const id = Number(asset.id ?? asset.assetId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`Heroes asset response has no numeric id: ${JSON.stringify(value).slice(0, 300)}`);
  }
  const refsSource =
    asset.externalRefs ?? asset.externalReferences ?? asset.refs ?? asset.external_refs ??
    outer.externalRefs ?? outer.refs ?? (asset.externalRef ? [asset.externalRef] : []);
  const externalRefs = (Array.isArray(refsSource) ? refsSource : [])
    .map((ref: any) => ({
      refType: String(ref?.refType ?? ref?.ref_type ?? ''),
      refId: String(ref?.refId ?? ref?.ref_id ?? ''),
    }))
    .filter((ref) => ref.refType && ref.refId);
  const type = asset.type ?? asset.assetType ?? asset.asset_type;
  return { id, type: typeof type === 'string' ? type : undefined, name: asset.name, externalRefs, raw: value };
}

/** GET /assets/{refId}; null on 404. Matches on refId alone, so callers must check refType and type. */
export async function findAssetByRef(
  config: Config,
  args: { apiKey: string; refId: string },
): Promise<HeroesAsset | null> {
  try {
    const data = await api(config, {
      method: 'GET',
      path: `/assets/${encodeURIComponent(args.refId)}`,
      apiKey: args.apiKey,
    });
    return normaliseAsset(data);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export interface DeclaredAsset {
  asset: HeroesAsset;
  /** True only when this call made Heroes create the asset (201). */
  created: boolean;
  /** How the asset was found: an existing lookup hit, POST returning the existing one (200), or a new one (201). */
  source: 'lookup' | 'post-existing' | 'post-created';
}

function assertSameAsset(spec: AssetSpec, asset: HeroesAsset): void {
  const hasRef = asset.externalRefs.some((ref) => ref.refType === spec.refType && ref.refId === spec.refId);
  const typeMatches = !asset.type || asset.type === spec.type;
  if (!hasRef || !typeMatches) {
    throw new Error(
      `Heroes already has asset ${asset.id} (type ${asset.type ?? '?'}) under reference "${spec.refId}", ` +
        `but not as ${spec.type} / ${spec.refType}. Refusing to create a duplicate or bind the wrong asset; ` +
        'resolve it by hand.',
    );
  }
}

/**
 * Find-or-create one asset by its external reference. Never creates a second
 * asset for a reference Heroes already knows: the lookup runs first, and POST
 * /assets itself returns the existing asset (200) for a known reference.
 */
export async function declareAsset(
  config: Config,
  args: { apiKey: string; spec: AssetSpec; name: string; dryRun?: boolean },
): Promise<DeclaredAsset | { planned: { method: 'POST'; path: '/assets'; body: unknown } }> {
  const { spec } = args;
  const existing = await findAssetByRef(config, { apiKey: args.apiKey, refId: spec.refId });
  if (existing) {
    assertSameAsset(spec, existing);
    return { asset: existing, created: false, source: 'lookup' };
  }
  const body = { type: spec.type, name: args.name, externalRef: { refType: spec.refType, refId: spec.refId } };
  if (args.dryRun) return { planned: { method: 'POST', path: '/assets', body } };
  const { status, data } = await requestJson<unknown>(config, {
    method: 'POST',
    path: '/assets',
    apiKey: args.apiKey,
    body,
  });
  const asset = normaliseAsset(data);
  if (asset.externalRefs.length > 0) assertSameAsset(spec, asset);
  return { asset, created: status === 201, source: status === 201 ? 'post-created' : 'post-existing' };
}

export interface ManifestEntry {
  assetId: number;
  role: string;
  asset?: unknown;
}

/** GET /services/{id}/assets/manifest, normalised to `{ assetId, role }` entries. */
export async function getServiceManifest(
  config: Config,
  args: { apiKey: string; serviceId: string },
): Promise<ManifestEntry[]> {
  const data = await api<any>(config, {
    method: 'GET',
    path: `/services/${args.serviceId}/assets/manifest`,
    apiKey: args.apiKey,
  });
  const list = Array.isArray(data) ? data : data?.manifest ?? data?.entries ?? [];
  return (Array.isArray(list) ? list : []).map((entry: any) => ({
    assetId: Number(entry?.assetId ?? entry?.asset_id ?? entry?.asset?.id),
    role: String(entry?.role ?? ''),
    asset: entry?.asset,
  }));
}

export interface LinkServiceAssetsResult {
  serviceId: string;
  added: { assetId: number; role: ManifestRole }[];
  alreadyLinked: { assetId: number; role: ManifestRole }[];
  manifest: ManifestEntry[];
}

/**
 * Bind assets to a service manifest. Reads the manifest first and POSTs only
 * the missing (asset, role) pairs, then reads it back and fails unless every
 * requested pair is present. Safe to re-run: a retry adds nothing.
 */
export async function linkServiceAssets(
  config: Config,
  args: { apiKey: string; serviceId: string; entries: { assetId: number; role: ManifestRole }[]; dryRun?: boolean },
): Promise<LinkServiceAssetsResult> {
  const before = await getServiceManifest(config, args);
  const present = (entry: { assetId: number; role: string }, manifest: ManifestEntry[]) =>
    manifest.some((m) => m.assetId === entry.assetId && m.role === entry.role);
  const missing = args.entries.filter((entry) => !present(entry, before));
  const alreadyLinked = args.entries.filter((entry) => present(entry, before));
  if (missing.length === 0 || args.dryRun) {
    return { serviceId: args.serviceId, added: args.dryRun ? missing : [], alreadyLinked, manifest: before };
  }
  await api(config, {
    method: 'POST',
    path: `/services/${args.serviceId}/assets/manifest`,
    apiKey: args.apiKey,
    body: { entries: missing.map(({ assetId, role }) => ({ assetId, role })) },
  });
  const after = await getServiceManifest(config, args);
  const absent = args.entries.filter((entry) => !present(entry, after));
  if (absent.length > 0) {
    throw new Error(
      `Manifest of service ${args.serviceId} is missing ${absent.map((e) => `${e.assetId}/${e.role}`).join(', ')} after POST`,
    );
  }
  return { serviceId: args.serviceId, added: missing, alreadyLinked, manifest: after };
}

// ---------------------------------------------------------------------------
// Payload folders & attachments
// ---------------------------------------------------------------------------

/** Inline-payload size cap enforced by the API (event.payload max length). */
const INLINE_LIMIT = 8192;

const MIME: Record<string, string> = {
  json: 'application/json',
  xml: 'application/xml',
  txt: 'text/plain',
  csv: 'text/csv',
  html: 'text/html',
  pdf: 'application/pdf',
  edi: 'application/edi-x12',
};

export interface Payload {
  filename: string;
  ext: string;
  contentType: string;
  data: Buffer;
}

/**
 * Read the single payload file out of a folder. Format-agnostic: the file can
 * be JSON, XML, or anything else — the content type is inferred from the
 * extension and defaults to application/octet-stream.
 */
export function readPayloadFolder(folder: string): Payload {
  if (!existsSync(folder) || !statSync(folder).isDirectory()) {
    throw new Error(`Payload folder not found: ${folder}`);
  }
  const files = readdirSync(folder).filter(
    (f) => !f.startsWith('.') && statSync(join(folder, f)).isFile(),
  );
  if (files.length === 0) throw new Error(`No payload file found in ${folder}`);
  if (files.length > 1) {
    throw new Error(
      `Expected exactly one payload file in ${folder}, found ${files.length}: ${files.join(', ')}`,
    );
  }
  const filename = files[0];
  const ext = extname(filename).slice(1).toLowerCase();
  return {
    filename,
    ext,
    contentType: MIME[ext] ?? 'application/octet-stream',
    data: readFileSync(join(folder, filename)),
  };
}

function isTextLike(contentType: string): boolean {
  return (
    contentType.startsWith('text/') ||
    contentType === 'application/json' ||
    contentType === 'application/xml'
  );
}

/** Upload a payload as a multipart attachment against an already-created event. */
export async function uploadAttachment(
  config: Config,
  apiKey: string,
  eventId: number | string,
  payload: Payload,
): Promise<void> {
  const form = new FormData();
  form.append(
    'file',
    new Blob([payload.data], { type: payload.contentType }),
    payload.filename,
  );
  form.append('eventIds', String(eventId));

  const res = await fetch(`${config.apiUrl}/events/attachments`, {
    method: 'POST',
    headers: { 'x-api-key': apiKey }, // let fetch set the multipart boundary
    body: form,
  });
  if (!res.ok) {
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    throw buildApiError(res, text, json, 'Attachment upload failed: ');
  }
}

export interface EventBody {
  name: string;
  eventAt?: string;
  eventType?: 'ACT' | 'PLN' | 'EST';
  loCode?: string;
  strategy?: Record<string, unknown>;
  payload?: string;
  payloadMeta?: { contentType?: string; filename?: string; ext?: string };
}

/**
 * The `payload`/`payloadMeta` body fields when a payload rides inline on the event: small text (up to 8 KB),
 * JSON or XML. Anything larger or binary returns undefined and is uploaded afterwards as a multipart attachment.
 */
export function inlinePayloadFields(
  payload: Payload,
): { payload: string; payloadMeta: { contentType: string; filename: string; ext: string } } | undefined {
  if (!isTextLike(payload.contentType)) return undefined;
  const text = payload.data.toString('utf8');
  if (text.length > INLINE_LIMIT) return undefined;
  return {
    payload: text,
    payloadMeta: { contentType: payload.contentType, filename: payload.filename, ext: payload.ext },
  };
}

/** Print the credits line and idempotent-replay notice from a write's response headers, when present. */
export function reportMeta(meta: ResponseMeta, what: string): void {
  const credits = formatCredits(meta);
  if (credits) kv('credits', credits);
  if (meta.replayed) {
    kv('replayed', `Heroes returned the ${what} already recorded under this Idempotency-Key; nothing new was written`);
  }
}

function replaySkippedUploadNotice(eventId: unknown): string {
  return (
    `  The attachment upload was NOT repeated. Check service-status.ts for event ${eventId}; if its attachment is ` +
    'missing, run upload-attachment.ts for that event.'
  );
}

export interface CreatedEvent {
  event: any;
  /** `skipped-replay`: Heroes replayed an earlier event for this Idempotency-Key, so the upload was not repeated. */
  attachmentMode: 'none' | 'inline' | 'multipart' | 'skipped-replay';
  meta: ResponseMeta;
}

/**
 * Create an event on a service and, if a payload is supplied, attach it.
 *
 * Auto strategy: small text payloads (≤8 KB, text/json/xml) ride inline on the
 * event's `payload` field in a single request; anything larger or binary is
 * uploaded afterwards via the multipart attachments endpoint.
 *
 * With `idempotencyKey` (and the same `event.eventAt` on a rerun) Heroes replays the stored event instead of
 * recording a second one. A replay does not repeat a multipart upload: the first run may or may not have
 * finished it, so the caller is told to check `service-status.ts` and use `upload-attachment.ts` if it is missing.
 * Credits Heroes reports in response headers are printed when present.
 */
export async function createEventWithAttachment(
  config: Config,
  args: {
    serviceId: string;
    apiKey: string;
    event: EventBody;
    payload?: Payload;
    idempotencyKey?: string;
  },
): Promise<CreatedEvent> {
  const body: EventBody = {
    eventType: 'ACT',
    ...args.event,
    eventAt: args.event.eventAt ?? new Date().toISOString(),
  };

  const { payload } = args;
  const inlineFields = payload ? inlinePayloadFields(payload) : undefined;
  const inline = inlineFields !== undefined;
  if (inlineFields) Object.assign(body, inlineFields);

  const { data: event, meta } = await apiWithMeta<any>(config, {
    method: 'POST',
    path: `/services/${args.serviceId}/events`,
    apiKey: args.apiKey,
    body,
    idempotencyKey: args.idempotencyKey,
  });

  reportMeta(meta, 'event');

  if (payload && !inline) {
    if (meta.replayed) {
      console.log(replaySkippedUploadNotice(event.id));
      return { event, attachmentMode: 'skipped-replay', meta };
    }
    await uploadAttachment(config, args.apiKey, event.id, payload);
  }

  return { event, attachmentMode: payload ? (inline ? 'inline' : 'multipart') : 'none', meta };
}

// ---------------------------------------------------------------------------
// Service snapshots & attachment download (status + watch)
// ---------------------------------------------------------------------------

export interface StrategyInstance {
  id: string;
  strategyKey: string;
  stepKey: string;
  startedAt?: string;
  completedAt?: string | null;
}

export interface ServiceEvent {
  id: number;
  name: string;
  source?: string;
  eventType?: string;
  loCode?: string;
  createdAt?: string;
  eventAt?: string;
}

export interface Attachment {
  id: number;
  eventId: number;
  filename: string;
  mimeType?: string;
  fileSize?: number;
  createdAt?: string;
}

export interface ServiceSnapshot {
  instances: StrategyInstance[];
  events: ServiceEvent[];
  attachments: Attachment[];
}

/**
 * Lifecycle of a shipment service (logic-heroes `serviceLifecycleSchema`). `null` on a reusable OFFER service,
 * which is outside the lifecycle; `undefined` when the API did not report it.
 */
export interface ServiceLifecycle {
  status: 'open' | 'completed' | 'closed';
  endedAt: string | null;
  endReason: 'last_milestone' | 'child_services' | 'assigner' | null;
  endedByTenantId: number | null;
}

export interface ServiceCarriageView {
  carriage: Record<string, unknown> | null;
  carriageConsistency: Record<string, unknown> | null;
  lifecycle?: ServiceLifecycle | null;
}

/** Read the declared carriage promise and Heroes' evidence-based consistency view. */
export async function fetchServiceCarriage(
  config: Config,
  apiKey: string,
  serviceId: string,
): Promise<ServiceCarriageView> {
  const service = await api<Record<string, unknown>>(config, {
    method: 'GET',
    path: `/services/${serviceId}`,
    apiKey,
    headers: LOCATION_FORMAT_HEADERS,
  });
  return {
    carriage:
      service.carriage && typeof service.carriage === 'object'
        ? (service.carriage as Record<string, unknown>)
        : null,
    carriageConsistency:
      service.carriageConsistency && typeof service.carriageConsistency === 'object'
        ? (service.carriageConsistency as Record<string, unknown>)
        : null,
    // Omitted (not undefined) when the API did not report it, so "not reported" stays distinct from OFFER's null.
    ...(service.lifecycle === null
      ? { lifecycle: null }
      : service.lifecycle && typeof service.lifecycle === 'object'
        ? { lifecycle: service.lifecycle as ServiceLifecycle }
        : {}),
  };
}

export interface LifecycleChange {
  serviceId: string;
  statusChanged: boolean;
  lifecycle: ServiceLifecycle;
  eventId: number | null;
}

/**
 * Close or reopen a shipment service (`POST /services/{id}/close|reopen`). Only the service's ASSIGNER may do
 * either (403 `SERVICE_CAPABILITY_DENIED` otherwise). Both are idempotent in Heroes: a repeat writes nothing and
 * returns `statusChanged: false`, so a rerun after a lost response is safe. Source: logic-heroes
 * `apps/api/src/modules/journeys/routes/services.ts` (`/services/:id/close`, `/reopen`).
 */
export async function changeServiceLifecycle(
  config: Config,
  args: { serviceId: string; apiKey: string; action: 'close' | 'reopen' },
): Promise<LifecycleChange> {
  return api<LifecycleChange>(config, {
    method: 'POST',
    path: `/services/${encodeURIComponent(args.serviceId)}/${args.action}`,
    apiKey: args.apiKey,
  });
}

/** One line per fact, for service-status and the lifecycle tools. */
export function describeLifecycle(lifecycle: ServiceLifecycle | null | undefined): string[] {
  if (lifecycle === undefined) return ['(not reported by this API version)'];
  if (lifecycle === null) return ['(not applicable: a reusable OFFER service has no open/completed/closed lifecycle)'];
  const lines = [`status           ${lifecycle.status}`];
  if (lifecycle.status !== 'open') {
    const why: Record<string, string> = {
      assigner: 'closed by its assigner',
      last_milestone: 'completed automatically: the last milestone of every relevant asset has an actual',
      child_services: 'completed automatically: every child service has ended',
    };
    if (lifecycle.endedAt) lines.push(`endedAt          ${lifecycle.endedAt}`);
    if (lifecycle.endReason) lines.push(`endReason        ${lifecycle.endReason} (${why[lifecycle.endReason] ?? 'see Heroes docs'})`);
    if (lifecycle.endedByTenantId !== null) lines.push(`endedByTenantId  ${lifecycle.endedByTenantId}`);
    lines.push('A closed service refuses new assets, child links and handshakes; only its assigner can reopen it.');
  }
  return lines;
}

/**
 * One read of everything human-meaningful on a service: strategy instances (+
 * current step), events, and every event's attachments — folded into a single
 * object. Replaces the strategies → events → per-event-attachments call chain
 * you'd otherwise run by hand.
 */
export async function fetchSnapshot(
  config: Config,
  apiKey: string,
  serviceId: string,
): Promise<ServiceSnapshot> {
  const strategiesRaw = await api<any>(config, {
    method: 'GET',
    path: `/services/${serviceId}/strategies`,
    apiKey,
  });
  const rawInstances: any[] = Array.isArray(strategiesRaw)
    ? strategiesRaw
    : (strategiesRaw?.instances ?? []);
  const instances: StrategyInstance[] = rawInstances.map((i) => ({
    id: i.id ?? i.instanceId,
    strategyKey: i.strategyKey ?? i.strategy?.strategyKey ?? 'HANDSHAKE',
    stepKey: i.currentStepKey ?? i.currentStep?.key ?? '—',
    startedAt: i.startedAt,
    completedAt: i.completedAt,
  }));

  const { items: eventsRaw } = await apiList<any>(config, {
    path: `/services/${serviceId}/events`,
    apiKey,
  });
  const events: ServiceEvent[] = eventsRaw.map((e) => ({
    id: e.id,
    name: e.name,
    source: e.source,
    eventType: e.eventType,
    loCode: e.loCode,
    createdAt: e.createdAt,
    eventAt: e.eventAt,
  }));

  const attachments: Attachment[] = [];
  for (const ev of events) {
    const attRaw = await api<any>(config, {
      method: 'GET',
      path: `/events/${ev.id}/attachments`,
      apiKey,
    });
    const list: any[] = attRaw?.attachments ?? (Array.isArray(attRaw) ? attRaw : []);
    for (const a of list) {
      attachments.push({
        id: a.id,
        eventId: a.eventId ?? ev.id,
        filename: a.originalFilename ?? a.filename ?? `attachment-${a.id}`,
        mimeType: a.mimeType,
        fileSize: a.fileSize,
        createdAt: a.createdAt,
      });
    }
  }

  return { instances, events, attachments };
}

// ---------------------------------------------------------------------------
// Answering an incoming request (accept / reject)
// ---------------------------------------------------------------------------

export type AnswerKind = 'accept' | 'reject';

export interface AnswerMove {
  strategyKey: string;
  /** The open step this answer is legal from. */
  fromStepKey: string;
  stepKey: string;
  /** Heroes refuses the step without `providerRef` when true. */
  providerRefRequired: boolean;
}

/**
 * The taker-side answers to a request this peer received, per strategy. Mirrors the registry in
 * logic-heroes `packages/services/src/journeys/strategies/registry.ts` (HANDSHAKE, DIRECT_ASSIGNMENT,
 * DIRECT_QUOTE) and the `providerRef` rules in `apps/api/src/modules/journeys/routes/events.ts`.
 * RFQ has its own tools (`quote-request.ts`, `accept-quotation.ts`) and is deliberately absent.
 */
export const STRATEGY_ANSWERS: Readonly<
  Record<string, { openStep: string; accept: AnswerMove; reject: AnswerMove }>
> = {
  HANDSHAKE: {
    openStep: 'INITIATED',
    accept: { strategyKey: 'HANDSHAKE', fromStepKey: 'INITIATED', stepKey: 'ACCEPTED', providerRefRequired: true },
    reject: { strategyKey: 'HANDSHAKE', fromStepKey: 'INITIATED', stepKey: 'REJECTED', providerRefRequired: false },
  },
  DIRECT_ASSIGNMENT: {
    openStep: 'ASSIGNED',
    accept: { strategyKey: 'DIRECT_ASSIGNMENT', fromStepKey: 'ASSIGNED', stepKey: 'CONFIRMED', providerRefRequired: true },
    reject: { strategyKey: 'DIRECT_ASSIGNMENT', fromStepKey: 'ASSIGNED', stepKey: 'DECLINED', providerRefRequired: false },
  },
  DIRECT_QUOTE: {
    openStep: 'QUOTED',
    accept: { strategyKey: 'DIRECT_QUOTE', fromStepKey: 'QUOTED', stepKey: 'ACCEPTED', providerRefRequired: false },
    reject: { strategyKey: 'DIRECT_QUOTE', fromStepKey: 'QUOTED', stepKey: 'REJECTED', providerRefRequired: false },
  },
};

/**
 * Read the service's strategy instances and pick the legal accept/reject step for the one that is open.
 * Fails before any write when nothing is open, when the open strategy is not one this answer covers,
 * or when it has moved past the step an answer is legal from. `expectStrategy` turns a mismatch into a
 * refusal instead of silently answering a different kind of request.
 */
export async function resolveStrategyAnswer(
  config: Config,
  args: { serviceId: string; apiKey: string; kind: AnswerKind; expectStrategy?: string },
): Promise<AnswerMove> {
  const raw = await api<any>(config, {
    method: 'GET',
    path: `/services/${args.serviceId}/strategies`,
    apiKey: args.apiKey,
  });
  const list: any[] = Array.isArray(raw) ? raw : (raw?.instances ?? []);
  const open = list.filter((i) => i && (i.completedAt === null || i.completedAt === undefined));
  const describe = (i: any) => `${i.strategyKey ?? '?'}/${i.currentStepKey ?? i.stepKey ?? '?'}`;

  if (open.length === 0) {
    throw new Error(
      `Service ${args.serviceId} has no open strategy instance to ${args.kind}. ` +
        'Run service-status.ts to see its history.',
    );
  }
  if (open.length > 1) {
    throw new Error(
      `Service ${args.serviceId} has ${open.length} open strategy instances (${open.map(describe).join(', ')}); ` +
        'Heroes allows one. Run service-status.ts and stop.',
    );
  }
  const instance = open[0];
  const strategyKey = String(instance.strategyKey ?? '');
  const stepKey = String(instance.currentStepKey ?? instance.stepKey ?? '');

  if (args.expectStrategy && args.expectStrategy !== strategyKey) {
    throw new Error(
      `Service ${args.serviceId} has an open ${describe(instance)} instance, not ${args.expectStrategy}. Nothing was sent.`,
    );
  }
  const answers = STRATEGY_ANSWERS[strategyKey];
  if (!answers) {
    const rfqHint =
      strategyKey === 'RFQ'
        ? ' RFQ is answered with quote-request.ts, counter-quotation.ts, or accept-quotation.ts.'
        : '';
    throw new Error(
      `Service ${args.serviceId} has an open ${describe(instance)} instance. ` +
        `accept/reject covers ${Object.keys(STRATEGY_ANSWERS).join(', ')}.${rfqHint}`,
    );
  }
  if (stepKey !== answers.openStep) {
    throw new Error(
      `Service ${args.serviceId} is at ${strategyKey}/${stepKey}; an answer is legal only from ` +
        `${strategyKey}/${answers.openStep}. Nothing was sent.`,
    );
  }
  return answers[args.kind];
}

/** Resolve a short-lived CDN download URL for an attachment. */
export async function attachmentDownloadUrl(
  config: Config,
  apiKey: string,
  attachmentId: number,
): Promise<string> {
  const data = await api<any>(config, {
    method: 'GET',
    path: `/events/attachments/${attachmentId}/download-url`,
    apiKey,
  });
  const url = data?.url ?? data;
  if (typeof url !== 'string') {
    throw new Error(`No download URL returned for attachment ${attachmentId}`);
  }
  return url;
}

/** Download an attachment's bytes into `dir`, returning the written file path. */
export async function downloadAttachment(
  config: Config,
  apiKey: string,
  att: Attachment,
  dir: string,
): Promise<string> {
  const url = await attachmentDownloadUrl(config, apiKey, att.id);
  const res = await fetch(url);
  if (!res.ok) {
    throw new ApiError(res.status, `Download failed for ${att.filename}: ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  mkdirSync(dir, { recursive: true });
  const path = join(dir, att.filename);
  writeFileSync(path, buf);
  return path;
}

/** Sleep helper for polling loops. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// CSV adapter primitives
// ---------------------------------------------------------------------------

/** Strict CSV parser: handles quoted fields, escaped `""`, embedded commas/newlines. */
export function parseCsv(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // strip BOM
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let quotedFieldClosed = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          quotedFieldClosed = true;
        }
      } else field += c;
    } else if (quotedFieldClosed) {
      if (c === ',') {
        row.push(field);
        field = '';
        quotedFieldClosed = false;
      } else if (c === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
        quotedFieldClosed = false;
      } else if (c !== '\r') {
        throw new Error('CSV contains a character after a closing quote');
      }
    } else if (c === '"') {
      if (field !== '') throw new Error('CSV contains a quote inside an unquoted field');
      inQuotes = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (c !== '\r') {
      field += c;
    }
  }
  if (inQuotes) throw new Error('CSV contains an unterminated quoted field');
  if (field !== '' || row.length > 0 || quotedFieldClosed) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function csvCell(v: string): string {
  const s = v ?? '';
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** Serialize rows to CSV text (trailing newline). */
export function stringifyCsv(rows: string[][]): string {
  return rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}

/** Parse CSV using the first row as the header, yielding one object per data row. */
export function csvToObjects(text: string): Record<string, string>[] {
  const rows = parseCsv(text);
  if (rows.length === 0) return [];
  const header = rows[0].map((h) => h.trim());
  if (header.some((name) => !name)) throw new Error('CSV contains an empty header');
  if (new Set(header).size !== header.length) throw new Error('CSV contains duplicate headers');
  return rows
    .slice(1)
    .map((row, index) => ({ row, rowNumber: index + 2 }))
    .filter(({ row }) => row.some((cell) => (cell ?? '').trim() !== ''))
    .map(({ row, rowNumber }) => {
      if (row.slice(header.length).some((value) => value.trim() !== '')) {
        throw new Error(`CSV row ${rowNumber} has non-empty columns beyond its header`);
      }
      return Object.fromEntries(header.map((h, i) => [h, row[i] ?? '']));
    });
}

/** Serialize objects to CSV in a fixed column order. */
export function objectsToCsv(objs: Record<string, unknown>[], columns: string[]): string {
  const rows = [columns, ...objs.map((o) => columns.map((c) => String(o[c] ?? '')))];
  return stringifyCsv(rows);
}

// ---------------------------------------------------------------------------
// CLI argument parsing & output
// ---------------------------------------------------------------------------

export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

/** Tiny arg parser: `--key value`, `--flag`, and positionals. */
export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

export function flagString(flags: ParsedArgs['flags'], key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' ? v : undefined;
}

/**
 * Collect every `--key value` occurrence in order. Repeatable flags such as
 * `--collaborator` and `--tenant-key` need this; `parseArgs` keeps last-wins.
 */
export function flagValues(argv: string[], key: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== `--${key}`) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`--${key} requires a value`);
    }
    values.push(next);
    i++;
  }
  return values;
}

/** Wrap a command's main(): load config, run, and print errors cleanly. */
export async function run(main: (config: Config) => Promise<void>): Promise<void> {
  try {
    await main(loadConfig());
  } catch (err) {
    if (err instanceof ApiError) {
      console.error(`\n✖ ${err.message}`);
    } else if (err instanceof Error) {
      console.error(`\n✖ ${err.message}`);
    } else {
      console.error('\n✖ Unexpected error:', err);
    }
    process.exit(1);
  }
}

export function heading(text: string): void {
  console.log(`\n\x1b[1m${text}\x1b[0m`);
}

export function kv(label: string, value: unknown): void {
  console.log(`  ${label.padEnd(16)} ${value}`);
}

// ---------------------------------------------------------------------------
// Ending an RFQ (reject / cancel / withdraw)
// ---------------------------------------------------------------------------

export type RfqEnd = 'reject' | 'cancel' | 'withdraw';

export interface RfqEndMove {
  stepKey: 'REJECTED' | 'CANCELLED' | 'WITHDRAWN';
  /** Who Heroes lets record this step. Enforced server-side; shown so a refusal is understandable. */
  actor: 'provider' | 'requester';
  /** The RFQ steps this ending is legal from. */
  from: readonly string[];
}

/**
 * The tenant-recordable RFQ endings. Mirrors the RFQ transitions in logic-heroes
 * `packages/services/src/journeys/strategies/registry.ts` and the actor rule in
 * `packages/services/src/journeys/services/events.service.ts` (`STRATEGY_EVENT_POLICIES.RFQ.pickActor`:
 * the provider records QUOTED / WITHDRAWN / REJECTED, the requester COUNTERED / ACCEPTED / CANCELLED).
 * EXPIRED is system-only (`isBlockedTenantStep`) and is deliberately absent.
 */
export const RFQ_END_MOVES: Readonly<Record<RfqEnd, RfqEndMove>> = {
  reject: { stepKey: 'REJECTED', actor: 'provider', from: ['REQUESTED', 'QUOTED', 'COUNTERED'] },
  cancel: { stepKey: 'CANCELLED', actor: 'requester', from: ['REQUESTED', 'QUOTED', 'COUNTERED'] },
  withdraw: { stepKey: 'WITHDRAWN', actor: 'provider', from: ['QUOTED', 'COUNTERED'] },
};

/**
 * Read the service's open RFQ instance and check the ending is reachable from its current step.
 * Fails before any write when no RFQ is open, more than one instance is open, or the RFQ is at a step
 * the ending cannot be recorded from.
 */
export async function resolveRfqEnd(
  config: Config,
  args: { serviceId: string; apiKey: string; end: RfqEnd },
): Promise<RfqEndMove & { fromStepKey: string }> {
  const move = RFQ_END_MOVES[args.end];
  const raw = await api<any>(config, {
    method: 'GET',
    path: `/services/${args.serviceId}/strategies`,
    apiKey: args.apiKey,
  });
  const list: any[] = Array.isArray(raw) ? raw : (raw?.instances ?? []);
  const open = list.filter((i) => i && (i.completedAt === null || i.completedAt === undefined));
  const describe = (i: any) => `${i.strategyKey ?? '?'}/${i.currentStepKey ?? i.stepKey ?? '?'}`;

  if (open.length === 0) {
    throw new Error(
      `Service ${args.serviceId} has no open strategy instance to ${args.end}. Run service-status.ts to see its history.`,
    );
  }
  if (open.length > 1) {
    throw new Error(
      `Service ${args.serviceId} has ${open.length} open strategy instances (${open.map(describe).join(', ')}); ` +
        'Heroes allows one. Run service-status.ts and stop.',
    );
  }
  const instance = open[0];
  if (instance.strategyKey !== 'RFQ') {
    throw new Error(
      `Service ${args.serviceId} has an open ${describe(instance)} instance, not an RFQ. ` +
        'Use accept-strategy.ts / reject-strategy.ts for HANDSHAKE, DIRECT_ASSIGNMENT and DIRECT_QUOTE. Nothing was sent.',
    );
  }
  const fromStepKey = String(instance.currentStepKey ?? instance.stepKey ?? '');
  if (!move.from.includes(fromStepKey)) {
    throw new Error(
      `RFQ on service ${args.serviceId} is at ${fromStepKey}; ${args.end} (${move.stepKey}) is legal only from ` +
        `${move.from.join(', ')}. Nothing was sent.`,
    );
  }
  return { ...move, fromStepKey };
}

// ---------------------------------------------------------------------------
// Atomic shipment creation (journey + service + opening strategy in one call)
// ---------------------------------------------------------------------------

/** Strategies `POST /journeys/arrange-shipment` can open (logic-heroes `ARRANGE_SHIPMENT_STRATEGY_KEYS`). */
export const ARRANGE_SHIPMENT_STRATEGIES = ['HANDSHAKE', 'DIRECT_ASSIGNMENT'] as const;
export type ArrangeShipmentStrategy = (typeof ARRANGE_SHIPMENT_STRATEGIES)[number];

export interface ArrangedShipment {
  journeyId: string;
  serviceId: string;
  strategyKey: string;
  stepKey: string;
  strategyInstanceId: string;
  eventId: number;
  /** The company named in the request: the assignee on a forward request, the assigner on a reverse one. */
  targetTenantKey: string;
}

/**
 * Create a SHIPMENT journey, one service, and open HANDSHAKE or DIRECT_ASSIGNMENT on it, in one transaction.
 * Source: logic-heroes `apps/api/src/modules/journeys/routes/arrange-shipment.ts`. If any part is refused,
 * nothing is created and nothing is charged; the refusal carries `details.part` (journey | service | strategy).
 *
 * `role: 'assignee'` is a reverse request: the caller does the service and the target, as assigner, confirms.
 * `eventAt` is sent only when given, so a rerun with the same `idempotencyKey` has the same body and Heroes
 * replays the original 201. Only text up to 8 KB rides inline; anything else is uploaded after creation, and
 * that upload is skipped on a replay.
 */
export async function arrangeShipment(
  config: Config,
  args: {
    apiKey: string;
    serviceKey: string;
    carriage?: Record<string, unknown>;
    strategyKey: ArrangeShipmentStrategy;
    targetTenantKey: string;
    role?: 'assigner' | 'assignee';
    name: string;
    loCode?: string;
    eventAt?: string;
    payload?: Payload;
    idempotencyKey?: string;
  },
): Promise<{ result: ArrangedShipment; meta: ResponseMeta; attachmentMode: CreatedEvent['attachmentMode'] }> {
  const inlineFields = args.payload ? inlinePayloadFields(args.payload) : undefined;
  const body = {
    service: { serviceKey: args.serviceKey, ...(args.carriage ? { carriage: args.carriage } : {}) },
    strategy: {
      strategyKey: args.strategyKey,
      targetTenantKey: args.targetTenantKey,
      ...(args.role ? { role: args.role } : {}),
      name: args.name,
      ...(args.loCode ? { loCode: args.loCode } : {}),
      ...(args.eventAt ? { eventAt: args.eventAt } : {}),
      ...(inlineFields ?? {}),
    },
  };

  let response: { data: ArrangedShipment; meta: ResponseMeta };
  try {
    response = await apiWithMeta<ArrangedShipment>(config, {
      method: 'POST',
      path: '/journeys/arrange-shipment',
      apiKey: args.apiKey,
      body,
      idempotencyKey: args.idempotencyKey,
    });
  } catch (error) {
    const part = refusedPart(error);
    if (error instanceof ApiError && part) {
      throw new ApiError(
        error.status,
        `${error.message}\n  Refused at the ${part} part. The arrangement is atomic: no journey, service or event was ` +
          'created and nothing was charged.',
        error.body,
        error.retryAfterSeconds,
      );
    }
    throw error;
  }
  const { data: result, meta } = response;
  reportMeta(meta, 'shipment');

  let attachmentMode: CreatedEvent['attachmentMode'] = args.payload ? 'inline' : 'none';
  if (args.payload && !inlineFields) {
    if (meta.replayed) {
      console.log(replaySkippedUploadNotice(result.eventId));
      attachmentMode = 'skipped-replay';
    } else {
      await uploadAttachment(config, args.apiKey, result.eventId, args.payload);
      attachmentMode = 'multipart';
    }
  }
  return { result, meta, attachmentMode };
}

/** The `details.part` an arrange-shipment or arrange-offer refusal names, when it does. */
export function refusedPart(error: unknown): 'journey' | 'service' | 'relationships' | 'strategy' | undefined {
  const part = refusalDetails(error)?.part;
  return part === 'journey' || part === 'service' || part === 'relationships' || part === 'strategy' ? part : undefined;
}

/** The `details.index` of the refused service in an arrange-offer refusal, when it names one. */
export function refusedIndex(error: unknown): number | undefined {
  const index = refusalDetails(error)?.index;
  return typeof index === 'number' && Number.isInteger(index) && index >= 0 ? index : undefined;
}

function refusalDetails(error: unknown): { part?: unknown; index?: unknown } | undefined {
  if (!(error instanceof ApiError) || !error.body || typeof error.body !== 'object') return undefined;
  const body = error.body as any;
  const details = body?.error?.details ?? body?.details;
  return details && typeof details === 'object' ? details : undefined;
}

// ---------------------------------------------------------------------------
// Atomic offer creation (journey + services in one call)
// ---------------------------------------------------------------------------

export interface ArrangedOffer {
  journeyId: string;
  ownerTenantKey?: string;
  /** One row per requested service, in request order; `instanceKey` echoes the caller's own key. */
  services: { index: number; instanceKey?: string; serviceId: string }[];
  advanced?: unknown[];
  skipped?: unknown[];
  relationships?: unknown[];
  replayed?: boolean;
}

/**
 * Create an OFFER journey and its services in one transaction.
 * Source: logic-heroes `apps/api/src/modules/journeys/routes/arrange-offer.ts` (`POST /journeys/arrange-offer`).
 * If any part is refused, nothing is created and nothing is charged; the refusal carries `details.part`
 * (journey | service | relationships | strategy) and, for a service, `details.index`.
 *
 * `body` is sent as given. `idempotencyKey` makes a rerun with the same key and body return the original 201 and
 * create nothing; the refusal message says which part was refused and that nothing was created. Printing the
 * credits and replay lines (`reportMeta`) is left to the caller, so a `--json` run keeps stdout clean.
 */
export async function arrangeOffer(
  config: Config,
  args: { apiKey: string; body: Record<string, unknown>; idempotencyKey?: string },
): Promise<{ result: ArrangedOffer; meta: ResponseMeta }> {
  let response: { data: ArrangedOffer; meta: ResponseMeta };
  try {
    response = await apiWithMeta<ArrangedOffer>(config, {
      method: 'POST',
      path: '/journeys/arrange-offer',
      apiKey: args.apiKey,
      body: args.body,
      idempotencyKey: args.idempotencyKey,
    });
  } catch (error) {
    const part = refusedPart(error);
    if (error instanceof ApiError && part) {
      const index = refusedIndex(error);
      throw new ApiError(
        error.status,
        `${error.message}\n  Refused at the ${part} part${index === undefined ? '' : ` (services[${index}])`}. ` +
          'The arrangement is atomic: no journey or service was created and nothing was charged.',
        error.body,
        error.retryAfterSeconds,
      );
    }
    throw error;
  }
  return { result: response.data, meta: response.meta };
}
