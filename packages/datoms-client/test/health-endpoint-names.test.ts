import { API_CALL_ENDPOINTS } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import { ENDPOINT_ASSETS, ENDPOINT_SITES } from '../src/index.js';

// D21-06g: the integration health API splits `integration.api_call` by these names (it may not import this package).
describe('endpoint names the health budget panel counts by', () => {
  it('match the names the client writes to integration.api_call', () => {
    expect(API_CALL_ENDPOINTS).toEqual({
      assetsList: ENDPOINT_ASSETS,
      sitesList: ENDPOINT_SITES,
    });
  });
});
