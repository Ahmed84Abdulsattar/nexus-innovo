import { z } from 'zod';

/** GET /health/live (docs/10). */
export const healthLiveSchema = z.object({ status: z.literal('ok') });
export type HealthLive = z.infer<typeof healthLiveSchema>;

/**
 * GET /health/ready (docs/10): 200 `ok` when the database answers, 503 `unavailable` when it does not.
 * The body says nothing else: no reason, version or host name.
 */
export const healthReadySchema = z.object({ status: z.enum(['ok', 'unavailable']) });
export type HealthReady = z.infer<typeof healthReadySchema>;
