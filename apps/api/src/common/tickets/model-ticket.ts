import { createHmac, timingSafeEqual } from 'node:crypto';
import { type Secret, TICKET_SECRET_MIN_BYTES } from '../../config/secret.js';

/**
 * The model ticket (05-architecture.md section 11.5, ADR 0018, plan review N1): a short pass for the GLB files of
 * ONE model version, given to ONE user after the full permission and project scope check. The content route
 * checks it with no database call, so it cannot be taken back before it ends: that is why it is short.
 *
 *   ticket  = "v1." + base64url(payload) + "." + base64url(HMAC-SHA-256(key, "nexus.model-ticket.v1\n" + base64url(payload)))
 *   payload = "<user id>.<version id>.<expiry, seconds since 1970>"
 *
 * - The key is the ticket secret (`TICKET_SECRET`, at least 32 bytes). `TICKET_SECRET_PREVIOUS` is accepted too
 *   while a secret is being changed; new tickets are always made with the current one.
 * - The label in the signed text keeps this key's signatures from being valid for anything else.
 * - A ticket, a key and a signature are never logged, and no error or result here holds one.
 */

/** Default life of a ticket: the default of the setting `bim.model_ticket_seconds`. */
export const MODEL_TICKET_DEFAULT_SECONDS = 600;
/** The life a caller may ask for. A setting outside this range is a mistake, not a wish. */
export const MODEL_TICKET_MIN_SECONDS = 30;
export const MODEL_TICKET_MAX_SECONDS = 3600;
/** Longest ticket text read at all (a real one has 164 characters). */
export const MODEL_TICKET_MAX_LENGTH = 256;
/**
 * How far the clock of the replica that checks a ticket may be behind the one that made it. Only the upper
 * bound of the expiry gets this slack; a ticket is never accepted after its own end.
 */
export const MODEL_TICKET_CLOCK_SKEW_SECONDS = 60;

const FORMAT = 'v1';
const LABEL = 'nexus.model-ticket.v1\n';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** base64url of 32 bytes. */
const SIGNATURE = /^[A-Za-z0-9_-]{43}$/;
const PAYLOAD = /^([0-9a-f-]{36})\.([0-9a-f-]{36})\.([1-9][0-9]{9,10})$/;

export class ModelTicketError extends Error {
  override name = 'ModelTicketError';
}

export interface ModelTicketGrant {
  /** `core.app_user.id` of the person the ticket is for. */
  userId: string;
  /** `bim.model_version.id` the ticket opens. */
  versionId: string;
}

export interface IssuedModelTicket {
  /** Give it to the browser once, in a `no-store` answer. Never log it. */
  ticket: string;
  expiresAt: Date;
}

/**
 * Why a ticket was refused. For a metric or a debug log; the browser gets the same 404 for every one of them, so
 * a caller learns nothing by trying.
 */
export type ModelTicketRefusal =
  'malformed' | 'bad_signature' | 'expired' | 'wrong_version' | 'wrong_user';

export type ModelTicketCheck =
  | { ok: true; userId: string; versionId: string; expiresAt: Date }
  | { ok: false; reason: ModelTicketRefusal };

export interface ModelTicketExpectation {
  /** The version in the address of the content request. */
  versionId: string;
  /** Set when the caller also knows who is asking (a signed-in route). */
  userId?: string;
}

export class ModelTickets {
  readonly #keys: Buffer[];
  readonly #now: () => number;

  /**
   * @param secrets the current secret first, then the previous one if there is one. Each at least 32 bytes.
   * @param now the clock, in milliseconds. For tests.
   */
  constructor(secrets: readonly Secret[], now: () => number = Date.now) {
    if (secrets.length < 1 || secrets.length > 2) {
      throw new ModelTicketError(
        'Model tickets need one ticket secret, or two while it is being changed.',
      );
    }
    this.#keys = secrets.map((secret) => {
      const key = Buffer.from(secret.reveal(), 'utf8');
      if (key.length < TICKET_SECRET_MIN_BYTES) {
        throw new ModelTicketError(
          `A ticket secret must be at least ${TICKET_SECRET_MIN_BYTES} bytes.`,
        );
      }
      return key;
    });
    this.#now = now;
  }

  /** Makes a ticket. Call it only after the permission and project scope check of this user for this version. */
  issue(
    grant: ModelTicketGrant,
    ttlSeconds: number = MODEL_TICKET_DEFAULT_SECONDS,
  ): IssuedModelTicket {
    if (!UUID.test(grant.userId) || !UUID.test(grant.versionId)) {
      throw new ModelTicketError('A model ticket needs a lower-case user id and version id.');
    }
    if (
      !Number.isSafeInteger(ttlSeconds) ||
      ttlSeconds < MODEL_TICKET_MIN_SECONDS ||
      ttlSeconds > MODEL_TICKET_MAX_SECONDS
    ) {
      throw new ModelTicketError(
        `A model ticket lives ${MODEL_TICKET_MIN_SECONDS} to ${MODEL_TICKET_MAX_SECONDS} seconds.`,
      );
    }
    const expiry = Math.floor(this.#now() / 1000) + ttlSeconds;
    const payload = Buffer.from(`${grant.userId}.${grant.versionId}.${expiry}`, 'utf8').toString(
      'base64url',
    );
    const signature = sign(this.#keys[0] as Buffer, payload).toString('base64url');
    return { ticket: `${FORMAT}.${payload}.${signature}`, expiresAt: new Date(expiry * 1000) };
  }

  /**
   * Checks a ticket for one version. The signature is checked first, in constant time and against every accepted
   * key; nothing inside the ticket is read before it holds.
   */
  verify(ticket: unknown, expected: ModelTicketExpectation): ModelTicketCheck {
    if (typeof ticket !== 'string' || ticket.length > MODEL_TICKET_MAX_LENGTH)
      return refused('malformed');
    const parts = ticket.split('.');
    if (parts.length !== 3) return refused('malformed');
    const [format, payload, signature] = parts as [string, string, string];
    if (format !== FORMAT || !BASE64URL.test(payload) || !SIGNATURE.test(signature))
      return refused('malformed');

    const given = Buffer.from(signature, 'base64url');
    // Only the canonical text of a signature is taken: the last character of base64url holds unused bits, so
    // without this check several texts would be the same ticket.
    if (given.length !== 32 || given.toString('base64url') !== signature)
      return refused('malformed');
    let signed = false;
    // Every key is tried, with no early exit, so the time does not say which key matched.
    for (const key of this.#keys) {
      if (timingSafeEqual(sign(key, payload), given)) signed = true;
    }
    if (!signed) return refused('bad_signature');

    const match = PAYLOAD.exec(Buffer.from(payload, 'base64url').toString('utf8'));
    if (match === null) return refused('malformed');
    const [, userId, versionId, expiryText] = match as unknown as [string, string, string, string];
    const expiry = Number(expiryText);
    const nowSeconds = this.#now() / 1000;
    if (!(nowSeconds < expiry)) return refused('expired');
    // A ticket of ours never ends later than this (the slack is for the clocks of two replicas). One that does
    // was made by something else that holds the key.
    if (expiry > nowSeconds + MODEL_TICKET_MAX_SECONDS + MODEL_TICKET_CLOCK_SKEW_SECONDS)
      return refused('malformed');
    // The expectation comes from a request. A value that is not text is a refusal, never an exception.
    const wanted: unknown = (expected as { versionId?: unknown } | null | undefined)?.versionId;
    if (typeof wanted !== 'string' || versionId !== wanted.toLowerCase())
      return refused('wrong_version');
    const asking: unknown = (expected as { userId?: unknown }).userId;
    if (asking !== undefined && (typeof asking !== 'string' || userId !== asking.toLowerCase()))
      return refused('wrong_user');
    return { ok: true, userId, versionId, expiresAt: new Date(expiry * 1000) };
  }

  /** Nothing of this object is printable. */
  toJSON(): string {
    return '[model tickets]';
  }
}

function sign(key: Buffer, payload: string): Buffer {
  return createHmac('sha256', key).update(LABEL).update(payload).digest();
}

function refused(reason: ModelTicketRefusal): ModelTicketCheck {
  return { ok: false, reason };
}
