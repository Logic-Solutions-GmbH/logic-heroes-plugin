# OFFER railway — filing a quote you already hold

```text
DIRECT_QUOTE -> QUOTED
```

An `OFFER` journey records a quote that already exists. It is not a request, and it is not a
local rate card. Use it when a counterparty has sent you a priced document — a carrier PDF, a
spot rate mail, a tariff extract — and you want that quote to live in Heroes so it can be
searched, compared, and later instantiated.

| Step | Actor | Bundled tool |
| --- | --- | --- |
| QUOTED | the party recording the held quote | `compose-offer.ts <offer-spec.json> [--attach <payload-folder>]` |

## Choose this railway, not another one

| You have | Railway | Tool |
| --- | --- | --- |
| A priced document a counterparty sent you | `OFFER` / `DIRECT_QUOTE` / `QUOTED` | `compose-offer.ts` |
| A shipment you want someone to quote | `SHIPMENT` / `RFQ` / `REQUESTED` | `request-quotation.ts` |
| Your own approved price list, for local lookup | none — local files | `ingest-rates.ts`, `find-rate.ts` |

`request-quotation.ts` opens `RFQ / REQUESTED` on a **SHIPMENT**. A held quote is neither a
shipment nor a request, so that tool files the wrong journey type on the wrong railway.
`ingest-rates.ts` and `rate-contract.ts` only ever touch this peer's local rate book; they never
write Heroes. Neither is a substitute for composing an offer.

## Offer parties are `issuer` and `recipient`

Heroes carries two independent participant vocabularies on one service:

| Pair | Question it answers | Where it is used |
| --- | --- | --- |
| `assigner` / `assignee` / `observer` | who is assigned the work | HANDSHAKE, assignment |
| `issuer` / `recipient` | who offered it, and to whom | OFFER relationship |

| Commercial role | Heroes participant role | Example |
| --- | --- | --- |
| Offering party (the carrier that quoted you) | `issuer` | `hapag-lloyd` |
| Party the quote is offered to (this peer) | `recipient` | `hj-schryver-de` |

Send them on `POST /services` as `participantTenantKeys.issuer` and `.recipient`. Naming either
one turns **off** the implicit "the caller is the assigner" default, so a relationship-only body
writes relationship rows only — no assignment row is invented. **Never** remap `issuer` onto
`assignee` or `recipient` onto `assigner`. That stores a relationship nobody agreed to, and offer
search already selects on the real one.

`compose-offer.ts` reads back the `participants` array that `POST /services` returns and refuses
(`issuer_recipient_write_unavailable`, exit `6`) if the roles did not persist, releasing anything
it created. It never falls back to the assignment pair.

The strategy `role` on the advance is a different thing again: it is an assignment-side hint
naming who is recording the step. Omit it when this peer is the **recipient** filing a quote it
was given; `targetTenantKey` is then the **issuer**.

## Carriage: read the transport promise from the quote

Every `oceanfreight`, `airfreight`, or `inland_transport` service may declare how its cargo is
carried. Put `carriage` on that service in the offer spec. Do not put it on any other service key.

| The quote says | `containerAllocation` | `vehicleType` | `vehicleAllocation` | `handlingMethod` |
| --- | --- | --- | --- | --- |
| FCL | `exclusive` | `vessel` | `shared` | `lift_on_lift_off` |
| LCL | `shared` | `vessel` | `shared` | `lift_on_lift_off` |
| Breakbulk | `none` | `vessel` | `shared` | `lift_on_lift_off` |
| RoRo | `none` (or `exclusive` if boxed) | `vessel` | `exclusive` | `roll_on_roll_off` |
| Air | *(omit)* | `plane` | `shared` | *(omit)* |
| FTL | `none` | `truck` | `exclusive` | *(omit)* |
| LTL | `none` | `truck` | `shared` | *(omit)* |
| Container haulage | `exclusive` | `truck` | `exclusive` | *(omit)* |

A quote that mixes FCL and LCL describes two services: their container-allocation promises differ.
`containerAllocation` is absent for `plane` and present for every other vehicle. `handlingMethod`
is present only for `vessel` and `barge`. The four value sets are hard-coded until Heroes publishes
a carriage catalog; all other acceptance remains the server's decision.

For an incoming request, run `service-status.ts <service-id>`. Read FCL/LCL/FTL/LTL from the
returned `carriage` and inspect `carriageConsistency`; never guess from the service key or packaging
text.

## Locations: the ends of the service, and the ports of the main leg

Fetch `GET /catalog/location-roles`. Every `locations[].role` must be a returned `code`. Do not
hard-code a role list, and do not read roles out of `/openapi`.

| Role | Means |
| --- | --- |
| `origin` | the start of the **whole service** — an inland door on a door-to-door quote |
| `destination` | the end of the whole service |
| `port_of_loading` | the ocean or air leg's load port |
| `port_of_discharge` | that leg's discharge port |
| `transshipment` | a genuine mid-water vessel change |
| `depot`, `warehouse` | the remaining catalog roles |

A door-to-port quote carries `origin` **and** `port_of_loading` together — the load port is
neither the origin nor a transshipment. A port-to-port quote may carry POL/POD only. Filing a
load port as `origin` mis-states where the service begins; filing it as `transshipment` invents a
vessel change that never happened.

## Timeframes

Fetch `GET /catalog/timeframe-kinds`. `timeframe_kind` is a closed vocabulary — `validity`,
`departure_window`, `arrival_deadline`, `cargo_ready`, `customs_clearance_by`, `planned_transit`,
`pickup_window`, `delivery_window`, `delivery_slot`, `order_cutoff`, `dwell_time` — not free text, so
the catalog is what the helper checks against. `validity` is the kind the offer-library validity filter
searches, so a quote with a validity window should carry it.

`dateFrom` / `dateTo` go on the wire as ISO **strings** — `2024-10-16` or
`2024-10-16T00:00:00Z`. Never a `Date` object, never a locale format.

### A transit time for the whole service, or for one leg

`planned_transit` is a dated window. Without more it covers the whole service. To scope it to one leg,
add `fromSequence` and `toSequence`: the `sequence` of the two locations it runs between.

```json
"locations": [
  { "code": "DEHAM", "role": "port_of_loading", "sequence": 1 },
  { "code": "SGSIN", "role": "transshipment", "sequence": 2 },
  { "code": "AUSYD", "role": "port_of_discharge", "sequence": 3 }
],
"timeframes": [
  { "kind": "planned_transit", "dateFrom": "2026-11-03", "dateTo": "2026-12-12" },
  { "kind": "planned_transit", "dateFrom": "2026-11-03", "dateTo": "2026-11-28", "fromSequence": 1, "toSequence": 2 },
  { "kind": "planned_transit", "dateFrom": "2026-11-30", "dateTo": "2026-12-12", "fromSequence": 2, "toSequence": 3 }
]
```

Heroes refuses a leg unless both ends are set, `fromSequence` is lower than `toSequence`, and each names
**exactly one** location. In the Hapag example above, `port_of_discharge` and `destination` share
sequence `3`, so no leg may end there; give them distinct sequences if a leg has to. A legacy location
with no `sequence` counts as `0`. The helper checks all of this before the first request.

### A timing with no date: `relativeTimeframes`

A carrier often promises timing relative to the shipment's own dates — "delivery by 10:00 the working
day after pickup", "order by 16:00 the working day before pickup", "90 minutes dwell at the load port".
Put those in `relativeTimeframes`, not in `timeframes` with invented dates:

```json
"relativeTimeframes": [
  { "kind": "arrival_deadline", "anchorKind": "pickup_window",
    "offset": { "value": 1, "unit": "working_day" }, "timeOfDay": { "to": "10:00" } },
  { "kind": "order_cutoff", "anchorKind": "pickup_window",
    "offset": { "value": -1, "unit": "working_day" }, "timeOfDay": { "to": "16:00" } },
  { "kind": "dwell_time", "duration": { "value": 90, "unit": "minute" }, "locationSequence": 1 }
]
```

| Field | Meaning |
| --- | --- |
| `kind` | what the timing means; a catalog kind |
| `anchorKind` | the **shipment's** timeframe kind it counts from; must differ from `kind`; omitted means the day the shipment states for `kind` |
| `offset` | `{ value, unit }`, an integer, may be negative |
| `duration` | `{ value, unit }`, a positive integer; **required** for `dwell_time`, in `minute` or `hour` |
| `timeOfDay` | local `HH:MM`, `from` and/or `to`; `from` must be earlier than `to` |
| `locationSequence` | the one location it applies at (dwell at pickup); omit for the whole service |

`unit` is `minute`, `hour`, `calendar_day` or `working_day` (Monday–Friday, no public holidays). Heroes
publishes no catalog for units, so the helper holds this list itself. A misspelt key is refused rather than
dropped, because Heroes would drop it silently and the timing would be lost.

## Prices ride the advance, not the facets

Offer facets are price-free: Heroes has no charge-line or percentage catalog type. The quote's
money travels as the JSON `payload` of the `DIRECT_QUOTE / QUOTED` advance, in the same call:

```json
{
  "kind": "offer_charges",
  "schemaVersion": 2,
  "journeyId": "<offer-id>",
  "charges": [
    {
      "serviceRowId": "<local-row>",
      "heroesServiceId": "<service-uuid>",
      "chargeKey": "ocean-freight",
      "amount": 2063,
      "currency": "EUR"
    }
  ]
}
```

`amount` is a number. A line quoted as `% of another line` (23% fuel on the origin landfreight,
say) is a **computed** amount plus optional `meta` recording how it was derived. Heroes does not
evaluate `meta`; it stores it.

A binary vendor document (the carrier PDF) does not go in `payload`. Attach it to the returned
`eventId` with `POST /events/attachments` once the event exists.

## Resolve before any write

Read [services.md](services.md) first and choose each service from the promise in the quote. A carrier's own door move remains inside its ocean or air service; separately provided trucking, carriage, or brokerage becomes a sibling service.

1. `GET /catalog/services` — each chosen service key must exist. Stop if the right template is absent; never substitute a legacy key.
2. `GET /catalog/asset-types`, `GET /catalog/asset-subtypes?asset_type=…` — map the carrier's
   equipment labels (`20'STD` → `20DC`, `40'STD` → `40DC`, `40'HC` → `40HC`).
3. `GET /catalog/location-roles` — every `locations[].role`.
4. `GET /catalog/timeframe-kinds` — every `timeframes[].kind`.
5. `GET /locodes/{code}` — every place code.
6. The issuer's tenant key: `GET /tenants/by-provider-code/{type}/{code}` (`scac/HLCU` →
   `hapag-lloyd`). `GET /tenants` is an admin list and 403s for a tenant API key.
   `GET /journeys/filter-options` only lists tenants already on journeys this key can see, so it
   is not a network directory either.

If the issuer has no tenant key, stop: `issuer_not_in_network` (exit `5`). Network identity is
not a workbench. `DIRECT_QUOTE` can file a quote the issuer never touches, but the issuer must
still exist as a Heroes tenant to be named as a participant. An issuer outside the network needs
enrolling, not inventing.

## Write order, and what to do when a step fails

1. `POST /journeys { "type": "OFFER" }` — **not idempotent**.
2. `POST /services` per service, with `participantTenantKeys`, `locations`, `timeframes`,
   `subtypes`, and optional `carriage` on transport services.
3. `POST /journeys/{id}/strategy/advance` with `DIRECT_QUOTE` / `QUOTED` and the `offer_charges`
   payload, in one transactional call across every service of the journey.
4. `POST /events/attachments` for the vendor PDF, against the `eventId` the advance returned.
5. `POST /offers/search` to prove findability — including by `port_of_loading` /
   `port_of_discharge`, and by `participants: [{ tenantKey, role: "issuer" }]`.

**A lost `POST /journeys` response is never retried.** Retrying mints a second offer that nothing
links to the first. `compose-offer.ts` exits `7` and names what to reconcile; resume the run with
`--journey-id <id>` once the journey is identified. That resume target is checked first: it must be
an OFFER you own and it must still be empty, because the batch advance moves **every** service on
the journey, not only the ones this run created.

**Releasing a failed pre-advance attempt:** delete the services first, then the journey. Only a
journey this run minted is deleted — one supplied with `--journey-id` belongs to the caller and is
left alone. A journey that already carries a strategy instance is not deleted at all: the quote has
been recorded, and the fix is a forward correction.

**A release is only correct after a definitive rejection.** "Transactional" is not the same as
"observed": the advance can commit and then lose its response. Deleting on that guess erases a
filed quote, so an unknown outcome keeps everything and reports it instead.

### Steps 1–2 in one call: `--atomic`

`POST /journeys/arrange-offer` creates the OFFER journey and **all** its services (at most 50) in one
transaction: if any part is refused, nothing is created and nothing is charged. It is charged exactly as
the separate calls are, and it honours an `Idempotency-Key`. `compose-offer.ts --atomic` builds that body
from the same spec: each service is the `POST /services` body minus `journeyId`, with the spec's `rowId`
as its `instanceKey`, which is how the returned ids are matched back to your rows.

The quote step (3) stays its own call: the `offer_charges` payload names each service's new id, and those
ids exist only after the arrangement. So an atomic run is two writes, not one, and the failure rules
differ from the stepwise path only where the arrangement makes them simpler:

| Outcome | Exit | What remains |
| --- | --- | --- |
| Arrangement refused (`details.part` and the row are in the output) | `9`, or `4` for the `journey` part | nothing — there is nothing to release |
| Arrangement answer lost, or its key is still running | `7` | unknown; with `--idempotency-key` rerun the same command, without one do not rerun |
| A service did not store `issuer`/`recipient` (read back after the arrangement) | `6` | released |
| Quote step refused | `9` | released (services, then the journey) |
| Quote answer lost | `10` | everything; with a key, rerun the same command |
| Same key, different spec | `4` | nothing |

With `--idempotency-key K` the arrangement is sent with `K` and the quote step with `K:advance` (so a key
may be up to 120 characters). A rerun repeats the same bodies, and Heroes replays what it already did:
`replayed: true` in the result. A replayed quote step does **not** upload the document again, because the
earlier run may have attached it; the result names `upload-attachment.ts` for you to check.

`--atomic` cannot resume (`--journey-id`): a refused arrangement leaves no journey to resume. It makes
two extra reads the stepwise path does not: one `GET /services/{id}` per service, to verify the relationship.
The stepwise path stays the default.

## The offer spec

`compose-offer.ts` takes one JSON file so no business value is ever interpolated into shell
command text. Published controlled values are checked against fetched catalogs before the first
write. Carriage is validated against its four server value sets locally until Heroes publishes a
carriage catalog.

```json
{
  "reference": "W241001250784",
  "eventName": "Quotation W241001250784",
  "issuer": { "tenantKey": "hapag-lloyd" },
  "recipient": { "tenantKey": "hj-schryver-de" },
  "services": [
    {
      "rowId": "svc-1",
      "serviceKey": "oceanfreight",
      "carriage": {
        "containerAllocation": "exclusive",
        "vehicleType": "vessel",
        "vehicleAllocation": "shared",
        "handlingMethod": "lift_on_lift_off"
      },
      "locations": [
        { "code": "DELEV", "role": "origin", "sequence": 0 },
        { "code": "BEANR", "role": "port_of_loading", "sequence": 1 },
        { "code": "DOCAU", "role": "transshipment", "sequence": 2 },
        { "code": "KYGCM", "role": "port_of_discharge", "sequence": 3 },
        { "code": "KYGCM", "role": "destination", "sequence": 3 }
      ],
      "timeframes": [{ "kind": "validity", "dateFrom": "2024-10-16", "dateTo": "2024-11-30" }],
      "subtypes": ["20DC", "40DC", "40HC"],
      "charges": [
        { "chargeKey": "ocean-freight", "amount": 2063, "currency": "EUR" },
        {
          "chargeKey": "origin-fuel",
          "amount": 103.5,
          "currency": "EUR",
          "meta": { "basis": "23% of origin-landfreight", "of": 450 }
        }
      ]
    }
  ]
}
```

A service may also say it is fulfilled by, or fulfils, a service that **already exists**:

```json
"relationships": [{ "type": "fulfilled_by", "fromServiceId": "550e8400-e29b-41d4-a716-446655440000" }]
```

`fromServiceId` makes that service the parent; `toServiceId` makes it the child. Exactly one is allowed,
and it is the Heroes id of an existing service — not a `rowId` of this spec. The relationship is committed
with the service. `spawned_from` is engine-owned and cannot be declared. A manually closed service refuses
a new `fulfilled_by` child (`SERVICE_CLOSED`).

`issuer` may name the carrier by `tenantKey`, or by `providerCode` —
`{ "providerCode": { "type": "scac", "code": "HLCU" } }` — which the helper resolves through
`GET /tenants/by-provider-code`. `rowId` is your own local row identifier; it travels into
`offer_charges` beside the Heroes service id so a charge can always be traced back to the line
you read it from. `eventName` defaults to `Quotation <reference>`.

Run it with `--dry-run` first: the helper does every read and every check, prints the exact three
wire bodies, and writes nothing.

```text
compose-offer.ts <offer-spec.json> [--attach <payload-folder>] [--journey-id <id>] [--dry-run] [--json]
```

Every exit code says what remains in Heroes, because that is the only thing you have to
act on.

| Exit | What remains | Meaning |
| --- | --- | --- |
| `0` | the offer | composed, or `--dry-run` validated (which writes nothing) |
| `2` | nothing | a required catalog could not be read — do not proceed from memory |
| `4` | nothing | the spec, or the resume journey, was rejected before the first write |
| `5` | nothing | `issuer_not_in_network` — the offering party has no Heroes tenant |
| `6` | nothing | `issuer_recipient_write_unavailable` — the roles did not persist; the attempt was released |
| `9` | nothing | `CARRIAGE_NOT_ALLOWED` — carriage was rejected for that service key; what this run made is gone |
| `9` | nothing | `CARRIAGE_REQUIRED` — enforcement requires carriage on that transport service; what this run made is gone |
| `9` | nothing | another create or the advance was definitively rejected; what this run made is gone |
| `7` | **maybe a journey** | `journey_create_unconfirmed` — its id was never seen |
| `10` | **maybe an offer** | an outcome was lost, or a release did not finish; the ids are in the output |
| `8` | the offer | `attachment_failed` — only the document is missing; re-attach with `upload-attachment.ts <event-id> <folder>` |
| `1` | unknown | unexpected error |

`7` and `10` are the two codes that need a human. Neither is ever retried: a retry mints
a second offer, and the correct next move is to look at what is actually there
(`POST /offers/search`, or the Heroes UI) and then finish or release it by hand.

The distinction behind `9` and `10` is what the server told us. A `4xx` means it read the
request and refused it, so nothing was committed and the run releases what it created. A
lost response or a `5xx` may sit on either side of the commit — compensating there would
delete a quote that is already filed, so nothing is touched.

## Do not

| Wrong move | Why |
| --- | --- |
| `request-quotation.ts` | Opens `RFQ / REQUESTED` on a **SHIPMENT** |
| `ingest-rates.ts` / `rate-contract.ts` | Local rate book only; never writes Heroes |
| `POST /services/{id}/events` + `loCode` to set the lane | Events stamp milestones; offer-library locations are created on the service |
| `GET /tenants` | Admin list; a tenant API key gets 403 |
| Retrying `POST /journeys` after a lost response | Mints a second offer |
| Teaching assigner/assignee as the offer parties | Wrong vocabulary; offer search selects on issuer/recipient |
| Scraping `/openapi` for `locodes[].role` | Replaced by `GET /catalog/location-roles` |
| Hard-coding location roles or timeframe kinds | Closed Heroes vocabularies; fetch them |
| Filing POL as `origin` or `transshipment` | Mis-tags the door, or invents a vessel change |
| Splitting one quote into a service per container size | `subtypes` covers the equipment on one service |

## Worked example

Hapag-Lloyd door quote `W241001250784`, Leverkusen door → Grand Cayman, via Antwerp and Caucedo,
quoted for three box sizes and stated as service 1 of 1:

- One `OFFER` journey, one `oceanfreight` service.
- Carriage: FCL — `{ "containerAllocation": "exclusive", "vehicleType": "vessel", "vehicleAllocation": "shared", "handlingMethod": "lift_on_lift_off" }`.
- `subtypes: ["20DC", "40DC", "40HC"]` — one service, three covered sizes, not three services.
- Locations:

  | Place | UN/LOCODE | Role |
  | --- | --- | --- |
  | Door / place of receipt | `DELEV` | `origin` |
  | Ocean load port | `BEANR` | `port_of_loading` |
  | Intermediate ocean call | `DOCAU` | `transshipment` |
  | Ocean discharge port | `KYGCM` | `port_of_discharge` |
  | Place of delivery | `KYGCM` | `destination` |

  The quote ends at the discharge port, so `KYGCM` carries two roles: it is the main
  leg's discharge port **and** the end of the service. Both rows are filed. A quote that
  ran on to an inland door would name that door as `destination` instead, and `KYGCM`
  would stay `port_of_discharge` alone. Never leave a service without a `destination`
  because a port happens to be its last stop.

- Timeframe: `{ "kind": "validity", "dateFrom": "2024-10-16", "dateTo": "2024-11-30" }`.
- `issuer`: `hapag-lloyd` (SCAC `HLCU`). `recipient`: the filing peer, e.g. `hj-schryver-de`.
- Charges ride the advance; the PDF is attached to the event it returns.

Afterwards, `POST /offers/search` with `{"locodes":[{"code":"BEANR","role":"port_of_loading"}]}`
must return this offer.

## Out of scope

`POST /journeys/{offerId}/instantiate` needs `RFQ` + `ACCEPTED` on every service. A direct-quote
filing records a price; it does not book anything. Instantiating is a separate, later decision.
