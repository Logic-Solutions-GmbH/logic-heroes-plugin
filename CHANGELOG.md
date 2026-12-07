# Changelog

All notable changes to the Heroes Agent plugin. The three platform manifests, the Claude catalog and the tool package carry one version, and `plugins/heroes-agent/scripts/validate-portability.mjs` enforces it. Entries cite the pull request.

## 1.1.0

Brings the plugin up to Logic Heroes API 0.1.348. Everything new is **opt-in or additive**: the stepwise tools, their flags and their exit codes behave as in 1.0.0 unless a flag below is passed.

### Added

- **`create-shipment.ts --atomic`** (#89): one `POST /journeys/arrange-shipment` instead of three writes. All or nothing, with `--role assigner|assignee` (a reverse request), `--strategy HANDSHAKE|DIRECT_ASSIGNMENT` and `--idempotency-key` for a safe rerun.
- **`compose-offer.ts --atomic [--idempotency-key K]`** (#90 preview with `--dry-run`, #91 writes): the journey and all services in one `POST /journeys/arrange-offer` (at most 50). A refused arrangement leaves nothing to release; a lost answer is safe to rerun with the same key. The quote step stays its own call.
- **Offer services carry more** (#92): `planned_transit` timeframes scoped to a leg (`fromSequence` / `toSequence`), `relativeTimeframes` (timing relative to the shipment's own dates), and `fulfilled_by` `relationships` to an existing service. Heroes' own checks run before the first request.
- **`end-quotation.ts`** (#83): RFQ reject and withdraw (provider) and cancel (requester). Accepts `--idempotency-key` and `--event-at` (#86).
- **`service-capabilities.ts`** (#84): what the tenant may do on a service now, before trying it.
- **`close-service.ts`, `reopen-service.ts`** (#88): the assigner's lifecycle moves. `service-status.ts` shows the lifecycle, and `409 SERVICE_CLOSED` is explained instead of retried.
- **Answering by strategy** (#82): `accept-strategy.ts` and `reject-strategy.ts` read the open instance and send the legal step for HANDSHAKE, DIRECT_ASSIGNMENT (confirm / decline) or DIRECT_QUOTE, with `--strategy` as an assertion. `list-requests.ts` no longer calls everything a HANDSHAKE.
- **Credits, idempotency and throttling** (#85): credits headers are printed when sent; `--idempotency-key` and `--event-at` on the move tools; clear 402, 429 (with the wait) and 413 messages. See `references/api-contract.md`.
- **GitHub Actions** (#81): `setup-tools.mjs --check` on Node 18 and 22 and `validate-portability.mjs` on every pull request and push to main.
- **API-key permissions per tool**, tenant-discovery routes outside the published spec, and the out-of-scope list, in `references/api-contract.md`.

### Changed

- Reads of services send `X-Heroes-Location-Format: google_v1`, and a `409 location_format_unsupported` is explained (#80).
- List reads follow `pagination.nextOffset` with `limit=500`, so a service with more than 500 events is read completely (#87).
- References re-checked against API 0.1.348: `assets.md` and the version notes in `lib.ts`.

### Upgrading from 1.0.0

Nothing to change. Reinstall or update the plugin; peer workspaces and `self/.env` are untouched. Keys that use `compose-offer.ts --atomic` need `journey.update` as well as `journey.create`.

## 1.0.0

First public release: HANDSHAKE, solicited one-to-one RFQ, filing a held quote as an OFFER, the local rate book, shipment assets, canonical service keys, carriage declarations and the ServiceRequest v3 contract.
