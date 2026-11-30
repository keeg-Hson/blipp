import { S3Client } from '@aws-sdk/client-s3';
import { createRemoteJWKSet } from 'jose';
import pg from 'pg';
import { makeApi } from './api.js';
import { authenticateWith } from './auth.js';
import { Storage } from './storage.js';
import { runWorker } from './worker.js';

function env(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
function httpsURL(name: string, value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid HTTPS URL`);
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must use HTTPS without embedded credentials or parameters`);
  }
  return url;
}

const db = new pg.Pool({ connectionString: env('DATABASE_URL'), connectionTimeoutMillis: 5000 });
const customEndpoint = process.env.S3_ENDPOINT;
const endpoint = customEndpoint ? httpsURL('S3_ENDPOINT', customEndpoint).href : undefined;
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
  const jwksURL = httpsURL('BLIPP_JWKS_URL', env('BLIPP_JWKS_URL'));
  const jwks = createRemoteJWKSet(jwksURL);
  const moderators = new Set((process.env.BLIPP_MODERATORS ?? '').split(',').map(s => s.trim()).filter(Boolean));
  const secretHex = env('BLIPP_GRANT_SECRET');
  if (!/^[a-fA-F0-9]{64}$/.test(secretHex)) throw new Error('BLIPP_GRANT_SECRET must hold 32 random bytes in hex');
  const grantSecret = Buffer.from(secretHex, 'hex');
  const api = makeApi({
    db, media: storage, grantSecret,
    authenticate: authenticateWith({ issuer, audience, keys: jwks, moderators }),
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
