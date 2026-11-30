import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { authenticateWith } from '../src/auth.js';

test('production token verifier enforces signature, issuer, audience, expiry and configured moderator subjects', async () => {
  const issuer = 'https://identity.example';
  const audience = 'blipp-api';
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const attacker = await generateKeyPair('ES256');
  const keys = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  const verify = authenticateWith({ issuer, audience, keys, moderators: new Set(['reviewer']) });

  function token(settings: { sub?: string; issuer?: string; aud?: string; exp?: string; forged?: boolean } = {}) {
    return new SignJWT({ moderator: true }).setProtectedHeader({ alg: 'ES256' })
      .setSubject(settings.sub ?? 'viewer').setIssuer(settings.issuer ?? issuer)
      .setAudience(settings.aud ?? audience).setExpirationTime(settings.exp ?? '5 minutes')
      .sign(settings.forged ? attacker.privateKey : privateKey);
  }

  assert.deepEqual(await verify('Bearer ' + await token()), { user: 'viewer', moderator: false });
  assert.deepEqual(await verify('Bearer ' + await token({ sub: 'reviewer' })), { user: 'reviewer', moderator: true });
  for (const input of [
    { issuer: 'https://other.example' }, { aud: 'mobile-client' }, { exp: '0 seconds ago' }, { forged: true },
  ]) {
    await assert.rejects(verify('Bearer ' + await token(input)), { statusCode: 401 });
  }
  await assert.rejects(verify(undefined), { statusCode: 401 });
});
