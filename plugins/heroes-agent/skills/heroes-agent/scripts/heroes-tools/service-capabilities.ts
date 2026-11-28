/**
 * service-capabilities — what the calling tenant may do on a service right now.
 *
 * Without --strategy: the operational actions available on the service
 * (`GET /services/:id/capabilities`, e.g. READ_SERVICE, ATTACH_ASSET, CLOSE_SERVICE).
 * With --strategy KEY: the strategy steps this tenant may record now and what each
 * requires (`GET /services/:id/strategies/:key/capabilities`). That answer is computed by
 * Heroes from the same transition graph and actor rule the events endpoint enforces, so it
 * says which side's move it is without guessing from the step names.
 *
 * Advisory only: the event write still decides at the moment of the write, so tools must
 * still handle a 4xx. Each call is a metered read.
 *
 * Usage:
 *   npx tsx service-capabilities.ts <serviceId> [--strategy RFQ|HANDSHAKE|DIRECT_ASSIGNMENT|DIRECT_QUOTE] [--json]
 *
 * Example:
 *   npx tsx service-capabilities.ts 0cbe6011-... --strategy RFQ
 */
import { run, parseArgs, flagString, requireApiKey, api, ApiError, heading, kv } from './lib';

const USAGE =
  'Usage: npx tsx service-capabilities.ts <serviceId> [--strategy <STRATEGY_KEY>] [--json]';

/** What a `requires` entry means as a tool flag, so the output is actionable. */
const REQUIRES_HINT: Record<string, string> = {
  targetTenantKey: 'a counterparty tenant key (--target)',
  providerRef: 'a provider reference (--provider-ref)',
};

interface StrategyCapabilities {
  currentStep: string | null;
  capabilities: { step: string; requires: string[] }[];
}

interface ServiceCapabilities {
  serviceId: string;
  actions: string[];
}

run(async (config) => {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const serviceId = positional[0];
  const strategyFlag = flags.strategy;
  const asJson = flags.json === true;

  if (!serviceId) throw new Error(USAGE);
  if (strategyFlag !== undefined && typeof strategyFlag !== 'string') {
    throw new Error(`--strategy needs a value, e.g. --strategy RFQ.\n${USAGE}`);
  }
  const strategyKey = flagString(flags, 'strategy')?.trim().toUpperCase();
  if (strategyFlag !== undefined && !strategyKey) throw new Error(`--strategy must not be empty.\n${USAGE}`);

  const apiKey = requireApiKey(config);

  try {
    if (strategyKey) {
      const result = await api<StrategyCapabilities>(config, {
        method: 'GET',
        path: `/services/${encodeURIComponent(serviceId)}/strategies/${encodeURIComponent(strategyKey)}/capabilities`,
        apiKey,
      });
      if (asJson) {
        console.log(JSON.stringify({ serviceId, strategyKey, ...result }, null, 2));
        return;
      }
      heading(`${strategyKey} capabilities on ${serviceId}`);
      kv('currentStep', result.currentStep ?? '(no open instance)');
      if (result.capabilities.length === 0) {
        console.log('  You cannot record any step on this strategy right now.');
        return;
      }
      console.log('  You may record:');
      for (const capability of result.capabilities) {
        const needs = capability.requires.length
          ? ` — requires ${capability.requires.map((r) => REQUIRES_HINT[r] ?? r).join(' and ')}`
          : '';
        console.log(`  • ${capability.step}${needs}`);
      }
      console.log('  (Advisory: Heroes re-checks at the moment of the write.)');
      return;
    }

    const result = await api<ServiceCapabilities>(config, {
      method: 'GET',
      path: `/services/${encodeURIComponent(serviceId)}/capabilities`,
      apiKey,
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    heading(`Service capabilities on ${serviceId}`);
    for (const action of result.actions) console.log(`  • ${action}`);
    console.log('  (Advisory: Heroes re-checks at the moment of each action.)');
  } catch (error) {
    if (error instanceof ApiError && error.status === 404 && !strategyKey) {
      // Heroes answers 404 both for an unknown service and for one on which the caller holds no capability.
      throw new Error(
        `${error.message}\nService ${serviceId} was not found, or this tenant has no capability on it. ` +
          'Check the ID and that the service was shared with this peer.',
      );
    }
    throw error;
  }
});
