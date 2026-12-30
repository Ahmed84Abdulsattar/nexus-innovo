import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig, type WorkerConfig } from '../src/config/env.js';
import { createWorkerAutodeskConnector } from '../src/jobs/bim-source-sync/autodesk-model-source.js';
import { workerBimSourceSyncSteps } from '../src/jobs/jobs.module.js';

/**
 * P2-48c (Q764): the Autodesk shape reader is wired only with the Autodesk source configured AND
 * `AUTODESK_SHAPE_READER_ENABLED=true`, which stays false until the spike P2-41a confirms the transform. No request
 * is made here.
 */

const base = {
  WORKER_DATABASE_URL: 'postgres://nexus_worker_local@127.0.0.1:1/nexus_unit_tests',
  APP_ENV: 'local',
  DATOMS_MAX_SHARE_CEILING: '0.1',
};

const autodeskEnv = (): Record<string, string> => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    AUTODESK_CLIENT_ID: 'aaaa-aaaa',
    AUTODESK_CLIENT_SECRET: 'zzzz-zzzz',
    AUTODESK_SERVICE_ACCOUNT_ID: 'bbbb-bbbb',
    AUTODESK_SERVICE_ACCOUNT_KEY_ID: 'cccc-cccc',
    AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string,
  };
};

const stepNames = (config: WorkerConfig): string[] | null => {
  const steps = workerBimSourceSyncSteps(createWorkerAutodeskConnector(config.autodesk), config);
  return steps ? steps.afterVersions!.map((step) => step.name) : null;
};

describe('AUTODESK_SHAPE_READER_ENABLED (Q764)', () => {
  it('is false unless set to true; blank counts as unset; any other value refuses the start-up', () => {
    expect(loadWorkerConfig(base).autodeskShapeReaderEnabled).toBe(false);
    expect(
      loadWorkerConfig({ ...base, AUTODESK_SHAPE_READER_ENABLED: '' }).autodeskShapeReaderEnabled,
    ).toBe(false);
    expect(
      loadWorkerConfig({ ...base, AUTODESK_SHAPE_READER_ENABLED: 'false' })
        .autodeskShapeReaderEnabled,
    ).toBe(false);
    expect(
      loadWorkerConfig({ ...base, AUTODESK_SHAPE_READER_ENABLED: 'true' })
        .autodeskShapeReaderEnabled,
    ).toBe(true);
    for (const value of ['1', 'yes', 'TRUE', ' true']) {
      expect(
        () => loadWorkerConfig({ ...base, AUTODESK_SHAPE_READER_ENABLED: value }),
        value,
      ).toThrow(/AUTODESK_SHAPE_READER_ENABLED/);
    }
  });

  it('with the Autodesk source and the setting off (the default): no shape step', () => {
    const config = loadWorkerConfig({ ...base, ...autodeskEnv() });
    expect(stepNames(config)).toEqual(['levels-plans', 'model-sync']);
  });

  it('with the Autodesk source and the setting on: the shape fill right after the model sync', () => {
    const config = loadWorkerConfig({
      ...base,
      ...autodeskEnv(),
      AUTODESK_SHAPE_READER_ENABLED: 'true',
    });
    expect(stepNames(config)).toEqual(['levels-plans', 'model-sync', 'shape-fill']);
  });

  it('with the setting on and no Autodesk source: no steps at all, nothing calls outside', () => {
    const config = loadWorkerConfig({ ...base, AUTODESK_SHAPE_READER_ENABLED: 'true' });
    expect(config.autodesk).toBeUndefined();
    expect(stepNames(config)).toBeNull();
  });
});
