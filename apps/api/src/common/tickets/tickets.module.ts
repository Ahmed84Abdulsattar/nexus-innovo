import { randomBytes } from 'node:crypto';
import { Global, Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../config/env.js';
import { Secret } from '../../config/secret.js';
import { ModelTickets } from './model-ticket.js';

/** Inject with `@Inject(MODEL_TICKETS)`: the one maker and checker of model tickets. */
export const MODEL_TICKETS = Symbol('MODEL_TICKETS');

/**
 * The model tickets for a validated config. With no secret (possible only when APP_ENV=local, the config refuses
 * it elsewhere) a random key is made for this process: tickets then work on a laptop with no setting, and end
 * with the process. The environment name is checked again here, so a config built by hand cannot get a random key
 * in a deployed API, where two replicas would refuse each other's tickets.
 */
export function modelTicketsFromConfig(
  config: Pick<AppConfig, 'appEnv' | 'tickets'>,
): ModelTickets {
  if (config.tickets.secrets.length > 0) return new ModelTickets(config.tickets.secrets);
  if (config.appEnv !== 'local') {
    throw new Error('TICKET_SECRET is required when APP_ENV is not local.');
  }
  return new ModelTickets([new Secret(randomBytes(32).toString('base64url'))]);
}

/** Global, like the config: the `bim` content route and the access route both use it. */
@Global()
@Module({
  providers: [
    {
      provide: MODEL_TICKETS,
      useFactory: (config: AppConfig): ModelTickets => modelTicketsFromConfig(config),
      inject: [APP_CONFIG],
    },
  ],
  exports: [MODEL_TICKETS],
})
export class TicketsModule {}
