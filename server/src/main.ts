import { S3Client } from '@aws-sdk/client-s3';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import pg from 'pg';
import { HttpError, makeApi } from './api.js';
import { Storage } from './storage.js';
import { runWorker } from './worker.js';

function env(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
const db = new pg.Pool({ connectionString: env('DATABASE_URL'), connectionTimeoutMillis: 5000 });
const endpoint = process.env.S3_ENDPOINT;
const s3 = new S3Client({
  region: env('AWS_REGION'), endpoint, forcePathStyle: Boolean(endpoint),
  requestHandler: { connectionTimeout: 5000, requestTimeout: 15_000 },
});
const intake = env('BLIPP_INTAKE_BUCKET'), playback = env('BLIPP_PLAYBACK_BUCKET');
if (intake === playback) throw new Error('Use separate private intake and playback buckets');
const storage = new Storage(s3, intake, playback);
const mode = process.argv[2];

if (mode === 'worker') {
  try {
    await runWorker(db, storage, process.env.BLIPP_SPOOL ?? '/spool');
  } catch {
    console.error('Media coordinator stopped');
    process.exit(1);
  }
} else if (mode === 'api') {
  const issuer = env('BLIPP_AUTH_ISSUER');
  const audience = env('BLIPP_AUTH_AUDIENCE');
  const jwksURL = new URL(env('BLIPP_JWKS_URL'));
  if (jwksURL.protocol !== 'https:') throw new Error('JWKS must use HTTPS');
  const jwks = createRemoteJWKSet(jwksURL);
  const moderators = new Set((process.env.BLIPP_MODERATORS ?? '').split(',').map(s => s.trim()).filter(Boolean));
  const secretHex = env('BLIPP_GRANT_SECRET');
  if (!/^[a-fA-F0-9]{64}$/.test(secretHex)) throw new Error('BLIPP_GRANT_SECRET must hold 32 random bytes in hex');
  const grantSecret = Buffer.from(secretHex, 'hex');
  const api = makeApi({
    db, media: storage, grantSecret,
    async authenticate(authorization) {
      const match = authorization?.match(/^Bearer ([^ ]+)$/i);
      if (!match?.[1]) throw new HttpError(401, 'Authentication required');
      try {
        const { payload } = await jwtVerify(match[1], jwks, {
          issuer, audience, algorithms: ['RS256', 'ES256'], requiredClaims: ['sub', 'exp'],
        });
        if (!payload.sub || payload.sub.length > 255) throw new Error('Invalid identity');
        return { user: payload.sub, moderator: moderators.has(payload.sub) };
      } catch {
        throw new HttpError(401, 'Invalid credentials');
      }
    },
  });
  try {
    await api.listen({ host: '0.0.0.0', port: Number(process.env.PORT ?? 8080) });
  } catch {
    console.error('API startup failed');
    process.exitCode = 1;
    await db.end();
  }
} else {
  throw new Error('Expected api or worker');
}
