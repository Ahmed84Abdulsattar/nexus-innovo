import { describe, expect, it } from 'vitest';
import { SPIKE_BASEMAP_HOST, isAllowedProxyTarget } from '../../src/lib/proxy.js';
import { WORLD_IMAGERY_HOST } from '../../src/spike/shared/geo.js';

/** P2-41a-PREP: the spike page adds ONE host to the proxy, the satellite tiles of S10(b), and only when it asks. */
describe("the spike's one extra host", () => {
  it('is the World Imagery tile host, on 443, and only for a proxy that names it', () => {
    expect(SPIKE_BASEMAP_HOST).toBe(WORLD_IMAGERY_HOST);
    expect(isAllowedProxyTarget(SPIKE_BASEMAP_HOST, 443)).toBe(false);
    expect(isAllowedProxyTarget(SPIKE_BASEMAP_HOST, 443, [SPIKE_BASEMAP_HOST])).toBe(true);
    expect(isAllowedProxyTarget('SERVER.arcgisonline.com', 443, [SPIKE_BASEMAP_HOST])).toBe(true);
    expect(isAllowedProxyTarget(SPIKE_BASEMAP_HOST, 80, [SPIKE_BASEMAP_HOST])).toBe(false);
    for (const other of [
      'services.arcgisonline.com',
      'js.arcgis.com',
      'server.arcgisonline.com.evil.example',
      'example.com',
    ]) {
      expect(isAllowedProxyTarget(other, 443, [SPIKE_BASEMAP_HOST]), other).toBe(false);
    }
    // Autodesk and this machine are as before.
    expect(isAllowedProxyTarget('developer.api.autodesk.com', 443, [SPIKE_BASEMAP_HOST])).toBe(
      true,
    );
    expect(isAllowedProxyTarget('localhost', 8791, [SPIKE_BASEMAP_HOST])).toBe(true);
  });
});
