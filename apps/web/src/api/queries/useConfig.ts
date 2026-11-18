import { useQuery } from '@tanstack/react-query';
import { configResponseSchema } from '@nexus/shared';
import { api } from '../client';

export const configQueryKey = ['config'] as const;

export async function fetchConfig() {
  const { data } = await api.GET('/v1/config');
  if (!data) throw new Error('GET /v1/config returned no body.');
  // The shared zod schema re-checks the body at run time (a malformed answer is an error, not a guess).
  return configResponseSchema.parse(data);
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
