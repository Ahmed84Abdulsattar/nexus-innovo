import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  MODEL_TICKET_DEFAULT_SECONDS,
  MODEL_TICKET_CLOCK_SKEW_SECONDS,
  MODEL_TICKET_MAX_LENGTH,
  MODEL_TICKET_MAX_SECONDS,
  ModelTicketError,
  ModelTickets,
} from '../src/common/tickets/model-ticket.js';
import { modelTicketsFromConfig } from '../src/common/tickets/tickets.module.js';
import { Secret, TICKET_SECRET_MIN_BYTES } from '../src/config/secret.js';

const KEY = 'unit-test-ticket-secret-AAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER_KEY = 'unit-test-ticket-secret-BBBBBBBBBBBBBBBBBBBBBBBB';
const USER = '11111111-2222-4333-8444-555555555555';
const OTHER_USER = '11111111-2222-4333-8444-555555555556';
const VERSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OTHER_VERSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeef';
const T0 = Date.parse('2026-12-22T10:00:00.000Z');

function tickets(keys: string[] = [KEY], clock = { now: T0 }) {
  return {
    clock,
    service: new ModelTickets(
      keys.map((k) => new Secret(k)),
      () => clock.now,
    ),
  };
}

/** A ticket signed by hand, to build ones our own `issue` would never make. */
function forge(payloadText: string, key = KEY): string {
  const payload = Buffer.from(payloadText, 'utf8').toString('base64url');
  const mac = createHmac('sha256', Buffer.from(key, 'utf8'))
    .update('nexus.model-ticket.v1\n')
    .update(payload)
    .digest('base64url');
  return `v1.${payload}.${mac}`;
}

describe('model ticket: a valid ticket', () => {
  it('is accepted for its version, and says who it is for and when it ends', () => {
    const { service } = tickets();
    const issued = service.issue({ userId: USER, versionId: VERSION });
    expect(issued.expiresAt.toISOString()).toBe('2026-12-22T10:10:00.000Z');
    expect(MODEL_TICKET_DEFAULT_SECONDS).toBe(600);
    expect(issued.ticket).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(issued.ticket.length).toBeLessThanOrEqual(MODEL_TICKET_MAX_LENGTH);
    expect(service.verify(issued.ticket, { versionId: VERSION })).toEqual({
      ok: true,
      userId: USER,
      versionId: VERSION,
      expiresAt: issued.expiresAt,
    });
    expect(service.verify(issued.ticket, { versionId: VERSION, userId: USER }).ok).toBe(true);
    // The expected ids come from a route: upper case there is the same id.
    expect(
      service.verify(issued.ticket, {
        versionId: VERSION.toUpperCase(),
        userId: USER.toUpperCase(),
      }).ok,
    ).toBe(true);
  });

  it('is the HMAC-SHA-256 of the design, so another process with the secret agrees', () => {
    const { service } = tickets();
    const { ticket } = service.issue({ userId: USER, versionId: VERSION }, 60);
    expect(ticket).toBe(forge(`${USER}.${VERSION}.${T0 / 1000 + 60}`));
  });

  it('takes the life asked for, inside its limits', () => {
    const { service } = tickets();
    expect(service.issue({ userId: USER, versionId: VERSION }, 30).expiresAt.getTime()).toBe(
      T0 + 30_000,
    );
    for (const ttl of [
      0,
      29,
      -1,
      MODEL_TICKET_MAX_SECONDS + 1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(() => service.issue({ userId: USER, versionId: VERSION }, ttl)).toThrow(
        ModelTicketError,
      );
    }
  });

  it('is made only for lower-case uuids', () => {
    const { service } = tickets();
    for (const grant of [
      { userId: 'someone', versionId: VERSION },
      { userId: USER, versionId: '' },
      { userId: USER, versionId: VERSION.toUpperCase() },
      { userId: `${USER}.x`, versionId: VERSION },
    ]) {
      expect(() => service.issue(grant)).toThrow(ModelTicketError);
    }
  });
});

describe('model ticket: expiry', () => {
  it('ends exactly at its expiry', () => {
    const { service, clock } = tickets();
    const { ticket } = service.issue({ userId: USER, versionId: VERSION });
    clock.now = T0 + 599_999;
    expect(service.verify(ticket, { versionId: VERSION }).ok).toBe(true);
    clock.now = T0 + 600_000;
    expect(service.verify(ticket, { versionId: VERSION })).toEqual({
      ok: false,
      reason: 'expired',
    });
    clock.now = T0 + 86_400_000;
    expect(service.verify(ticket, { versionId: VERSION })).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('refuses a signed ticket that ends later than any ticket of ours could', () => {
    const { service } = tickets();
    const limit = T0 / 1000 + MODEL_TICKET_MAX_SECONDS + MODEL_TICKET_CLOCK_SKEW_SECONDS;
    const far = forge(`${USER}.${VERSION}.${limit + 1}`);
    expect(service.verify(far, { versionId: VERSION })).toEqual({ ok: false, reason: 'malformed' });
    const edge = forge(`${USER}.${VERSION}.${T0 / 1000 + MODEL_TICKET_MAX_SECONDS}`);
    expect(service.verify(edge, { versionId: VERSION }).ok).toBe(true);
  });

  it('accepts a longest ticket from a replica whose clock is up to 60 s ahead', () => {
    expect(MODEL_TICKET_CLOCK_SKEW_SECONDS).toBe(60);
    const issuer = tickets([KEY], { now: T0 + 60_000 });
    const { ticket } = issuer.service.issue(
      { userId: USER, versionId: VERSION },
      MODEL_TICKET_MAX_SECONDS,
    );
    const checker = tickets([KEY], { now: T0 });
    expect(checker.service.verify(ticket, { versionId: VERSION }).ok).toBe(true);
    // The slack is only on that bound: the end of the ticket itself is exact.
    checker.clock.now = T0 + 60_000 + MODEL_TICKET_MAX_SECONDS * 1000;
    expect(checker.service.verify(ticket, { versionId: VERSION })).toEqual({
      ok: false,
      reason: 'expired',
    });
  });
});

describe('model ticket: tampering', () => {
  const { service } = tickets();
  const { ticket } = service.issue({ userId: USER, versionId: VERSION });
  const [format, payload, signature] = ticket.split('.') as [string, string, string];

  it('refuses any change to the payload', () => {
    const swap = (text: string): string => Buffer.from(text, 'utf8').toString('base64url');
    const expiry = T0 / 1000 + 600;
    for (const changed of [
      swap(`${OTHER_USER}.${VERSION}.${expiry}`),
      swap(`${USER}.${OTHER_VERSION}.${expiry}`),
      swap(`${USER}.${VERSION}.${expiry + 3600}`),
    ]) {
      expect(service.verify(`${format}.${changed}.${signature}`, { versionId: VERSION })).toEqual({
        ok: false,
        reason: 'bad_signature',
      });
      expect(
        service.verify(`${format}.${changed}.${signature}`, { versionId: OTHER_VERSION }).ok,
      ).toBe(false);
    }
  });

  it('refuses a flip of every single character of the signature and the payload', () => {
    const flip = (c: string): string => (c === 'A' ? 'B' : 'A');
    for (let i = 0; i < ticket.length; i += 1) {
      if (ticket[i] === '.') continue;
      const changed = ticket.slice(0, i) + flip(ticket[i] as string) + ticket.slice(i + 1);
      if (changed === ticket) continue;
      expect(service.verify(changed, { versionId: VERSION }).ok, `character ${i}`).toBe(false);
    }
  });

  it('takes one text per signature: the unused bits of the last character must be zero', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(signature.slice(-1));
    // 32 bytes are 43 characters, and the last one carries 4 bits of signature and 2 unused bits.
    expect(last % 4).toBe(0);
    for (const extra of [1, 2, 3]) {
      const same = `${format}.${payload}.${signature.slice(0, -1)}${alphabet[last + extra]}`;
      expect(
        Buffer.from(same.split('.')[2] as string, 'base64url').equals(
          Buffer.from(signature, 'base64url'),
        ),
      ).toBe(true);
      expect(service.verify(same, { versionId: VERSION })).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  });

  it('refuses a missing, cut, padded or wrongly shaped ticket', () => {
    for (const bad of [
      '',
      'v1',
      'v1..',
      `${format}.${payload}`,
      `${format}.${payload}.`,
      `${format}.${payload}.${signature.slice(0, 42)}`,
      `${format}.${payload}.${signature}A`,
      `${format}.${payload}.${signature}=`,
      `${format}.${payload}.${signature}.extra`,
      `v2.${payload}.${signature}`,
      `V1.${payload}.${signature}`,
      ` ${ticket}`,
      `${ticket} `,
      `${ticket}\n`,
      `Bearer ${ticket}`,
      `${format}.${payload}+.${signature}`,
      'x'.repeat(MODEL_TICKET_MAX_LENGTH + 1),
      `${ticket}${'A'.repeat(MODEL_TICKET_MAX_LENGTH)}`,
      undefined,
      null,
      42,
      {},
      [ticket],
    ]) {
      expect(service.verify(bad, { versionId: VERSION })).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  });

  it('refuses a correctly signed payload of another shape', () => {
    const expiry = T0 / 1000 + 600;
    for (const text of [
      `${USER}.${VERSION}`,
      `${USER}.${VERSION}.${expiry}.extra`,
      `${USER}.${VERSION}.-1`,
      `${USER}.${VERSION}.${expiry}.5`,
      `${USER}.${VERSION}.1e99`,
      `${USER}.${VERSION.toUpperCase()}.${expiry}`,
      `{"u":"${USER}"}`,
      '',
    ]) {
      const result = service.verify(forge(text), { versionId: VERSION });
      expect(result, text).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('does not accept a signature made without the label of this ticket', () => {
    const plain = createHmac('sha256', Buffer.from(KEY, 'utf8'))
      .update(payload)
      .digest('base64url');
    expect(service.verify(`v1.${payload}.${plain}`, { versionId: VERSION })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });
});

describe('model ticket: wrong version or user', () => {
  const { service } = tickets();
  const { ticket } = service.issue({ userId: USER, versionId: VERSION });

  it('opens only its own version', () => {
    expect(service.verify(ticket, { versionId: OTHER_VERSION })).toEqual({
      ok: false,
      reason: 'wrong_version',
    });
    expect(service.verify(ticket, { versionId: '' })).toEqual({
      ok: false,
      reason: 'wrong_version',
    });
  });

  it('refuses an expectation that is not text, with no exception', () => {
    for (const versionId of [undefined, null, 5, {}, [VERSION], true]) {
      expect(service.verify(ticket, { versionId: versionId as unknown as string })).toEqual({
        ok: false,
        reason: 'wrong_version',
      });
    }
    for (const expected of [undefined, null]) {
      expect(service.verify(ticket, expected as unknown as { versionId: string })).toEqual({
        ok: false,
        reason: 'wrong_version',
      });
    }
    for (const userId of [null, 5, {}, [USER]]) {
      expect(
        service.verify(ticket, { versionId: VERSION, userId: userId as unknown as string }),
      ).toEqual({ ok: false, reason: 'wrong_user' });
    }
  });

  it('is only for its own user when the caller says who is asking', () => {
    expect(service.verify(ticket, { versionId: VERSION, userId: OTHER_USER })).toEqual({
      ok: false,
      reason: 'wrong_user',
    });
    expect(service.verify(ticket, { versionId: VERSION, userId: '' })).toEqual({
      ok: false,
      reason: 'wrong_user',
    });
  });
});

describe('model ticket: keys', () => {
  it('refuses a ticket made with another key', () => {
    const { ticket } = tickets([OTHER_KEY]).service.issue({ userId: USER, versionId: VERSION });
    expect(tickets([KEY]).service.verify(ticket, { versionId: VERSION })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('while a secret is changed, accepts tickets of the previous one and makes new ones with the current one', () => {
    const before = tickets([OTHER_KEY]).service;
    const during = tickets([KEY, OTHER_KEY]).service;
    const after = tickets([KEY]).service;
    const old = before.issue({ userId: USER, versionId: VERSION }).ticket;
    expect(during.verify(old, { versionId: VERSION }).ok).toBe(true);
    const fresh = during.issue({ userId: USER, versionId: VERSION }).ticket;
    expect(after.verify(fresh, { versionId: VERSION }).ok).toBe(true);
    expect(before.verify(fresh, { versionId: VERSION }).ok).toBe(false);
    expect(after.verify(old, { versionId: VERSION }).ok).toBe(false);
  });

  it('needs a key of at least 32 bytes, counted in bytes', () => {
    expect(TICKET_SECRET_MIN_BYTES).toBe(32);
    for (const short of ['', 'short', 'x'.repeat(31)]) {
      expect(() => new ModelTickets([new Secret(short)])).toThrow(ModelTicketError);
      expect(() => new ModelTickets([new Secret(KEY), new Secret(short)])).toThrow(
        ModelTicketError,
      );
    }
    expect(new ModelTickets([new Secret('x'.repeat(32))])).toBeInstanceOf(ModelTickets);
    // 16 two-byte characters are 32 bytes.
    expect(new ModelTickets([new Secret('é'.repeat(16))])).toBeInstanceOf(ModelTickets);
    expect(() => new ModelTickets([new Secret('é'.repeat(15))])).toThrow(ModelTicketError);
  });

  it('needs one key or two', () => {
    expect(() => new ModelTickets([])).toThrow(ModelTicketError);
    expect(() => new ModelTickets([KEY, KEY, KEY].map((k) => new Secret(k)))).toThrow(
      ModelTicketError,
    );
  });

  it('never shows a key: not in an error, not when printed', () => {
    const { service } = tickets([KEY, OTHER_KEY]);
    for (const text of [
      inspect(service, { depth: 10, showHidden: true }),
      JSON.stringify(service),
      `${String(service)}`,
      JSON.stringify({ service }),
    ]) {
      expect(text).not.toContain('unit-test-ticket-secret');
    }
    try {
      new ModelTickets([new Secret('a-short-secret-value')]);
      expect.unreachable();
    } catch (error) {
      expect(inspect(error, { depth: 10 })).not.toContain('a-short-secret-value');
    }
  });
});

describe('modelTicketsFromConfig', () => {
  const grant = { userId: USER, versionId: VERSION };

  it('uses the configured secrets', () => {
    const a = modelTicketsFromConfig({ appEnv: 'prod', tickets: { secrets: [new Secret(KEY)] } });
    const b = modelTicketsFromConfig({ appEnv: 'dev', tickets: { secrets: [new Secret(KEY)] } });
    expect(b.verify(a.issue(grant).ticket, { versionId: VERSION }).ok).toBe(true);
  });

  it('with no secret, makes a random key per process in local only', () => {
    const a = modelTicketsFromConfig({ appEnv: 'local', tickets: { secrets: [] } });
    const b = modelTicketsFromConfig({ appEnv: 'local', tickets: { secrets: [] } });
    const { ticket } = a.issue(grant);
    expect(a.verify(ticket, { versionId: VERSION }).ok).toBe(true);
    expect(b.verify(ticket, { versionId: VERSION })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    for (const appEnv of ['dev', 'prod'] as const) {
      expect(() => modelTicketsFromConfig({ appEnv, tickets: { secrets: [] } })).toThrow(
        /TICKET_SECRET/,
      );
    }
  });
});
