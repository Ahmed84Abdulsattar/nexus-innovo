import { describe, expect, it } from 'vitest';
import { readModelIndex, storeyHeightMismatches } from '../src/lib/ifc-index.js';

/**
 * A hand-written IFC file with no geometry: a project, its length unit, a building and three storeys.
 * `unit` is the line of the length unit, so one file serves millimetres, metres and feet.
 */
function ifc(unit: string, storeys: string): Uint8Array {
  return new TextEncoder().encode(`ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');
FILE_NAME('synthetic.ifc','2026-12-28T00:00:00',(''),(''),'test','test','');
FILE_SCHEMA(('IFC2X3'));
ENDSEC;
DATA;
#1=IFCCARTESIANPOINT((0.,0.,0.));
#2=IFCAXIS2PLACEMENT3D(#1,$,$);
#3=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-5,#2,$);
${unit}
#12=IFCUNITASSIGNMENT((#10));
#13=IFCPROJECT('0000000000000000000001',$,'P',$,$,$,$,(#3),#12);
#20=IFCLOCALPLACEMENT($,#2);
#21=IFCBUILDING('0000000000000000000002',$,'B',$,$,#20,$,$,.ELEMENT.,$,$,$);
${storeys}
#90=IFCRELAGGREGATES('0000000000000000000009',$,$,$,#13,(#21));
ENDSEC;
END-ISO-10303-21;
`);
}

const MILLIMETRES = '#10=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);';
const METRES = '#10=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);';
const FEET = `#8=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#9=IFCMEASUREWITHUNIT(IFCLENGTHMEASURE(0.3048),#8);
#11=IFCDIMENSIONALEXPONENTS(1,0,0,0,0,0,0);
#10=IFCCONVERSIONBASEDUNIT(#11,.LENGTHUNIT.,'FOOT',#9);`;

const placement = (id: number, z: number) =>
  `#${id}=IFCCARTESIANPOINT((0.,0.,${z.toFixed(1)}));
#${id + 1}=IFCAXIS2PLACEMENT3D(#${id},$,$);
#${id + 2}=IFCLOCALPLACEMENT(#20,#${id + 1});`;

const THREE_STOREYS = `${placement(30, 3600)}
${placement(40, 0)}
#50=IFCBUILDINGSTOREY('0000000000000000000003',$,'L2',$,$,#32,$,$,.ELEMENT.,3600.);
#51=IFCBUILDINGSTOREY('0000000000000000000004',$,'L1',$,$,#42,$,$,.ELEMENT.,0.);
#52=IFCBUILDINGSTOREY('0000000000000000000005',$,$,$,$,$,$,$,.ELEMENT.,$);
#60=IFCWALL('0000000000000000000006',$,'W1',$,$,$,$,$);
#61=IFCWALL('0000000000000000000007',$,'W2',$,$,$,$,$);
#62=IFCSPACE('0000000000000000000008',$,'S',$,$,$,$,$,.ELEMENT.,.INTERNAL.,$);
#63=IFCFURNISHINGELEMENT('000000000000000000000A',$,'F',$,$,$,$,$);
#64=IFCWALL('000000000000000000000B',$,'site wall',$,$,$,$,$);
#70=IFCRELCONTAINEDINSPATIALSTRUCTURE('000000000000000000000C',$,$,$,(#60,#61),#51);
#71=IFCRELAGGREGATES('000000000000000000000D',$,$,$,#51,(#62));
#72=IFCRELCONTAINEDINSPATIALSTRUCTURE('000000000000000000000E',$,$,$,(#63),#62);
#73=IFCRELCONTAINEDINSPATIALSTRUCTURE('000000000000000000000F',$,$,$,(#64),#21);`;

describe('the floor list of an IFC file', () => {
  it('reads names, elevations in metres from the file unit, and the elements of each storey', async () => {
    const index = await readModelIndex(ifc(MILLIMETRES, THREE_STOREYS));
    expect(index.schema).toBe('IFC2X3');
    expect(index.lengthUnitM).toBe(0.001);
    const byName = Object.fromEntries(index.storeys.map((s) => [String(s.name), s]));
    expect(byName['L1']).toMatchObject({ elevationM: 0, placementZM: 0, elementCount: 3 });
    expect(byName['L2']).toMatchObject({ elevationM: 3.6, placementZM: 3.6, elementCount: 0 });
    // What is contained in the building, not in a storey, is counted apart.
    expect(index.elementsOutsideStoreys).toBe(1);
  });

  it('orders the storeys lowest first', async () => {
    const index = await readModelIndex(ifc(MILLIMETRES, THREE_STOREYS));
    expect(index.storeys.filter((s) => s.name).map((s) => s.name)).toEqual(['L1', 'L2']);
  });

  it('keeps null for a storey without a name, an elevation or a placement: nothing is guessed', async () => {
    const index = await readModelIndex(ifc(MILLIMETRES, THREE_STOREYS));
    const blank = index.storeys.find((s) => s.expressId === 52);
    expect(blank).toMatchObject({
      name: null,
      elevationM: null,
      placementZM: null,
      elementCount: 0,
    });
  });

  it('reads metres and feet as well', async () => {
    expect((await readModelIndex(ifc(METRES, THREE_STOREYS))).lengthUnitM).toBe(1);
    const feet = await readModelIndex(ifc(FEET, THREE_STOREYS));
    expect(feet.lengthUnitM).toBeCloseTo(0.3048);
    expect(feet.storeys.find((s) => s.name === 'L2')?.elevationM).toBeCloseTo(1097.28);
  });
});

describe('the placement against the elevation of a storey', () => {
  it('finds nothing in a sound millimetre file: both heights become the same metres', async () => {
    const index = await readModelIndex(ifc(MILLIMETRES, THREE_STOREYS));
    expect(index.storeys.find((s) => s.name === 'L2')).toMatchObject({
      elevationM: 3.6,
      placementZM: 3.6,
    });
    expect(storeyHeightMismatches(index)).toEqual([]);
  });

  it('lists a storey of a millimetre file whose Elevation was written in metres', async () => {
    // L2 is placed at 3600 (mm) but says Elevation 3.6: a file with one of the two in another unit.
    const mixed = THREE_STOREYS.replace(',.ELEMENT.,3600.);', ',.ELEMENT.,3.6);');
    expect(mixed).not.toBe(THREE_STOREYS);
    const index = await readModelIndex(ifc(MILLIMETRES, mixed));
    const found = storeyHeightMismatches(index);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ name: 'L2', elevationM: 0.004, placementZM: 3.6 });
    expect(found[0]?.differenceM).toBeCloseTo(3.596);
    // The check lists; it changes no number and picks no winner.
    expect(index.storeys.find((s) => s.name === 'L2')?.placementZM).toBe(3.6);
  });

  it('lists a storey whose Elevation is relative to another datum, and skips one with a single height', async () => {
    const datum = THREE_STOREYS.replace(',.ELEMENT.,0.);', ',.ELEMENT.,-450.);');
    const index = await readModelIndex(ifc(MILLIMETRES, datum));
    expect(storeyHeightMismatches(index).map((s) => [s.name, s.differenceM])).toEqual([
      ['L1', 0.45],
    ]);
    // The storey with no elevation and no placement cannot disagree with itself.
    expect(storeyHeightMismatches(index).some((s) => s.expressId === 52)).toBe(false);
    // A difference inside the tolerance (rounding in the file) is the same height.
    const rounding = THREE_STOREYS.replace(',.ELEMENT.,3600.);', ',.ELEMENT.,3604.);');
    expect(storeyHeightMismatches(await readModelIndex(ifc(MILLIMETRES, rounding)))).toEqual([]);
  });
});
