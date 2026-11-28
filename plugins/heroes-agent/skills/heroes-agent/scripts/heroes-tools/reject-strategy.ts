/**
 * reject-strategy — answer an incoming request with its declining step, by service ID (taker side).
 *
 * Reads the service's open strategy instance and posts the legal decline step for it:
 *   HANDSHAKE          INITIATED -> REJECTED
 *   DIRECT_ASSIGNMENT  ASSIGNED  -> DECLINED
 *   DIRECT_QUOTE       QUOTED    -> REJECTED
 * This clears the tentative assignment so the maker can retry with another tenant. RFQ is not
 * handled here. Nothing is sent when the service has no open instance, the open strategy is not one
 * of these, or it is not at the expected step. Optionally attach a payload file, or pass a short
 * --reason (recorded inline as the event text). Only the party Heroes allows to answer may do so —
 * enforced server-side.
 *
 * Usage:
 *   npx tsx reject-strategy.ts <serviceId> [<payload-folder>] [--strategy <KEY>] \
 *       [--reason <text>] [--name <eventName>] [--lo-code <UNLOCODE>]
 *
 * Rerun-safe: add --idempotency-key <key> --event-at <ISO-8601 with Z/offset>; repeat both exactly on a rerun
 * (see references/api-contract.md).
 *
 * Example:
 *   npx tsx reject-strategy.ts 550e8400-... --reason "No capacity this week"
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
  type Payload,
} from './lib';

run(async (config) => {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const idem = idempotencyFlags(flags);
  const serviceId = positional[0];
  const folder = positional[1];
  const reason = flagString(flags, 'reason');
  const expectStrategy = flagString(flags, 'strategy');
  const loCode = flagString(flags, 'lo-code');

  if (!serviceId) {
    throw new Error(
      'Usage: npx tsx reject-strategy.ts <serviceId> [<payload-folder>] [--strategy <KEY>] ' +
        '[--reason <text>] [--name <eventName>] [--lo-code <UNLOCODE>]',
    );
  }

  const apiKey = requireApiKey(config);
  const move = await resolveStrategyAnswer(config, { serviceId, apiKey, kind: 'reject', expectStrategy });
  const name =
    flagString(flags, 'name') ??
    (move.strategyKey === 'HANDSHAKE' ? 'Service Request Rejected' : `${move.strategyKey} ${move.stepKey}`);

  // A folder takes precedence; otherwise a --reason becomes an inline text payload.
  let payload: Payload | undefined;
  if (folder) {
    payload = readPayloadFolder(folder);
  } else if (reason) {
    payload = {
      filename: 'rejection-reason.txt',
      ext: 'txt',
      contentType: 'text/plain',
      data: Buffer.from(reason, 'utf8'),
    };
  }

  heading(`Declining ${move.strategyKey}`);
  const { event, attachmentMode } = await createEventWithAttachment(config, {
    serviceId,
    apiKey,
    idempotencyKey: idem.idempotencyKey,
    event: {
      name,
      loCode,
      eventAt: idem.eventAt,
      strategy: { strategyKey: move.strategyKey, stepKey: move.stepKey },
    },
    payload,
  });
  kv('serviceId', serviceId);
  kv('strategy', `${move.strategyKey} ${move.fromStepKey} -> ${move.stepKey}`);
  kv('eventId', event.id);
  if (reason) kv('reason', reason);
  if (payload) kv('attachment', `${payload.filename} (${attachmentMode})`);
});
