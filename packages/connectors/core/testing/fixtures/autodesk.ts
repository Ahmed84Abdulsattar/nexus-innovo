import type { SourceModelVersionDetail } from '../../src/model-source-connector.js';
/**
 * SYNTHETIC answers shaped like the Autodesk Platform Services Data Management API (JSON:API documents: hubs,
 * projects, top folders, folder contents, item versions), as the phase 2 research describes it (05 section 8.6a).
 * Made up for tests: no hub sent them, every id and name is invented, and the shapes are checked against a real hub
 * in task P2-29 before anything depends on them (05 section 14, V-8).
 *
 * `createUserName`, `createUserId` and `lastModifiedUserName` are what the real API sends. The connector must drop
 * them: no person is stored.
 */

export interface AutodeskResource {
  type: string;
  id: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: { type: string; id: string } }>;
}

export interface AutodeskDocument {
  jsonapi: { version: '1.0' };
  links?: { self?: { href: string }; next?: { href: string } };
  data: AutodeskResource[];
}

/** One made-up tenant: what each call answers, keyed by the id the call is about. */
export interface AutodeskShapedFixture {
  /** GET project/v1/hubs */
  hubs: AutodeskDocument;
  /** GET project/v1/hubs/{hub}/projects, in pages. */
  projectsByHub: Record<string, AutodeskDocument[]>;
  /** GET project/v1/hubs/{hub}/projects/{project}/topFolders */
  topFoldersByProject: Record<string, AutodeskDocument>;
  /** GET data/v1/projects/{project}/folders/{folder}/contents, in pages. */
  contentsByFolder: Record<string, AutodeskDocument[]>;
  /** GET data/v1/projects/{project}/items/{item}/versions */
  versionsByItem: Record<string, AutodeskDocument>;
  /** The stored bytes of a version, keyed by the version id, as text. */
  bytesByVersion: Record<string, string>;
  /**
   * What is inside a version (P2-39), keyed by the version id, in the source-neutral form a connector returns. A
   * version with no entry has not been converted by the source. The Autodesk shapes behind it (the manifest and
   * `AECModelData.json`) are in `autodesk-viewer.ts`, and the real connector's mapping is tested on those.
   */
  detailByVersion?: Record<string, SyntheticVersionDetail>;
}

/** `SourceModelVersionDetail` without the request count, which the synthetic connector fills in. */
export type SyntheticVersionDetail = Omit<SourceModelVersionDetail, 'attempts'>;

const doc = (data: AutodeskResource[], next?: string): AutodeskDocument => ({
  jsonapi: { version: '1.0' },
  links: {
    self: { href: 'https://source.invalid/self' },
    ...(next !== undefined ? { next: { href: next } } : {}),
  },
  data,
});

const HUB = 'b.00000000-0000-4000-8000-0000000000a1';
const PROJECT_1 = 'b.00000000-0000-4000-8000-0000000000b1';
const PROJECT_2 = 'b.00000000-0000-4000-8000-0000000000b2';
const ROOT_1 = 'urn:adsk.wipprod:fs.folder:co.syn-root-1';
const ROOT_2 = 'urn:adsk.wipprod:fs.folder:co.syn-root-2';
const MODELS = 'urn:adsk.wipprod:fs.folder:co.syn-models';
const DRAWINGS = 'urn:adsk.wipprod:fs.folder:co.syn-drawings';
const ARCHIVE = 'urn:adsk.wipprod:fs.folder:co.syn-archive';
const ITEM_RVT = 'urn:adsk.wipprod:dm.lineage:syn-arch-model';
const ITEM_IFC = 'urn:adsk.wipprod:dm.lineage:syn-structure';
const ITEM_PDF = 'urn:adsk.wipprod:dm.lineage:syn-level-01';
const ITEM_DOCX = 'urn:adsk.wipprod:dm.lineage:syn-notes';
const ITEM_OLD = 'urn:adsk.wipprod:dm.lineage:syn-old-model';

const version = (lineage: string, n: number): string =>
  `${lineage.replace('dm.lineage:', 'fs.file:vf.')}?version=${n}`;

const folder = (id: string, name: string): AutodeskResource => ({
  type: 'folders',
  id,
  attributes: {
    name,
    displayName: name,
    createTime: '2026-01-02T06:00:00.0000000Z',
    createUserId: 'SYNUSER000001',
    createUserName: 'Synthetic Person One',
    lastModifiedUserName: 'Synthetic Person One',
    objectCount: 2,
    hidden: false,
    extension: { type: 'folders:autodesk.bim360:Folder', version: '1.0' },
  },
});

const item = (id: string, name: string, tip: number): AutodeskResource => ({
  type: 'items',
  id,
  attributes: {
    displayName: name,
    createTime: '2026-01-03T06:00:00.0000000Z',
    createUserId: 'SYNUSER000002',
    createUserName: 'Synthetic Person Two',
    lastModifiedTime: '2026-01-09T06:00:00.0000000Z',
    lastModifiedUserName: 'Synthetic Person Two',
    hidden: false,
    extension: { type: 'items:autodesk.bim360:File', version: '1.0' },
  },
  relationships: { tip: { data: { type: 'versions', id: version(id, tip) } } },
});

const fileVersion = (
  lineage: string,
  n: number,
  name: string,
  fileType: string,
  size: number,
  more: { revit?: number; derivative?: boolean } = {},
): AutodeskResource => ({
  type: 'versions',
  id: version(lineage, n),
  attributes: {
    name,
    displayName: name,
    versionNumber: n,
    createTime: `2026-01-0${n + 2}T06:00:00.0000000Z`,
    createUserId: 'SYNUSER000002',
    createUserName: 'Synthetic Person Two',
    lastModifiedUserName: 'Synthetic Person Two',
    storageSize: size,
    fileType,
    extension: {
      type: 'versions:autodesk.bim360:File',
      version: '1.0',
      data: more.revit !== undefined ? { revitProjectVersion: more.revit } : {},
    },
  },
  relationships: {
    item: { data: { type: 'items', id: lineage } },
    storage: { data: { type: 'objects', id: `urn:adsk.objects:os.object:wip.dm.prod/syn-${n}` } },
    ...(more.derivative
      ? { derivatives: { data: { type: 'derivatives', id: `syn-derivative-${n}` } } }
      : {}),
  },
});

export const SYNTHETIC_PDF_TEXT = '%PDF-1.7\n% synthetic drawing, made for tests\n%%EOF\n';

export const AUTODESK_SHAPED_FIXTURE: AutodeskShapedFixture = {
  hubs: doc([
    {
      type: 'hubs',
      id: HUB,
      attributes: {
        name: 'Synthetic hub',
        region: 'EMEA',
        extension: { type: 'hubs:autodesk.bim360:Account', version: '1.0' },
      },
    },
  ]),
  projectsByHub: {
    [HUB]: [
      doc(
        [
          {
            type: 'projects',
            id: PROJECT_1,
            attributes: {
              name: 'Synthetic project one',
              extension: { type: 'projects:autodesk.bim360:Project', version: '1.0' },
            },
            relationships: { rootFolder: { data: { type: 'folders', id: ROOT_1 } } },
          },
        ],
        'https://source.invalid/projects?page[number]=1',
      ),
      doc([
        {
          type: 'projects',
          id: PROJECT_2,
          attributes: {
            name: 'Synthetic project two',
            extension: { type: 'projects:autodesk.bim360:Project', version: '1.0' },
          },
          relationships: { rootFolder: { data: { type: 'folders', id: ROOT_2 } } },
        },
      ]),
    ],
  },
  topFoldersByProject: {
    [PROJECT_1]: doc([folder(ROOT_1, 'Project Files')]),
    [PROJECT_2]: doc([folder(ROOT_2, 'Project Files')]),
  },
  contentsByFolder: {
    [ROOT_1]: [doc([folder(MODELS, 'Models'), folder(DRAWINGS, 'Drawings')])],
    [MODELS]: [
      doc(
        [item(ITEM_RVT, 'Synthetic-Architecture.rvt', 3), folder(ARCHIVE, 'Archive')],
        'https://source.invalid/contents?page[number]=1',
      ),
      doc([item(ITEM_IFC, 'Synthetic-Structure.IFC', 1)]),
    ],
    [ARCHIVE]: [doc([item(ITEM_OLD, 'Synthetic-Old.rvt', 1)])],
    [DRAWINGS]: [doc([item(ITEM_PDF, 'Level-01.pdf', 2), item(ITEM_DOCX, 'Notes.docx', 1)])],
    [ROOT_2]: [doc([])],
  },
  versionsByItem: {
    [ITEM_RVT]: doc([
      fileVersion(ITEM_RVT, 3, 'Synthetic-Architecture.rvt', 'rvt', 310_000_000, { revit: 2025 }),
      fileVersion(ITEM_RVT, 2, 'Synthetic-Architecture.rvt', 'rvt', 300_000_000, {
        revit: 2025,
        derivative: true,
      }),
      fileVersion(ITEM_RVT, 1, 'Synthetic-Architecture.rvt', 'rvt', 280_000_000, {
        revit: 2024,
        derivative: true,
      }),
    ]),
    [ITEM_IFC]: doc([fileVersion(ITEM_IFC, 1, 'Synthetic-Structure.IFC', 'ifc', 42_000_000)]),
    [ITEM_OLD]: doc([
      fileVersion(ITEM_OLD, 1, 'Synthetic-Old.rvt', 'rvt', 100_000_000, { revit: 2023 }),
    ]),
    [ITEM_PDF]: doc([
      fileVersion(ITEM_PDF, 2, 'Level-01.pdf', 'pdf', SYNTHETIC_PDF_TEXT.length),
      fileVersion(ITEM_PDF, 1, 'Level-01.pdf', 'pdf', SYNTHETIC_PDF_TEXT.length),
    ]),
    // One good row and two the connector must drop and count: no version number, and a number that is not one.
    [ITEM_DOCX]: doc([
      fileVersion(ITEM_DOCX, 1, 'Notes.docx', 'docx', 12_000),
      {
        type: 'versions',
        id: `${version(ITEM_DOCX, 2)}`,
        attributes: { displayName: 'Notes.docx' },
      },
      { type: 'versions', id: `${version(ITEM_DOCX, 3)}`, attributes: { versionNumber: 2.5 } },
    ]),
  },
  bytesByVersion: {
    [version(ITEM_PDF, 2)]: SYNTHETIC_PDF_TEXT,
    [version(ITEM_PDF, 1)]: SYNTHETIC_PDF_TEXT,
  },
};

/** Ids of the fixture a test may want to name. */
export const AUTODESK_SHAPED_IDS = {
  hub: HUB,
  project1: PROJECT_1,
  project2: PROJECT_2,
  modelsFolder: MODELS,
  drawingsFolder: DRAWINGS,
  archiveFolder: ARCHIVE,
  rvtItem: ITEM_RVT,
  docxItem: ITEM_DOCX,
  root1: ROOT_1,
  pdfItem: ITEM_PDF,
  pdfVersion2: version(ITEM_PDF, 2),
  rvtVersion3: version(ITEM_RVT, 3),
} as const;
