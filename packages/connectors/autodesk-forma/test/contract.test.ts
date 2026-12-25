import {
  AUTODESK_SHAPED_IDS,
  SYNTHETIC_PDF_TEXT,
  describeModelSourceConnectorContract,
} from '@nexus/connectors-core/testing';
import { fakeAutodesk, makeConnector } from './fake-autodesk.js';

/**
 * P2-29: the shared contract of every `ModelSourceConnector`, run against the Autodesk connector with a fake
 * transport that answers from the kit's Autodesk-shaped fixture. No network, no real data.
 */
describeModelSourceConnectorContract('autodesk-forma', () => ({
  connector: makeConnector(fakeAutodesk()),
  downloadable: {
    externalId: AUTODESK_SHAPED_IDS.pdfVersion2,
    project: { externalId: AUTODESK_SHAPED_IDS.project1, hubExternalId: AUTODESK_SHAPED_IDS.hub },
    sizeBytes: SYNTHETIC_PDF_TEXT.length,
  },
}));
