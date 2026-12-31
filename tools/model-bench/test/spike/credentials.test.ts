import { describe, expect, it } from 'vitest';
import {
  ApsClient,
  SPIKE_READ_SCOPE,
  credentialNames,
  readApsCredentials,
  takeBenchSecrets,
  withoutApsVariables,
} from '../../src/lib/aps.js';
import { spikeAccess, takeSpikeSecrets, twoLeggedSource } from '../../src/spike/tokens.js';
import { spikeFake } from './fake-spike.js';

/** P2-41a-PREP, Q820: the bench reads the application's names first, the bench's own as the fallback. */
describe('the credential names', () => {
  const app = {
    AUTODESK_CLIENT_ID: 'synthetic-app-id',
    AUTODESK_CLIENT_SECRET: 'synthetic-app-secret',
  };
  const bench = {
    APS_CLIENT_ID: 'synthetic-bench-id',
    APS_CLIENT_SECRET: 'synthetic-bench-secret',
  };

  it("reads the application's pair first, the bench's own otherwise, and never mixes them", () => {
    expect(credentialNames({ ...app, ...bench })).toBe('AUTODESK_*');
    expect(readApsCredentials({ ...app, ...bench })).toEqual({
      clientId: 'synthetic-app-id',
      clientSecret: 'synthetic-app-secret',
    });
    expect(readApsCredentials(bench)).toEqual({
      clientId: 'synthetic-bench-id',
      clientSecret: 'synthetic-bench-secret',
    });
    expect(credentialNames({})).toBeNull();
    // A half pair of the application's names is an error naming the missing one, even with the bench's pair set.
    expect(() => readApsCredentials({ AUTODESK_CLIENT_ID: 'x', ...bench })).toThrow(
      /AUTODESK_CLIENT_SECRET/,
    );
    expect(() => readApsCredentials({})).toThrow(
      /AUTODESK_CLIENT_ID and AUTODESK_CLIENT_SECRET.*APS_CLIENT_ID and APS_CLIENT_SECRET|APS_CLIENT_ID and APS_CLIENT_SECRET/s,
    );
  });

  it('takes every APS_* and AUTODESK_* variable out of the environment, values never shown', () => {
    const env: Record<string, string | undefined> = {
      ...app,
      ...bench,
      AUTODESK_SERVICE_ACCOUNT_ID: 'synthetic-sa',
      AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: 'synthetic-sa-private-key',
      AUTODESK_SHAPE_READER_ENABLED: 'false',
      PATH: '/bin',
    };
    const secrets = takeSpikeSecrets(env);
    expect(Object.keys(env)).toEqual(['PATH']);
    expect(secrets.apsNames).toBe('AUTODESK_*');
    // The connector's own names only, for its sign-in client: not the switch, not anything else of AUTODESK_*.
    expect(Object.keys(secrets.serviceAccountEnv ?? {}).sort()).toEqual([
      'AUTODESK_CLIENT_ID',
      'AUTODESK_CLIENT_SECRET',
      'AUTODESK_SERVICE_ACCOUNT_ID',
      'AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY',
    ]);
    // The write file's own reading holds the pair only: never the service account's key.
    const pairOnly = takeBenchSecrets({
      ...app,
      AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: 'synthetic-sa-private-key',
    });
    // Exactly these keys, with a full environment too: nothing of the service account, nothing by prefix.
    expect(Object.keys(pairOnly).sort()).toEqual(['aps', 'apsNames', 'apsProblem']);
    expect(
      Object.keys(
        takeBenchSecrets({
          ...app,
          ...bench,
          AUTODESK_SERVICE_ACCOUNT_ID: 'synthetic-sa',
          AUTODESK_SERVICE_ACCOUNT_KEY_ID: 'synthetic-sa-key-id',
          AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: 'synthetic-sa-private-key',
          AUTODESK_SHAPE_READER_ENABLED: 'true',
        }),
      ).sort(),
    ).toEqual(['aps', 'apsNames', 'apsProblem']);
    expect(JSON.stringify(pairOnly)).not.toContain('synthetic-sa');
    // No service account variable set: none is copied, not even the pair.
    expect(takeSpikeSecrets({ ...app }).serviceAccountEnv).toBeNull();
    expect(withoutApsVariables({ ...app, ...bench, HOME: '/h' })).toEqual({ HOME: '/h' });
    expect(JSON.stringify(new ApsClient(secrets.aps!))).not.toContain('synthetic-app-secret');
  });

  it('uses the service account only when its variables are set, and reads with the pair alone otherwise', () => {
    const fake = spikeFake();
    const pairOnly = spikeAccess(takeSpikeSecrets({ ...app }), fake.fetch);
    expect(pairOnly.twoLegged).not.toBeNull();
    expect(pairOnly.serviceAccount).toBeNull();
    // A half service account is said by name, never by value.
    const half = spikeAccess(
      takeSpikeSecrets({ ...app, AUTODESK_SERVICE_ACCOUNT_ID: 'synthetic-sa' }),
      fake.fetch,
    );
    expect(half.serviceAccount).toBeNull();
    expect(half.problems.join(' ')).toMatch(/AUTODESK_SERVICE_ACCOUNT_KEY_ID/);
    expect(half.problems.join(' ')).not.toContain('synthetic');
  });

  it('asks for read scopes only in the spike', async () => {
    for (const good of [
      'data:read',
      'bucket:read',
      'viewables:read',
      'data:read:urn:adsk.objects:os.object:b/k.rvt',
    ]) {
      expect(SPIKE_READ_SCOPE.test(good), good).toBe(true);
    }
    for (const bad of [
      'data:write',
      'bucket:create',
      'data:create',
      'data:read data:write',
      'code:all',
    ]) {
      expect(SPIKE_READ_SCOPE.test(bad), bad).toBe(false);
    }
    const fake = spikeFake();
    const source = twoLeggedSource(
      new ApsClient(takeBenchSecrets({ ...app }).aps!, { fetch: (u, i) => fake.fetch(u, i) }),
    );
    await expect(source.getToken({ scopes: ['data:write'] })).rejects.toThrow(/read scopes only/);
    await expect(source.getToken({ scopes: ['data:read', 'bucket:create'] })).rejects.toThrow(
      /read scopes only/,
    );
    expect(fake.scopes).toEqual([]);
    const token = await source.getToken({ scopes: ['data:read'] });
    expect(token.accessToken).toMatch(/^synthetic-token-/);
    // Kept: a second ask makes no exchange.
    await source.getToken({ scopes: ['data:read'] });
    expect(fake.scopes).toEqual(['data:read']);
  });
});

describe("the product's application never writes (Q821)", () => {
  it('a command that writes refuses the AUTODESK_* pair, and takes the bench pair', async () => {
    const { takeWriteCredentials } = await import('../../src/lib/aps.js');
    const env: Record<string, string | undefined> = {
      AUTODESK_CLIENT_ID: 'synthetic-app-id',
      AUTODESK_CLIENT_SECRET: 'synthetic-app-secret',
      APS_CLIENT_ID: 'synthetic-bench-id',
      APS_CLIENT_SECRET: 'synthetic-bench-secret',
    };
    expect(() => takeWriteCredentials(env)).toThrow(/APS_CLIENT_ID and APS_CLIENT_SECRET/);
    // Taken out of the environment all the same.
    expect(Object.keys(env)).toEqual([]);
    expect(takeWriteCredentials({ APS_CLIENT_ID: 'b', APS_CLIENT_SECRET: 'c' })).toEqual({
      clientId: 'b',
      clientSecret: 'c',
    });
  });

  it('a read-only client asks for no write scope, and sends nothing when asked to', async () => {
    const { takeApsClient } = await import('../../src/lib/aps.js');
    const fake = spikeFake();
    const readOnly = new ApsClient(
      { clientId: 'a', clientSecret: 'b' },
      { fetch: (u, i) => fake.fetch(u, i), readOnly: true },
    );
    await expect(readOnly.token(['data:read', 'data:write'])).rejects.toThrow(/read scopes only/);
    await expect(readOnly.ensureBucket('US')).rejects.toThrow(/read scopes only/);
    expect(fake.seen).toEqual([]);
    expect((await readOnly.token(['viewables:read'])).access_token).toMatch(/^synthetic-token-/);
    // The bench's page server gets a read-only client from the product's pair.
    const client = takeApsClient({ AUTODESK_CLIENT_ID: 'a', AUTODESK_CLIENT_SECRET: 'b' });
    expect(client).not.toBeNull();
    await expect(client!.ensureBucket('US')).rejects.toThrow(/read scopes only/);
  });

  it("the spike's client of the AUTODESK_* pair orders nothing: no bucket, no translation, no request sent", async () => {
    const fake = spikeFake();
    const access = spikeAccess(
      takeSpikeSecrets({
        AUTODESK_CLIENT_ID: 'synthetic-app-id',
        AUTODESK_CLIENT_SECRET: 'synthetic-app-secret',
      }),
      fake.fetch,
    );
    await expect(
      access.aps!.ensureBucket('US', { key: 'synthetic-bucket', policy: 'temporary' }),
    ).rejects.toThrow(/read scopes only/);
    await expect(
      access.aps!.startModelTranslation('dXJu', 'US', { format: 'svf', force: false }),
    ).rejects.toThrow(/read scopes only/);
    expect(fake.seen).toEqual([]);
    expect(fake.scopes).toEqual([]);
  });
});
