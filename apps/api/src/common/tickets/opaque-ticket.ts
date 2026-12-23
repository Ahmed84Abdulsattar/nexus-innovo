import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * The opaque ticket (05-architecture.md sections 9.7 and 11.5, ADR 0019): 256 random bits with no meaning of
 * their own. Used for the stream ticket. The API gives the value to the browser once and stores only its SHA-256
 * (`media.stream_session.ticket_hash`), so a copy of the database opens no stream. Checking one is a look-up of
 * the hash, which is also why it can be taken back at once.
 *
 * A fast hash is right here (no salt, no slow hash): the value is 256 random bits, not a password, so it cannot
 * be guessed from its hash. The ticket itself is never stored and never logged.
 */

/** base64url of 32 bytes. */
const TICKET = /^[A-Za-z0-9_-]{43}$/;
const HASH = /^[0-9a-f]{64}$/;

export interface NewOpaqueTicket {
  /** For the browser, once, in a `no-store` answer. Never store or log it. */
  ticket: string;
  /** SHA-256 of the ticket text, lower-case hex. This is what the database keeps. */
  hash: string;
}

/** A new ticket and its hash. */
export function newOpaqueTicket(): NewOpaqueTicket {
  const ticket = randomBytes(32).toString('base64url');
  return { ticket, hash: sha256Hex(ticket) };
}

/**
 * The hash to look up for a ticket a caller sent, or null when the text cannot be one of our tickets (wrong
 * length or characters): then there is nothing to look up.
 */
export function hashOpaqueTicket(ticket: unknown): string | null {
  return typeof ticket === 'string' && TICKET.test(ticket) ? sha256Hex(ticket) : null;
}

/**
 * True when `ticket` is the one whose hash is stored. The two hashes are compared in constant time, so the time
 * of a refusal says nothing about how much of a hash matched. Use it on the row found by `hashOpaqueTicket`: the
 * look-up finds the row, this confirms it.
 */
export function opaqueTicketMatches(ticket: unknown, storedHash: unknown): boolean {
  const hash = hashOpaqueTicket(ticket);
  if (hash === null || typeof storedHash !== 'string' || !HASH.test(storedHash)) return false;
  return timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(storedHash, 'hex'));
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
