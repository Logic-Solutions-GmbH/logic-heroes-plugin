/**
 * end-quotation — end an open RFQ by service ID: reject, cancel, or withdraw.
 *
 *   --step reject    provider declines to quote or declines a counter   REQUESTED|QUOTED|COUNTERED -> REJECTED
 *   --step cancel    requester abandons the request                      REQUESTED|QUOTED|COUNTERED -> CANCELLED
 *   --step withdraw  provider retracts a quote it already made          QUOTED|COUNTERED           -> WITHDRAWN
 *
 * Reads the RFQ's current step first and sends nothing when no RFQ is open or the ending is not legal
 * from where the RFQ is. Who may record each step is enforced by Heroes (provider: reject/withdraw,
 * requester: cancel); a refusal is surfaced verbatim. EXPIRED is system-only and not available here.
 * Optionally attach a payload file, or pass a short --reason (recorded inline as the event text).
 *
 * Usage:
 *   npx tsx end-quotation.ts <serviceId> --step reject|cancel|withdraw \
 *       [<payload-folder>] [--reason <text>] [--name <eventName>] [--lo-code <UNLOCODE>]
 *
 * Rerun-safe: add --idempotency-key <key> --event-at <ISO-8601 with Z/offset>; repeat both exactly on a rerun
 * (see references/api-contract.md).
 *
 * Example:
 *   npx tsx end-quotation.ts 0cbe6011-... --step withdraw --reason "Space no longer available"
 */
import {
  run,
  parseArgs,
  flagString,
  requireApiKey,
  readPayloadFolder,
  resolveRfqEnd,
  createEventWithAttachment,
  idempotencyFlags,
  RFQ_END_MOVES,
  heading,
  kv,
  type Payload,
  type RfqEnd,
} from './lib';

const USAGE =
  'Usage: npx tsx end-quotation.ts <serviceId> --step reject|cancel|withdraw ' +
  '[<payload-folder>] [--reason <text>] [--name <eventName>] [--lo-code <UNLOCODE>] ' +
  '[--idempotency-key <key> --event-at <ISO-8601>]';

const EVENT_NAMES: Record<RfqEnd, string> = {
  reject: 'Quotation Rejected',
  cancel: 'Quotation Cancelled',
  withdraw: 'Quotation Withdrawn',
};

run(async (config) => {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const idem = idempotencyFlags(flags);
  const serviceId = positional[0];
  const folder = positional[1];
  const step = flagString(flags, 'step');
  const reason = flagString(flags, 'reason');
  const loCode = flagString(flags, 'lo-code');

  if (!serviceId || !step) throw new Error(USAGE);
  if (!(step in RFQ_END_MOVES)) {
    throw new Error(`--step must be one of: ${Object.keys(RFQ_END_MOVES).join(', ')}. Nothing was sent.\n${USAGE}`);
  }
  const end = step as RfqEnd;
  const name = flagString(flags, 'name') ?? EVENT_NAMES[end];

  const apiKey = requireApiKey(config);
  const move = await resolveRfqEnd(config, { serviceId, apiKey, end });

  // A folder takes precedence; otherwise a --reason becomes an inline text payload.
  let payload: Payload | undefined;
  if (folder) {
    payload = readPayloadFolder(folder);
  } else if (reason) {
    payload = {
      filename: `${end}-reason.txt`,
      ext: 'txt',
      contentType: 'text/plain',
      data: Buffer.from(reason, 'utf8'),
    };
  }

  heading(`Ending quotation (${end})`);
  const { event, attachmentMode } = await createEventWithAttachment(config, {
    serviceId,
    apiKey,
    idempotencyKey: idem.idempotencyKey,
    event: {
      name,
      loCode,
      eventAt: idem.eventAt,
      strategy: { strategyKey: 'RFQ', stepKey: move.stepKey },
    },
    payload,
  });
  kv('serviceId', serviceId);
  kv('strategy', `RFQ ${move.fromStepKey} -> ${move.stepKey} (recorded by the ${move.actor})`);
  kv('eventId', event.id);
  if (reason) kv('reason', reason);
  if (payload) kv('attachment', `${payload.filename} (${attachmentMode})`);
});
