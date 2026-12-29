import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

/**
 * A SELF-SIGNED CERTIFICATE FOR `localhost`, MADE IN MEMORY WHEN THE BENCH SERVER STARTS.
 *
 * Route A's files come from Autodesk over HTTPS (TLS, HTTP/2). Route B is measured fairly only if the bench's own
 * server speaks the same way, so it serves HTTPS too. The key and the certificate live for one run of the server:
 * they are never written to a file and never committed. The browser of the measurement runner is told to trust
 * exactly this key (`--ignore-certificate-errors-spki-list`), not "any certificate".
 *
 * Node has no call that makes a certificate, so the few bytes of one are written here by hand (X.509 version 3,
 * an ECDSA P-256 key, subject and issuer `CN=localhost`, alternative names `localhost` and `127.0.0.1`).
 */

export interface LocalCertificate {
  keyPem: string;
  certPem: string;
  /** Base64 of the SHA-256 of the public key (SubjectPublicKeyInfo): what Chromium's trust flag wants. */
  spkiSha256: string;
}

function length(size: number): Buffer {
  if (size < 0x80) return Buffer.from([size]);
  const bytes: number[] = [];
  for (let rest = size; rest > 0; rest >>>= 8) bytes.unshift(rest & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

/** One DER element: a tag, the length, the content. */
function der(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
}

const SEQUENCE = 0x30;
const SET = 0x31;
const oid = (...bytes: number[]) => der(0x06, Buffer.from(bytes));
const ECDSA_WITH_SHA256 = der(SEQUENCE, oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02));
const COMMON_NAME = oid(0x55, 0x04, 0x03);
const SUBJECT_ALT_NAME = oid(0x55, 0x1d, 0x11);

/** `YYMMDDHHMMSSZ`, as a certificate writes a time before the year 2050. */
function utcTime(date: Date): Buffer {
  const text = date.toISOString().replace(/[-:T]/g, '').slice(2, 14);
  return der(0x17, Buffer.from(`${text}Z`, 'ascii'));
}

export function createLocalCertificate(now: Date = new Date()): LocalCertificate {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });

  // A positive serial number: the first byte's high bit is cleared.
  const serial = randomBytes(16);
  serial[0] = (serial[0] ?? 0) & 0x7f || 0x01;
  const name = der(
    SEQUENCE,
    der(SET, der(SEQUENCE, COMMON_NAME, der(0x0c, Buffer.from('localhost', 'utf8')))),
  );
  const day = 24 * 60 * 60 * 1000;
  const validity = der(
    SEQUENCE,
    utcTime(new Date(now.getTime() - day)),
    utcTime(new Date(now.getTime() + 7 * day)),
  );
  const names = der(
    SEQUENCE,
    der(0x82, Buffer.from('localhost', 'ascii')),
    der(0x87, Buffer.from([127, 0, 0, 1])),
  );
  const extensions = der(0xa3, der(SEQUENCE, der(SEQUENCE, SUBJECT_ALT_NAME, der(0x04, names))));

  const tbs = der(
    SEQUENCE,
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    ECDSA_WITH_SHA256,
    name,
    validity,
    name,
    spki,
    extensions,
  );
  const signature = sign('sha256', tbs, privateKey);
  const certificate = der(SEQUENCE, tbs, ECDSA_WITH_SHA256, der(0x03, Buffer.from([0]), signature));

  const body = certificate.toString('base64').replace(/(.{64})/g, '$1\n');
  return {
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    certPem: `-----BEGIN CERTIFICATE-----\n${body.trimEnd()}\n-----END CERTIFICATE-----\n`,
    spkiSha256: createHash('sha256').update(spki).digest('base64'),
  };
}
