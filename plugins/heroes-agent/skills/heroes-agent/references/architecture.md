# Architecture and invariants

The agent interprets deposited documents, derives a legal move from a railway, and drives deterministic TypeScript scripts. Heroes remains the system of record. The peer workspace holds identity/configuration, intake channels, processed deposits, local rate inputs, and downloaded attachments.

The rate-contract module is the interface for local pricing. The Heroes catalog adapter supplies controlled vocabulary. CSV import and export are adapters. Deterministic discovery returns one approved current rule or an explicit unsafe state. It never ranks applicable rules by price.

One peer workspace must never contain credentials for multiple tenants. `self/.env` deliberately wins over root `.env` and inherited shell values. Do not centralize credentials across peers.

The runtime uses Node's filesystem APIs and HTTPS `fetch`; no MCP server is needed for local Codex, Claude Code, or Cursor agents. Full ChatGPT web parity would require a hosted MCP service, durable storage/intake redesign, and user-scoped authentication such as OAuth. That is a separate public API and is not implemented here.

Watcher correctness depends on comparing both strategy steps and attachment IDs. Heroes step transitions and attachment uploads are separate API operations, so a step-only watcher can miss a later document.

Heroes publishes two capability read models, and `service-capabilities.ts` is the plugin's only reader of them: `GET /services/{id}/capabilities` (operational actions; 404 means unknown or no capability, 403 `SERVICE_CAPABILITY_DENIED` means denied) and `GET /services/{id}/strategies/{key}/capabilities` (the steps the caller may record now, with `requires` of `targetTenantKey` and/or `providerRef`). Both are computed from the same registry graph and actor policy the events endpoint enforces, so the plugin does not duplicate that logic to answer "whose move is it". They are advisory: the event write decides under its lock, so every move tool must still handle a 4xx. Both calls are metered.
