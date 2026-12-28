import { useQuery } from '@tanstack/react-query';
import { configResponseSchema } from '@nexus/shared';
import { api } from '../client';

export const configQueryKey = ['config'] as const;

/**
 * GET /v1/config as the web app reads it: the API's answer, except that `arcgis.buildingShapes` may be missing.
 *
 * The API always sends it (it is required in `configResponseSchema` and in the contract). The web app still reads
 * it as optional, so that a web build that meets an API from before P2-48a keeps working (the release starts the
 * API first, but a browser tab can outlive a release). **Missing means: no building shapes on the portfolio map.**
 * There is no default number in the web code; when it is there, it is checked as the API's schema checks it.
 */
export const webConfigSchema = configResponseSchema.extend({
  arcgis: configResponseSchema.shape.arcgis.partial({ buildingShapes: true }),
});
export type WebConfig = ReturnType<typeof webConfigSchema.parse>;

export async function fetchConfig(): Promise<WebConfig> {
  const { data } = await api.GET('/v1/config');
  if (!data) throw new Error('GET /v1/config returned no body.');
  // The shared zod schema re-checks the body at run time (a malformed answer is an error, not a guess).
  return webConfigSchema.parse(data);
}

/**
 * GET /v1/config: the ArcGIS key, enums and feature flags. Held in the query cache (memory) only.
 * Never log this value and never write it to storage.
 */
export function useConfig() {
  return useQuery({
    queryKey: configQueryKey,
    queryFn: fetchConfig,
    staleTime: 10 * 60_000,
  });
}
