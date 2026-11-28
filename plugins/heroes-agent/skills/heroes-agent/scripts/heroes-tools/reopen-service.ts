/**
 * reopen-service — reopen a shipment service by ID (assigner only).
 *
 * Reopen a completed or closed shipment service as its assigner. Refused while the automatic completion rule still holds.
 * Only the service's ASSIGNER may do this; anyone else gets 403 SERVICE_CAPABILITY_DENIED. It is idempotent in
 * Heroes: repeating it writes nothing and reports `statusChanged: false`, so a rerun after a lost response is
 * safe. Reusable OFFER services are outside the lifecycle (409 SERVICE_LIFECYCLE_NOT_APPLICABLE). Run it only
 * after the human has decided; it notifies every subscribed participant.
 *
 * Usage:
 *   npx tsx reopen-service.ts <serviceId> [--json]
 *
 * Example:
 *   npx tsx reopen-service.ts 0cbe6011-...
 */
import { run, parseArgs, requireApiKey, changeServiceLifecycle, describeLifecycle, heading, kv } from './lib';

run(async (config) => {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const serviceId = positional[0];
  if (!serviceId) throw new Error('Usage: npx tsx reopen-service.ts <serviceId> [--json]');
  const apiKey = requireApiKey(config);

  const result = await changeServiceLifecycle(config, { serviceId, apiKey, action: 'reopen' });
  if (flags.json === true) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  heading('Reopening service');
  kv('serviceId', result.serviceId);
  kv('statusChanged', result.statusChanged);
  if (result.eventId !== null) kv('eventId', result.eventId);
  for (const line of describeLifecycle(result.lifecycle)) console.log(`  ${line}`);
  if (!result.statusChanged) console.log('  No change: nothing was written (the service was already in this state).');
});
