import { RouteConfig } from '@nestjs/platform-fastify';

/** The keys Nexus sets in a route's Fastify config (`request.routeOptions.config`), read by the hooks. */
export const CONDITIONAL_GET = 'nexusConditionalGet';
export const NO_COMPRESSION = 'nexusNoCompression';
export const EMPTY_BODY_ACCEPTED = 'nexusEmptyBodyAccepted';

type Marker = typeof CONDITIONAL_GET | typeof NO_COMPRESSION | typeof EMPTY_BODY_ACCEPTED;

/** Markers that must never be on the same route, with the reason. */
const NEVER_TOGETHER: readonly [Marker, Marker, string][] = [
  [
    CONDITIONAL_GET,
    NO_COMPRESSION,
    '@NoCompression (an answer with a token or another secret, never kept) cannot be a @ConditionalGet (a kept answer)',
  ],
];

const MARKERS = 'nexus:route-markers';

/**
 * Sets one marker in a handler's Fastify route config.
 *
 * **Never use Nest's `@RouteConfig` directly in the API** (`compression.test.ts` fails on it): it replaces the
 * whole config, so the second of two decorators on a handler would silently drop the first. This function keeps
 * the markers a handler already has, and refuses a pair that must not meet when the controller class is defined,
 * which is before the application starts.
 */
export function routeMarker(marker: Marker): MethodDecorator {
  return (target, key, descriptor) => {
    const handler = descriptor.value as object;
    const markers = new Set<Marker>(
      (Reflect.getMetadata(MARKERS, handler) as Marker[] | undefined) ?? [],
    );
    markers.add(marker);
    for (const [a, b, why] of NEVER_TOGETHER) {
      if (markers.has(a) && markers.has(b)) {
        throw new Error(`${target.constructor.name}.${String(key)}: ${why}.`);
      }
    }
    Reflect.defineMetadata(MARKERS, [...markers], handler);
    RouteConfig(Object.fromEntries([...markers].map((m) => [m, true])))(target, key, descriptor);
  };
}
