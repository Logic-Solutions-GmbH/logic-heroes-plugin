# Heroes API contract: credits, rate limits, size limits, idempotency

Sources, all in logic-heroes: `apps/api/src/lib/middleware/meter.ts`, `rate-limit.ts`, `body-limit.ts` and `docs/usage-credits/request-path.md`. The bundled tools handle these in `heroes-tools/lib.ts`. No tool retries a request by itself.

**Checked against Heroes API 0.1.348** (OpenAPI `info.version`, logic-heroes commit `78075e7a`). The API publishes its version at `https://api.logicheroes.network/openapi`; when it moves on, re-check the sections below before trusting them.

## Failures and what to do

| Status / code | Meaning | What the tool prints | What the agent does |
| --- | --- | --- | --- |
| 402 `PAYMENT_REQUIRED`, `BALANCE_NEGATIVE`, `PRICE_UNAVAILABLE` | The account cannot pay for this request (or the meter has no price). Heroes did not run or charge it. | The refusal, `balanceCredits` and `estimatedCredits` when sent, and "retrying will not help". | Stop and tell the human. A billing administrator must settle the account. Do not loop. |
| 429 `RATE_LIMIT_EXCEEDED` | Too many requests. | The wait in seconds, from `X-RateLimit-Reset` (epoch seconds), else `details.retryAfter`. `ApiError.retryAfterSeconds` carries it. | Wait that long, then rerun once. Do not poll `service-status.ts` or `watch-service.ts` more often than their interval. |
| 413 `PAYLOAD_TOO_LARGE` | Body above the limit (`details.maxBytes`; 20 MiB JSON, 50 MiB attachments today). Enforced only once the API turns `body-limit` enforcement on. | The limit and "nothing was recorded". Applies to the multipart upload too. | Shrink or split the payload. |
| 409 `IDEMPOTENCY_CONFLICT` | The `Idempotency-Key` was used with a different path or body. | A hint to use a new key. | Use a new key for a different request. |
| 409 `IDEMPOTENCY_IN_PROGRESS` | A request with this key is still running (2-minute lease). | A hint to wait. | Wait, then rerun with the same key and body, or run `service-status.ts` first. |
| 503 `IDEMPOTENCY_UNAVAILABLE` | Heroes could not check the key and did not run the request. | A hint that a rerun is safe. | Rerun. |
| 422 on `Idempotency-Key` | Key longer than 128 characters. | Never sent: the tool refuses first. | n/a |

## Credits headers

Metered responses carry `X-Credits-Charged`, `X-Credits-Status`, `X-Credits-Balance`, `X-Credits-Mode`, `X-Usage-Event-Id`, `X-Meter-Key` and, when versioned, `X-Meter-Version`. Heroes sends them only for accounts whose credits are visible, so **absence means "not reported", not "free"**. When present on an event write, the tool prints one line, for example `credits  0 credits charged (free) balance 1200 [events.create]`. `parseResponseMeta` and `apiWithMeta` in `lib.ts` expose them to other tools.

## Making a write safe to rerun

A write whose response is lost (timeout, dropped connection) cannot be told from one that failed. Heroes honours an `Idempotency-Key` header on `POST /services/{id}/events`, the batch advance, and `arrange-offer`/`arrange-shipment`: a repeat with the same key and the same path and body returns the stored response with `Idempotent-Replayed: true`, charges nothing, and writes nothing.

The bundled move tools `quote-request.ts`, `counter-quotation.ts`, `accept-quotation.ts`, `accept-strategy.ts`, `reject-strategy.ts` and `end-quotation.ts` accept:

```text
--idempotency-key <key> --event-at <ISO-8601 instant with Z or offset>
```

- The key is 1-128 printable ASCII characters without spaces. Use one per intended move, for example `<service-id>-counter-1`.
- `--event-at` is required with a key, because the body is hashed and `eventAt` is part of it. Pick it once, for example `2026-11-28T09:30:00Z`, and repeat both flags exactly on a rerun. A different timestamp is a different body and gets 409 `IDEMPOTENCY_CONFLICT`.
- On a replay the tool says so (`replayed`) and does **not** repeat a multipart upload: the first run may or may not have finished it. Check `service-status.ts` for the event, and run `upload-attachment.ts <event-id> <folder>` if its attachment is missing. Small inline text payloads travel inside the event and need no follow-up.
- Tools that create a journey or service first (`request-quotation.ts`, `create-shipment.ts`, `compose-offer.ts`) do not take a key; their recovery is `--journey-id` as documented in the README.

## Paged lists

List endpoints serve at most 500 rows per page (`LIST_PAGE_MAX`) and report the page in `pagination` (`limit`, `offset`, `total`, `nextOffset`): in `meta.pagination` for bare-array lists such as `GET /services/{id}/events`, and in `data.pagination` for object lists such as `GET /services`. Today Heroes still answers a request without `limit` in full; a later release enforces the cap, at which point an unpaged read would silently return only the first page. `apiList()` in `lib.ts` therefore always sends `limit=500&offset=N` and follows `nextOffset` until it is null. `service-status.ts` and `watch-service.ts` read events this way, so a service with more than 500 events is read completely.

- A response with no pagination at all is taken as the whole list (an endpoint that does not page).
- A `nextOffset` that does not advance is an error, never a loop. A hard stop applies at 1000 pages.
- `GET /services/requests` (used by `list-requests.ts`) is not paged by Heroes, so that tool is unchanged. Per-event attachment lists and `GET /services/{id}/strategies` are not paged either.
- A caller that needs a reduced page can still use `api()` with its own `limit`/`offset` query.

## API key permissions per tool

A key carries CRUD bits per scope (logic-heroes `packages/permissions/src/policies.ts`, `POLICIES.apiKeys`). `read` covers both `GET` of one row and a list. A missing bit is a 403 on the first call, so give the peer's key what its tools need. The permissions each route checks are declared on the route (`apiKeyAuthMiddleware`) in `apps/api/src/modules/**/routes`.

| Tool | Heroes calls | Key needs |
| --- | --- | --- |
| `list-requests.ts` | `GET /services/requests` | `services.read` |
| `service-status.ts` | service, manifest, events, strategies, attachments, download URLs | `services.read`, `events.read` |
| `watch-service.ts` | events, strategies, attachments, download URLs | `events.read` |
| `service-capabilities.ts` | `GET /services/{id}/capabilities`, `.../strategies/{key}/capabilities` | `services.read`, `events.read` |
| `quote-request.ts`, `counter-quotation.ts`, `accept-quotation.ts` | `POST /services/{id}/events` | `events.create` |
| `accept-strategy.ts`, `reject-strategy.ts`, `end-quotation.ts` | `GET /services/{id}/strategies`, then `POST .../events` | `events.read`, `events.create` |
| `upload-attachment.ts`, and any `--attach` | `POST /events/attachments` | `events.update` |
| `request-quotation.ts` | journey, service, first event; releases a journey it made on failure | `journey.create`, `services.create`, `events.create`, `journey.delete` |
| `create-shipment.ts` | the same three writes; `--collaborator` adds one more | `journey.create`, `services.create`, `events.create`, `journey.delete`, plus `services.update` for `--collaborator` |
| `create-shipment.ts --atomic` | `POST /journeys/arrange-shipment` | `journey.create`, `services.create`, `events.create` (all three, together), plus `services.update` for `--collaborator` |
| `compose-offer.ts` | journey, services, quote advance, document upload, `GET /catalog/services`, `GET /tenants/by-provider-code`; releases what it made on a definitive refusal | `journey.create`, `services.create`, `events.create`, `events.update`, `catalog.read`, `tenants.read` (provider-code issuers), `services.delete` and `journey.delete` (release) |
| `compose-offer.ts --journey-id` | the above, plus `GET /journeys/{id}` and `GET /journeys/{id}/services` | add `journey.read`, `services.read` |
| `compose-offer.ts --atomic` | `POST /journeys/arrange-offer`, a read-back of each service, then the quote advance | `journey.create`, `services.create`, **`journey.update`**, `events.create` (all four, together), plus `services.read`, `events.update`, `catalog.read`, `tenants.read`, and `services.delete` and `journey.delete` for a release |
| `add-service-collaborator.ts`, `close-service.ts`, `reopen-service.ts` | `POST /services/{id}/collaborators`, `/close`, `/reopen` | `services.update` |
| `link-service-assets.ts` | `POST /assets`, `GET /assets/{ref}`, the service manifest | `assets.create`, `assets.read`, `services.read`, `services.update` |
| `asset-status.ts` | `GET /assets/{ref}`, service, manifest | `assets.read`, `services.read` |
| `sync-rate-catalog.ts` and the rate-book tools | `GET /catalog/services`, `GET /strategies/templates`, and the vocabulary catalogs | `catalog.read`, `events.read` |

Three things this table makes easy to miss:

- **`arrange-*` need the union of what they wrap.** `arrange-offer` declares `journey.create`, `services.create`, `journey.update` and `events.create` for every call, even an offer with no relationships, so a key that can compose an offer step by step may still get a 403 from `--atomic` for lack of `journey.update`.
- **The vocabulary catalogs ask for no permission,** only a valid key: `GET /catalog/asset-types`, `/asset-subtypes`, `/reference-types`, `/location-roles`, `/timeframe-kinds`, `GET /locodes/{code}` and `GET /tenants/discover`. `GET /catalog/services` is the exception (`catalog.read`).
- **A release needs delete.** The cleanup after a refused step uses `DELETE /services/{id}` (`services.delete`) and `DELETE /journeys/{id}` (`journey.delete`). Without them a failed run cannot release what it made and exits `10` instead of its own code.

Tenant admin, API-key management, webhooks and billing live under other scopes and are not used by any tool here.

## One-call arrangements

`POST /journeys/arrange-shipment` and `POST /journeys/arrange-offer` make the same writes as their separate calls in one transaction, charged exactly as those calls are: if any part is refused, nothing is created and nothing is charged. A refusal carries `details.part` (`journey`, `service`, `relationships` or `strategy`) and, for a refused service, `details.index`; the tools print both. Both honour `Idempotency-Key`. See `handshake.md` (`create-shipment.ts --atomic`) and `offer.md` (`compose-offer.ts --atomic`). Both remain opt-in: the stepwise tools and their exit codes are unchanged.

## Routes outside the published spec

Two routes the plugin depends on are **not in the published OpenAPI document** (0.1.348 lists neither): `GET /tenants/discover` (an exact `tenantKey` check for any valid key) and `GET /tenants/by-provider-code/{type}/{code}` (SCAC and similar codes, `tenants.read`). Both exist and work, but a route that is not in the spec can change without a version note. `compose-offer.ts` treats a `404` from the second as "not enrolled" and stops with `issuer_not_in_network` (exit `5`); any other failure is surfaced, never guessed around. If either route changes, the symptom is a `404` or `403` on the first resolution step, before anything is written.

## Out of scope on purpose

The plugin is a local, polling, tenant-scoped negotiation agent with no public endpoint. It does not use: webhooks (they need a public receiver), visibility and tracking subscriptions, trips and coordinates, journey groups, tenant, API-key and organisation administration, billing administration, or `POST /journeys/{id}/instantiate`. `GET /services/requests` still does not list RFQ strategies, so an RFQ reaches a provider by the service id handed over out of band.
