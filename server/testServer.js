// Test server: a second installation (usually on the "dev" branch) where admins try an update on a copy of
// the live players before everyone gets it.
//
//   TEST_SERVER=true   marks the installation as the test server (banner in the game, only admins can log in)
//   TEST_ACCESS=all    lets every account of the copy log in (default: admins only); registration stays closed
//   LIVE_URL=https://… address of the live server (for "sync-live")
//   SYNC_KEY=…         shared secret, at least 16 characters, set on BOTH servers. On the live server it enables
//                      the snapshot download; nothing is reachable without it.
//
// "sync-live" (console, test server only) downloads a consistent copy of the live database. It is switched in
// on the next start, after a backup of the test database — the live server is only read, never written.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

export const IS_TEST = /^(1|true|yes)$/i.test(process.env.TEST_SERVER || '');
const ACCESS = (process.env.TEST_ACCESS || 'admins').toLowerCase();
const LIVE_URL = (process.env.LIVE_URL || '').replace(/\/+$/, '');
const SYNC_KEY = process.env.SYNC_KEY || '';
const DB_FILE = 'ashenvale.db';
const SNAPSHOT = 'live-snapshot.db';

export const testInfo = () => ({ testServer: IS_TEST, access: IS_TEST ? ACCESS : 'all' });

// may this account play here? (live server: everyone; test server: admins, or everyone with TEST_ACCESS=all)
export function mayEnter(account, admins) {
  if (!IS_TEST || ACCESS === 'all') return true;
  return !!account && admins.has(account.username);
}

const keyOk = given => {
  if (SYNC_KEY.length < 16 || typeof given !== 'string') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(SYNC_KEY).digest();
  return crypto.timingSafeEqual(a, b);
};

// live server: GET /api/sync/snapshot with header X-Sync-Key → gzipped copy of the database
export async function serveSnapshot(req, res, { store, log }) {
  if (IS_TEST || SYNC_KEY.length < 16) { res.writeHead(404); return res.end(); }
  if (!keyOk(req.headers['x-sync-key'])) {
    log(`Sync: snapshot request with a wrong key from ${req.socket.remoteAddress}`);
    res.writeHead(403); return res.end();
  }
  const dir = path.join(store.dataDir, 'sync-tmp');
  fs.rmSync(dir, { recursive: true, force: true });
  const file = store.backup(dir, 1);
  log('Sync: the test server downloads a copy of the live database.');
  res.writeHead(200, { 'Content-Type': 'application/gzip', 'Cache-Control': 'no-store' });
  try { await pipeline(fs.createReadStream(file), zlib.createGzip(), res); } catch (e) { log('Sync: download aborted:', e.message); }
  fs.rmSync(dir, { recursive: true, force: true });
}

// test server console: "sync-live"
export async function syncFromLive({ dataDir, log }) {
  if (!IS_TEST) return log('sync-live only works on a test server (TEST_SERVER=true) — it would replace this database.');
  if (!LIVE_URL || SYNC_KEY.length < 16) return log('Set LIVE_URL (address of the live server) and SYNC_KEY (same value on both servers, 16+ characters) first, then restart both.');
  const target = path.join(dataDir, `${SNAPSHOT}.part`);
  log(`Downloading the live database from ${LIVE_URL} ...`);
  try {
    const res = await fetch(`${LIVE_URL}/api/sync/snapshot`, { headers: { 'X-Sync-Key': SYNC_KEY } });
    if (res.status === 404) throw new Error('the live server does not offer snapshots — is SYNC_KEY set there (and is it updated to this version)?');
    if (res.status === 403) throw new Error('the live server refused the key — SYNC_KEY must be the same on both servers');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), zlib.createGunzip(), fs.createWriteStream(target));
    const head = Buffer.alloc(16);
    const fd = fs.openSync(target, 'r'); fs.readSync(fd, head, 0, 16, 0); fs.closeSync(fd);
    if (head.toString('latin1') !== 'SQLite format 3\0') throw new Error('the download is not a database');
    fs.renameSync(target, path.join(dataDir, SNAPSHOT));
    const mb = Math.round(fs.statSync(path.join(dataDir, SNAPSHOT)).size / 1048576 * 10) / 10;
    log(`Live copy downloaded (${mb} MB). >>> RESTART the test server to switch to it (the current test database is backed up first).`);
  } catch (e) {
    fs.rmSync(target, { force: true });
    log(`sync-live failed: ${e.message}`);
  }
}

// test server start, before the database opens: switch in a downloaded live copy
export function applyPendingSnapshot(dataDir, log) {
  const snap = path.join(dataDir, SNAPSHOT);
  if (!fs.existsSync(snap)) return false;
  if (!IS_TEST) { log(`Found ${SNAPSHOT} but this is not a test server — ignored (delete the file).`); return false; }
  const db = path.join(dataDir, DB_FILE);
  if (fs.existsSync(db)) {
    const dir = path.join(dataDir, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const keep = path.join(dir, `before-sync-${new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)}.db`);
    fs.copyFileSync(db, keep);
    log(`Test database backed up to ${path.relative(dataDir, keep)}`);
  }
  for (const f of [db, `${db}-wal`, `${db}-shm`]) fs.rmSync(f, { force: true });
  fs.renameSync(snap, db);
  log('Switched to the copy of the live database.');
  return true;
}
