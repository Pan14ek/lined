import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { generateLocalSecret, mintAccessToken, verifyAccessToken } from './jwt.mjs';

const SECRET = Buffer.alloc(32, 7).toString('base64');

describe('mintAccessToken', () => {
  it('produces a token whose claims match JwtTokenService exactly', () => {
    const fixedNow = () => Date.UTC(2026, 0, 1, 0, 0, 0);
    const token = mintAccessToken({ userId: 42, secretBase64: SECRET, now: fixedNow });
    const { header, payload } = verifyAccessToken(token, SECRET);

    assert.equal(header.alg, 'HS256');
    assert.equal(header.typ, 'JWT');
    assert.equal(payload.sub, '42');
    assert.equal(payload.iss, 'lined');
    assert.deepEqual(payload.aud, ['lined-api']);
    assert.equal(payload.iat, Math.floor(fixedNow() / 1000));
    assert.equal(payload.exp, Math.floor(fixedNow() / 1000) + 900);
    assert.ok(payload.jti && payload.jti.length > 0);
  });

  it('rejects a non-positive user id', () => {
    assert.throws(() => mintAccessToken({ userId: 0, secretBase64: SECRET }));
    assert.throws(() => mintAccessToken({ userId: -1, secretBase64: SECRET }));
    assert.throws(() => mintAccessToken({ userId: 1.5, secretBase64: SECRET }));
  });

  it('requires a signing secret', () => {
    assert.throws(() => mintAccessToken({ userId: 1, secretBase64: '' }));
  });

  it('honors a custom ttl', () => {
    const fixedNow = () => 0;
    const token = mintAccessToken({ userId: 1, secretBase64: SECRET, ttlSeconds: 60, now: fixedNow });
    const { payload } = verifyAccessToken(token, SECRET);
    assert.equal(payload.exp - payload.iat, 60);
  });

  it('wraps a single string audience into a one-element list, not a nested array', () => {
    const token = mintAccessToken({ userId: 1, secretBase64: SECRET, audience: 'custom-aud' });
    const { payload } = verifyAccessToken(token, SECRET);
    assert.deepEqual(payload.aud, ['custom-aud']);
  });
});

describe('verifyAccessToken', () => {
  it('fails signature verification under a different secret', () => {
    const token = mintAccessToken({ userId: 7, secretBase64: SECRET });
    const otherSecret = Buffer.alloc(32, 9).toString('base64');
    assert.throws(() => verifyAccessToken(token, otherSecret), /signature verification failed/);
  });

  it('fails on a malformed token', () => {
    assert.throws(() => verifyAccessToken('not-a-jwt', SECRET), /Malformed JWT/);
  });

  it('round-trips arbitrary user ids', () => {
    for (const userId of [1, 10000, 5000]) {
      const token = mintAccessToken({ userId, secretBase64: SECRET });
      const { payload } = verifyAccessToken(token, SECRET);
      assert.equal(payload.sub, String(userId));
    }
  });
});

describe('generateLocalSecret', () => {
  it('generates a base64 string that decodes to 32 bytes', () => {
    const secret = generateLocalSecret();
    assert.equal(Buffer.from(secret, 'base64').length, 32);
  });

  it('generates a different secret on every call', () => {
    assert.notEqual(generateLocalSecret(), generateLocalSecret());
  });
});
