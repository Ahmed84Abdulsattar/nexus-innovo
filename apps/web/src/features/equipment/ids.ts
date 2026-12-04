const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * True for a UUID, the only id form the API accepts for projects and assets. A route parameter that
 * is not one is the not-found page at once: nothing else from the URL is sent to the API.
 */
export function isUuid(value: string | undefined): value is string {
  return value !== undefined && UUID.test(value);
}
