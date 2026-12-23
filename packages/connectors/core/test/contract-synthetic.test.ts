import { DAILY_FACT_DIMENSIONS } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import type { SourceDailyFact, SourceDailyFactPage } from '../src/daily-fact-connector.js';
import {
  AUTODESK_SHAPED_FIXTURE,
  AUTODESK_SHAPED_IDS,
  PERSON_KEY_PATTERN,
  SYNTHETIC_ATTENDANCE_REPORT,
  SYNTHETIC_CAMERA_PAGES,
  SYNTHETIC_PDF_TEXT,
  SYNTHETIC_PUNCHES,
  SYNTHETIC_TRIPS_SUMMARY,
  SYNTHETIC_TRIP_RECORDS,
  SyntheticCameraConnector,
  SyntheticDailyFactConnector,
  SyntheticModelSourceConnector,
  cameraCatalogueFromPages,
  cameraCatalogueViolations,
  dailyFactPageViolations,
  dailyFactReadViolations,
  dailyFactViolations,
  deepKeys,
  describeCameraConnectorContract,
  describeDailyFactConnectorContract,
  describeModelSourceConnectorContract,
  drain,
  healthViolations,
  manpowerDayFromPunches,
  manpowerDayFromReport,
  modelItemPagesViolations,
  modelProjectPagesViolations,
  modelVersionsViolations,
  tripDayFromRecords,
  tripDaysFromSummary,
  writeLikeMethods,
} from '../testing/index.js';

/**
 * P2-04: the contract tests of the kit, run against the synthetic connectors. Each real connector runs the same
 * `describe…ConnectorContract` in its own package. The second half proves the checks bite: a broken page is refused.
 */

const WINDOW = { fromDay: '2026-01-10', toDay: '2026-01-12' };
const project1 = {
  externalId: AUTODESK_SHAPED_IDS.project1,
  hubExternalId: AUTODESK_SHAPED_IDS.hub,
};

const trips = (): SyntheticDailyFactConnector =>
  new SyntheticDailyFactConnector({
    moduleKey: 'trips',
    days: [
      ...tripDaysFromSummary(SYNTHETIC_TRIPS_SUMMARY),
      tripDayFromRecords(SYNTHETIC_TRIP_RECORDS),
    ],
    sites: SYNTHETIC_TRIPS_SUMMARY.sites.map((s) => ({
      externalId: s.site_id,
      ...(s.site_name !== undefined ? { name: s.site_name } : {}),
    })),
  });
const manpower = (): SyntheticDailyFactConnector =>
  new SyntheticDailyFactConnector({
    moduleKey: 'manpower',
    days: [
      manpowerDayFromReport(SYNTHETIC_ATTENDANCE_REPORT),
      manpowerDayFromPunches(SYNTHETIC_PUNCHES),
    ],
  });
const models = (): SyntheticModelSourceConnector =>
  new SyntheticModelSourceConnector({ fixture: AUTODESK_SHAPED_FIXTURE });

describeDailyFactConnectorContract('synthetic trips', () => ({
  connector: trips(),
  window: WINDOW,
}));
describeDailyFactConnectorContract('synthetic manpower', () => ({
  connector: manpower(),
  window: WINDOW,
}));
describeCameraConnectorContract('synthetic cameras', () => ({
  connector: new SyntheticCameraConnector({
    cameras: cameraCatalogueFromPages(SYNTHETIC_CAMERA_PAGES).cameras,
  }),
}));
describeModelSourceConnectorContract('synthetic, Autodesk-shaped', () => ({
  connector: models(),
  downloadable: {
    externalId: AUTODESK_SHAPED_IDS.pdfVersion2,
    project: project1,
    sizeBytes: Buffer.byteLength(SYNTHETIC_PDF_TEXT),
  },
}));

const facts = async (connector: SyntheticDailyFactConnector): Promise<SourceDailyFact[]> =>
  (await drain(connector.readDailyFacts(WINDOW))).flatMap((p) => p.facts);

describe('the synthetic daily fact sources', () => {
  it('trips from a summary pass through as reported, with the source update time', async () => {
    const all = await facts(trips());
    const day = all.filter((f) => f.siteExternalId === 'syn-site-a' && f.day === '2026-01-10');
    expect(day.map((f) => [f.dims, f.value, f.valueOrigin])).toEqual([
      [{ vehicleClass: 'truck', direction: 'in', gate: 'gate-1' }, 14, 'source'],
      [{ vehicleClass: 'truck', direction: 'out', gate: 'gate-1' }, 13, 'source'],
      [{ vehicleClass: 'mixer', direction: 'in', gate: 'gate-2' }, 6, 'source'],
    ]);
    expect(day[0]?.sourceUpdatedAt).toEqual(new Date('2026-01-10T19:55:00Z'));
  });

  it('an empty day the source reported is complete with no facts; a day it never reported has no marker', async () => {
    const pages = await drain(trips().readDailyFacts(WINDOW));
    const markers = pages
      .flatMap((p) => p.completedDays)
      .map((d) => `${d.siteExternalId} ${d.day}`);
    expect(markers).toContain('syn-site-b 2026-01-10');
    expect(pages.flatMap((p) => p.facts).some((f) => f.siteExternalId === 'syn-site-b')).toBe(
      false,
    );
    expect(markers).not.toContain('syn-site-b 2026-01-11');
    // The source's own "closed" flag rides on the marker.
    expect(pages.flatMap((p) => p.completedDays).find((d) => d.day === '2026-01-11')?.final).toBe(
      false,
    );
  });

  it('trip records are counted in memory, and no plate or driver comes out', async () => {
    const day = tripDayFromRecords(SYNTHETIC_TRIP_RECORDS);
    expect(day.facts.map((f) => [f.dims, f.value, f.valueOrigin])).toEqual([
      [{ vehicleClass: 'truck', direction: 'in', gate: 'gate-1' }, 2, 'counted'],
      [{ vehicleClass: 'truck', direction: 'out', gate: 'gate-1' }, 1, 'counted'],
      [{ vehicleClass: 'mixer', direction: 'in', gate: 'gate-2' }, 1, 'counted'],
    ]);
    const text = JSON.stringify(day);
    for (const record of SYNTHETIC_TRIP_RECORDS.records) {
      expect(text).not.toContain(record.plate);
      expect(text).not.toContain(record.driver_ref);
    }
  });

  it('a daily report keeps the source total as its own row, with man-hours only as reported', () => {
    const day = manpowerDayFromReport(SYNTHETIC_ATTENDANCE_REPORT);
    expect(day.facts.find((f) => f.grain === 'total')).toMatchObject({
      value: 5,
      manHours: 41.5,
      valueOrigin: 'source',
      dims: {},
    });
    // The trades add up to 6: the total is the source's distinct count, never a sum of groups.
    const trades = day.facts.filter((f) => f.grain === 'trade');
    expect(trades.reduce((sum, f) => sum + f.value, 0)).toBe(6);
    expect(trades.every((f) => f.manHours === undefined)).toBe(true);
    // No total in the report: no total row.
    const noTotal = { ...SYNTHETIC_ATTENDANCE_REPORT };
    delete noTotal.total_present;
    delete noTotal.total_hours;
    expect(manpowerDayFromReport(noTotal).facts.some((f) => f.grain === 'total')).toBe(false);
  });

  it('punches are counted as different people, the total is its own count, and no person comes out', () => {
    const day = manpowerDayFromPunches(SYNTHETIC_PUNCHES);
    const value = (grain: string, dims: object): number | undefined =>
      day.facts.find((f) => f.grain === grain && JSON.stringify(f.dims) === JSON.stringify(dims))
        ?.value;
    expect(value('total', {})).toBe(4); // emp-1, emp-2, emp-3 and the unknown code
    expect(value('company', { company: 'Synthetic Contracting' })).toBe(2);
    expect(value('company', { company: 'Synthetic MEP' })).toBe(1);
    expect(value('trade', { trade: 'carpenter' })).toBe(2);
    expect(value('trade', { trade: 'electrician' })).toBe(1);
    expect(value('trade', { trade: 'plumber' })).toBe(1); // the same person, a second trade
    expect(value('company_trade', { company: 'Synthetic MEP', trade: 'plumber' })).toBe(1);
    expect(day.facts.every((f) => f.valueOrigin === 'counted' && f.manHours === undefined)).toBe(
      true,
    );

    const text = JSON.stringify(day);
    for (const employee of SYNTHETIC_PUNCHES.employees) {
      expect(text).not.toContain(employee.code);
      expect(text).not.toContain(employee.name);
    }
    for (const punch of SYNTHETIC_PUNCHES.punches) expect(text).not.toContain(punch.device);
    expect([...deepKeys(day)].filter((key) => PERSON_KEY_PATTERN.test(key))).toEqual([]);
  });

  it('a cut read and a failed read complete nothing for that day', async () => {
    const connector = trips();
    const [first] = tripDaysFromSummary(SYNTHETIC_TRIPS_SUMMARY);
    connector.setDay({ ...first!, incomplete: true });
    const pages = await drain(connector.readDailyFacts(WINDOW));
    const done = pages.flatMap((p) => p.completedDays).map((d) => `${d.siteExternalId} ${d.day}`);
    expect(done).not.toContain('syn-site-a 2026-01-10');
    expect(done).toContain('syn-site-b 2026-01-10');

    connector.setDay({ ...first!, failWith: new Error('synthetic 503') });
    const seen: SourceDailyFactPage[] = [];
    await expect(
      (async () => {
        for await (const page of connector.readDailyFacts(WINDOW)) seen.push(page);
      })(),
    ).rejects.toThrow('synthetic 503');
    // The first page of the day came through; its day was never marked complete.
    expect(seen.flatMap((p) => p.facts).length).toBeGreaterThan(0);
    expect(seen.flatMap((p) => p.completedDays)).toEqual([]);
  });
});

describe('the contract checks refuse a page that breaks the rules', () => {
  const ok: SourceDailyFact = {
    siteExternalId: 'syn-site-a',
    day: '2026-01-10',
    metric: 'headcount',
    grain: 'company',
    dims: { company: 'Synthetic Contracting' },
    value: 3,
    valueOrigin: 'source',
  };
  const context = { moduleKey: 'manpower' as const, window: WINDOW };
  const broken = (change: object): string[] =>
    dailyFactViolations({ ...ok, ...change } as SourceDailyFact, context);

  it('accepts a good fact', () => {
    expect(dailyFactViolations(ok, context)).toEqual([]);
  });

  it('every dims key must be in the module allow-list', () => {
    for (const key of ['plate', 'employeeId', 'workerName', 'badge', 'nationality']) {
      const found = broken({
        grain: 'company',
        dims: { company: 'Synthetic Contracting', [key]: 'x' },
      });
      expect(found.join('\n'), key).toContain(
        `dims key "${key}" is not in the manpower allow-list`,
      );
    }
    // A trips dimension is not a manpower dimension, and the other way round.
    for (const key of DAILY_FACT_DIMENSIONS.trips) {
      expect(broken({ dims: { [key]: 'x' } }).join('\n')).toContain('allow-list');
    }
    const tripFact = {
      ...ok,
      metric: 'trips',
      grain: 'gate',
      dims: { gate: 'gate-1', company: 'x' },
    };
    expect(
      dailyFactViolations(tripFact as SourceDailyFact, { moduleKey: 'trips', window: WINDOW }).join(
        '\n',
      ),
    ).toContain('dims key "company" is not in the trips allow-list');
  });

  it('refuses a key the fact type does not have, at any depth', () => {
    expect(broken({ employeeId: 'syn-emp-1' }).join('\n')).toContain('unknown keys employeeId');
    expect(broken({ raw: { punches: [{ code: 'syn-emp-1' }] } }).join('\n')).toContain(
      'unknown keys raw',
    );
    expect(broken({ dims: { company: { driverName: 'x' } } }).join('\n')).toContain(
      'person or vehicle keys driverName',
    );
  });

  it('refuses bad values', () => {
    expect(broken({ value: -1 })).toHaveLength(1);
    expect(broken({ value: 2.5 })).toHaveLength(1);
    expect(broken({ value: '3' })).toHaveLength(1);
    expect(broken({ day: '2026-02-30' })).toHaveLength(1);
    expect(broken({ day: '2026-01-13' }).join()).toContain('outside the window');
    expect(broken({ valueOrigin: 'estimated' })).toHaveLength(1);
    expect(broken({ siteExternalId: '' })).toHaveLength(1);
    expect(broken({ dims: { company: '' } }).join()).toContain('leave it out');
    expect(broken({ sourceUpdatedAt: '2026-01-10T00:00:00Z' })).toHaveLength(1);
  });

  it('holds the manpower rules: grains, the total row and man-hours', () => {
    expect(broken({ grain: 'shift' }).join()).toContain('is not one of total, company');
    expect(broken({ grain: 'total' }).join()).toContain('must carry exactly []');
    expect(broken({ grain: 'company_trade' }).join()).toContain(
      'must carry exactly [company, trade]',
    );
    expect(broken({ manHours: 8 })).toEqual([]);
    expect(broken({ manHours: 8, valueOrigin: 'counted' }).join()).toContain(
      'manHours on a counted fact',
    );
    expect(broken({ manHours: -1 })).toHaveLength(1);
    const tripFact = { ...ok, grain: 'gate', dims: { gate: 'gate-1' }, manHours: 8 };
    expect(dailyFactViolations(tripFact, { moduleKey: 'trips', window: WINDOW }).join()).toContain(
      'manHours on a trips fact',
    );
  });

  it('refuses a page with raw rows, a bad zone, a repeated day or a late fact', () => {
    const page: SourceDailyFactPage = {
      timeZone: 'Asia/Dubai',
      facts: [ok],
      completedDays: [{ siteExternalId: 'syn-site-a', day: '2026-01-10' }],
      invalidRows: 0,
      attempts: 1,
    };
    expect(dailyFactPageViolations(page, context)).toEqual([]);
    expect(
      dailyFactPageViolations({ ...page, punches: [] } as SourceDailyFactPage, context),
    ).toEqual(['page: unknown keys punches']);
    expect(dailyFactPageViolations({ ...page, timeZone: 'Dubai time' }, context)).toHaveLength(1);
    expect(dailyFactPageViolations({ ...page, attempts: -1 }, context)).toHaveLength(1);
    expect(dailyFactReadViolations([page, { ...page, facts: [] }], context).join()).toContain(
      'completed twice',
    );
    expect(
      dailyFactReadViolations([page, { ...page, completedDays: [] }], context).join('\n'),
    ).toContain('after its day was completed');
    expect(
      dailyFactReadViolations([{ ...page, facts: [ok, { ...ok, value: 9 }] }], context).join(),
    ).toContain('two facts with the same key');
    expect(
      dailyFactReadViolations(
        [
          { ...page, completedDays: [] },
          { ...page, facts: [], timeZone: 'UTC' },
        ],
        context,
      ).join(),
    ).toContain('different time zones');
  });

  it('health: a fixed code only', () => {
    const checkedAt = new Date();
    expect(healthViolations({ ok: true, checkedAt })).toEqual([]);
    expect(healthViolations({ ok: false, checkedAt, code: 'auth' })).toEqual([]);
    expect(healthViolations({ ok: false, checkedAt })).toHaveLength(1);
    expect(healthViolations({ ok: true, checkedAt, code: 'auth' })).toHaveLength(1);
    expect(
      healthViolations({ ok: false, checkedAt, code: 'GET https://source.invalid/x failed: 401' }),
    ).toHaveLength(1);
    expect(healthViolations({ ok: true, checkedAt: new Date('nope') })).toHaveLength(1);
  });
});

describe('the synthetic camera source', () => {
  it('maps the list and drops the address, the account and the stream URL', () => {
    const catalogue = cameraCatalogueFromPages(SYNTHETIC_CAMERA_PAGES);
    expect(catalogue).toMatchObject({ total: 4, complete: true, invalidRows: 0, capped: false });
    expect(catalogue.cameras[0]).toEqual({
      externalId: 'syn-cam-001',
      name: 'Synthetic gate camera',
      siteExternalId: 'syn-region-a',
      sourceState: 'online',
      canPlayback: true,
      streamRef: { recorderRef: 'syn-nvr-1', channel: '1' },
    });
    // A camera with no recorder reference is listed without a stream reference.
    expect(catalogue.cameras[2]).toEqual({
      externalId: 'syn-cam-003',
      name: 'Synthetic store camera',
      siteExternalId: 'syn-region-b',
    });
    const text = JSON.stringify(catalogue);
    for (const secret of ['192.0.2.', 'rtsp://', 'syn-operator', 'syn-secret']) {
      expect(text).not.toContain(secret);
    }
  });

  it('a short or broken list is not complete', () => {
    expect(cameraCatalogueFromPages(SYNTHETIC_CAMERA_PAGES.slice(0, 1))).toMatchObject({
      complete: false,
      incompleteReason: 'total_mismatch',
    });
    const [first] = SYNTHETIC_CAMERA_PAGES;
    const broken = {
      ...first!,
      data: { ...first!.data, total: 3, list: [...first!.data.list, {}] },
    };
    expect(cameraCatalogueFromPages([broken])).toMatchObject({
      complete: false,
      invalidRows: 1,
      incompleteReason: 'invalid_rows',
    });
  });

  it('the checks refuse an address or a credential in a stream reference, and a false "complete"', () => {
    const good = cameraCatalogueFromPages(SYNTHETIC_CAMERA_PAGES);
    const withRef = (streamRef: object) => ({
      ...good,
      cameras: [{ ...good.cameras[0]!, streamRef } as (typeof good.cameras)[number]],
      total: 1,
    });
    for (const recorderRef of [
      '192.0.2.10',
      'rtsp://192.0.2.10:554/ch1',
      'operator@nvr',
      'fe80::1:2',
      'password=x',
    ]) {
      expect(
        cameraCatalogueViolations(withRef({ recorderRef, channel: '1' })),
        recorderRef,
      ).toHaveLength(1);
    }
    expect(
      cameraCatalogueViolations(withRef({ recorderRef: 'syn-nvr-1', channel: '1', password: 'x' })),
    ).toHaveLength(1);
    expect(cameraCatalogueViolations({ ...good, total: 9 })).toHaveLength(1);
    expect(cameraCatalogueViolations({ ...good, capped: true })).toHaveLength(1);
    expect(
      cameraCatalogueViolations({
        ...good,
        cameras: [...good.cameras, good.cameras[0]!],
        total: 5,
      }),
    ).toHaveLength(1);
  });

  it('the scripted connector can fail once and can report an incomplete walk', async () => {
    const connector = new SyntheticCameraConnector({
      cameras: cameraCatalogueFromPages(SYNTHETIC_CAMERA_PAGES).cameras,
    });
    connector.failNext(new Error('synthetic timeout'));
    await expect(connector.listCameras()).rejects.toThrow('synthetic timeout');
    expect((await connector.listCameras()).complete).toBe(true);
    connector.setCameras([], { complete: false, capped: true, incompleteReason: 'page_cap' });
    expect(await connector.listCameras()).toMatchObject({ complete: false, cameras: [] });
    expect(connector.walks).toBe(3);
  });
});

describe('the synthetic, Autodesk-shaped model source', () => {
  it('lists the projects of every hub, with the hub region', async () => {
    const pages = await drain(models().listProjects());
    expect(pages.map((p) => [p.last, p.complete])).toEqual([
      [false, false],
      [true, true],
    ]);
    expect(pages.flatMap((p) => p.projects)).toEqual([
      {
        externalId: AUTODESK_SHAPED_IDS.project1,
        hubExternalId: AUTODESK_SHAPED_IDS.hub,
        name: 'Synthetic project one',
        hubName: 'Synthetic hub',
        region: 'EMEA',
      },
      {
        externalId: AUTODESK_SHAPED_IDS.project2,
        hubExternalId: AUTODESK_SHAPED_IDS.hub,
        name: 'Synthetic project two',
        hubName: 'Synthetic hub',
        region: 'EMEA',
      },
    ]);
  });

  it('walks the tree parent first, with paths, file types and the newest version number', async () => {
    const pages = await drain(models().walkFolders(project1));
    const items = pages.flatMap((p) => p.items);
    expect(items.map((i) => `${i.kind} ${i.path}`)).toEqual([
      'folder Models',
      'folder Drawings',
      'file Models/Synthetic-Architecture.rvt',
      'folder Models/Archive',
      'file Models/Synthetic-Structure.IFC',
      'file Drawings/Level-01.pdf',
      'file Drawings/Notes.docx',
      'file Models/Archive/Synthetic-Old.rvt',
    ]);
    expect(items.find((i) => i.name === 'Synthetic-Structure.IFC')).toMatchObject({
      fileType: 'ifc',
      latestVersionNo: 1,
      parentExternalId: AUTODESK_SHAPED_IDS.modelsFolder,
    });
    expect(items[0]?.parentExternalId).toBeUndefined();
    expect(pages[pages.length - 1]).toMatchObject({ last: true, complete: true });
  });

  it('a walk from a chosen folder, by file type and with a depth limit', async () => {
    const connector = models();
    const from = { folderExternalId: AUTODESK_SHAPED_IDS.modelsFolder };
    const pages = await drain(
      connector.walkFolders(project1, from, { fileTypes: ['RVT'], maxDepth: 1 }),
    );
    expect(pages.flatMap((p) => p.items).map((i) => i.path)).toEqual([
      'Synthetic-Architecture.rvt',
      'Archive',
    ]);
    expect(pages[pages.length - 1]).toMatchObject({
      complete: false,
      incompleteReason: 'max_depth',
    });
    expect(
      modelItemPagesViolations(pages, {
        fileTypes: ['rvt'],
        startFolderExternalId: from.folderExternalId,
      }),
    ).toEqual([]);
    // Only the folders class was called, once per page of the one folder.
    expect(connector.calls.map((c) => c.endpointClass)).toEqual(['folders', 'folders']);
  });

  it('a failing folder ends the walk with the error: nothing says complete', async () => {
    const connector = models();
    connector.failOn(AUTODESK_SHAPED_IDS.drawingsFolder, new Error('synthetic 429'));
    const seen: boolean[] = [];
    await expect(
      (async () => {
        for await (const page of connector.walkFolders(project1)) seen.push(page.complete);
      })(),
    ).rejects.toThrow('synthetic 429');
    expect(seen.every((complete) => !complete)).toBe(true);
  });

  it('lists versions with the tool release and the existing derivative, and never who saved them', async () => {
    const versions = await models().listVersions({
      externalId: AUTODESK_SHAPED_IDS.rvtItem,
      project: project1,
    });
    expect(versions).toEqual([
      {
        externalId: AUTODESK_SHAPED_IDS.rvtVersion3,
        versionNo: 3,
        sourceCreatedAt: new Date('2026-01-05T06:00:00Z'),
        sizeBytes: 310_000_000,
        authoringVersion: '2025',
        hasDerivative: false,
      },
      expect.objectContaining({ versionNo: 2, hasDerivative: true }),
      expect.objectContaining({ versionNo: 1, authoringVersion: '2024' }),
    ]);
    expect(JSON.stringify(versions)).not.toContain('Synthetic Person');
    expect(JSON.stringify(versions)).not.toContain('SYNUSER');
  });

  it('the checks refuse a person on a version, a child before its parent and a write method', async () => {
    const versions = await models().listVersions({
      externalId: AUTODESK_SHAPED_IDS.rvtItem,
      project: project1,
    });
    const withPerson = [{ ...versions[0]!, createUserName: 'Synthetic Person Two' }];
    expect(modelVersionsViolations(withPerson as typeof versions)).toHaveLength(2);

    const pages = await drain(models().walkFolders(project1));
    const reversed = pages.map((p) => ({ ...p, items: [...p.items].reverse() })).reverse();
    expect(modelItemPagesViolations(reversed).join('\n')).toContain(
      'its parent was not yielded before it',
    );
    expect(modelProjectPagesViolations([])).toHaveLength(1);

    class Writing extends SyntheticModelSourceConnector {
      startTranslation(): void {}
      uploadFile(): void {}
    }
    expect(writeLikeMethods(new Writing({ fixture: AUTODESK_SHAPED_FIXTURE })).sort()).toEqual([
      'startTranslation',
      'uploadFile',
    ]);
  });

  it('downloads the stored bytes as a stream', async () => {
    const stream = await models().downloadVersion(
      { externalId: AUTODESK_SHAPED_IDS.pdfVersion2, project: project1 },
      { maxBytes: 1024 },
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    expect(chunks.length).toBeGreaterThan(1);
    expect(Buffer.concat(chunks).toString('utf8')).toBe(SYNTHETIC_PDF_TEXT);
  });
});
