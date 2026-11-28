import type { ChartAnalysis } from './chart/pipeline';
import { normalizeSettings, songLevels } from './transcribe';
import type { LevelInfo, SongChart, SongSettings } from './transcribe';
import { api, decodeJson, encodeJson, libraryInfo } from '../state/library';

export interface StoredSong {
  id: string;
  title: string;
  createdAt: number;
  bytes: ArrayBuffer;
  settings: SongSettings;
  /** chart at settings.level (what older code and the list read) */
  chart: SongChart;
  /** drum hits + beats; every level is arranged from this on demand */
  analysis?: ChartAnalysis;
  /** kick, snare and toms were read from a separated drum stem */
  stems?: boolean;
}

export interface SongMeta {
  id: string;
  title: string;
  createdAt: number;
  bpm: number;
  durationSec: number;
  noteCount: number;
  /** charted by the drum model (has tracked beats); older charts should be re-charted */
  modern: boolean;
  /** playable levels with their note counts (empty for single-chart songs) */
  levels: (LevelInfo & { notes: number })[];
  /** charted from a separated drum stem */
  stems: boolean;
}

/** a stored song without its audio */
type SongRecord = Omit<StoredSong, 'bytes'>;

function toMeta(s: SongRecord): SongMeta {
  return {
    id: s.id,
    title: s.title,
    createdAt: s.createdAt,
    bpm: s.chart.bpm,
    durationSec: s.chart.durationSec,
    noteCount: s.chart.notes.length,
    modern: Array.isArray(s.chart.beats),
    stems: !!s.stems,
    levels: s.analysis
      ? songLevels(s.analysis, normalizeSettings(s.settings), s.title, s.id).map((l) => ({
          level: l.level,
          name: l.name,
          blurb: l.blurb,
          notes: l.chart.notes.length,
        }))
      : [],
  };
}

/*
 * Songs live in the song library (server/library.ts), one file on this
 * computer that every port and build of the app shares. Without it (an older
 * Node.js, or the app served as plain files) they live in this browser's
 * IndexedDB, which belongs to one address only. Songs a browser kept before
 * the library existed are copied into it the first time the app opens there.
 */

// ─────────────────────────────────────────── browser storage (IndexedDB)

const DB_NAME = 'drumlab-db';
const STORE = 'songs';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
  });
}

async function idb<T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = op(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error ?? new Error('browser storage failed'));
      tx.onabort = () => reject(tx.error ?? new Error('browser storage failed'));
    });
  } finally {
    db.close();
  }
}

// ─────────────────────────────────────────── the song library

interface LibraryRow {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  meta: Omit<SongRecord, 'id' | 'title' | 'createdAt'>;
}

const songPath = (id: string) => `/api/songs/${encodeURIComponent(id)}`;
const fromRow = (row: LibraryRow): SongRecord => ({ ...row.meta, id: row.id, title: row.title, createdAt: row.createdAt });

/** save a song; with `ifNew`, one the library has (or had and deleted) is left alone. Returns whether it was saved. */
async function libraryPut(s: StoredSong, ifNew = false): Promise<boolean> {
  const { id, title, createdAt, bytes, ...meta } = s;
  const head = new TextEncoder().encode(encodeJson({ title, createdAt, meta }));
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, head.byteLength, true);
  const r = await api(`${songPath(id)}${ifNew ? '?ifNew=1' : ''}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: new Blob([size, head, bytes]),
  });
  return ((await r.json()) as { saved: boolean }).saved;
}

async function libraryGet(id: string): Promise<StoredSong | null> {
  const [m, a] = await Promise.all([api(songPath(id)), api(`${songPath(id)}/audio`)]);
  if (m.status === 404 || a.status === 404) return null;
  return { ...fromRow(decodeJson<LibraryRow>(await m.text())), bytes: await a.arrayBuffer() };
}

async function libraryList(): Promise<{ songs: SongRecord[]; deleted: Set<string> }> {
  const r = await api('/api/songs');
  const body = decodeJson<{ songs: LibraryRow[]; deleted: string[] }>(await r.text());
  return { songs: body.songs.map(fromRow), deleted: new Set(body.deleted) };
}

let copying: Promise<void> | null = null;

/**
 * Copy songs this browser kept into the library, once per page load. Songs
 * deleted from the library stay deleted; the browser's own copies are left
 * as they were.
 */
function copyBrowserSongs(): Promise<void> {
  copying ??= (async () => {
    let ids: IDBValidKey[];
    try {
      ids = await idb('readonly', (st) => st.getAllKeys());
    } catch {
      return; // no browser storage here
    }
    if (ids.length === 0) return;
    const { songs, deleted } = await libraryList();
    const known = new Set(songs.map((s) => s.id));
    for (const key of ids) {
      const id = String(key);
      if (known.has(id) || deleted.has(id)) continue;
      try {
        const s = await idb<StoredSong | undefined>('readonly', (st) => st.get(id));
        if (s) await libraryPut(s, true);
      } catch (e) {
        console.warn(`Could not copy song ${id} into the song library`, e);
      }
    }
  })().catch((e: unknown) => console.warn('Could not copy this browser’s songs into the song library', e));
  return copying;
}

const inLibrary = async () => (await libraryInfo()) !== null;

// ─────────────────────────────────────────── the app's interface

export async function putSong(s: StoredSong): Promise<void> {
  if (await inLibrary()) await libraryPut(s);
  else await idb('readwrite', (st) => st.put(s));
}

export async function getSong(id: string): Promise<StoredSong | null> {
  if (await inLibrary()) return libraryGet(id);
  return (await idb<StoredSong | undefined>('readonly', (st) => st.get(id))) ?? null;
}

export async function listSongs(): Promise<SongMeta[]> {
  let records: SongRecord[];
  if (await inLibrary()) {
    await copyBrowserSongs();
    records = (await libraryList()).songs;
  } else {
    records = await idb<StoredSong[]>('readonly', (st) => st.getAll());
  }
  return records.map(toMeta).sort((a, b) => b.createdAt - a.createdAt);
}

export async function deleteSong(id: string): Promise<void> {
  if (await inLibrary()) {
    await api(songPath(id), { method: 'DELETE' });
    // this browser's own copy too, if it kept one
    await idb('readwrite', (st) => st.delete(id)).catch(() => {});
  } else {
    await idb('readwrite', (st) => st.delete(id));
  }
}
