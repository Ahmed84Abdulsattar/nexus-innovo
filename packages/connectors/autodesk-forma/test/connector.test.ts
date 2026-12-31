import { RequestBudgetExceededError } from '@nexus/connectors-core';
import {
  AUTODESK_SHAPED_FIXTURE,
  AUTODESK_SHAPED_IDS as IDS,
  SYNTHETIC_PDF_TEXT,
  deepKeys,
  drain,
  modelItemPagesViolations,
  modelProjectPagesViolations,
  modelVersionListViolations,
  type AutodeskShapedFixture,
} from '@nexus/connectors-core/testing';
import { describe, expect, it, vi } from 'vitest';
import { AutodeskRequestError } from '../src/errors.js';
import { SIGNED_HOST_SUFFIXES, encodeVersionUrn, isAllowedSignedUrl } from '../src/endpoints.js';
import { mapSvfMetadata } from '../src/mapping.js';
import {
  COOKIE_NAMES,
  DERIVATIVE_HOST,
  SIGNED_QUERY,
  STORAGE_HOST,
  SYNTHETIC_SECRET,
  fakeAutodesk,
  makeConnector,
} from './fake-autodesk.js';
import {
  SYNTHETIC_LEVEL_DATA,
  SYNTHETIC_MANIFEST,
  SYNTHETIC_MANIFEST_BOTH,
  SYNTHETIC_MANIFEST_IN_PROGRESS,
  SYNTHETIC_MANIFEST_SVF,
  SYNTHETIC_SVF_METADATA,
  SYNTHETIC_SVF_URN,
} from './fixtures.js';
import { makeZip } from './zip-builder.js';

/** P2-29: paging, the region header, 429 handling, the reads of ADR 0025 and ADR 0026, and what errors hold. */

const project = { externalId: IDS.project1, hubExternalId: IDS.hub, region: 'EMEA' };
const rvt3 = { externalId: IDS.rvtVersion3, project };
const LEVEL_DATA_URN = 'urn:adsk.viewing:fs.file:c3ludGhldGlj/output/Resource/AECModelData.json';
const withModel = () =>
  fakeAutodesk({
    manifests: { [IDS.rvtVersion3]: SYNTHETIC_MANIFEST },
    levelData: { [LEVEL_DATA_URN]: SYNTHETIC_LEVEL_DATA },
  });
describe('paging', () => {
  it('asks for page after page by number, and never follows an address from an answer', async () => {
    const fake = fakeAutodesk();
    const connector = makeConnector(fake, { pageLimit: 50 });
    const pages = await drain(connector.listProjects());
    expect(modelProjectPagesViolations(pages)).toEqual([]);
    expect(pages.flatMap((p) => p.projects).map((p) => p.externalId)).toEqual([
      IDS.project1,
      IDS.project2,
    ]);
    expect(pages[pages.length - 1]).toMatchObject({ last: true, complete: true });

    const projectCalls = fake.apiCalls().filter((c) => c.path.endsWith('/projects'));
    expect(projectCalls.map((c) => c.search)).toEqual([
      '?page%5Bnumber%5D=0&page%5Blimit%5D=50',
      '?page%5Bnumber%5D=1&page%5Blimit%5D=50',
    ]);
    // The fixture's `links.next` point at another host: it is never called, so the token never goes there.
    expect(fake.calls.every((c) => c.host === 'developer.api.autodesk.com')).toBe(true);
    // The hub list and its attempts are part of the first page.
    expect(pages.map((p) => p.attempts)).toEqual([2, 1]);
  });

  it('reads every page of a folder before it calls the folder complete', async () => {
    const fake = fakeAutodesk();
    const connector = makeConnector(fake);
    const pages = await drain(connector.walkFolders(project));
    expect(modelItemPagesViolations(pages)).toEqual([]);
    expect(pages[pages.length - 1]).toMatchObject({ last: true, complete: true });
    const models = fake
      .apiCalls()
      .filter((c) => c.path.includes(encodeURIComponent(IDS.modelsFolder)))
      .map((c) => new URLSearchParams(c.search).get('page[number]'));
    expect(models).toEqual(['0', '1']);
    // The Models folder is completed on its second page only.
    const completedAt = pages.findIndex((p) => p.completedFolders.includes(IDS.modelsFolder));
    expect(pages[completedAt]!.items.map((i) => i.name)).toEqual(['Synthetic-Structure.IFC']);
  });

  it('takes the newest version number and the file type from the included tip versions', async () => {
    const connector = makeConnector(fakeAutodesk());
    const items = (await drain(connector.walkFolders(project))).flatMap((p) => p.items);
    expect(items.find((i) => i.externalId === IDS.rvtItem)).toEqual({
      externalId: IDS.rvtItem,
      parentExternalId: IDS.modelsFolder,
      kind: 'file',
      name: 'Synthetic-Architecture.rvt',
      path: 'Project Files/Models/Synthetic-Architecture.rvt',
      fileType: 'rvt',
      latestVersionNo: 3,
    });
  });

  it('an error in the middle of a walk still hands over what was finished, and the walk is not complete', async () => {
    const fake = fakeAutodesk();
    fake.respondOnce(
      (c) => c.path.includes(encodeURIComponent(IDS.archiveFolder)),
      () => new Response('{}', { status: 403 }),
    );
    const connector = makeConnector(fake);
    const pages = [];
    let thrown: unknown;
    try {
      for await (const page of connector.walkFolders(project)) pages.push(page);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AutodeskRequestError);
    expect((thrown as AutodeskRequestError).code).toBe('forbidden');
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.every((p) => !p.last && !p.complete)).toBe(true);
    expect(pages.flatMap((p) => p.completedFolders)).toContain(IDS.modelsFolder);
    expect(pages.flatMap((p) => p.completedFolders)).not.toContain(IDS.archiveFolder);
  });

  it('counts rows it cannot use, and then does not call the list complete', async () => {
    const fixture: AutodeskShapedFixture = {
      ...AUTODESK_SHAPED_FIXTURE,
      contentsByFolder: {
        ...AUTODESK_SHAPED_FIXTURE.contentsByFolder,
        [IDS.archiveFolder]: [
          {
            jsonapi: { version: '1.0' },
            data: [
              { type: 'items', id: 'urn:adsk.wipprod:dm.lineage:syn-no-name', attributes: {} },
              { type: 'something-else', id: 'x', attributes: { displayName: 'x' } },
            ],
          },
        ],
      },
    };
    const pages = await drain(makeConnector(fakeAutodesk({ fixture })).walkFolders(project));
    expect(modelItemPagesViolations(pages)).toEqual([]);
    const final = pages[pages.length - 1]!;
    expect(final).toMatchObject({ last: true, complete: false, incompleteReason: 'invalid_rows' });
    expect(pages.reduce((n, p) => n + p.invalidRows, 0)).toBe(2);
    expect(pages.flatMap((p) => p.completedFolders)).not.toContain(IDS.archiveFolder);
  });

  it('lists versions over every page and counts the rows it dropped', async () => {
    const connector = makeConnector(fakeAutodesk());
    const list = await connector.listVersions({ externalId: IDS.docxItem, project });
    expect(list.skippedInvalid).toBe(2);
    expect(list.versions.map((v) => v.versionNo)).toEqual([1]);
    const rvt = await connector.listVersions({ externalId: IDS.rvtItem, project });
    expect(rvt.versions.find((v) => v.versionNo === 2)).toEqual({
      externalId: IDS.rvtVersion3.replace('version=3', 'version=2'),
      versionNo: 2,
      sourceCreatedAt: new Date('2026-01-04T06:00:00.000Z'),
      sizeBytes: 300_000_000,
      authoringVersion: '2025',
      hasDerivative: true,
    });
  });
});

describe('nobody who saved a file is carried', () => {
  it('drops every user field of Autodesk, in every read', async () => {
    const connector = makeConnector(withModel());
    const everything = [
      await drain(connector.listProjects()),
      await drain(connector.walkFolders(project)),
      await connector.listVersions({ externalId: IDS.rvtItem, project }),
      await connector.readManifest(rvt3),
      await connector.readLevelData(rvt3),
    ];
    const keys = [...deepKeys(everything)];
    expect(
      keys.filter((k) => /user|person|email|creator|modifiedby|author(?!ing)/i.test(k)),
    ).toEqual([]);
    expect(JSON.stringify(everything)).not.toMatch(/Synthetic Person|SYNUSER/);
  });
});

describe('every call sends the hub region header', () => {
  it('sends the region the hub list reported, by the header of each API', async () => {
    const fake = withModel();
    const connector = makeConnector(fake);
    const [listed] = (await drain(connector.listProjects())).flatMap((p) => p.projects);
    expect(listed!.region).toBe('EMEA');
    const ref = {
      externalId: listed!.externalId,
      hubExternalId: listed!.hubExternalId,
      region: listed!.region!,
    };
    await drain(connector.walkFolders(ref));
    await connector.listVersions({ externalId: IDS.rvtItem, project: ref });
    await drain(
      await connector.downloadVersion(
        { externalId: IDS.pdfVersion2, project: ref },
        { maxBytes: 1000 },
      ),
    );
    await connector.readLevelData({ externalId: IDS.rvtVersion3, project: ref });

    for (const call of fake.apiCalls()) {
      const isHubList = call.path === '/project/v1/hubs';
      const isModelDerivative = call.path.startsWith('/modelderivative/');
      // The hub list is where the region is learned: no hub is known yet.
      expect(call.headers['x-ads-region'], call.path).toBe(
        isHubList || isModelDerivative ? undefined : 'EMEA',
      );
      expect(call.headers.region, call.path).toBe(isModelDerivative ? 'EMEA' : undefined);
    }
    expect(fake.apiCalls().filter((c) => c.path.startsWith('/modelderivative/'))).toHaveLength(2);
    // Every kind of call was made.
    for (const part of [
      '/projects',
      '/topFolders',
      '/contents',
      '/versions',
      '/signeds3download',
      '/manifest',
      '/signedcookies',
    ]) {
      expect(
        fake.apiCalls().some((c) => c.path.endsWith(part)),
        part,
      ).toBe(true);
    }
  });

  it('M4: a region Autodesk does not list is a fixed error before any request, never a call without it', async () => {
    const fake = fakeAutodesk();
    const connector = makeConnector(fake);
    for (const region of ['MARS', 'EMEA\r\nx-injected: 1', '']) {
      const error = await drain(connector.walkFolders({ ...project, region })).catch(
        (e: unknown) => e,
      );
      expect(error, region).toBeInstanceOf(AutodeskRequestError);
      expect(error, region).toMatchObject({ code: 'region_unknown', endpointClass: 'top_folders' });
      await expect(
        connector.readManifest({ externalId: IDS.rvtVersion3, project: { ...project, region } }),
      ).rejects.toMatchObject({ code: 'region_unknown' });
    }
    // Nothing was sent, not even a token exchange.
    expect(fake.calls).toEqual([]);
    // No region at all (the hub reported none): Autodesk's default, no header.
    await drain(connector.walkFolders({ externalId: IDS.project1, hubExternalId: IDS.hub }));
    expect(fake.apiCalls().every((c) => c.headers['x-ads-region'] === undefined)).toBe(true);
    await drain(connector.walkFolders({ ...project, region: 'emea' }));
    expect(fake.apiCalls().at(-1)!.headers['x-ads-region']).toBe('EMEA');
  });

  it('M4: a hub in an unknown region is left out, the list is not complete and names it, and health says region_unknown', async () => {
    const hubs = (): Response =>
      new Response(
        JSON.stringify({
          jsonapi: { version: '1.0' },
          data: [
            ...AUTODESK_SHAPED_FIXTURE.hubs.data,
            { type: 'hubs', id: 'b.syn-hub-elsewhere', attributes: { name: 'X', region: 'MARS' } },
          ],
        }),
        { status: 200 },
      );
    const fake = fakeAutodesk();
    const connector = makeConnector(fake);
    fake.respondOnce((c) => c.path === '/project/v1/hubs', hubs);
    const pages = await drain(connector.listProjects());
    expect(modelProjectPagesViolations(pages)).toEqual([]);
    expect(pages.at(-1)).toMatchObject({ last: true, complete: false });
    // Not an invalid row: the hub is named on the last page, with its fixed reason (P2-50c, Q692), and only there.
    expect(pages.reduce((n, p) => n + p.invalidRows, 0)).toBe(0);
    expect(pages.at(-1)!.hubsNotRead).toEqual([
      { externalId: 'b.syn-hub-elsewhere', name: 'X', reason: 'region_unknown' },
    ]);
    expect(pages.slice(0, -1).every((p) => p.hubsNotRead === undefined)).toBe(true);
    expect(fake.apiCalls().some((c) => c.path.includes('b.syn-hub-elsewhere'))).toBe(false);
    fake.respondOnce((c) => c.path === '/project/v1/hubs', hubs);
    expect(await connector.health()).toMatchObject({ ok: false, code: 'region_unknown' });
    expect((await connector.health()).ok).toBe(true);
  });
});

describe('rate limits go through the request budget of the endpoint class', () => {
  it('a 429 with Retry-After pauses the class: the request is not sent again before that time', async () => {
    const fake = fakeAutodesk();
    const now = 1_800_000_000_000;
    fake.respondOnce(
      (c) => c.path.endsWith('/contents'),
      () =>
        new Response('{"developerMessage":"Quota limit exceeded."}', {
          status: 429,
          headers: { 'retry-after': '25' },
        }),
    );
    const connector = makeConnector(fake, { now: () => now });
    const error = await drain(connector.walkFolders(project)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RequestBudgetExceededError);
    expect(error).toMatchObject({
      endpointClass: 'folder_contents',
      reason: 'retry_after',
      retryAtMs: now + 25_000,
    });
    expect(fake.apiCalls().filter((c) => c.path.endsWith('/contents'))).toHaveLength(1);
    expect(connector.budget.usage('folder_contents').pausedUntilMs).toBe(now + 25_000);
    // Data Management counts per endpoint: the other classes go on.
    expect(connector.budget.usage('item_versions').pausedUntilMs).toBeUndefined();
    await expect(
      connector.listVersions({ externalId: IDS.rvtItem, project }),
    ).resolves.toBeDefined();
    // And nothing of that class is sent while the pause runs.
    await expect(
      drain(
        connector.walkFolders(project, {
          folderExternalId: IDS.modelsFolder,
          path: 'Project Files/Models',
        }),
      ),
    ).rejects.toBeInstanceOf(RequestBudgetExceededError);
    expect(fake.apiCalls().filter((c) => c.path.endsWith('/contents'))).toHaveLength(1);
  });

  it('a 429 without Retry-After pauses for the default minute, and one of a derivative read pauses every class', async () => {
    const fake = withModel();
    const now = 1_800_000_000_000;
    fake.respondOnce(
      (c) => c.path.endsWith('/manifest'),
      () => new Response('', { status: 429 }),
    );
    const connector = makeConnector(fake, { now: () => now });
    await expect(connector.readManifest(rvt3)).rejects.toMatchObject({
      reason: 'retry_after',
      retryAtMs: now + 60_000,
    });
    for (const name of connector.budget.classNames) {
      expect(connector.budget.usage(name).pausedUntilMs, name).toBe(now + 60_000);
    }
  });

  it('waits for the pause and sends again when the budget may wait that long', async () => {
    const fake = fakeAutodesk();
    fake.respondOnce(
      (c) => c.path.endsWith('/versions'),
      () => new Response('', { status: 429, headers: { 'retry-after': '1' } }),
    );
    const connector = makeConnector(fake, { maxBudgetWaitMs: 5_000 });
    const started = Date.now();
    const list = await connector.listVersions({ externalId: IDS.rvtItem, project });
    expect(list.versions).toHaveLength(3);
    expect(Date.now() - started).toBeGreaterThanOrEqual(950);
    expect(fake.apiCalls().filter((c) => c.path.endsWith('/versions'))).toHaveLength(2);
  });

  it('the wait for budget room can be set after the connector is made, and a version list counts its requests', async () => {
    const fake = fakeAutodesk();
    const tooMany = () => new Response('', { status: 429, headers: { 'retry-after': '1' } });
    const versionCalls = () => fake.apiCalls().filter((c) => c.path.endsWith('/versions')).length;
    const connector = makeConnector(fake);
    // Made without a wait: a paused budget refuses at once.
    fake.respondOnce((c) => c.path.endsWith('/versions'), tooMany);
    await expect(
      connector.listVersions({ externalId: IDS.rvtItem, project }),
    ).rejects.toMatchObject({ reason: 'retry_after' });
    // A job sets the wait at the start of a part of its run (bim-source-sync, P2-28): now the same pause is waited
    // for. The list says how many requests it took, every page and every retry.
    connector.setMaxBudgetWaitMs(5_000);
    const before = versionCalls();
    const list = await connector.listVersions({ externalId: IDS.rvtItem, project });
    expect(list.versions).toHaveLength(3);
    expect(list.attempts).toBe(versionCalls() - before);
    expect(modelVersionListViolations(list)).toEqual([]);
    // And back to none.
    connector.setMaxBudgetWaitMs(0);
    fake.respondOnce((c) => c.path.endsWith('/versions'), tooMany);
    await expect(
      connector.listVersions({ externalId: IDS.rvtItem, project }),
    ).rejects.toMatchObject({ reason: 'retry_after' });
  });

  it('refuses before sending when the share of the limit is used up, per endpoint class', async () => {
    const fake = fakeAutodesk();
    const now = 1_800_000_000_000;
    // 50 hub list reads a minute at Autodesk, and Nexus may use a tenth: 5.
    const connector = makeConnector(fake, { now: () => now, budgetShare: 0.1 });
    for (let i = 0; i < 5; i++) expect((await connector.health()).ok).toBe(true);
    expect(await connector.health()).toMatchObject({ ok: false, code: 'rate_limited' });
    expect(fake.apiCalls()).toHaveLength(5);
    expect(connector.budget.usage('hubs')).toMatchObject({ lastMinute: 5, perMinute: 5 });
    expect(connector.budget.usage('folder_contents')).toMatchObject({
      lastMinute: 0,
      perMinute: 30,
    });
  });

  it('retries a 5xx with backoff, and a 403 or a 404 never', async () => {
    const fake = fakeAutodesk();
    const waits: number[] = [];
    const sleep = (ms: number): Promise<void> => {
      waits.push(ms);
      return Promise.resolve();
    };
    fake.respondOnce(
      (c) => c.path.endsWith('/versions'),
      () => new Response('', { status: 503 }),
    );
    fake.respondOnce(
      (c) => c.path.endsWith('/versions'),
      () => new Response('', { status: 500 }),
    );
    const connector = makeConnector(fake, { sleep, random: () => 1 });
    await connector.listVersions({ externalId: IDS.rvtItem, project });
    expect(waits).toEqual([500, 1000]);
    expect(fake.apiCalls().filter((c) => c.path.endsWith('/versions'))).toHaveLength(3);

    for (const status of [400, 403, 404]) {
      const before = fake.apiCalls().length;
      fake.respondOnce(
        (c) => c.path.endsWith('/versions'),
        () => new Response('', { status }),
      );
      await expect(
        connector.listVersions({ externalId: IDS.rvtItem, project }),
      ).rejects.toMatchObject({ status });
      expect(fake.apiCalls().length - before).toBe(1);
    }
    // Three failures in a row: given up.
    for (let i = 0; i < 3; i++) {
      fake.respondOnce(
        (c) => c.path.endsWith('/versions'),
        () => new Response('', { status: 502 }),
      );
    }
    await expect(
      connector.listVersions({ externalId: IDS.rvtItem, project }),
    ).rejects.toMatchObject({
      code: 'server',
      status: 502,
    });
  });

  it('asks for a new token once after a 401, then gives up', async () => {
    const fake = fakeAutodesk();
    fake.respondOnce(
      (c) => c.path === '/project/v1/hubs',
      () => new Response('', { status: 401 }),
    );
    const connector = makeConnector(fake);
    expect((await connector.health()).ok).toBe(true);
    expect(fake.tokenCalls()).toHaveLength(2);
    expect(fake.apiCalls().map((c) => c.headers.authorization)).toEqual([
      'Bearer synthetic-token-1',
      'Bearer synthetic-token-2',
    ]);
    fake.respondOnce(
      (c) => c.path === '/project/v1/hubs',
      () => new Response('', { status: 401 }),
    );
    fake.respondOnce(
      (c) => c.path === '/project/v1/hubs',
      () => new Response('', { status: 401 }),
    );
    expect(await connector.health()).toMatchObject({ ok: false, code: 'auth' });
  });
});

describe('errors carry fixed text, never what Autodesk or the network said', () => {
  it('holds no body, no address, no token and no signed address', async () => {
    const fake = fakeAutodesk();
    fake.respondOnce(
      (c) => c.path.endsWith('/versions'),
      () =>
        new Response(
          JSON.stringify({
            developerMessage: `Synthetic Person Two may not read ${SYNTHETIC_SECRET}`,
          }),
          { status: 403 },
        ),
    );
    const connector = makeConnector(fake);
    const error = (await connector
      .listVersions({ externalId: IDS.rvtItem, project })
      .catch((e: unknown) => e)) as Error;
    expect(error.message).toBe('autodesk: the item_versions request failed (forbidden, HTTP 403)');
    expect(error.cause).toBeUndefined();

    const failing = makeConnector(fake, {
      fetch: ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        String(input).includes(STORAGE_HOST)
          ? Promise.reject(new TypeError(`fetch failed ${String(input)}`))
          : fake.fetch(input, init)) as typeof fetch,
    });
    const download = (await failing
      .downloadVersion({ externalId: IDS.pdfVersion2, project }, { maxBytes: 1000 })
      .catch((e: unknown) => e)) as Error;
    expect(download.message).toBe('autodesk: the storage request failed (unreachable)');
    for (const e of [error, download]) {
      const shown = `${e.message}\n${e.stack}\n${JSON.stringify(e)}`;
      expect(shown).not.toMatch(/Synthetic Person|synthetic-token|SYNTHETIC|https?:\/\//);
    }
  });

  it('answers health with a fixed code for each failure', async () => {
    for (const [status, code] of [
      [403, 'forbidden'],
      [500, 'server'],
      [404, 'not_found'],
    ] as const) {
      const fake = fakeAutodesk();
      for (let i = 0; i < 3; i++)
        fake.respondOnce(
          (c) => c.path === '/project/v1/hubs',
          () => new Response('', { status }),
        );
      expect(await makeConnector(fake).health()).toMatchObject({ ok: false, code });
    }
    const down = makeConnector(fakeAutodesk(), {
      fetch: (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch,
    });
    expect(await down.health()).toMatchObject({ ok: false, code: 'unreachable' });
  });
});

describe('downloading a stored version', () => {
  it('reads the bytes from the signed address WITHOUT the token, and refuses a larger file before asking for it', async () => {
    const fake = fakeAutodesk();
    const connector = makeConnector(fake);
    const stream = await connector.downloadVersion(
      { externalId: IDS.pdfVersion2, project },
      { maxBytes: 1000 },
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
    expect(Buffer.concat(chunks).toString('utf8')).toBe(SYNTHETIC_PDF_TEXT);
    const signed = fake.calls.find((c) => c.host === STORAGE_HOST)!;
    expect(signed.method).toBe('GET');
    expect(signed.headers.authorization).toBeUndefined();
    expect(signed.headers['x-ads-region']).toBeUndefined();

    const before = fake.calls.length;
    await expect(
      connector.downloadVersion({ externalId: IDS.rvtVersion3, project }, { maxBytes: 1_000_000 }),
    ).rejects.toMatchObject({ name: 'SourceFileTooLargeError' });
    // Only the version was read: no address of the bytes was asked for.
    expect(fake.calls.slice(before).map((c) => c.path.split('/').at(-2))).toEqual(['versions']);
  });

  it('ends the stream with an error when more bytes come than the source said', async () => {
    const fake = fakeAutodesk();
    fake.respondOnce(
      (c) => c.host === STORAGE_HOST,
      () => new Response('x'.repeat(5000), { status: 200 }),
    );
    const connector = makeConnector(fake);
    const stream = await connector.downloadVersion(
      { externalId: IDS.pdfVersion2, project },
      { maxBytes: 100 },
    );
    await expect(drain(stream as AsyncIterable<unknown>)).rejects.toMatchObject({
      name: 'SourceFileTooLargeError',
    });
  });

  it('the request timeout ends when the file starts to come: a slow, large file is not cut', async () => {
    const fake = fakeAutodesk();
    // The bytes below are not the fixture's: the address is given without a hash to check them against.
    fake.respondOnce(
      (c) => c.path.endsWith('/signeds3download'),
      () =>
        new Response(
          JSON.stringify({ status: 'complete', url: `https://${STORAGE_HOST}/signed/x`, size: 12 }),
          { status: 200 },
        ),
    );
    fake.respondOnce(
      (c) => c.host === STORAGE_HOST,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(Buffer.from('first '));
              await new Promise((resolve) => setTimeout(resolve, 150));
              controller.enqueue(Buffer.from('second'));
              controller.close();
            },
          }),
          { status: 200 },
        ),
    );
    const connector = makeConnector(fake, { timeoutMs: 40 });
    const stream = await connector.downloadVersion(
      { externalId: IDS.pdfVersion2, project },
      { maxBytes: 1000 },
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
    expect(Buffer.concat(chunks).toString('utf8')).toBe('first second');
  });

  it('gives up a request that gets no answer in time, with the code timeout', async () => {
    const fake = fakeAutodesk();
    let hanging = 0;
    const connector = makeConnector(fake, {
      timeoutMs: 30,
      fetch: ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (!String(input).includes('/versions')) return fake.fetch(input, init);
        hanging += 1;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }) as typeof fetch,
    });
    await expect(
      connector.listVersions({ externalId: IDS.rvtItem, project }),
    ).rejects.toMatchObject({
      code: 'timeout',
      message: 'autodesk: the item_versions request failed (timeout)',
    });
    expect(hanging).toBe(3);
  });

  it('does not read a file whose upload is not finished, and follows only https', async () => {
    const fake = fakeAutodesk();
    fake.respondOnce(
      (c) => c.path.endsWith('/signeds3download'),
      () =>
        new Response(JSON.stringify({ status: 'chunked', urls: {}, size: 10 }), { status: 200 }),
    );
    const connector = makeConnector(fake);
    const ref = { externalId: IDS.pdfVersion2, project };
    await expect(connector.downloadVersion(ref, { maxBytes: 1000 })).rejects.toMatchObject({
      code: 'not_ready',
    });
    fake.respondOnce(
      (c) => c.path.endsWith('/signeds3download'),
      () =>
        new Response(
          JSON.stringify({ status: 'complete', url: 'http://plain.invalid/x', size: 10 }),
          { status: 200 },
        ),
    );
    await expect(connector.downloadVersion(ref, { maxBytes: 1000 })).rejects.toMatchObject({
      code: 'host_not_allowed',
    });
    expect(fake.calls.some((c) => c.host === 'plain.invalid')).toBe(false);
  });
});

describe('the manifest: what Forma has already converted', () => {
  it('reads the state and the 2D and 3D viewables with guid, name and role', async () => {
    const fake = withModel();
    const manifest = await makeConnector(fake).readManifest(rvt3);
    expect(manifest).toEqual({
      exists: true,
      encodedUrn: encodeVersionUrn(IDS.rvtVersion3),
      state: 'success',
      progress: 'complete',
      region: 'EMEA',
      outputTypes: ['svf2', 'thumbnail'],
      readyOutputTypes: ['svf2', 'thumbnail'],
      viewables: [
        {
          guid: 'syn-3d-guid',
          name: '{3D}',
          role: '3d',
          viewableId: 'syn-3d-viewable',
          outputType: 'svf2',
          status: 'success',
          views: [{ guid: 'syn-3d-view-guid', name: '{3D}', role: '3d' }],
          graphicsUrn:
            'urn:adsk.viewing:fs.file:c3ludGhldGlj/output/Resource/3D View/{3D}/{3D}.svf',
          graphicsMime: 'application/autodesk-svf2',
        },
        {
          guid: 'syn-sheet-a101-guid',
          name: 'A101 - Ground Floor Plan',
          role: '2d',
          viewableId: 'syn-sheet-a101',
          outputType: 'svf2',
          status: 'success',
          views: [{ guid: 'syn-sheet-a101-view', name: 'A101 - Ground Floor Plan', role: '2d' }],
        },
        {
          guid: 'syn-sheet-a102-guid',
          name: 'A102 - First Floor Plan',
          role: '2d',
          viewableId: 'syn-sheet-a102',
          outputType: 'svf2',
          status: 'success',
          views: [],
        },
        {
          guid: 'syn-plan-l1-guid',
          name: 'Level 1',
          role: '2d',
          viewableId: 'syn-plan-l1',
          outputType: 'svf2',
          status: 'success',
          views: [],
        },
      ],
      levelDataUrn: LEVEL_DATA_URN,
      invalidRows: 1,
      attempts: 1,
    });
    const call = fake.apiCalls().at(-1)!;
    expect(call.method).toBe('GET');
    // URL-safe Base64 of the version id, without padding.
    expect(call.path).toBe(
      `/modelderivative/v2/designdata/${Buffer.from(IDS.rvtVersion3).toString('base64url')}/manifest`,
    );
    expect(call.path).not.toMatch(/[=+]/);
  });

  it('a version Forma has not converted has no manifest: nothing is started, the version waits', async () => {
    const fake = fakeAutodesk();
    const connector = makeConnector(fake);
    expect(await connector.readManifest(rvt3)).toMatchObject({
      exists: false,
      viewables: [],
      outputTypes: [],
    });
    expect(await connector.readLevelData(rvt3)).toEqual({
      found: false,
      reason: 'no_manifest',
      attempts: 1,
    });
    expect(await connector.readOutline(rvt3)).toMatchObject({
      found: false,
      reason: 'no_manifest',
    });
    // Three reads of the manifest, each a GET, and nothing else: no job was started to make one.
    expect(fake.apiCalls().map((c) => [c.method, c.path.split('/').at(-1)])).toEqual([
      ['GET', 'manifest'],
      ['GET', 'manifest'],
      ['GET', 'manifest'],
    ]);
  });

  it('a conversion that is still running is reported as it is', async () => {
    const fake = fakeAutodesk({ manifests: { [IDS.rvtVersion3]: SYNTHETIC_MANIFEST_IN_PROGRESS } });
    const connector = makeConnector(fake);
    expect(await connector.readManifest(rvt3)).toMatchObject({
      exists: true,
      state: 'inprogress',
      progress: '42% complete',
    });
    expect(await connector.readLevelData(rvt3)).toMatchObject({
      found: false,
      reason: 'not_converted',
    });
    expect(
      fake.calls.every((c) => c.method === 'GET' || c.path === '/authentication/v2/token'),
    ).toBe(true);
  });
});

describe('the level data, the georeference, the outline and the rooms', () => {
  it('reads AECModelData.json through the signed cookies of the manifest', async () => {
    const fake = withModel();
    const data = await makeConnector(fake).readLevelData(rvt3);
    expect(data).toEqual({
      found: true,
      levels: [
        {
          guid: 'syn-level-0',
          name: 'Level 1',
          elevation: 0,
          height: 13.123359580052492,
          buildingStory: true,
        },
        {
          guid: 'syn-level-1',
          name: 'Level 2',
          elevation: 13.123359580052492,
          height: 9.842519685039369,
          buildingStory: true,
        },
        {
          guid: 'syn-level-2',
          name: 'Top of Parapet',
          elevation: 22.96587926509186,
          buildingStory: false,
        },
        // Not a number at the source: the level is listed with no elevation, never with 0.
        { guid: 'syn-level-3', name: 'Roof' },
      ],
      // The file of this fixture places no view on a sheet.
      viewports: [],
      georeference: {
        refPointTransformation: [1, 0, 0, 0, 1, 0, 0, 0, 1, 12.5, -3.25, 0],
        locationParameters: { placeName: 'Synthetic place' },
      },
      invalidRows: 1,
      attempts: 3,
    });
    // The unit is not known: nothing is assumed.
    expect(data).not.toHaveProperty('elevationUnit');

    const cookiesCall = fake.apiCalls().at(-1)!;
    expect(cookiesCall.path).toBe(
      `/modelderivative/v2/designdata/${encodeVersionUrn(IDS.rvtVersion3)}/manifest/${encodeURIComponent(LEVEL_DATA_URN)}/signedcookies`,
    );
    const file = fake.calls.find((c) => c.host === DERIVATIVE_HOST)!;
    expect(file.method).toBe('GET');
    // The three signed cookies, name=value only, and NOT the service account's token.
    expect(file.headers.cookie).toBe(COOKIE_NAMES.map((n) => `${n}=synthetic-${n}`).join('; '));
    expect(file.headers.authorization).toBeUndefined();
  });

  it('takes a manifest that was just read, so it is not asked for twice', async () => {
    const fake = withModel();
    const connector = makeConnector(fake);
    const manifest = await connector.readManifest(rvt3);
    const data = await connector.readLevelData(rvt3, { manifest });
    expect(data).toMatchObject({ found: true, attempts: 2 });
    expect(fake.apiCalls().filter((c) => c.path.endsWith('/manifest'))).toHaveLength(1);
    const geo = await connector.readGeoreference(rvt3, { manifest, levelData: data });
    expect(geo).toMatchObject({
      found: true,
      georeference: { refPointTransformation: expect.any(Array) },
    });
    expect(fake.apiCalls().filter((c) => c.path.endsWith('/signedcookies'))).toHaveLength(1);
  });

  it('says so when the model has no level data or no georeference: no shape is ever guessed', async () => {
    const noFile = makeConnector(
      fakeAutodesk({ manifests: { [IDS.rvtVersion3]: SYNTHETIC_MANIFEST_SVF } }),
    );
    expect(await noFile.readLevelData(rvt3)).toMatchObject({
      found: false,
      reason: 'no_level_data',
    });
    expect(await noFile.readGeoreference(rvt3)).toMatchObject({
      found: false,
      reason: 'no_level_data',
    });

    const bare = makeConnector(
      fakeAutodesk({
        manifests: { [IDS.rvtVersion3]: SYNTHETIC_MANIFEST },
        levelData: { [LEVEL_DATA_URN]: { levels: [], refPointTransformation: [1, 2, 3] } },
      }),
    );
    expect(await bare.readGeoreference(rvt3)).toMatchObject({
      found: false,
      reason: 'no_georeference',
    });
  });

  it('refuses a level data file larger than the limit', async () => {
    const connector = makeConnector(withModel(), { maxLevelDataBytes: 64 });
    await expect(connector.readLevelData(rvt3)).rejects.toMatchObject({
      name: 'SourceFileTooLargeError',
    });
  });

  it('the outline starts no job: it reads the manifest and says why there is no box yet', async () => {
    const fake = withModel();
    expect(await makeConnector(fake).readOutline(rvt3)).toEqual({
      found: false,
      reason: 'svf2_not_downloadable',
      attempts: 1,
    });
    expect(fake.apiCalls().map((c) => [c.method, c.path.split('/').at(-1)])).toEqual([
      ['GET', 'manifest'],
    ]);

    const svf = makeConnector(
      fakeAutodesk({ manifests: { [IDS.rvtVersion3]: SYNTHETIC_MANIFEST_SVF } }),
    );
    // An SVF conversion whose manifest names no pack to read: its own reason, and still one request.
    expect(await svf.readOutline(rvt3)).toMatchObject({
      found: false,
      reason: 'no_graphics_pack',
      attempts: 1,
    });
    const no3d = makeConnector(
      fakeAutodesk({ manifests: { [IDS.rvtVersion3]: { status: 'success', derivatives: [] } } }),
    );
    expect(await no3d.readOutline(rvt3)).toMatchObject({ found: false, reason: 'no_3d_viewable' });
  });

  it('the rooms are not exposed by the data read today: no request, and it says so', async () => {
    const fake = withModel();
    expect(await makeConnector(fake).readRooms(rvt3)).toEqual({
      found: false,
      reason: 'not_exposed',
      attempts: 0,
    });
    expect(fake.calls).toHaveLength(0);
  });

  it('keeps the signed address out of what it returns', async () => {
    const fake = fakeAutodesk();
    const connector = makeConnector(fake);
    const stream = await connector.downloadVersion(
      { externalId: IDS.pdfVersion2, project },
      { maxBytes: 1000 },
    );
    await drain(stream as AsyncIterable<unknown>);
    expect(JSON.stringify(connector)).not.toContain(SIGNED_QUERY);
  });
});

describe('review of P2-29, M1: a signed address may only point at Autodesk storage', () => {
  const HOSTILE = [
    'https://169.254.169.254/latest/meta-data/',
    'https://10.0.0.5/x',
    'https://127.0.0.1/x',
    'https://52.216.8.1/x',
    'https://2130706433/x',
    'https://0x7f000001/x',
    'https://[::1]/x',
    'https://[fd00::1]/x',
    'https://localhost/x',
    'https://internal/x',
    'https://nexus-api.internal.corp/x',
    'https://evil.example/x.amazonaws.com',
    'https://amazonaws.com.evil.example/x',
    'https://s3.amazonaws.com.evil.example/x',
    'https://evilamazonaws.com/x',
    'https://autodesk.com.evil.example/x',
    'https://user:pass@bucket.s3.amazonaws.com/x',
    'https://bucket.s3.amazonaws.com:8443/x',
    'https://bucket.s3.amazonaws.com:80/x',
    'https://cdn.derivative.autodesk.com:4443/x',
    'http://cdn.derivative.autodesk.com/x',
    'https://autodesk.com/x',
    'https://amazonaws.com/x',
    'https://bucket.s3.amazonaws.com.:443/x',
    'http://bucket.s3.amazonaws.com/x',
    'ftp://bucket.s3.amazonaws.com/x',
    'file:///etc/passwd',
    'not an address',
    '',
  ];

  it('knows the hosts by their ending, and nothing else', () => {
    expect([...SIGNED_HOST_SUFFIXES]).toEqual(['.amazonaws.com', '.autodesk.com']);
    for (const url of HOSTILE) expect(isAllowedSignedUrl(url), url).toBe(false);
    for (const url of [
      `https://${STORAGE_HOST}/signed/x?${SIGNED_QUERY}`,
      `https://${DERIVATIVE_HOST}/derivative/x`,
      'https://BUCKET.S3.AMAZONAWS.COM/x',
      'https://bucket.s3.amazonaws.com:443/x',
    ]) {
      expect(isAllowedSignedUrl(url), url).toBe(true);
    }
  });

  it('a stored file whose address points elsewhere is not read, and nothing is sent there', async () => {
    for (const url of HOSTILE) {
      const fake = fakeAutodesk();
      fake.respondOnce(
        (c) => c.path.endsWith('/signeds3download'),
        () => new Response(JSON.stringify({ status: 'complete', url, size: 10 }), { status: 200 }),
      );
      const error = await makeConnector(fake)
        .downloadVersion({ externalId: IDS.pdfVersion2, project }, { maxBytes: 1000 })
        .catch((e: unknown) => e);
      expect(error, url).toMatchObject({
        name: 'AutodeskRequestError',
        code: 'host_not_allowed',
        endpointClass: 'storage',
      });
      // The hostile address is not in the error either.
      if (url !== '') expect(JSON.stringify(error) + String(error), url).not.toContain(url);
      expect(
        fake.calls.every((c) => c.host === 'developer.api.autodesk.com'),
        url,
      ).toBe(true);
    }
  });

  it('a derivative file whose address points elsewhere is not read, and the cookies do not go there', async () => {
    const fake = withModel();
    const headers = new Headers();
    for (const name of COOKIE_NAMES) headers.append('set-cookie', `${name}=synthetic; Path=/`);
    fake.respondOnce(
      (c) => c.path.endsWith('/signedcookies'),
      () =>
        new Response(JSON.stringify({ url: 'https://169.254.169.254/x', size: 10 }), {
          status: 200,
          headers,
        }),
    );
    await expect(makeConnector(fake).readLevelData(rvt3)).rejects.toMatchObject({
      code: 'host_not_allowed',
      endpointClass: 'derivative',
    });
    expect(fake.calls.every((c) => c.host === 'developer.api.autodesk.com')).toBe(true);
  });
});

describe('review of P2-29: redirects, refused tokens, retries, timers', () => {
  it('L1: every request says redirect: error, and a 3xx fails without the next host being asked', async () => {
    const fake = withModel();
    const connector = makeConnector(fake);
    const redirect = (): Response =>
      new Response('', { status: 302, headers: { location: 'https://elsewhere.invalid/x' } });
    // The API host.
    for (let n = 0; n < 3; n++) fake.respondOnce((c) => c.path === '/project/v1/hubs', redirect);
    expect(await connector.health()).toMatchObject({ ok: false, code: 'unreachable' });
    // The storage host of a stored file, and of a derivative file.
    for (let n = 0; n < 3; n++) fake.respondOnce((c) => c.host === STORAGE_HOST, redirect);
    await expect(
      connector.downloadVersion({ externalId: IDS.pdfVersion2, project }, { maxBytes: 1000 }),
    ).rejects.toMatchObject({ code: 'unreachable' });
    for (let n = 0; n < 3; n++) fake.respondOnce((c) => c.host === DERIVATIVE_HOST, redirect);
    await expect(connector.readLevelData(rvt3)).rejects.toMatchObject({ code: 'unreachable' });

    expect(fake.calls.length).toBeGreaterThan(10);
    expect(fake.calls.filter((c) => c.redirect !== 'error')).toEqual([]);
    expect(fake.calls.some((c) => c.host === 'elsewhere.invalid')).toBe(false);
  });

  it('M2: many requests refused with one token make one new exchange', async () => {
    const fake = fakeAutodesk();
    const connector = makeConnector(fake);
    await connector.health();
    expect(fake.tokenCalls()).toHaveLength(1);
    for (let n = 0; n < 8; n++) {
      fake.respondOnce(
        (c) => c.path === '/project/v1/hubs',
        () => new Response('', { status: 401 }),
      );
    }
    const results = await Promise.all(Array.from({ length: 8 }, () => connector.health()));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(fake.tokenCalls()).toHaveLength(2);
  });

  it('a 5xx that says Retry-After is not retried sooner, and one that asks for too long is given up', async () => {
    const fake = fakeAutodesk();
    const sleeps: number[] = [];
    const connector = makeConnector(fake, {
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });
    fake.respondOnce(
      (c) => c.path === '/project/v1/hubs',
      () => new Response('', { status: 503, headers: { 'retry-after': '7' } }),
    );
    expect((await connector.health()).ok).toBe(true);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(7000);
    // No Retry-After: the usual short backoff.
    fake.respondOnce(
      (c) => c.path === '/project/v1/hubs',
      () => new Response('', { status: 500 }),
    );
    expect((await connector.health()).ok).toBe(true);
    expect(sleeps[1]).toBeLessThan(1000);
    // Ten minutes: not waited for, and not sent again in this run.
    const before = fake.apiCalls().length;
    fake.respondOnce(
      (c) => c.path === '/project/v1/hubs',
      () => new Response('', { status: 503, headers: { 'retry-after': '600' } }),
    );
    expect(await connector.health()).toMatchObject({ ok: false, code: 'server' });
    expect(fake.apiCalls()).toHaveLength(before + 1);
    expect(sleeps).toHaveLength(2);
  });

  it('leaves no timer running after a read, a failed read or a read file', async () => {
    vi.useFakeTimers();
    try {
      const fake = withModel();
      const connector = makeConnector(fake);
      await connector.health();
      await connector.readLevelData(rvt3);
      fake.respondOnce(
        (c) => c.path === '/project/v1/hubs',
        () => new Response('', { status: 403 }),
      );
      await connector.health();
      fake.respondOnce(
        (c) => c.path.endsWith('/manifest'),
        () => new Response('not json', { status: 200 }),
      );
      await expect(connector.readManifest(rvt3)).rejects.toMatchObject({ code: 'invalid_answer' });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('review of P2-29: a body that stops coming', () => {
  it('is reported as a timeout, not as a bad answer', async () => {
    const fake = fakeAutodesk();
    const never = (signal: AbortSignal | null | undefined): Response =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"data":['));
            signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
          },
        }),
        { status: 200 },
      );
    const connector = makeConnector(fake, {
      timeoutMs: 30,
      fetch: ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        String(input).endsWith('/project/v1/hubs')
          ? Promise.resolve(never(init?.signal))
          : fake.fetch(input, init)) as typeof fetch,
    });
    expect(await connector.health()).toMatchObject({ ok: false, code: 'timeout' });
  });
});

describe('review of P2-29: the attempt count of a version with no manifest', () => {
  it('is the real number of requests, also when a 401 came first', async () => {
    const fake = fakeAutodesk();
    const connector = makeConnector(fake);
    const pdf = { externalId: IDS.pdfVersion2, project };
    expect(await connector.readManifest(pdf)).toMatchObject({ exists: false, attempts: 1 });
    fake.respondOnce(
      (c) => c.path.endsWith('/manifest'),
      () => new Response('', { status: 401 }),
    );
    expect(await connector.readManifest(pdf)).toMatchObject({ exists: false, attempts: 2 });
    fake.respondOnce(
      (c) => c.path.endsWith('/manifest'),
      () => new Response('', { status: 503 }),
    );
    expect(await connector.readOutline(pdf)).toEqual({
      found: false,
      reason: 'no_manifest',
      attempts: 2,
    });
  });
});

describe('review of P2-29: the walk', () => {
  it('L5: asks for the Project Files folder only, and skips what Autodesk marks hidden', async () => {
    const [firstPage] = AUTODESK_SHAPED_FIXTURE.contentsByFolder[IDS.archiveFolder] ?? [];
    const fixture: AutodeskShapedFixture = {
      ...AUTODESK_SHAPED_FIXTURE,
      contentsByFolder: {
        ...AUTODESK_SHAPED_FIXTURE.contentsByFolder,
        [IDS.archiveFolder]: [
          {
            jsonapi: { version: '1.0' },
            data: [
              ...(firstPage?.data ?? []),
              {
                type: 'folders',
                id: 'urn:adsk.wipprod:fs.folder:co.syn-hidden-folder',
                attributes: { name: 'Deleted folder', hidden: true },
              },
              {
                type: 'items',
                id: 'urn:adsk.wipprod:dm.lineage:syn-hidden-item',
                attributes: { displayName: 'Deleted.rvt', hidden: true },
              },
            ],
          },
        ],
      },
    };
    const fake = fakeAutodesk({ fixture });
    const pages = await drain(makeConnector(fake).walkFolders(project));
    const plain = await drain(makeConnector(fakeAutodesk()).walkFolders(project));
    expect(modelItemPagesViolations(pages)).toEqual([]);
    // Hidden rows are not items, not invalid rows, and never walked into.
    expect(pages.flatMap((p) => p.items.map((i) => i.externalId))).toEqual(
      plain.flatMap((p) => p.items.map((i) => i.externalId)),
    );
    expect(pages.reduce((n, p) => n + p.invalidRows, 0)).toBe(0);
    expect(pages.at(-1)).toMatchObject({ last: true, complete: true });
    expect(fake.apiCalls().some((c) => c.path.includes('syn-hidden-folder'))).toBe(false);
    const top = fake.apiCalls().find((c) => c.path.endsWith('/topFolders'))!;
    expect(top.search).toBe('?projectFilesOnly=true');
  });
});

describe('review of P2-29: a stored file as it comes', () => {
  const ref = { externalId: IDS.pdfVersion2, project };
  const read = async (stream: NodeJS.ReadableStream): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
    return Buffer.concat(chunks);
  };
  /** The fake, with the stored file replaced by a body the test controls. */
  const withBody = (
    fake: ReturnType<typeof fakeAutodesk>,
    body: (signal: AbortSignal | undefined) => ReadableStream<Uint8Array>,
  ): typeof fetch =>
    ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      String(input).includes(STORAGE_HOST)
        ? Promise.resolve(new Response(body(init?.signal ?? undefined), { status: 200 }))
        : fake.fetch(input, init)) as typeof fetch;

  it('checks the SHA-1 Autodesk gave: the right bytes pass, other bytes end the stream with an error', async () => {
    const fake = fakeAutodesk();
    const connector = makeConnector(fake);
    const bytes = await read(await connector.downloadVersion(ref, { maxBytes: 1000 }));
    expect(bytes.toString()).toBe(SYNTHETIC_PDF_TEXT);

    fake.respondOnce(
      (c) => c.host === STORAGE_HOST,
      () =>
        new Response('other bytes of the same length'.padEnd(bytes.length, '.'), { status: 200 }),
    );
    await expect(
      read(await connector.downloadVersion(ref, { maxBytes: 1000 })),
    ).rejects.toMatchObject({ name: 'AutodeskRequestError', code: 'checksum_mismatch' });

    // No hash given, or something that is not a SHA-1: nothing to check against, the bytes pass.
    for (const sha1 of [undefined, 'synthetic', 42]) {
      fake.respondOnce(
        (c) => c.path.endsWith('/signeds3download'),
        () =>
          new Response(
            JSON.stringify({
              status: 'complete',
              url: `https://${STORAGE_HOST}/signed/${encodeURIComponent(IDS.pdfVersion2)}`,
              size: bytes.length,
              sha1,
            }),
            { status: 200 },
          ),
      );
      expect(await read(await connector.downloadVersion(ref, { maxBytes: 1000 }))).toEqual(bytes);
    }
  });

  it('L6: a stream that stops sending is ended with the code timeout', async () => {
    const fake = fakeAutodesk();
    const stalled = (): ReadableStream<Uint8Array> =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('the first bytes, then silence'));
        },
      });
    const connector = makeConnector(fake, {
      fetch: withBody(fake, stalled),
      streamIdleTimeoutMs: 30,
    });
    const started = Date.now();
    await expect(
      read(await connector.downloadVersion(ref, { maxBytes: 1000 })),
    ).rejects.toMatchObject({ name: 'AutodeskRequestError', code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('L6: a slow stream that keeps sending is not cut by the idle timeout', async () => {
    const fake = fakeAutodesk();
    const dripping = (): ReadableStream<Uint8Array> => {
      let sent = 0;
      return new ReadableStream({
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          controller.enqueue(new TextEncoder().encode('x'));
          if (++sent === 8) controller.close();
        },
      });
    };
    const connector = makeConnector(fake, {
      fetch: withBody(fake, dripping),
      streamIdleTimeoutMs: 60,
    });
    fake.respondOnce(
      (c) => c.path.endsWith('/signeds3download'),
      () =>
        new Response(
          JSON.stringify({ status: 'complete', url: `https://${STORAGE_HOST}/signed/x`, size: 8 }),
          { status: 200 },
        ),
    );
    const bytes = await read(await connector.downloadVersion(ref, { maxBytes: 1000 }));
    expect(bytes.toString()).toBe('xxxxxxxx');
  });

  it('a caller that aborts in the middle of the stream is reported as aborted, a broken line as unreachable', async () => {
    const fake = fakeAutodesk();
    const breaking = (signal: AbortSignal | undefined): ReadableStream<Uint8Array> =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('some bytes'));
          if (signal) {
            signal.addEventListener('abort', () => controller.error(new Error('aborted')));
          } else {
            setTimeout(() => controller.error(new Error('socket hang up')), 10);
          }
        },
      });
    const connector = makeConnector(fake, { fetch: withBody(fake, breaking) });
    const leaving = new AbortController();
    const stream = await connector.downloadVersion(ref, {
      maxBytes: 1000,
      signal: leaving.signal,
    });
    setTimeout(() => leaving.abort(), 10);
    await expect(read(stream)).rejects.toMatchObject({
      name: 'AutodeskRequestError',
      code: 'aborted',
    });

    const broken = makeConnector(fake, {
      fetch: withBody(fake, () => breaking(undefined)),
    });
    await expect(read(await broken.downloadVersion(ref, { maxBytes: 1000 }))).rejects.toMatchObject(
      { code: 'unreachable' },
    );
  });

  it('P2-SEC (Q785): a stream that sends a byte inside every idle window still ends at the overall deadline, as a timeout', async () => {
    const fake = fakeAutodesk();
    let pulls = 0;
    const endless = (): ReadableStream<Uint8Array> =>
      new ReadableStream({
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          pulls += 1;
          controller.enqueue(new TextEncoder().encode('x'));
        },
      });
    const connector = makeConnector(fake, {
      fetch: withBody(fake, endless),
      streamIdleTimeoutMs: 200,
    });
    const started = Date.now();
    await expect(
      read(await connector.downloadVersion(ref, { maxBytes: 1_000_000, deadlineMs: 150 })),
    ).rejects.toMatchObject({ name: 'AutodeskRequestError', code: 'timeout' });
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(140);
    expect(took).toBeLessThan(5000);
    // The idle timeout alone would never have ended it: bytes kept coming.
    expect(pulls).toBeGreaterThan(2);
  });

  it('P2-SEC (Q785): the deadline also ends a request that is still waiting for its answer, and the caller signal still wins as aborted', async () => {
    const fake = fakeAutodesk();
    const hanging = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      String(input).includes('/signeds3download')
        ? new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            });
          })
        : fake.fetch(input, init)) as typeof fetch;
    const connector = makeConnector(fake, { fetch: hanging });
    const started = Date.now();
    await expect(
      connector.downloadVersion(ref, { maxBytes: 1000, deadlineMs: 50 }),
    ).rejects.toMatchObject({ name: 'AutodeskRequestError', code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(5000);

    // A caller that leaves while the deadline is still far: an abort, not a timeout.
    const leaving = new AbortController();
    setTimeout(() => leaving.abort(), 20);
    const left = await connector
      .downloadVersion(ref, { maxBytes: 1000, deadlineMs: 60_000, signal: leaving.signal })
      .catch((e: unknown) => e);
    expect(left).toBeInstanceOf(Error);
    expect(left).not.toMatchObject({ code: 'timeout' });
  });

  it('P2-SEC (Q785): a download inside its deadline is whole, and a deadline that is not a number above 0 is refused', async () => {
    const fake = fakeAutodesk();
    const connector = makeConnector(fake);
    const bytes = await read(
      await connector.downloadVersion(ref, { maxBytes: 1000, deadlineMs: 60_000 }),
    );
    expect(bytes.toString()).toBe(SYNTHETIC_PDF_TEXT);
    for (const deadlineMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(connector.downloadVersion(ref, { maxBytes: 1000, deadlineMs })).rejects.toThrow(
        RangeError,
      );
    }
  });
});

describe('review of P2-29, Q505 option A: the bounding box from the SVF pack, with no job', () => {
  const pack = (metadata: unknown = SYNTHETIC_SVF_METADATA): Buffer =>
    makeZip([
      { name: 'manifest.json', data: '{"assets":[]}' },
      { name: 'metadata.json', data: JSON.stringify(metadata) },
    ]);
  const withPack = (file: Buffer) =>
    fakeAutodesk({
      manifests: { [IDS.rvtVersion3]: SYNTHETIC_MANIFEST_BOTH },
      derivativeFiles: { [SYNTHETIC_SVF_URN]: file },
    });

  it('the manifest keeps the graphics file of each 3D viewable, as reported', async () => {
    const manifest = await makeConnector(withPack(pack())).readManifest(rvt3);
    expect(manifest.outputTypes).toEqual(expect.arrayContaining(['svf2', 'svf']));
    const threeD = manifest.viewables.filter((v) => v.role === '3d');
    expect(threeD.map((v) => [v.outputType, v.graphicsMime, v.graphicsUrn])).toEqual([
      [
        'svf2',
        'application/autodesk-svf2',
        'urn:adsk.viewing:fs.file:c3ludGhldGlj/output/Resource/3D View/{3D}/{3D}.svf',
      ],
      ['svf', 'application/autodesk-svf', SYNTHETIC_SVF_URN],
    ]);
  });

  it('reads the world bounding box, its unit and the placement fields: three GETs, no job', async () => {
    const fake = withPack(pack());
    const outline = await makeConnector(fake).readOutline(rvt3);
    expect(outline).toEqual({
      found: true,
      kind: 'bounding_box',
      min: [-120.5, -80.25, -4],
      max: [95.75, 60, 88.5],
      distanceUnit: 'foot',
      placement: {
        worldUpVector: [0, 0, 1],
        positionLL84: [55.2708, 25.2048, 0],
        refPointLMV: [10, 20, 0],
        angleToTrueNorth: 12.5,
        refPointTransform: [1, 0, 0, 0, 1, 0, 0, 0, 1, 12.5, -3.25, 0],
      },
      viewableGuid: 'syn-svf-3d-guid',
      attempts: 3,
    });
    const sent = fake.calls.filter((c) => c.method === 'GET');
    expect(sent.map((c) => [c.host, c.path.split('/').at(-1)])).toEqual([
      ['developer.api.autodesk.com', 'manifest'],
      ['developer.api.autodesk.com', 'signedcookies'],
      [DERIVATIVE_HOST, encodeURIComponent(SYNTHETIC_SVF_URN)],
    ]);
    // The pack is read with the cookies and without the token; the SVF2 file is never asked for.
    const file = sent[2]!;
    expect(file.headers.authorization).toBeUndefined();
    for (const name of COOKIE_NAMES) expect(file.headers.cookie).toContain(`${name}=`);
    expect(fake.calls.filter((c) => c.method !== 'GET').map((c) => c.path)).toEqual([
      '/authentication/v2/token',
    ]);
  });

  it('a model converted to SVF2 only has no such read: svf2_not_downloadable, and only the manifest is read', async () => {
    const fake = withModel();
    expect(await makeConnector(fake).readOutline(rvt3)).toEqual({
      found: false,
      reason: 'svf2_not_downloadable',
      attempts: 1,
    });
    expect(fake.apiCalls()).toHaveLength(1);
  });

  it('says no_bounding_box when the pack is not what was expected: nothing is guessed', async () => {
    const cases: Buffer[] = [
      Buffer.from('this is not a zip'),
      makeZip([{ name: 'manifest.json', data: '{}' }]),
      makeZip([{ name: '../metadata.json', data: JSON.stringify(SYNTHETIC_SVF_METADATA) }]),
      makeZip([{ name: 'metadata.json', data: 'not json' }]),
      pack({ metadata: {} }),
      pack({ metadata: { 'world bounding box': { minXYZ: [0, 0], maxXYZ: [1, 1, 1] } } }),
      pack({ metadata: { 'world bounding box': { minXYZ: [5, 0, 0], maxXYZ: [1, 1, 1] } } }),
      pack({ metadata: { 'world bounding box': { minXYZ: ['0', 0, 0], maxXYZ: [1, 1, 1] } } }),
      pack([]),
    ];
    for (const [index, file] of cases.entries()) {
      expect(await makeConnector(withPack(file)).readOutline(rvt3), String(index)).toEqual({
        found: false,
        reason: 'no_bounding_box',
        attempts: 3,
      });
    }
  });

  it('refuses a pack larger than the limit, before and while reading it', async () => {
    const connector = makeConnector(withPack(pack()), { maxSvfBytes: 50 });
    await expect(connector.readOutline(rvt3)).rejects.toMatchObject({
      name: 'SourceFileTooLargeError',
    });
  });

  it('takes only the fields it knows from metadata.json, each as reported', () => {
    expect(mapSvfMetadata(SYNTHETIC_SVF_METADATA)).toEqual({
      boundingBox: { min: [-120.5, -80.25, -4], max: [95.75, 60, 88.5] },
      distanceUnit: 'foot',
      worldUpVector: [0, 0, 1],
      positionLL84: [55.2708, 25.2048, 0],
      refPointLMV: [10, 20, 0],
      angleToTrueNorth: 12.5,
      refPointTransform: [1, 0, 0, 0, 1, 0, 0, 0, 1, 12.5, -3.25, 0],
    });
    // No georeference in the file: a box with no placement. Nothing is filled in. An up vector or a matrix that is
    // there and cannot be read is marked, never dropped (P2-48c review L1, L2): only an absent key means "none".
    expect(
      mapSvfMetadata({
        metadata: {
          'world bounding box': { minXYZ: [0, 0, 0], maxXYZ: [1, 1, 1] },
          'world up vector': { XYZ: [0, 1] },
          georeference: { positionLL84: [55, 25] },
          'custom values': { angleToTrueNorth: 'north', refPointTransform: [1, 2, 3] },
          author: 'Synthetic Person',
        },
      }),
    ).toEqual({
      boundingBox: { min: [0, 0, 0], max: [1, 1, 1] },
      worldUpVector: 'unreadable',
      refPointTransform: 'unreadable',
    });
    for (const nothing of [null, 'x', 4, [], {}, { metadata: 'x' }]) {
      expect(mapSvfMetadata(nothing)).toEqual({});
    }
  });

  it('P2-48c review L1, L2: an up vector or a refPointTransform that is there and unreadable is marked', () => {
    const of = (extra: Record<string, unknown>) =>
      mapSvfMetadata({
        metadata: { 'world bounding box': { minXYZ: [0, 0, 0], maxXYZ: [1, 1, 1] }, ...extra },
      });
    for (const up of [
      null,
      'z',
      [0, 0, 1],
      { XYZ: [0, 0] },
      { XYZ: [0, 0, '1'] },
      { xyz: [0, 0, 1] },
    ]) {
      expect(of({ 'world up vector': up }).worldUpVector, JSON.stringify(up)).toBe('unreadable');
    }
    expect(of({ 'world up vector': { XYZ: [0, 0, 1] } }).worldUpVector).toEqual([0, 0, 1]);
    expect(of({}).worldUpVector).toBeUndefined();
    const twelve = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
    for (const matrix of [
      null,
      'identity',
      [...twelve, 0, 0, 0, 1],
      twelve.slice(0, 11),
      [...twelve.slice(0, 11), '0'],
      [...twelve.slice(0, 11), Number.NaN],
    ]) {
      expect(
        of({ 'custom values': { refPointTransform: matrix } }).refPointTransform,
        String(matrix),
      ).toBe('unreadable');
    }
    expect(of({ 'custom values': { refPointTransform: twelve } }).refPointTransform).toEqual(
      twelve,
    );
    expect(of({ 'custom values': { angleToTrueNorth: 0 } }).refPointTransform).toBeUndefined();
  });
});
