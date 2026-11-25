/**
 * The id that ties one request together: the problem+json `correlationId`, the log lines of an
 * error and the `correlation_id` of audit rows. It is always the server-generated request id
 * (Fastify `genReqId`, a random UUID, see createHttpAdapter), never a client header, so a caller
 * cannot choose it or plant a value that looks like another request's id.
 */
export function correlationId(request: { id?: unknown }): string | undefined {
  return request.id === undefined || request.id === null ? undefined : String(request.id);
}

/**
 * The caller's own `X-Correlation-Id`, when it is short and harmless. Kept only as audit
 * `details.clientCorrelationId`, for tracing a request across systems.
 */
export function clientCorrelationId(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  const header = headers['x-correlation-id'];
  const value = Array.isArray(header) ? header[0] : header;
  return value && /^[\w-]{1,64}$/.test(value) ? value : undefined;
}
