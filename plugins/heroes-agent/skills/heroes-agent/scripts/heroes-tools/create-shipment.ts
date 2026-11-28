/**
 * create-shipment — the flagship end-to-end example (assigner / maker side).
 *
 * Creates a SHIPMENT journey, creates a service on it, then opens a HANDSHAKE
 * by posting an INITIATED event addressed to the target tenant, attaching the
 * single payload file found in the given folder.
 *
 * With --atomic the three writes are one call (`POST /journeys/arrange-shipment`): if any part is refused,
 * nothing is created and nothing is charged. Only --atomic offers:
 *   --role assignee       a reverse request: you do the service and the target (as assigner) confirms
 *   --strategy KEY        HANDSHAKE (default) or DIRECT_ASSIGNMENT
 *   --idempotency-key K   a rerun with the same key replays the original result instead of creating a second shipment
 *   --event-at ISO        pin the opening event time (optional; omitted, Heroes uses the time of the call)
 * --atomic cannot be combined with --journey-id (there is no journey to resume: a refusal creates none).
 *
 * Usage:
 *   npx tsx create-shipment.ts <payload-folder> --target <tenantKey> \
 *       --service-key <key> [--journey-id <id>] [--name <eventName>] \
 *       [--lo-code <UNLOCODE>] [--carriage <json-file>] \
 *       [--collaborator <tenantKey> ...] \
 *       [--atomic [--role assigner|assignee] [--strategy HANDSHAKE|DIRECT_ASSIGNMENT] \
 *        [--idempotency-key <key>] [--event-at <ISO-8601>]]
 *
 * Example:
 *   npx tsx create-shipment.ts ./payloads/handshake/request-service \
 *       --target example-taker --service-key inland_transport \
 *       --collaborator example-collaborator
 */
import {
  run,
  parseArgs,
  flagString,
  flagValues,
  requireApiKey,
  api,
  ApiError,
  apiErrorCode,
  releaseCreatedJourney,
  addServiceCollaborator,
  readPayloadFolder,
  createEventWithAttachment,
  arrangeShipment,
  assertIdempotencyKey,
  idempotencyFlags,
  ARRANGE_SHIPMENT_STRATEGIES,
  refusedPart,
  type ArrangeShipmentStrategy,
  heading,
  kv,
} from './lib';
import { readCarriageFile } from './carriage';

run(async (config) => {
  const argv = process.argv.slice(2);
  const { positional, flags } = parseArgs(argv);
  const folder = positional[0];
  const target = flagString(flags, 'target');
  const existingJourneyId = flagString(flags, 'journey-id');
  const serviceKey = flagString(flags, 'service-key');
  const carriagePath = flagString(flags, 'carriage');
  const atomic = flags.atomic === true;
  const roleFlag = flagString(flags, 'role');
  const strategyFlag = (flagString(flags, 'strategy') ?? 'HANDSHAKE').toUpperCase();
  const keyFlag = flagString(flags, 'idempotency-key');
  const name =
    flagString(flags, 'name') ?? (strategyFlag === 'DIRECT_ASSIGNMENT' ? 'Service Assignment' : 'Service Request');
  const loCode = flagString(flags, 'lo-code');
  const collaboratorKeys = flagValues(argv, 'collaborator').map((key) => key.trim());

  if ('journey-id' in flags && !existingJourneyId?.trim()) {
    throw new Error('--journey-id requires a value');
  }
  if (!serviceKey?.trim()) {
    throw new Error('--service-key requires a value');
  }
  if ('carriage' in flags && !carriagePath?.trim()) {
    throw new Error('--carriage requires a JSON file');
  }
  if (collaboratorKeys.some((key) => !key)) {
    throw new Error('--collaborator requires a value');
  }
  if (!folder || !target) {
    throw new Error(
      'Usage: npx tsx create-shipment.ts <payload-folder> --target <tenantKey> ' +
        '--service-key <key> [--journey-id <id>] [--name <eventName>] ' +
        '[--lo-code <UNLOCODE>] [--carriage <json-file>] ' +
        '[--collaborator <tenantKey> ...] ' +
        '[--atomic [--role assigner|assignee] [--strategy HANDSHAKE|DIRECT_ASSIGNMENT] ' +
        '[--idempotency-key <key>] [--event-at <ISO-8601>]]',
    );
  }
  for (const only of ['role', 'strategy', 'idempotency-key', 'event-at']) {
    if (only in flags && !atomic) {
      throw new Error(`--${only} needs --atomic (the one-call arrangement). Nothing was sent.`);
    }
  }
  if (atomic && existingJourneyId) {
    throw new Error('--atomic cannot be combined with --journey-id: an atomic call creates nothing when it is refused, so there is no journey to resume. Nothing was sent.');
  }
  if (roleFlag !== undefined && roleFlag !== 'assigner' && roleFlag !== 'assignee') {
    throw new Error('--role must be assigner or assignee. Nothing was sent.');
  }
  if (!(ARRANGE_SHIPMENT_STRATEGIES as readonly string[]).includes(strategyFlag)) {
    throw new Error(`--strategy must be one of: ${ARRANGE_SHIPMENT_STRATEGIES.join(', ')}. Nothing was sent.`);
  }
  if ('idempotency-key' in flags && keyFlag === undefined) throw new Error('--idempotency-key needs a value. Nothing was sent.');
  const idempotencyKey = keyFlag === undefined ? undefined : assertIdempotencyKey(keyFlag);
  // Unlike the event tools, a key does not need --event-at here: the arrangement body carries no timestamp unless one is pinned.
  const eventAtFlag = flags['event-at'];
  const { eventAt } = idempotencyFlags(eventAtFlag === undefined ? {} : { 'event-at': eventAtFlag });

  const carriage = carriagePath ? readCarriageFile(carriagePath, serviceKey) : undefined;
  const apiKey = requireApiKey(config);
  const payload = readPayloadFolder(folder);

  let serviceId: string;
  if (atomic) {
    heading(`Arranging shipment (one call) → ${target}`);
    try {
      const { result, attachmentMode } = await arrangeShipment(config, {
        apiKey,
        serviceKey,
        carriage: carriage as Record<string, unknown> | undefined,
        strategyKey: strategyFlag as ArrangeShipmentStrategy,
        targetTenantKey: target,
        role: roleFlag as 'assigner' | 'assignee' | undefined,
        name,
        loCode,
        eventAt,
        payload,
        idempotencyKey,
      });
      serviceId = result.serviceId;
      kv('journeyId', result.journeyId);
      kv('serviceId', result.serviceId);
      kv('serviceKey', serviceKey);
      kv('strategy', `${result.strategyKey} ${result.stepKey} (instance ${result.strategyInstanceId})`);
      kv('eventId', result.eventId);
      kv('target', `${result.targetTenantKey} (${roleFlag === 'assignee' ? 'assigner; confirms' : 'assignee'})`);
      kv('attachment', `${payload.filename} (${attachmentMode})`);
    } catch (error) {
      const code = apiErrorCode(error);
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && (code === 'CARRIAGE_NOT_ALLOWED' || code === 'CARRIAGE_REQUIRED')) {
        // Atomic: nothing was created, so there is nothing to release. Same exit codes as the stepwise path.
        console.log(JSON.stringify({
          status: 'refused',
          reason: code,
          detail: error.message,
          part: refusedPart(error) ?? null,
          journeyId: null,
          releasedJourney: null,
          failures: [],
        }, null, 2));
        process.exitCode = 9;
        return;
      }
      throw error;
    }
  } else {
    let journeyId = existingJourneyId;
    const createdJourney = !journeyId;
    if (journeyId) {
      heading('Using existing shipment journey');
    } else {
      heading('Creating shipment journey');
      const journey = await api<any>(config, {
        method: 'POST',
        path: '/journeys',
        apiKey,
        body: { type: 'SHIPMENT' },
      });
      journeyId = journey.id;
    }
    kv('journeyId', journeyId);

    heading('Creating service');
    let service: any;
    try {
      service = await api<any>(config, {
        method: 'POST',
        path: '/services',
        apiKey,
        body: { serviceKey, journeyId, ...(carriage ? { carriage } : {}) },
      });
    } catch (error) {
      const code = apiErrorCode(error);
      if (
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        (code === 'CARRIAGE_NOT_ALLOWED' || code === 'CARRIAGE_REQUIRED')
      ) {
        const released = await releaseCreatedJourney(config, {
          journeyId: journeyId!,
          apiKey,
          createdJourney,
        });
        console.log(JSON.stringify({
          status: 'refused',
          reason: code,
          detail: error.message,
          journeyId,
          ...released,
          ...(released.failures.length
            ? { nextStep: 'Release did not finish. Reconcile the journey id by hand before retrying.' }
            : {}),
        }, null, 2));
        process.exitCode = released.failures.length ? 10 : 9;
        return;
      }
      throw error;
    }
    serviceId = service.id;
    kv('serviceId', service.id);
    kv('serviceKey', serviceKey);

    heading(`Initiating handshake → ${target}`);
    const { event, attachmentMode } = await createEventWithAttachment(config, {
      serviceId,
      apiKey,
      event: {
        name,
        loCode,
        strategy: { strategyKey: 'HANDSHAKE', stepKey: 'INITIATED', targetTenantKey: target },
      },
      payload,
    });
    kv('eventId', event.id);
    kv('attachment', `${payload.filename} (${attachmentMode})`);
  }

  if (collaboratorKeys.length > 0) {
    heading('Adding collaborators');
    for (let index = 0; index < collaboratorKeys.length; index++) {
      const tenantKey = collaboratorKeys[index];
      try {
        const result = await addServiceCollaborator(config, {
          serviceId: serviceId,
          apiKey,
          tenantKey,
        });
        kv('tenantKey', result.tenantKey);
        kv('collaboratorId', result.id);
        kv('created', result.created);
      } catch (err) {
        const remaining = collaboratorKeys
          .slice(index)
          .map((key) => `--tenant-key ${key}`)
          .join(' ');
        console.error(`\n  serviceId         ${serviceId}`);
        console.error(`    npx tsx add-service-collaborator.ts ${serviceId} ${remaining}`);
        throw err;
      }
    }
  }

  heading('Done');
  kv('serviceId', serviceId);
  if (atomic && roleFlag === 'assignee') {
    console.log(`\n  You will do this service. Target tenant "${target}" (the assigner) can now confirm with:`);
  } else {
    console.log(`\n  Target tenant "${target}" can now accept with:`);
  }
  console.log(`    npx tsx accept-strategy.ts ${serviceId} --provider-ref <ref>\n`);
});
