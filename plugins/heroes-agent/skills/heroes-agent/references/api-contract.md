# Heroes API contract: credits, rate limits, size limits, idempotency

Sources, all in logic-heroes: `apps/api/src/lib/middleware/meter.ts`, `rate-limit.ts`, `body-limit.ts` and `docs/usage-credits/request-path.md`. The bundled tools handle these in `heroes-tools/lib.ts`. No tool retries a request by itself.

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
