// Ephemeral signing pair. Only the public key and short-lived fixture tokens leave this process.
import { generateKeyPairSync, sign } from 'node:crypto';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = { ...publicKey.export({ format: 'jwk' }), kid: 'local', use: 'sig', alg: 'RS256' };
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const now = Math.floor(Date.now() / 1000);
function token(overrides) {
  const payload = {
    iss: 'https://accounts.google.com', aud: 'test', iat: now, exp: now + 300,
    sub: 'member', email: 'member@example.invalid', email_verified: true, ...overrides,
  };
  const message = b64({alg: 'RS256', kid: 'local'}) + '.' + b64(payload);
  return message + '.' + sign('sha256', Buffer.from(message), privateKey).toString('base64url');
}
const good = token({});
const invalid = [
  {aud: 'other'}, {iss: 'https://example.invalid'}, {exp: now - 1, iat: now - 60},
  {email_verified: false}, {sub: 'admin'}, {nbf: now + 120},
].map(token);
const offset = good.lastIndexOf('.') + 1;
invalid.push(good.slice(0, offset) + (good[offset] === 'a' ? 'b' : 'a') + good.slice(offset + 1));
process.stdout.write(JSON.stringify({key, good, invalid}));
