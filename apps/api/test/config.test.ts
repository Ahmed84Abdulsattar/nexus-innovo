import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config/env.js';
import { makeKeys, signToken, TEST_ENV, TENANT_ID } from './helpers/auth.js';

describe('loadConfig', () => {
  it('listens on PORT, 3000 by default, and refuses a bad port', () => {
    expect(loadConfig({ ...TEST_ENV }).http.port).toBe(3000);
    expect(loadConfig({ ...TEST_ENV, PORT: '' }).http.port).toBe(3000);
    expect(loadConfig({ ...TEST_ENV, PORT: '3411' }).http.port).toBe(3411);
    for (const bad of ['0', '65536', 'abc', '3000.5', '-1']) {
      expect(() => loadConfig({ ...TEST_ENV, PORT: bad })).toThrow(ConfigError);
    }
  });

  it('derives issuer, audiences and the JWKS url from the environment', () => {
    const c = loadConfig({ ...TEST_ENV });
    expect(c.auth.issuer).toBe(`https://login.microsoftonline.com/${TENANT_ID}/v2.0`);
    expect(c.auth.audiences).toEqual(['api://nexus-api', TEST_ENV.ENTRA_API_CLIENT_ID]);
    expect(c.auth.jwksUrl).toBe(
      `https://login.microsoftonline.com/${TENANT_ID}/discovery/v2.0/keys`,
    );
    expect(c.auth.requiredScope).toBe('access_as_user');
  });

  it('takes the JWKS url from ENTRA_JWKS_URL when set', () => {
    const c = loadConfig({ ...TEST_ENV, ENTRA_JWKS_URL: 'http://localhost:9999/keys' });
    expect(c.auth.jwksUrl).toBe('http://localhost:9999/keys');
  });

  it('refuses to start without the Entra variables', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({ ...TEST_ENV, ENTRA_TENANT_ID: 'not-a-guid' })).toThrow(
      /ENTRA_TENANT_ID/,
    );
    expect(() => loadConfig({ ...TEST_ENV, ENTRA_API_AUDIENCE: '' })).toThrow(/ENTRA_API_AUDIENCE/);
  });

  it('refuses AUTH_MODE=dev outside APP_ENV=local', () => {
    expect(() => loadConfig({ ...TEST_ENV, AUTH_MODE: 'dev', APP_ENV: 'dev' })).toThrow(
      /AUTH_MODE/,
    );
    expect(() => loadConfig({ ...TEST_ENV, AUTH_MODE: 'dev', APP_ENV: 'prod' })).toThrow(
      /AUTH_MODE/,
    );
    expect(loadConfig({ ...TEST_ENV, AUTH_MODE: 'dev', APP_ENV: 'local' }).auth.mode).toBe('dev');
  });

  describe('DATABASE_URL', () => {
    const plain = 'postgres://nexus_api@db.example:5432/nexus';

    it('is required and must be a postgres URL', () => {
      const env: Record<string, string> = { ...TEST_ENV };
      delete env['DATABASE_URL'];
      expect(() => loadConfig(env)).toThrow(/DATABASE_URL/);
      expect(() => loadConfig({ ...TEST_ENV, DATABASE_URL: 'mysql://x' })).toThrow(/DATABASE_URL/);
    });

    it('needs no TLS locally but requires it in dev and prod (L9)', () => {
      expect(loadConfig({ ...TEST_ENV, APP_ENV: 'local', DATABASE_URL: plain }).database.url).toBe(
        plain,
      );
      for (const appEnv of ['dev', 'prod']) {
        expect(() => loadConfig({ ...TEST_ENV, APP_ENV: appEnv, DATABASE_URL: plain })).toThrow(
          /must use TLS/,
        );
        expect(
          loadConfig({
            ...TEST_ENV,
            APP_ENV: appEnv,
            CORS_ALLOWED_ORIGINS: 'https://nexus.example',
            DATABASE_URL: plain + '?sslmode=verify-full',
          }).database.poolMax,
        ).toBe(10);
      }
    });

    it('refuses the PgBouncer port, where LISTEN is deaf (M4)', () => {
      expect(() =>
        loadConfig({ ...TEST_ENV, DATABASE_URL: 'postgres://nexus_api@db.example:6432/nexus' }),
      ).toThrow(/6432/);
    });

    it('refuses a ?port= parameter that would override the port (N3) and a TLS-looking flag next to sslmode=disable (N2)', () => {
      expect(() =>
        loadConfig({
          ...TEST_ENV,
          DATABASE_URL: 'postgres://nexus_api@db.example:5432/nexus?port=6432',
        }),
      ).toThrow(/query parameter/);
      expect(() =>
        loadConfig({
          ...TEST_ENV,
          APP_ENV: 'prod',
          DATABASE_URL: 'postgres://nexus_api@db.example:5432/nexus?ssl=true&sslmode=disable',
        }),
      ).toThrow(/must use TLS/);
    });

    it('never puts the URL in an error', () => {
      try {
        loadConfig({ ...TEST_ENV, APP_ENV: 'prod', DATABASE_URL: 'postgres://u:hunter2@h:5432/d' });
        expect.unreachable();
      } catch (error) {
        expect((error as Error).message).not.toContain('hunter2');
      }
    });
  });

  it('LOG_LEVEL is info by default and can only add detail (the alerts read info lines)', () => {
    expect(loadConfig({ ...TEST_ENV }).logLevel).toBe('info');
    expect(loadConfig({ ...TEST_ENV, LOG_LEVEL: '' }).logLevel).toBe('info');
    expect(loadConfig({ ...TEST_ENV, LOG_LEVEL: 'debug' }).logLevel).toBe('debug');
    expect(loadConfig({ ...TEST_ENV, LOG_LEVEL: 'Verbose' }).logLevel).toBe('verbose');
    for (const bad of ['warn', 'error', 'silent', 'trace']) {
      expect(() => loadConfig({ ...TEST_ENV, LOG_LEVEL: bad })).toThrow(
        /LOG_LEVEL: use info \(default\), debug or verbose/,
      );
    }
  });

  describe('APPLICATIONINSIGHTS_CONNECTION_STRING', () => {
    const key = 'InstrumentationKey=00000000-0000-4000-8000-00000000a111';
    const good = `${key};IngestionEndpoint=https://uaenorth-0.in.applicationinsights.azure.com/;LiveEndpoint=https://uaenorth.livediagnostics.monitor.azure.com/;ApplicationId=00000000-0000-4000-8000-00000000a222`;

    const canonical = `${key};IngestionEndpoint=https://uaenorth-0.in.applicationinsights.azure.com/`;
    const telemetryOf = (value: string): string | undefined =>
      loadConfig({ ...TEST_ENV, APPLICATIONINSIGHTS_CONNECTION_STRING: value }).telemetry
        ?.connectionString;

    it('unset or blank means no telemetry at all', () => {
      expect(loadConfig({ ...TEST_ENV }).telemetry).toBeUndefined();
      expect(
        loadConfig({ ...TEST_ENV, APPLICATIONINSIGHTS_CONNECTION_STRING: '  ' }).telemetry,
      ).toBeUndefined();
      // The identity alone switches nothing on.
      expect(
        loadConfig({ ...TEST_ENV, AZURE_CLIENT_ID: '00000000-0000-4000-8000-00000000c333' })
          .telemetry,
      ).toBeUndefined();
    });

    it('takes the string Azure gives, with or without the identity of the app', () => {
      expect(
        loadConfig({ ...TEST_ENV, APPLICATIONINSIGHTS_CONNECTION_STRING: good }).telemetry,
      ).toEqual({ connectionString: canonical, managedIdentityClientId: undefined });
      expect(
        loadConfig({
          ...TEST_ENV,
          APPLICATIONINSIGHTS_CONNECTION_STRING: good,
          AZURE_CLIENT_ID: '00000000-0000-4000-8000-00000000C333',
        }).telemetry?.managedIdentityClientId,
      ).toBe('00000000-0000-4000-8000-00000000c333');
      expect(() => loadConfig({ ...TEST_ENV, AZURE_CLIENT_ID: 'not-a-guid' })).toThrow(
        /AZURE_CLIENT_ID/,
      );
    });

    it('hands the SDK a string rebuilt from the checked parts, never the raw value (L1)', () => {
      // Case of the keys, spaces, a path, the other Azure keys and a trailing ";" all end as the same string.
      for (const raw of [
        good,
        canonical,
        `${canonical};`,
        ` instrumentationkey = 00000000-0000-4000-8000-00000000A111 ; INGESTIONENDPOINT = https://UAENORTH-0.in.applicationinsights.azure.com/v2/track?x=1#y `,
        `${key};IngestionEndpoint=https://uaenorth-0.in.applicationinsights.azure.com:443`,
      ]) {
        expect(telemetryOf(raw), raw).toBe(canonical);
      }
    });

    it('refuses what two parsers could read differently: duplicates, unknown keys, userinfo, a port (L1)', () => {
      const azure = 'https://uaenorth-0.in.applicationinsights.azure.com/';
      for (const bad of [
        // Which IngestionEndpoint wins depends on the parser.
        `${key};IngestionEndpoint=${azure};IngestionEndpoint=https://collector.example.test/`,
        `${key};IngestionEndpoint=https://collector.example.test/;IngestionEndpoint=${azure}`,
        `${key};IngestionEndpoint=${azure};ingestionendpoint=${azure}`,
        `${key};${key};IngestionEndpoint=${azure}`,
        // A key with a space in front is another key for a parser that does not trim; EndpointSuffix then
        // builds the endpoint.
        `${key}; IngestionEndpoint=${azure};EndpointSuffix=example.test`,
        `${key};EndpointSuffix=example.test`,
        `${key};IngestionEndpoint=${azure};Authorization=ikey`,
        `${key};IngestionEndpoint=${azure};AadAudience=https://example.test`,
        `${key};IngestionEndpoint=${azure};junk`,
        `${key};IngestionEndpoint=https://user@uaenorth-0.in.applicationinsights.azure.com/`,
        `${key};IngestionEndpoint=https://user:pw@uaenorth-0.in.applicationinsights.azure.com/`,
        `${key};IngestionEndpoint=https://uaenorth-0.in.applicationinsights.azure.com:8443/`,
        `${key};IngestionEndpoint=https://uaenorth-0.in.applicationinsights.azure.com.:443@example.test/`,
      ]) {
        expect(
          () => loadConfig({ ...TEST_ENV, APPLICATIONINSIGHTS_CONNECTION_STRING: bad }),
          bad,
        ).toThrow(/APPLICATIONINSIGHTS_CONNECTION_STRING: must look like/);
      }
    });

    it('refuses OpenTelemetry and Azure Monitor variables that could redirect or widen telemetry (L2)', () => {
      const on = { ...TEST_ENV, APPLICATIONINSIGHTS_CONNECTION_STRING: good };
      for (const name of [
        'OTEL_EXPORTER_OTLP_ENDPOINT',
        'OTEL_TRACES_EXPORTER',
        'OTEL_NODE_ENABLED_INSTRUMENTATIONS',
        'OTEL_RESOURCE_ATTRIBUTES',
        'OTEL_SERVICE_NAME_2',
        'OTEL_',
        'APPLICATIONINSIGHTS_CONFIGURATION_CONTENT',
        'APPLICATIONINSIGHTS_CONFIGURATION_FILE',
      ]) {
        let message = '';
        try {
          loadConfig({ ...on, [name]: 'https://collector.example.test' });
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message, name).toContain(
          `${name}: not allowed while APPLICATIONINSIGHTS_CONNECTION_STRING is set`,
        );
        expect(message, name).not.toContain('example.test');
        // Without telemetry nothing reads them, so they stop nothing.
        expect(loadConfig({ ...TEST_ENV, [name]: 'x' }).telemetry, name).toBeUndefined();
      }
      // Every offender is named at once.
      expect(() =>
        loadConfig({ ...on, OTEL_TRACES_EXPORTER: 'otlp', OTEL_LOGS_EXPORTER: 'otlp' }),
      ).toThrow(/OTEL_LOGS_EXPORTER: not allowed[^\n]*\n\s+OTEL_TRACES_EXPORTER: not allowed/);
      // The display name, and names that only look alike, are fine.
      expect(
        loadConfig({
          ...on,
          OTEL_SERVICE_NAME: 'nexus-api',
          MY_OTEL_FLAG: '1',
          APPLICATIONINSIGHTS_STATSBEAT_DISABLED: 'true',
        }).telemetry?.connectionString,
      ).toBe(canonical);
    });

    it('needs the identity of the app outside local: Azure accepts no telemetry without it', () => {
      const id = '00000000-0000-4000-8000-00000000c333';
      const azure = {
        ...TEST_ENV,
        TRUST_PROXY: '1',
        CORS_ALLOWED_ORIGINS: 'https://nexus.example',
        DATABASE_URL: 'postgres://nexus_api@db.example:5432/nexus?sslmode=verify-full',
      };
      for (const APP_ENV of ['dev', 'prod']) {
        // Without telemetry the identity is not needed.
        expect(loadConfig({ ...azure, APP_ENV }).telemetry).toBeUndefined();
        expect(() =>
          loadConfig({ ...azure, APP_ENV, APPLICATIONINSIGHTS_CONNECTION_STRING: good }),
        ).toThrow(/AZURE_CLIENT_ID: required when APPLICATIONINSIGHTS_CONNECTION_STRING is set/);
        expect(
          loadConfig({
            ...azure,
            APP_ENV,
            APPLICATIONINSIGHTS_CONNECTION_STRING: good,
            AZURE_CLIENT_ID: id,
          }).telemetry,
        ).toEqual({ connectionString: canonical, managedIdentityClientId: id });
      }
    });

    it('refuses a string that would send telemetry anywhere but Azure Monitor, without printing it', () => {
      for (const bad of [
        'not a connection string',
        key,
        `${key};IngestionEndpoint=http://uaenorth-0.in.applicationinsights.azure.com/`,
        `${key};IngestionEndpoint=https://collector.example.test/`,
        `${key};IngestionEndpoint=https://applicationinsights.azure.com.example.test/`,
        `${key};IngestionEndpoint=https://evil-applicationinsights.azure.com/`,
        'InstrumentationKey=abc;IngestionEndpoint=https://uaenorth-0.in.applicationinsights.azure.com/',
      ]) {
        let message = '';
        try {
          loadConfig({ ...TEST_ENV, APPLICATIONINSIGHTS_CONNECTION_STRING: bad });
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message, bad).toContain('APPLICATIONINSIGHTS_CONNECTION_STRING: must look like');
        expect(message, bad).not.toContain('00000000-0000-4000-8000-00000000a111');
        expect(message, bad).not.toContain('example.test');
      }
    });
  });

  it('AUTODESK_VIEWER_TOKEN_CHOICE: blank is the default, a choice on the list is kept, a typo stops the start (Q711)', () => {
    expect(loadConfig({ ...TEST_ENV }).autodesk.viewerTokenChoice).toBeUndefined();
    expect(
      loadConfig({ ...TEST_ENV, AUTODESK_VIEWER_TOKEN_CHOICE: '  ' }).autodesk.viewerTokenChoice,
    ).toBeUndefined();
    expect(
      loadConfig({ ...TEST_ENV, AUTODESK_VIEWER_TOKEN_CHOICE: ' service_account_one_file ' })
        .autodesk.viewerTokenChoice,
    ).toBe('service_account_one_file');
    for (const typo of ['service_account_viewable', 'SERVICE_ACCOUNT_VIEWABLES', 'data:write']) {
      expect(() => loadConfig({ ...TEST_ENV, AUTODESK_VIEWER_TOKEN_CHOICE: typo })).toThrow(
        /AUTODESK_VIEWER_TOKEN_CHOICE/,
      );
    }
    expect(loadConfig({ ...TEST_ENV }).autodesk.appEnv).toBe('local');
  });

  it('a one-file AUTODESK_VIEWER_TOKEN_CHOICE with more than 5 API replicas stops the start, naming the shared count (Q780)', () => {
    for (const choice of ['service_account_one_file', 'two_legged_one_file']) {
      expect(() =>
        loadConfig({ ...TEST_ENV, AUTODESK_VIEWER_TOKEN_CHOICE: choice, API_MAX_REPLICAS: '6' }),
      ).toThrow(/API_MAX_REPLICAS.*count the replicas share.*Q780/s);
      expect(
        loadConfig({ ...TEST_ENV, AUTODESK_VIEWER_TOKEN_CHOICE: choice, API_MAX_REPLICAS: '5' })
          .autodesk.maxReplicas,
      ).toBe(5);
    }
    // The default choice makes about one exchange an hour a replica: any replica count is fine.
    for (const choice of [undefined, 'service_account_viewables']) {
      const env: Record<string, string> = { ...TEST_ENV, API_MAX_REPLICAS: '10' };
      if (choice) env['AUTODESK_VIEWER_TOKEN_CHOICE'] = choice;
      expect(loadConfig(env).autodesk.maxReplicas).toBe(10);
    }
  });

  it('config.autodesk.env reads every value by name but never prints the two secrets (Q795)', () => {
    // Made-up values, short and plain on purpose.
    const secret = 'made-up-client-secret';
    const key = 'made-up-private-key-text';
    const config = loadConfig({
      ...TEST_ENV,
      AUTODESK_CLIENT_ID: 'client-id-aaaa',
      AUTODESK_CLIENT_SECRET: secret,
      AUTODESK_SERVICE_ACCOUNT_ID: 'account-id-bbbb',
      AUTODESK_SERVICE_ACCOUNT_KEY_ID: 'key-id-cccc',
      AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: key,
    });
    const env = config.autodesk.env;
    expect(env['AUTODESK_CLIENT_SECRET']).toBe(secret);
    expect(env['AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY']).toBe(key);
    expect(env['AUTODESK_CLIENT_ID']).toBe('client-id-aaaa');
    for (const text of [
      JSON.stringify(env),
      JSON.stringify(config),
      JSON.stringify(config, null, 2),
      inspect(env),
      inspect(config, { depth: Infinity }),
      inspect(config, { showHidden: true, depth: Infinity }),
      inspect(config, { getters: true, depth: Infinity }),
      JSON.stringify({ ...env }),
      JSON.stringify(Object.entries(env)),
    ]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(key);
    }
    expect(JSON.parse(JSON.stringify(env))).toEqual({
      AUTODESK_CLIENT_ID: 'client-id-aaaa',
      AUTODESK_CLIENT_SECRET: '[redacted]',
      AUTODESK_SERVICE_ACCOUNT_ID: 'account-id-bbbb',
      AUTODESK_SERVICE_ACCOUNT_KEY_ID: 'key-id-cccc',
      AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: '[redacted]',
    });
    expect(inspect(env)).toContain('[redacted]');
    // Not set: nothing to hide, and nothing is shown for it.
    const empty = loadConfig({ ...TEST_ENV }).autodesk.env;
    expect(empty['AUTODESK_CLIENT_SECRET']).toBeUndefined();
    expect(JSON.stringify(empty)).not.toContain('[redacted]');
  });

  it('API_MAX_REPLICAS: 1 by default and when blank, a whole number from 1 to 100 is kept, anything else stops the start (Q780)', () => {
    expect(loadConfig({ ...TEST_ENV }).autodesk.maxReplicas).toBe(1);
    expect(loadConfig({ ...TEST_ENV, API_MAX_REPLICAS: '' }).autodesk.maxReplicas).toBe(1);
    expect(loadConfig({ ...TEST_ENV, API_MAX_REPLICAS: '10' }).autodesk.maxReplicas).toBe(10);
    for (const bad of ['0', '-1', '2.5', '101', 'ten']) {
      expect(() => loadConfig({ ...TEST_ENV, API_MAX_REPLICAS: bad })).toThrow(/API_MAX_REPLICAS/);
    }
  });

  it('defaults AUTH_MODE to entra', () => {
    const env: Record<string, string> = { ...TEST_ENV };
    delete env['AUTH_MODE'];
    expect(loadConfig(env).auth.mode).toBe('entra');
  });
});

describe('remote JWKS from config', () => {
  let server: Server;
  let url: string;
  let keys: Awaited<ReturnType<typeof makeKeys>>;

  beforeAll(async () => {
    keys = await makeKeys();
    server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ keys: [keys.publicJwk] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/keys`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('verifies a token against the JWKS served at the configured url', async () => {
    const config = loadConfig({ ...TEST_ENV, ENTRA_JWKS_URL: url });
    const jwks = createRemoteJWKSet(new URL(config.auth.jwksUrl));
    const { payload } = await jwtVerify(await signToken({ keys }), jwks, {
      issuer: config.auth.issuer,
      audience: config.auth.audiences,
    });
    expect(payload['tid']).toBe(TENANT_ID);
  });
});
