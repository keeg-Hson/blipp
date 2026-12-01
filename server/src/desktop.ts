import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { z } from 'zod';
import { HttpError, makeApi } from './api.js';
import { authenticateWith } from './auth.js';
import { DesktopStorage } from './desktop-storage.js';
import { runWorker } from './worker.js';

const connectionString = process.env.BLIPP_DESKTOP_DATABASE_URL;
const root = process.env.BLIPP_DESKTOP_DATA;
const port = Number(process.env.BLIPP_DESKTOP_PORT ?? 0);
if (!connectionString || !root || !Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('Use preview/run-desktop.sh with a valid port');
}
const schema = 'desktop_' + randomUUID().replaceAll('-', '');
const admin = new pg.Pool({ connectionString, connectionTimeoutMillis: 5000 });
const db = new pg.Pool({ connectionString, connectionTimeoutMillis: 5000, options: '-c search_path=' + schema });
const storage = new DesktopStorage(resolve(root, 'objects'));
const spool = resolve(root, 'spool');
const issuer = 'blipp-desktop';
const audience = 'blipp-desktop-api';
const keys = await generateKeyPair('ES256');
const authenticate = authenticateWith({
  issuer, audience, keys: createLocalJWKSet({ keys: [await exportJWK(keys.publicKey)] }),
  moderators: new Set(['moderator']),
});
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/studio.js', ['studio.js', 'text/javascript']],
  ['/publishing.js', ['publishing.js', 'text/javascript']],
]);
const desktopPublic = { config: { desktopPublic: true } };
let origin = '';
const api = makeApi({
  db, media: storage, grantSecret: randomBytes(32), authenticate,
  desktop: {
    permit(req) {
      const host = req.headers.host;
      if (!origin || host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin)) {
        throw new HttpError(403, 'Use the preview address printed in your terminal');
      }
    },
    publicRoutes(app) {
      for (const [route, [file, type]] of assets) {
        app.get(route, desktopPublic, async (_req, reply) => reply.type(type!).send(
          await readFile(new URL('../../preview/dist/' + file, import.meta.url)),
        ));
      }
      app.get('/desktop/config', desktopPublic, async () => ({ accounts: ['creator', 'moderator', 'viewer'] }));
      app.post('/desktop/sign-in', desktopPublic, async req => {
        if (req.headers.origin !== origin) throw new HttpError(403, 'Same-origin sign-in required');
        const { account } = z.strictObject({ account: z.enum(['creator', 'moderator', 'viewer']) }).parse(req.body);
        const token = await new SignJWT({}).setProtectedHeader({ alg: 'ES256' }).setIssuer(issuer)
          .setAudience(audience).setSubject(account).setExpirationTime('8h').sign(keys.privateKey);
        return { token };
      });
    },
  },
});
let parser: ReturnType<typeof spawn> | undefined;
let stopping = false;
async function stop(code: number) {
  if (stopping) return;
  stopping = true;
  parser?.kill();
  await api.close();
  await db.end();
  await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  await admin.end();
  process.exit(code);
}
try {
  await admin.query('CREATE SCHEMA ' + schema);
  for (const path of ['schema.sql', 'migrations/001_lifecycle.sql', 'migrations/002_abuse_controls.sql']) {
    await db.query(await readFile(new URL('../' + path, import.meta.url), 'utf8'));
  }
  await mkdir(spool, { recursive: true, mode: 0o700 });
  parser = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('sandbox.ts', import.meta.url))], {
    env: { PATH: process.env.PATH, BLIPP_SPOOL: spool }, stdio: 'inherit',
  });
  parser.on('error', () => { void stop(1); });
  parser.on('exit', () => { if (!stopping) void stop(1); });
  origin = await api.listen({ host: '127.0.0.1', port });
  console.log('Blipp desktop preview · ' + origin);
  process.once('SIGINT', () => { void stop(0); });
  process.once('SIGTERM', () => { void stop(0); });
  void runWorker(db, storage, spool).catch(() => { if (!stopping) void stop(1); });
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Preview startup failed');
  await stop(1);
}
