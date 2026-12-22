import { createRemoteJWKSet, errors, type JWTVerifyGetKey } from 'jose';

/** The key set could not be fetched or understood. The guard answers 503, not 401. */
export class KeySetUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`JWKS unavailable: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
  }
}

/** Keys are kept for 6 h; an unknown kid still triggers a refetch (key rollover). */
export const JWKS_CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
/**
 * At most one refetch per 30 s for unknown kids, so a flood of tokens with made-up kids cannot make
 * the API hammer Entra. A token signed with a key published inside that window gets 401 until it ends.
 */
export const JWKS_COOLDOWN_MS = 30 * 1000;
/** One JWKS request may take this long; after that the answer is 503. */
export const JWKS_TIMEOUT_MS = 5 * 1000;

export interface KeyResolverOptions {
  cacheMaxAgeMs?: number;
  /** Tests shorten it to prove the refetch; production uses the default. */
  cooldownMs?: number;
  timeoutMs?: number;
}

/**
 * Remote JWKS resolver. "No key for this token" stays a JOSE error (the token is bad: 401); every
 * other failure (non-200, non-JSON, invalid key set, network, timeout) becomes KeySetUnavailableError.
 */
export function createKeyResolver(url: URL, options: KeyResolverOptions = {}): JWTVerifyGetKey {
  const remote = createRemoteJWKSet(url, {
    cacheMaxAge: options.cacheMaxAgeMs ?? JWKS_CACHE_MAX_AGE_MS,
    cooldownDuration: options.cooldownMs ?? JWKS_COOLDOWN_MS,
    timeoutDuration: options.timeoutMs ?? JWKS_TIMEOUT_MS,
  });
  return async (header, token) => {
    try {
      return await remote(header, token);
    } catch (err) {
      if (
        err instanceof errors.JWKSNoMatchingKey ||
        err instanceof errors.JWKSMultipleMatchingKeys
      ) {
        throw err;
      }
      throw new KeySetUnavailableError(err);
    }
  };
}
