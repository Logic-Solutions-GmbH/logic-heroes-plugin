/**
 * accept-strategy — answer an incoming request with its accepting step, by service ID (taker side).
 *
 * Reads the service's open strategy instance and posts the legal accept step for it:
 *   HANDSHAKE          INITIATED -> ACCEPTED   (requires --provider-ref)
 *   DIRECT_ASSIGNMENT  ASSIGNED  -> CONFIRMED  (requires --provider-ref)
 *   DIRECT_QUOTE       QUOTED    -> ACCEPTED   (--provider-ref optional)
 * RFQ is not handled here; use accept-quotation.ts. Nothing is sent when the service has no open
 * instance, the open strategy is not one of these, or it is not at the expected step.
 * Optionally attaches a payload file (e.g. a confirmation document). Only the party Heroes allows
 * to answer may do so — enforced server-side.
 *
 * Usage:
 *   npx tsx accept-strategy.ts <serviceId> [--provider-ref <ref>] [--strategy <KEY>] \
 *       [<payload-folder>] [--name <eventName>] [--lo-code <UNLOCODE>]
 *
 * Rerun-safe: add --idempotency-key <key> --event-at <ISO-8601 with Z/offset>; repeat both exactly on a rerun
 * (see references/api-contract.md).
 *
 * Example:
 *   npx tsx accept-strategy.ts 550e8400-... --provider-ref PROV-12345 \
 *       ./payloads/handshake/accept
 */
import {
  run,
  parseArgs,
  flagString,
  requireApiKey,
  readPayloadFolder,
  createEventWithAttachment,
  idempotencyFlags,
  resolveStrategyAnswer,
  heading,
  kv,
} from './lib';

const USAGE =
  'Usage: npx tsx accept-strategy.ts <serviceId> [--provider-ref <ref>] [--strategy <KEY>] ' +
  '[<payload-folder>] [--name <eventName>] [--lo-code <UNLOCODE>]';

run(async (config) => {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const idem = idempotencyFlags(flags);
  const serviceId = positional[0];
  const folder = positional[1];
  const providerRef = flagString(flags, 'provider-ref');
  const expectStrategy = flagString(flags, 'strategy');
  const loCode = flagString(flags, 'lo-code');

  if (!serviceId) throw new Error(USAGE);

  const apiKey = requireApiKey(config);
  const move = await resolveStrategyAnswer(config, { serviceId, apiKey, kind: 'accept', expectStrategy });
  if (move.providerRefRequired && !providerRef) {
    throw new Error(
      `${move.strategyKey} ${move.stepKey} requires --provider-ref <ref>. Nothing was sent.\n${USAGE}`,
    );
  }
  const name =
    flagString(flags, 'name') ??
    (move.strategyKey === 'HANDSHAKE' ? 'Service Request Accepted' : `${move.strategyKey} ${move.stepKey}`);
  const payload = folder ? readPayloadFolder(folder) : undefined;

  heading(`Accepting ${move.strategyKey}`);
  const { event, attachmentMode } = await createEventWithAttachment(config, {
    serviceId,
    apiKey,
    idempotencyKey: idem.idempotencyKey,
    event: {
      name,
      loCode,
      eventAt: idem.eventAt,
      strategy: {
        strategyKey: move.strategyKey,
        stepKey: move.stepKey,
        ...(providerRef ? { providerRef } : {}),
      },
    },
    payload,
  });
  kv('serviceId', serviceId);
  kv('strategy', `${move.strategyKey} ${move.fromStepKey} -> ${move.stepKey}`);
  kv('eventId', event.id);
  if (providerRef) kv('providerRef', providerRef);
  if (payload) kv('attachment', `${payload.filename} (${attachmentMode})`);
});
