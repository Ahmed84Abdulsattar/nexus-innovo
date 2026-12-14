import { DiscoveryService, MetadataScanner, ModulesContainer, Reflector } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { resolveAccessPolicy, type AccessPolicy } from '../../src/common/auth/access-policy.js';

// Values of PATH_METADATA / METHOD_METADATA in @nestjs/common/constants (not exported by the package).
const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';

export interface RegisteredHandler {
  controller: string;
  handler: string;
  /** Full route path built from PATH_METADATA, e.g. /health/live. */
  path: string;
  httpMethod: number;
  policy: AccessPolicy;
}

/**
 * Every route handler of every controller registered in the app, with its access policy, read
 * from Nest metadata (not from source text).
 */
export function scanHandlers(app: INestApplication): RegisteredHandler[] {
  const discovery = new DiscoveryService(app.get(ModulesContainer));
  const scanner = new MetadataScanner();
  const reflector = new Reflector();
  const out: RegisteredHandler[] = [];
  for (const wrapper of discovery.getControllers()) {
    const metatype = wrapper.metatype;
    const instance: unknown = wrapper.instance;
    if (!metatype || !instance) continue;
    const prototype = Object.getPrototypeOf(instance) as Record<string, unknown>;
    for (const name of scanner.getAllMethodNames(prototype)) {
      const fn = prototype[name];
      if (typeof fn !== 'function') continue;
      const isRoute =
        Reflect.getMetadata(PATH_METADATA, fn) !== undefined &&
        Reflect.getMetadata(METHOD_METADATA, fn) !== undefined;
      if (!isRoute) continue;
      const policy = resolveAccessPolicy(reflector, fn, metatype);
      const httpMethod = Reflect.getMetadata(METHOD_METADATA, fn) as number;
      // A path may be an array at the controller and at the method level: one route per combination.
      for (const base of pathList(Reflect.getMetadata(PATH_METADATA, metatype))) {
        for (const sub of pathList(Reflect.getMetadata(PATH_METADATA, fn))) {
          out.push({
            controller: metatype.name,
            handler: name,
            path: joinPaths(base, sub),
            httpMethod,
            policy,
          });
        }
      }
    }
  }
  return out;
}

/** Handlers that do not have exactly one valid access decorator. */
export function unprotected(handlers: RegisteredHandler[]): RegisteredHandler[] {
  return handlers.filter((h) => h.policy.kind === 'none' || h.policy.kind === 'conflict');
}

/** Every path of a PATH_METADATA value (a string, an array of strings, or nothing). */
export function pathList(value: unknown): string[] {
  if (Array.isArray(value)) return value.length > 0 ? value.map((p) => String(p ?? '')) : [''];
  return [String(value ?? '')];
}

function joinPaths(...parts: string[]): string {
  return (
    '/' +
    parts
      .map((p) => p.replace(/^\/+|\/+$/g, ''))
      .filter(Boolean)
      .join('/')
  );
}

const ACCESS_KEYS = ['nexus:public', 'nexus:any-signed-in', 'nexus:require-permission'];

/** Controllers that carry access metadata on the class (forbidden: decorators are per method). */
export function classLevelAccess(app: INestApplication): string[] {
  const discovery = new DiscoveryService(app.get(ModulesContainer));
  return discovery
    .getControllers()
    .filter(
      (w) => w.metatype && ACCESS_KEYS.some((k) => Reflect.hasMetadata(k, w.metatype as object)),
    )
    .map((w) => (w.metatype as { name: string }).name);
}
