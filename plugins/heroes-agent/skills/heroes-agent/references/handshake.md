# HANDSHAKE railway

```text
INITIATED -> ACCEPTED
          -> REJECTED
          -> EXPIRED
```

| Step | Actor | Required value | Bundled tool |
| --- | --- | --- | --- |
| INITIATED | maker | `targetTenantKey` | `create-shipment.ts <payload-folder> --target example-taker --service-key <chosen-key> [--carriage <json-file>] [--collaborator example-collaborator]` |
| (after HANDSHAKE) | maker | `collaboratorTenantKey` | `add-service-collaborator.ts <service-id> --tenant-key example-collaborator` |
| ACCEPTED | named taker | `providerRef` | `accept-strategy.ts <service-id> --provider-ref <ref> [payload-folder]` |
| REJECTED | named taker | none | `reject-strategy.ts <service-id> [--reason <text>]` |

### One-call creation and reverse requests

`create-shipment.ts ... --atomic` replaces the three writes (journey, service, opening event) with one `POST /journeys/arrange-shipment`. It is a single transaction: if any part is refused, **nothing is created and nothing is charged**, and the error names the part (`journey`, `service` or `strategy`). There is no journey to release or resume, so `--atomic` cannot be combined with `--journey-id`. The stepwise path stays the default and keeps its `--journey-id` recovery.

Only `--atomic` offers:

| Flag | Effect |
| --- | --- |
| `--role assignee` | A **reverse** request. You do the service, and the target, as assigner, is asked to confirm. The target answers with the same `accept-strategy.ts` / `reject-strategy.ts`. Default `assigner`: you hand the service out. |
| `--strategy DIRECT_ASSIGNMENT` | Open DIRECT_ASSIGNMENT (the target confirms or declines) instead of HANDSHAKE. These are the only two strategies the endpoint opens. |
| `--idempotency-key <key>` | A rerun with the same key and arguments replays the original result (`replayed`) and creates nothing. Without `--event-at` the body carries no timestamp, so the rerun is identical. A multipart payload is not re-uploaded on a replay; check `service-status.ts`, then use `upload-attachment.ts` if it is missing. |
| `--event-at <ISO-8601 with Z/offset>` | Pin the opening event time. Optional; Heroes uses the time of the call otherwise. |

Small text payloads (up to 8 KB) ride inside the call. Anything larger or binary is uploaded to the returned event right afterwards; that one step is not part of the transaction. Collaborators are added after creation exactly as on the stepwise path. RFQ and DIRECT_QUOTE are not opened by this endpoint: use `request-quotation.ts` and `compose-offer.ts`.

`accept-strategy.ts` and `reject-strategy.ts` read the service's open strategy instance first and post the step that is legal for it, so the same two commands answer every request `list-requests.ts` shows:

| Open instance | `accept-strategy.ts` posts | `reject-strategy.ts` posts | `--provider-ref` on accept |
| --- | --- | --- | --- |
| HANDSHAKE at INITIATED | ACCEPTED | REJECTED | required |
| DIRECT_ASSIGNMENT at ASSIGNED | CONFIRMED | DECLINED | required |
| DIRECT_QUOTE at QUOTED | ACCEPTED | REJECTED | optional |

Nothing is sent when no instance is open, when the open strategy is anything else (RFQ has its own tools), or when it is not at the step shown. `--strategy <KEY>` makes a mismatch a refusal instead of an answer to a different kind of request. DIRECT_ASSIGNMENT is the unilateral mirror of HANDSHAKE (the maker assigns the service without asking first); DIRECT_QUOTE records a quote held on paper or by email.

A collaborator is not a HANDSHAKE party. After HANDSHAKE, add one with `POST /services/{serviceId}/collaborators` and body `{ "collaboratorTenantKey": "example-collaborator" }`. `participantTenantKeys` on create has no collaborator role. Repeat `--collaborator` / `--tenant-key` for each tenant. If a collaborator call fails, the HANDSHAKE already exists; retry with `add-service-collaborator.ts <service-id> --tenant-key example-collaborator`.

Use `list-requests.ts --direction incoming` to discover addressed HANDSHAKE and DIRECT_ASSIGNMENT requests (the endpoint does not list DIRECT_QUOTE or RFQ) and `service-status.ts <service-id>` to inspect the complete service thread.

For `oceanfreight`, `airfreight`, or `inland_transport`, pass the request's carriage declaration
with `--carriage <json-file>`. The recipient reads it and its computed consistency from
`service-status.ts`; do not infer FCL/LCL/FTL/LTL from the service key or packaging text.

Only the taker named at INITIATED may accept or reject. A service may have only one open instance. Accepted services cannot be re-initiated. Rejected or expired services may be retried with a new INITIATED instance. Accept and reject are mutually exclusive.

After INITIATED, watch for the taker's terminal answer. ACCEPTED and REJECTED are terminal for this interaction.
