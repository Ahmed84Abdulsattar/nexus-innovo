import { generateKeyPairSync } from 'node:crypto';
import {
  AUTODESK_OSS_ENV,
  AUTODESK_OSS_SOURCE_SYSTEM as CONNECTOR_OSS_SOURCE_SYSTEM,
} from '@nexus/connectors-autodesk-forma';
import {
  AUTODESK_OSS_SOURCE_SYSTEM,
  INTEGRATION_HEALTH_JOBS,
  MODEL_SOURCE_SYSTEMS,
  isSiteLinkSource,
} from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig, type WorkerConfig } from '../src/config/env.js';
import {
  autodeskModelSource,
  createWorkerAutodeskConnector,
  createWorkerAutodeskShared,
  createWorkerOssConnector,
  ossModelSource,
} from '../src/jobs/bim-source-sync/autodesk-model-source.js';
import { workerBimSourceSyncSteps, workerOssBimSourceSyncSteps } from '../src/jobs/jobs.module.js';

/**
 * P2-OSS (ADR 0027): the worker's Forge bucket configuration. `AUTODESK_OSS_BUCKETS` unset: no bucket source and no
 * job, and Forma is unchanged. Set: the bucket connector is built on the SAME sign-in client as Forma (no request
 * is made), with the model-translate step first of its steps. Buckets without the service account: the worker
 * refuses to start.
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

const ossSteps = (config: WorkerConfig): string[] | null => {
  const shared = createWorkerAutodeskShared(config.autodesk, config.autodeskOss !== undefined);
  const steps = workerOssBimSourceSyncSteps(
    createWorkerOssConnector(shared, config.autodeskOss),
    config,
  );
  return steps ? steps.afterVersions!.map((step) => step.name) : null;
};

describe('the Forge bucket source of the worker (P2-OSS)', () => {
  it('one source code for the connector, the shared lists and migration 0041', () => {
    expect(CONNECTOR_OSS_SOURCE_SYSTEM).toBe(AUTODESK_OSS_SOURCE_SYSTEM);
    expect(AUTODESK_OSS_SOURCE_SYSTEM).toBe('autodesk_oss');
    expect(MODEL_SOURCE_SYSTEMS).toContain('autodesk_oss');
    expect(isSiteLinkSource('autodesk_oss')).toBe(false);
    expect(INTEGRATION_HEALTH_JOBS.autodesk_oss).toEqual(['bim_source_sync']);
    expect(AUTODESK_OSS_ENV).toEqual({
      buckets: 'AUTODESK_OSS_BUCKETS',
      region: 'AUTODESK_OSS_REGION',
    });
  });

  it('no buckets: no bucket source, and Forma has its steps as before', () => {
    const config = loadWorkerConfig({ ...base, ...autodeskEnv(), AUTODESK_OSS_BUCKETS: '' });
    expect(config.autodeskOss).toBeUndefined();
    expect(ossSteps(config)).toBeNull();
    expect(
      workerBimSourceSyncSteps(
        createWorkerAutodeskConnector(config.autodesk),
        config,
      )!.afterVersions!.map((s) => s.name),
    ).toEqual(['levels-plans', 'model-sync']);
  });

  it('buckets set: the steps start with the conversion order; the region is read and checked', () => {
    const config = loadWorkerConfig({
      ...base,
      ...autodeskEnv(),
      AUTODESK_OSS_BUCKETS: ' synthetic-a , synthetic.b ',
      AUTODESK_OSS_REGION: 'emea',
    });
    expect(config.autodeskOss).toEqual({ buckets: ['synthetic-a', 'synthetic.b'], region: 'EMEA' });
    expect(ossSteps(config)).toEqual(['model-translate', 'levels-plans', 'model-sync']);
    const shapes = loadWorkerConfig({
      ...base,
      ...autodeskEnv(),
      AUTODESK_OSS_BUCKETS: 'synthetic-a',
      AUTODESK_SHAPE_READER_ENABLED: 'true',
    });
    expect(ossSteps(shapes)).toEqual([
      'model-translate',
      'levels-plans',
      'model-sync',
      'shape-fill',
    ]);
    const connector = createWorkerOssConnector(
      createWorkerAutodeskShared(config.autodesk, true),
      config.autodeskOss,
    )!;
    expect(connector.region).toBe('EMEA');
    expect(ossModelSource(connector).readEveryRun).toBe(true);
  });

  it('refuses a bad bucket key, a region Autodesk does not list, and buckets without the service account', () => {
    expect(() =>
      loadWorkerConfig({ ...base, ...autodeskEnv(), AUTODESK_OSS_BUCKETS: 'Has Spaces' }),
    ).toThrow(/AUTODESK_OSS_BUCKETS/);
    expect(() =>
      loadWorkerConfig({
        ...base,
        ...autodeskEnv(),
        AUTODESK_OSS_BUCKETS: 'synthetic-a',
        AUTODESK_OSS_REGION: 'MARS',
      }),
    ).toThrow(/AUTODESK_OSS_REGION/);
    expect(() => loadWorkerConfig({ ...base, AUTODESK_OSS_BUCKETS: 'synthetic-a' })).toThrow(
      /AUTODESK_OSS_BUCKETS: set, but the Autodesk service account is not/,
    );
  });

  it('the Forma connector and the bucket connector share ONE sign-in client and ONE request budget (review M2)', () => {
    const config = loadWorkerConfig({
      ...base,
      ...autodeskEnv(),
      AUTODESK_OSS_BUCKETS: 'synthetic-a',
    });
    const shared = createWorkerAutodeskShared(config.autodesk, true)!;
    expect(shared).not.toBeNull();
    const forma = createWorkerAutodeskConnector(config.autodesk, shared)!;
    const oss = createWorkerOssConnector(shared, config.autodeskOss)!;
    // The same objects, not equal copies: one exchange limit and one share of every Autodesk limit for both.
    expect(forma.signIn).toBe(shared.signIn);
    expect(oss.signIn).toBe(shared.signIn);
    expect(forma.budget).toBe(shared.budget);
    expect(oss.budget).toBe(shared.budget);
    expect(autodeskModelSource(forma).budget).toBe(ossModelSource(oss).budget);
    expect(createWorkerOssConnector(null, config.autodeskOss)).toBeNull();
    expect(createWorkerOssConnector(shared, undefined)).toBeNull();
    expect(createWorkerAutodeskShared(undefined, true)).toBeNull();
  });
});
