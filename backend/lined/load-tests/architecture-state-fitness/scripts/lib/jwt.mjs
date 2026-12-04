// Zero-dependency HS256 JWT minting, matching io.backend.lined.auth.service.JwtTokenService's
// claim set exactly (sub, iss, aud[list], iat, exp, jti) so a token minted here is accepted by
// the real SecurityConfig JwtDecoder/JwtClaimValidator chain unmodified. This is the "approved
// local-only fixture provisioning helper that preserves claim validation" referenced by Task 03:
// it signs with the same HS256 algorithm and secret the running backend is configured with, and
// produces no claim the real login flow would not also produce.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';

function base64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * Mints one HS256 access token for a fixture user.
 *
 * @param {object} options
 * @param {number} options.userId positive fixture user id (JWT subject)
 * @param {string} options.secretBase64 base64-encoded signing key (LINED_JWT_SECRET)
 * @param {string} [options.issuer] must match lined.security.jwt.issuer ("lined")
 * @param {string} [options.audience] a single audience value matching
 *   lined.security.jwt.audience ("lined-api"). Pass a plain string, not an array: this function
 *   itself wraps it into the one-element `aud` list JwtTokenService produces (see the `aud:
 *   [audience]` line below) -- passing an array here would nest it instead, e.g. `aud:
 *   [['lined-api']]`, which the real SecurityConfig audience validator would reject.
 * @param {number} [options.ttlSeconds] token lifetime; defaults to 900s (PT15M)
 * @param {() => number} [options.now] clock override for tests
 * @returns {string} compact HS256 JWT
 */
export function mintAccessToken({
  userId,
  secretBase64,
  issuer = 'lined',
  audience = 'lined-api',
  ttlSeconds = 900,
  now = () => Date.now(),
}) {
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error('userId must be a positive integer');
  }
  if (!secretBase64) {
    throw new Error('secretBase64 is required');
  }

  const header = { alg: 'HS256', typ: 'JWT' };
  const nowSeconds = Math.floor(now() / 1000);
  const payload = {
    sub: String(userId),
    iss: issuer,
    aud: [audience],
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
    jti: randomUUID(),
  };

  const encodedHeader = base64url(JSON.stringify(header));
  const encodedPayload = base64url(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const key = Buffer.from(secretBase64, 'base64');
  const signature = createHmac('sha256', key).update(signingInput).digest();
  return `${signingInput}.${base64url(signature)}`;
}

/**
 * Decodes and HMAC-verifies a compact JWT minted by {@link mintAccessToken}. Used only by tests
 * and by scripts/verify-endpoints.mjs diagnostics -- the real backend is always the source of
 * truth for acceptance.
 *
 * @param {string} token compact JWT
 * @param {string} secretBase64 base64-encoded signing key
 * @returns {{header: object, payload: object}} decoded claims
 */
export function verifyAccessToken(token, secretBase64) {
  const [encodedHeader, encodedPayload, encodedSignature] = token.split('.');
  if (!encodedHeader || !encodedPayload || !encodedSignature) {
    throw new Error('Malformed JWT: expected header.payload.signature');
  }
  const key = Buffer.from(secretBase64, 'base64');
  const expected = base64url(
    createHmac('sha256', key).update(`${encodedHeader}.${encodedPayload}`).digest(),
  );
  if (expected !== encodedSignature) {
    throw new Error('JWT signature verification failed');
  }
  const header = JSON.parse(Buffer.from(encodedHeader, 'base64').toString('utf8'));
  const payload = JSON.parse(Buffer.from(encodedPayload, 'base64').toString('utf8'));
  return { header, payload };
}

/**
 * Generates a fresh, random base64-encoded 32-byte signing secret for one local experiment run.
 * Never reused across runs and never committed; see README.md "Secrets".
 *
 * @returns {string} base64-encoded 32-byte key
 */
export function generateLocalSecret() {
  return randomBytes(32).toString('base64');
}
