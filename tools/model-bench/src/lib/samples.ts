/**
 * THE PUBLIC SAMPLE BUILDINGS OF THE BAKE-OFF, WITH THEIR LICENCES (checked on 2026-12-28).
 *
 * Each file is pinned to one commit of its repository and to the SHA-256 that the repository's Git LFS pointer
 * records. A download with another size or hash is refused and deleted. The files are never committed.
 *
 * Only files whose licence allows this use (an internal evaluation by a company) are listed. Looked at and left out:
 * - the Schependomlaan data set (about 50 MB): its README allows "scientific and academic purposes" only;
 * - That Open's tutorial files and the IfcOpenShell test files: the repositories have a code licence (MIT, LGPL)
 *   and say nothing about who owns the building models in them.
 */

export interface SampleModel {
  /** The model id used by every command of the bench. */
  id: string;
  fileName: string;
  url: string;
  bytes: number;
  sha256: string;
  storeysNote: string;
  licence: string;
  /** The credit the licence asks for. */
  attribution: string;
  licenceSource: string;
}

const COMMUNITY_COMMIT = '9246c02f479e39f928ce11545f89c9b53023a932';
const COMMUNITY_BASE = `https://media.githubusercontent.com/media/buildingsmart-community/Community-Sample-Test-Files/${COMMUNITY_COMMIT}/IFC%202.3.0.1%20(IFC%202x3)`;
const COMMUNITY_PAGE =
  'https://github.com/buildingsmart-community/Community-Sample-Test-Files/tree/main/IFC%202.3.0.1%20(IFC%202x3)';

export const SAMPLE_MODELS: readonly SampleModel[] = [
  {
    id: 'duplex-a',
    fileName: 'Duplex_A_20110907.ifc',
    url: `${COMMUNITY_BASE}/Duplex%20Apartment/Duplex_A_20110907.ifc`,
    bytes: 2_380_763,
    sha256: 'b347a2c8aa8fff6db896a4417a9c50c22ac0ccd7c5cfc22b99b8d29336c606ed',
    storeysNote:
      'A small two-storey duplex with a roof level: the architectural model. Also the CI smoke model.',
    licence: 'CC BY 4.0',
    attribution: 'BSI (2020) "Duplex Apartment Test Files," buildingSMART International',
    licenceSource: `${COMMUNITY_PAGE}/Duplex%20Apartment`,
  },
  {
    id: 'clinic-architectural',
    fileName: 'Clinic_Architectural.ifc',
    url: `${COMMUNITY_BASE}/Medical-Dental%20Clinic/Clinic_Architectural.ifc`,
    bytes: 13_003_205,
    sha256: '2ac970ce065ecac4e0c9e5f453a257169e90d0067f419b7e33533a64ef837880',
    storeysNote:
      'A two-storey clinic, a real building with its information redacted: the architectural model.',
    licence: 'CC BY 4.0',
    attribution: 'BSI (2020) "Medical-Dental Test Files," buildingSMART International',
    licenceSource: `${COMMUNITY_PAGE}/Medical-Dental%20Clinic`,
  },
  {
    id: 'clinic-plumbing',
    fileName: 'Clinic_Plumbing.ifc',
    url: `${COMMUNITY_BASE}/Medical-Dental%20Clinic/Clinic_Plumbing.ifc`,
    bytes: 55_834_520,
    sha256: 'e662a8d0273694b745a313fc18ee8d4916db03453caa8f9d00d4d80b62bb6e23',
    storeysNote: 'The same clinic: the plumbing model. The large file of the set (over 50 MB).',
    licence: 'CC BY 4.0',
    attribution: 'BSI (2020) "Medical-Dental Test Files," buildingSMART International',
    licenceSource: `${COMMUNITY_PAGE}/Medical-Dental%20Clinic`,
  },
];

/** The only hosts a sample may be downloaded from. */
export const SAMPLE_HOSTS: readonly string[] = ['media.githubusercontent.com'];

export function findSample(id: string): SampleModel | undefined {
  return SAMPLE_MODELS.find((sample) => sample.id === id);
}
