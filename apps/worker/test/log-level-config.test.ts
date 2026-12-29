import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig, WorkerConfigError } from '../src/config/env.js';

const BASE = {
  APP_ENV: 'local',
  WORKER_DATABASE_URL: 'postgres://nexus_worker_local@127.0.0.1:5432/nexus_unit_tests',
  DATOMS_MAX_SHARE_CEILING: '0.1',
};

describe('LOG_LEVEL of the worker (Q292)', () => {
  it('is info by default and can only add detail', () => {
    expect(loadWorkerConfig({ ...BASE }).logLevel).toBe('info');
    expect(loadWorkerConfig({ ...BASE, LOG_LEVEL: '' }).logLevel).toBe('info');
    expect(loadWorkerConfig({ ...BASE, LOG_LEVEL: 'debug' }).logLevel).toBe('debug');
    expect(loadWorkerConfig({ ...BASE, LOG_LEVEL: 'verbose' }).logLevel).toBe('verbose');
  });

  it('refuses warn and error: the "sync stopped" alert and the heartbeat read info lines', () => {
    for (const bad of ['warn', 'error', 'silent']) {
      expect(() => loadWorkerConfig({ ...BASE, LOG_LEVEL: bad })).toThrow(WorkerConfigError);
      expect(() => loadWorkerConfig({ ...BASE, LOG_LEVEL: bad })).toThrow(
        /LOG_LEVEL: use info \(default\), debug or verbose/,
      );
    }
  });

  it('main.ts applies the level before the first line and to the application logger', () => {
    const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
    expect(main).toContain('Logger.overrideLogger(nestLogLevels(config.logLevel));');
    expect(main).toContain('logger: nestLogLevels(config.logLevel),');
    expect(main.indexOf('Logger.overrideLogger(')).toBeLessThan(
      main.indexOf('assertRuntimeDatabase({'),
    );
  });
});
