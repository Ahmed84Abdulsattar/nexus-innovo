import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listModels } from '../src/lib/catalogue.js';
import { convertIfc, modelGuid } from '../src/lib/convert.js';

/**
 * A small hand-written IFC file WITH geometry: one storey at 3 600 mm and on it one wall, a box of
 * 4 000 × 200 × 3 000 mm. Enough for the importer to make a real Fragments file.
 */
const ifc = (wallName: string) => `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');
FILE_NAME('wall.ifc','2026-12-28T00:00:00',(''),(''),'test','test','');
FILE_SCHEMA(('IFC2X3'));
ENDSEC;
DATA;
#1=IFCCARTESIANPOINT((0.,0.,0.));
#2=IFCAXIS2PLACEMENT3D(#1,$,$);
#3=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-5,#2,$);
#10=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);
#12=IFCUNITASSIGNMENT((#10));
#13=IFCPROJECT('0000000000000000000001',$,'P',$,$,$,$,(#3),#12);
#20=IFCLOCALPLACEMENT($,#2);
#21=IFCBUILDING('0000000000000000000002',$,'B',$,$,#20,$,$,.ELEMENT.,$,$,$);
#30=IFCCARTESIANPOINT((0.,0.,3600.));
#31=IFCAXIS2PLACEMENT3D(#30,$,$);
#32=IFCLOCALPLACEMENT(#20,#31);
#50=IFCBUILDINGSTOREY('0000000000000000000003',$,'L2',$,$,#32,$,$,.ELEMENT.,3600.);
#100=IFCCARTESIANPOINT((0.,0.));
#101=IFCAXIS2PLACEMENT2D(#100,$);
#102=IFCRECTANGLEPROFILEDEF(.AREA.,$,#101,4000.,200.);
#103=IFCDIRECTION((0.,0.,1.));
#104=IFCEXTRUDEDAREASOLID(#102,#2,#103,3000.);
#105=IFCSHAPEREPRESENTATION(#3,'Body','SweptSolid',(#104));
#106=IFCPRODUCTDEFINITIONSHAPE($,$,(#105));
#107=IFCLOCALPLACEMENT(#32,#2);
#60=IFCWALLSTANDARDCASE('0000000000000000000006',$,'${wallName}',$,$,#107,#106,$);
#70=IFCRELCONTAINEDINSPATIALSTRUCTURE('000000000000000000000C',$,$,$,(#60),#50);
#90=IFCRELAGGREGATES('0000000000000000000009',$,$,$,#13,(#21));
#91=IFCRELAGGREGATES('000000000000000000000A',$,$,$,#21,(#50));
ENDSEC;
END-ISO-10303-21;
`;

let dir: string;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'model-bench-convert-'));
  await writeFile(path.join(dir, 'wall.ifc'), ifc('W1'));
  await writeFile(path.join(dir, 'other.ifc'), ifc('W2'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('route B, the one-time conversion', () => {
  it('gives the same bytes for the same file: converted twice, one SHA-256', async () => {
    const out = path.join(dir, 'out');
    const first = await convertIfc(path.join(dir, 'wall.ifc'), 'wall', undefined, out);
    const firstBytes = await readFile(path.join(first.outDir, 'model.frag'));
    const second = await convertIfc(path.join(dir, 'wall.ifc'), 'wall', undefined, out);
    const secondBytes = await readFile(path.join(second.outDir, 'model.frag'));

    expect(firstBytes.length).toBeGreaterThan(200);
    expect(sha256(secondBytes)).toBe(sha256(firstBytes));
    expect(first.record.fragSha256).toBe(sha256(firstBytes));
    expect(second.record.fragSha256).toBe(first.record.fragSha256);
    expect(first.record.sourceSha256).toBe(sha256(await readFile(path.join(dir, 'wall.ifc'))));
    // The storey is where it says in both ways of saying it.
    expect(first.index.storeys).toHaveLength(1);
    expect(first.index.storeys[0]).toMatchObject({ name: 'L2', placementZM: 3.6, elementCount: 1 });
    expect(first.record.storeyHeightMismatches).toEqual([]);

    // The model's version is that hash, not the time the file was written.
    const listed = await listModels(out);
    expect(listed).toEqual([
      {
        id: 'wall',
        hasFragments: true,
        hasUrn: false,
        version: first.record.fragSha256.slice(0, 16),
      },
    ]);

    // Another file is another version.
    const other = await convertIfc(path.join(dir, 'other.ifc'), 'other', undefined, out);
    expect(other.record.fragSha256).not.toBe(first.record.fragSha256);
  }, 120_000);

  it('makes the model id from the hash of the file, in the shape of a UUID', () => {
    const digest = 'a'.repeat(8) + 'b'.repeat(4) + 'c'.repeat(4) + 'd'.repeat(4) + 'e'.repeat(44);
    expect(modelGuid(digest)).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    expect(modelGuid(digest)).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  });
});
