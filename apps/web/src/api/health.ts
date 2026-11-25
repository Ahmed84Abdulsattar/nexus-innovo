import { api } from './client';

/** Health is the one area outside /v1 (docs/10); the generated path is `/health/live`. No token is sent. */
export async function getHealthLive() {
  const { data } = await api.GET('/health/live');
  return data; // typed { status: 'ok' } | undefined, from the OpenAPI contract
}
