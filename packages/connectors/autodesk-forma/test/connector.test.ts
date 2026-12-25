import { RequestBudgetExceededError } from '@nexus/connectors-core';
import {
  AUTODESK_SHAPED_FIXTURE,
  AUTODESK_SHAPED_IDS as IDS,
  SYNTHETIC_PDF_TEXT,
  deepKeys,
  drain,
  modelItemPagesViolations,
  modelProjectPagesViolations,
  type AutodeskShapedFixture,
} from '@nexus/connectors-core/testing';
import { describe, expect, it } from 'vitest';
import { AutodeskRequestError } from '../src/errors.js';
import { encodeVersionUrn } from '../src/endpoints.js';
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
  SYNTHETIC_MANIFEST_IN_PROGRESS,
  SYNTHETIC_MANIFEST_SVF,
} from './fixtures.js';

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

  it('never sends a region value Autodesk does not list', async () => {
    const fake = fakeAutodesk();
    const connector = makeConnector(fake);
    await drain(connector.walkFolders({ ...project, region: 'EMEA\r\nx-injected: 1' }));
    await drain(connector.walkFolders({ ...project, region: 'MARS' }));
    await drain(connector.walkFolders({ externalId: IDS.project1, hubExternalId: IDS.hub }));
    expect(fake.apiCalls().every((c) => c.headers['x-ads-region'] === undefined)).toBe(true);
    await drain(connector.walkFolders({ ...project, region: 'emea' }));
    expect(fake.apiCalls().at(-1)!.headers['x-ads-region']).toBe('EMEA');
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
      code: 'invalid_answer',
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
      viewables: [
        {
          guid: 'syn-3d-guid',
          name: '{3D}',
          role: '3d',
          viewableId: 'syn-3d-viewable',
          outputType: 'svf2',
          status: 'success',
          views: [{ guid: 'syn-3d-view-guid', name: '{3D}', role: '3d' }],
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
    expect(await svf.readOutline(rvt3)).toMatchObject({
      found: false,
      reason: 'method_not_proven',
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
