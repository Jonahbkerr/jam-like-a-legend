/**
 * The song library: one SQLite file on this computer that keeps imported songs
 * (their audio, charts and settings), progress and kit settings.
 *
 * Browser storage belongs to one address: the app at localhost:5173 and at
 * localhost:5174 cannot see each other's songs, so songs kept only in the
 * browser vanish when the port changes. This file sits outside the browser and
 * outside the project folder, so every port, build and copy of the app on this
 * computer shares it, and a fresh download of the project finds it again.
 *
 * Vite's dev and preview servers answer for it under /api/ (vite.config.ts).
 * It uses the SQLite built into Node.js 22.13 and newer; without it the
 * library reports itself unavailable and the app keeps songs in the browser.
 */
import { mkdirSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Plugin, PreviewServer, ViteDevServer } from 'vite';

/**
 * Every request to the library carries this header. A page on another site
 * cannot add it without this server's permission (a CORS preflight), which it
 * never gives, so only the app itself can read or change the library.
 */
export const API_HEADER = 'x-jam-like-a-legend';

const FILE_NAME = 'library.sqlite';
/** the largest song accepted: its audio file plus the chart */
const MAX_SONG_BYTES = 1024 ** 3;
const MAX_SETTING_BYTES = 4 * 1024 ** 2;
const SONG_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** the app's own settings (the "drumlab" prefix is the project's first name, kept so old settings carry over) */
const SETTING_KEY = /^drumlab:[A-Za-z0-9:._-]{1,128}$/;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS songs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  meta TEXT NOT NULL,          -- JSON: settings, chart, analysis, stems
  audio BLOB NOT NULL          -- the imported file, as it was
);
-- songs deleted here, so a copy still in some browser is not brought back
CREATE TABLE IF NOT EXISTS deleted_songs (
  id TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
PRAGMA user_version = 1;
`;

/** where the library file lives: the user's app data folder, or JLL_DATA_DIR */
export function defaultDataDir(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string {
  if (env.JLL_DATA_DIR) return env.JLL_DATA_DIR;
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Jam Like a Legend');
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Jam Like a Legend');
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'jam-like-a-legend');
}

/** Node's SQLite, without its "experimental feature" notice on Node 22 */
async function loadSqlite(): Promise<typeof import('node:sqlite')> {
  const emit = process.emitWarning;
  process.emitWarning = function (warning: string | Error, ...rest: unknown[]) {
    const text = typeof warning === 'string' ? warning : warning.message;
    if (text.includes('SQLite')) return;
    return (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    return await import('node:sqlite');
  } finally {
    process.emitWarning = emit;
  }
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface SongRow {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** JSON text */
  meta: string;
}

export interface SongInput {
  id: string;
  title: string;
  createdAt: number;
  /** JSON text */
  meta: string;
  /** null keeps the audio already saved */
  audio: Uint8Array | null;
}

export class Library {
  readonly file: string;
  private db: DatabaseSync;

  private constructor(db: DatabaseSync, file: string) {
    this.db = db;
    this.file = file;
  }

  static async open(dir = defaultDataDir()): Promise<Library> {
    const { DatabaseSync } = await loadSqlite();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, FILE_NAME);
    const db = new DatabaseSync(file);
    try {
      // another copy of the app (the dev server and a preview build at once) may be writing
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA journal_mode = WAL');
      db.exec(SCHEMA);
    } catch (e) {
      db.close();
      throw e;
    }
    return new Library(db, file);
  }

  close() {
    if (this.db.isOpen) this.db.close();
  }

  songs(): { songs: SongRow[]; deleted: string[] } {
    const songs = this.db
      .prepare('SELECT id, title, created_at AS createdAt, updated_at AS updatedAt, meta FROM songs ORDER BY created_at DESC')
      .all() as unknown as SongRow[];
    const deleted = (this.db.prepare('SELECT id FROM deleted_songs ORDER BY id').all() as { id: string }[]).map((r) => r.id);
    return { songs, deleted };
  }

  song(id: string): SongRow | null {
    const row = this.db
      .prepare('SELECT id, title, created_at AS createdAt, updated_at AS updatedAt, meta FROM songs WHERE id = ?')
      .get(id) as SongRow | undefined;
    return row ?? null;
  }

  audio(id: string): Uint8Array | null {
    const row = this.db.prepare('SELECT audio FROM songs WHERE id = ?').get(id) as { audio: Uint8Array } | undefined;
    return row?.audio ?? null;
  }

  /**
   * Save a song. With `ifNew`, a song the library already has, or one deleted
   * from it, is left alone (copying songs over from a browser). Returns
   * whether it was saved.
   */
  saveSong(s: SongInput, ifNew = false): boolean {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (ifNew) {
        const known = this.db.prepare('SELECT 1 FROM songs WHERE id = ? UNION ALL SELECT 1 FROM deleted_songs WHERE id = ?').get(s.id, s.id);
        if (known) {
          this.db.exec('COMMIT');
          return false;
        }
      }
      if (s.audio && s.audio.byteLength > 0) {
        this.db
          .prepare(
            `INSERT INTO songs (id, title, created_at, updated_at, meta, audio) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at, meta = excluded.meta, audio = excluded.audio`,
          )
          .run(s.id, s.title, s.createdAt, now, s.meta, s.audio);
      } else {
        const r = this.db.prepare('UPDATE songs SET title = ?, updated_at = ?, meta = ? WHERE id = ?').run(s.title, now, s.meta, s.id);
        if (Number(r.changes) === 0) throw new HttpError(400, 'A song the library does not have yet needs its audio.');
      }
      // a song saved again is no longer deleted
      this.db.prepare('DELETE FROM deleted_songs WHERE id = ?').run(s.id);
      this.db.exec('COMMIT');
      return true;
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw e;
    }
  }

  deleteSong(id: string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM songs WHERE id = ?').run(id);
      this.db
        .prepare('INSERT INTO deleted_songs (id, deleted_at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET deleted_at = excluded.deleted_at')
        .run(id, Date.now());
      this.db.exec('COMMIT');
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw e;
    }
  }

  settings(): Record<string, string> {
    const rows = this.db.prepare('SELECT key, value FROM settings ORDER BY key').all() as { key: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }

  /** null removes the setting */
  saveSetting(key: string, value: string | null) {
    if (value === null) {
      this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, Date.now());
  }
}

// ─────────────────────────────────────────────────────────────── HTTP

type Next = (err?: unknown) => void;

/**
 * The library's HTTP interface, as connect middleware. Requests outside
 * /api/ pass through to the app.
 *
 *   GET    /api/library              { file }, or { file: null, error } when the library cannot open
 *   GET    /api/songs                { songs: [{ id, title, createdAt, updatedAt, meta }], deleted: [id] }
 *   GET    /api/songs/:id            { id, title, createdAt, updatedAt, meta }
 *   GET    /api/songs/:id/audio      the audio file
 *   PUT    /api/songs/:id[?ifNew=1]  body: meta length (uint32 LE), { title, createdAt, meta } JSON, audio
 *   DELETE /api/songs/:id
 *   GET    /api/settings             { values: { key: value } }
 *   PUT    /api/settings/:key        { value: string | null }
 */
export function libraryApi(library: () => Promise<Library>) {
  return (req: IncomingMessage, res: ServerResponse, next: Next) => {
    if (!(req.url ?? '').startsWith('/api/')) {
      next();
      return;
    }
    handle(req, res, library).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (res.headersSent) res.destroy();
      else sendJson(res, status, { error: e instanceof Error ? e.message : String(e) });
    });
  };
}

async function handle(req: IncomingMessage, res: ServerResponse, library: () => Promise<Library>) {
  if (req.headers[API_HEADER] !== '1' || !sameOrigin(req) || !localHost(req.headers.host)) {
    throw new HttpError(403, 'The song library only answers the app itself.');
  }
  const url = new URL(req.url ?? '/', 'http://localhost');
  let lib: Library;
  try {
    lib = await library();
  } catch (e) {
    const why = `The song library is not available: ${e instanceof Error ? e.message : String(e)}`;
    // the app asks this first to choose where songs go: a plain answer, not a failed request in its console
    if (url.pathname === '/api/library' && req.method === 'GET') {
      sendJson(res, 200, { file: null, error: why });
      return;
    }
    throw new HttpError(503, why);
  }

  let parts: string[];
  try {
    parts = url.pathname.split('/').slice(2).map(decodeURIComponent);
  } catch {
    throw new HttpError(400, 'Malformed address.');
  }
  const [what, name, sub, ...rest] = parts;
  const method = req.method ?? 'GET';
  const only = (...allowed: string[]) => {
    if (!allowed.includes(method)) {
      res.setHeader('allow', allowed.join(', '));
      throw new HttpError(405, `${method} is not used here.`);
    }
  };

  if (what === 'library' && name === undefined) {
    only('GET');
    sendJson(res, 200, { file: lib.file });
    return;
  }

  if (what === 'songs') {
    if (name === undefined) {
      only('GET');
      const { songs, deleted } = lib.songs();
      // meta is JSON the library checked when it was saved: sent as it is
      sendRaw(res, `{"songs":[${songs.map(songJson).join(',')}],"deleted":${JSON.stringify(deleted)}}`);
      return;
    }
    if (!SONG_ID.test(name)) throw new HttpError(400, 'Song ids are letters, digits, - and _.');
    if (sub === 'audio' && rest.length === 0) {
      only('GET');
      const audio = lib.audio(name);
      if (!audio) throw new HttpError(404, 'No such song.');
      res.statusCode = 200;
      res.setHeader('content-type', 'application/octet-stream');
      res.setHeader('content-length', String(audio.byteLength));
      res.setHeader('cache-control', 'no-store');
      res.end(Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength));
      return;
    }
    if (sub !== undefined) throw new HttpError(404, 'Not part of the song library.');
    only('GET', 'PUT', 'DELETE');
    if (method === 'GET') {
      const row = lib.song(name);
      if (!row) throw new HttpError(404, 'No such song.');
      sendRaw(res, songJson(row));
    } else if (method === 'DELETE') {
      lib.deleteSong(name);
      sendJson(res, 200, { deleted: true });
    } else {
      const saved = lib.saveSong(readSong(name, await readBody(req, MAX_SONG_BYTES)), url.searchParams.get('ifNew') === '1');
      sendJson(res, 200, { saved });
    }
    return;
  }

  if (what === 'settings') {
    if (name === undefined) {
      only('GET');
      sendJson(res, 200, { values: lib.settings() });
      return;
    }
    if (sub !== undefined || !SETTING_KEY.test(name)) throw new HttpError(400, 'Not one of the app’s settings.');
    only('PUT');
    let value: unknown;
    try {
      value = (JSON.parse((await readBody(req, MAX_SETTING_BYTES)).toString('utf8')) as { value?: unknown }).value;
    } catch {
      throw new HttpError(400, 'Expected {"value": …}.');
    }
    if (value !== null && typeof value !== 'string') throw new HttpError(400, 'A setting is a string, or null to remove it.');
    lib.saveSetting(name, value);
    sendJson(res, 200, { saved: true });
    return;
  }

  throw new HttpError(404, 'Not part of the song library.');
}

/** a song body: meta length (uint32, little-endian), { title, createdAt, meta } as JSON, then the audio */
function readSong(id: string, body: Buffer): SongInput {
  if (body.byteLength < 4) throw new HttpError(400, 'Empty song.');
  const n = body.readUInt32LE(0);
  if (4 + n > body.byteLength) throw new HttpError(400, 'The song is cut short.');
  let head: { title?: unknown; createdAt?: unknown; meta?: unknown };
  try {
    head = JSON.parse(body.subarray(4, 4 + n).toString('utf8')) as typeof head;
  } catch {
    throw new HttpError(400, 'The song’s details are not JSON.');
  }
  const { title, createdAt, meta } = head;
  if (typeof title !== 'string' || title.length > 1000) throw new HttpError(400, 'A song needs a title.');
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) throw new HttpError(400, 'A song needs its import time.');
  if (typeof meta !== 'object' || meta === null) throw new HttpError(400, 'A song needs its chart.');
  const audio = body.subarray(4 + n);
  return { id, title, createdAt, meta: JSON.stringify(meta), audio: audio.byteLength > 0 ? audio : null };
}

function songJson(r: SongRow): string {
  return `{"id":${JSON.stringify(r.id)},"title":${JSON.stringify(r.title)},"createdAt":${Number(r.createdAt)},"updatedAt":${Number(r.updatedAt)},"meta":${r.meta}}`;
}

/** a request from the app's own page (not another site's) */
function sameOrigin(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/**
 * The app is opened as localhost or by IP address. A domain name that merely
 * points at this computer (DNS rebinding) is refused, as Vite refuses it for
 * the app's own files.
 */
function localHost(host: string | undefined): boolean {
  if (!host) return false;
  let name: string;
  try {
    name = new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }
  return name === 'localhost' || name.endsWith('.localhost') || name.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(name);
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > limit) throw new HttpError(413, 'Too large for the song library.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function sendRaw(res: ServerResponse, json: string, status = 200) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(json);
}

function sendJson(res: ServerResponse, status: number, value: unknown) {
  sendRaw(res, JSON.stringify(value), status);
}

// ─────────────────────────────────────────────────────────────── Vite

/** serve the library from Vite's dev server and from `vite preview` (a production build) */
export function songLibrary(dir?: string): Plugin {
  const attach = (server: ViteDevServer | PreviewServer) => {
    const logger = server.config.logger;
    const opening = Library.open(dir ?? defaultDataDir());
    opening.then(
      (lib) => {
        logger.info(`  ➜  Song library: ${lib.file}`, { timestamp: false });
        server.httpServer?.once('close', () => lib.close());
      },
      (e: unknown) => {
        const why = e instanceof Error ? e.message : String(e);
        const fix = /sqlite/i.test(why) ? ' Node.js 22.13 or newer has it.' : '';
        logger.warn(`  ➜  Song library unavailable (${why}): songs stay in the browser.${fix}`, { timestamp: false });
      },
    );
    server.middlewares.use(libraryApi(() => opening));
  };
  return {
    name: 'jam-like-a-legend:song-library',
    configureServer: attach,
    configurePreviewServer: attach,
  };
}
