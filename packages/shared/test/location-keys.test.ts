import { describe, expect, it } from 'vitest';
import { stripPositionKeys } from '../src/location-keys.js';

describe('stripPositionKeys (Q55)', () => {
  it('removes position keys at every depth, case-insensitively and trimmed', () => {
    const input = {
      Latitude: 1,
      ' LNG ': 2,
      gps_anything: 3,
      GPS_X: 4,
      a: { lat: 1, b: [{ longitude: 2, keep: 1 }] },
      keep: 'k',
    };
    expect(stripPositionKeys(input)).toEqual({ a: { b: [{ keep: 1 }] }, keep: 'k' });
  });

  it('removes location and position objects but keeps text values under those names', () => {
    expect(
      stripPositionKeys({ location: { lat: 1 }, Position: [1, 2], position: 'Gate 3', ok: 1 }),
    ).toEqual({ position: 'Gate 3', ok: 1 });
  });

  it('does not change its input', () => {
    const input = { lat: 1, n: { lng: 2, k: 3 } };
    stripPositionKeys(input);
    expect(input).toEqual({ lat: 1, n: { lng: 2, k: 3 } });
  });
});
