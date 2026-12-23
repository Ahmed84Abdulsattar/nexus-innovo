import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  hashOpaqueTicket,
  newOpaqueTicket,
  opaqueTicketMatches,
} from '../src/common/tickets/opaque-ticket.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

describe('opaque ticket', () => {
  it('is 256 random bits as base64url, with its SHA-256 as lower-case hex', () => {
    const { ticket, hash } = newOpaqueTicket();
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(ticket, 'base64url')).toHaveLength(32);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(sha256(ticket));
    expect(hash).not.toContain(ticket);
  });

  it('is different every time', () => {
    const seen = new Set(Array.from({ length: 500 }, () => newOpaqueTicket().ticket));
    expect(seen.size).toBe(500);
  });

  it('gives the hash to look up for a ticket a caller sent', () => {
    const { ticket, hash } = newOpaqueTicket();
    expect(hashOpaqueTicket(ticket)).toBe(hash);
  });

  it('gives null for text that cannot be a ticket, so nothing is looked up', () => {
    const { ticket } = newOpaqueTicket();
    for (const bad of [
      '',
      ticket.slice(0, 42),
      `${ticket}A`,
      `${ticket}=`,
      ` ${ticket}`,
      `Bearer ${ticket}`,
      `${ticket.slice(0, 42)}+`,
      `${ticket.slice(0, 42)}/`,
      'x'.repeat(100_000),
      undefined,
      null,
      42,
      [ticket],
      Buffer.from(ticket),
    ]) {
      expect(hashOpaqueTicket(bad)).toBeNull();
      expect(opaqueTicketMatches(bad, sha256(String(bad)))).toBe(false);
    }
  });

  it('matches only its own stored hash', () => {
    const a = newOpaqueTicket();
    const b = newOpaqueTicket();
    expect(opaqueTicketMatches(a.ticket, a.hash)).toBe(true);
    expect(opaqueTicketMatches(a.ticket, b.hash)).toBe(false);
    expect(opaqueTicketMatches(b.ticket, a.hash)).toBe(false);
    // One hex digit off, at the start and at the end.
    const off = (hash: string, at: number): string =>
      hash.slice(0, at) + (hash[at] === '0' ? '1' : '0') + hash.slice(at + 1);
    expect(opaqueTicketMatches(a.ticket, off(a.hash, 0))).toBe(false);
    expect(opaqueTicketMatches(a.ticket, off(a.hash, 63))).toBe(false);
  });

  it('refuses a stored hash of another shape without throwing', () => {
    const { ticket, hash } = newOpaqueTicket();
    for (const stored of [
      '',
      hash.slice(0, 63),
      `${hash}0`,
      hash.toUpperCase(),
      ticket,
      'zz'.repeat(32),
      null,
      undefined,
      7,
    ]) {
      expect(opaqueTicketMatches(ticket, stored)).toBe(false);
    }
  });

  it('compares with timingSafeEqual on buffers of one length, never with ===', () => {
    // Behaviour: the compare is the constant-time one of Node for equal-length hashes.
    const { ticket, hash } = newOpaqueTicket();
    expect(timingSafeEqual(Buffer.from(sha256(ticket), 'hex'), Buffer.from(hash, 'hex'))).toBe(
      true,
    );
    // Source: a guard against a later edit that swaps it for a plain compare.
    const source = readFileSync(
      new URL('../src/common/tickets/opaque-ticket.ts', import.meta.url),
      'utf8',
    );
    const body = source.slice(source.indexOf('export function opaqueTicketMatches'));
    expect(body).toContain('timingSafeEqual(');
    expect(body).not.toMatch(/hash\s*[!=]==?\s*storedHash|storedHash\s*[!=]==?\s*hash/);
  });
});
