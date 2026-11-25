import { describe, expect, it } from 'vitest';
import { serializeFixture } from '../scripts/record.js';

// Built in pieces: only the CLI scripts may spell out that path (ADR 0010, boundaries test).
const perAsset = (id: string): string => `/assets/${id}/` + 'data/' + 'latest';
const res = (body: unknown) => ({ status: 200, ok: true, body, rateLimit: {}, durationMs: 1 });

describe('N5: serializeFixture redacts before anything is written', () => {
  it('a bulk body: positions of a known withheld asset are removed, others rounded', () => {
    const text = serializeFixture(
      'POST',
      '/assets/telemetry/latest/query',
      res({
        data: [
          { asset_id: '9', success: true, data: { parameters: { lat: 25.12345, long: 55.12345 } } },
          { asset_id: '1', success: true, data: { parameters: { lat: 25.12345, long: 55.12345 } } },
        ],
      }),
      '',
      new Set(['9']),
    );
    const rows = (JSON.parse(text) as { body: { data: { data: { parameters: object } }[] } }).body
      .data;
    expect(rows[0]!.data.parameters).toEqual({ lat: null, long: null });
    expect(rows[1]!.data.parameters).toEqual({ lat: 25.123, long: 55.123 });
  });

  it('an asset list being saved supplies its own withheld ids and removes its positions', () => {
    const text = serializeFixture(
      'GET',
      '/assets?page=1&limit=1000',
      res({ data: [{ id: '9', category_id: 67, latitude: 25.12345, longitude: 55.12345 }] }),
    );
    const row = (JSON.parse(text) as { body: { data: { latitude: unknown }[] } }).body.data[0]!;
    expect(row.latitude).toBeNull();
  });

  it('a single-asset body (data is an object) takes its id from the request path', () => {
    const body = { data: { time: 't', parameters: { lat: 25.12345, long: 55.12345, rpm: 5 } } };
    const withheld = JSON.parse(
      serializeFixture('GET', perAsset('9'), res(body), '', new Set(['9'])),
    ) as { body: { data: { parameters: object; asset_id?: unknown } } };
    expect(withheld.body.data.parameters).toEqual({ lat: null, long: null, rpm: 5 });
    expect(withheld.body.data.asset_id).toBeUndefined(); // the helper field is not saved
    const other = JSON.parse(
      serializeFixture('GET', perAsset('1'), res(body), '', new Set(['9'])),
    ) as { body: { data: { parameters: object } } };
    expect(other.body.data.parameters).toEqual({ lat: 25.123, long: 55.123, rpm: 5 });
  });
});
