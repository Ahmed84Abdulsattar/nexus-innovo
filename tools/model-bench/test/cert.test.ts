import { createHash, X509Certificate } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createLocalCertificate } from '../src/lib/cert.js';

describe('the certificate the bench server makes for itself', () => {
  it('is a valid, self-signed certificate for localhost and 127.0.0.1 that lives a week', () => {
    const now = new Date('2026-12-28T12:00:00Z');
    const made = createLocalCertificate(now);
    const certificate = new X509Certificate(made.certPem);
    expect(certificate.subject).toBe('CN=localhost');
    expect(certificate.issuer).toBe('CN=localhost');
    expect(certificate.checkHost('localhost')).toBe('localhost');
    expect(certificate.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(certificate.checkHost('example.com')).toBeUndefined();
    expect(certificate.verify(certificate.publicKey)).toBe(true);
    expect(new Date(certificate.validFrom).toISOString()).toBe('2026-12-27T12:00:00.000Z');
    expect(new Date(certificate.validTo).toISOString()).toBe('2027-01-04T12:00:00.000Z');
    expect(made.spkiSha256).toBe(
      createHash('sha256')
        .update(certificate.publicKey.export({ type: 'spki', format: 'der' }))
        .digest('base64'),
    );
    expect(made.keyPem).toContain('BEGIN PRIVATE KEY');
  });

  it('is new every time: no key is kept or shared', () => {
    const one = createLocalCertificate();
    const two = createLocalCertificate();
    expect(one.keyPem).not.toBe(two.keyPem);
    expect(one.spkiSha256).not.toBe(two.spkiSha256);
    expect(new X509Certificate(one.certPem).serialNumber).not.toBe(
      new X509Certificate(two.certPem).serialNumber,
    );
  });
});
