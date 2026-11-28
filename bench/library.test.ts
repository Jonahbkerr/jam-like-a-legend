/**
 * The song library: one SQLite file shared by every port and build of the app.
 * Served over HTTP by Vite's dev and preview servers; tested here through a
 * plain Node server with the same middleware.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import type { Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_HEADER, Library, defaultDataDir, libraryApi } from '../server/library';
import { decodeJson, encodeJson } from '../src/state/library';
import { mergeProgress } from '../src/state/progress';
import type { Progress } from '../src/state/progress';

const H = { [API_HEADER]: '1' };

/** a library in a fresh folder, served on a free port */
async function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'jll-library-'));
  let lib = await Library.open(dir);
  const handle = libraryApi(async () => lib);
  const server: Server = createServer((req, res) =>
    handle(req, res, () => {
      res.statusCode = 404;
      res.end('not the library');
    }),
  );
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const call = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
    fetch(base + path, { ...init, headers: { ...H, ...init.headers } });
  return {
    dir,
    base,
    call,
    lib: () => lib,
    /** close the file and open it again, as a new build or a restarted server would */
    async reopen() {
      lib.close();
      lib = await Library.open(dir);
    },
    async done() {
      await new Promise((ok) => server.close(ok));
      lib.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** the body the app sends to save a song: meta length, meta JSON, then the audio file */
function songBody(title: string, meta: unknown, audio: Uint8Array<ArrayBuffer>) {
  const head = new TextEncoder().encode(encodeJson({ title, createdAt: 1764300000000, meta }));
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, head.byteLength, true);
  return new Blob([size, head, audio]);
}

const audio = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 7) % 256);
const meta = {
  settings: { bpm: 0, sensitivity: 1, level: 3 },
  chart: { id: 'song-a', title: 'A', bpm: 100, durationSec: 52, countInBeats: 4, notes: [{ t: 1, lane: 'kick' }], sections: [] },
  analysis: { duration: 52, beats: [0, 0.6], period: 0.6, downbeat: 0, hits: [], novelty: new Float32Array([0.5, 0.25, -1, 3.75]) },
  stems: true,
};

test('a saved song comes back whole: its audio, chart and analysis', async () => {
  const r = await rig();
  try {
    const put = await r.call('/api/songs/song-a', { method: 'PUT', body: songBody('Song A', meta, audio) });
    assert.equal(put.status, 200);
    assert.deepEqual(await put.json(), { saved: true });

    const list = decodeJson<{ songs: { id: string; title: string; createdAt: number; meta: typeof meta }[]; deleted: string[] }>(
      await (await r.call('/api/songs')).text(),
    );
    assert.equal(list.songs.length, 1);
    assert.equal(list.songs[0].title, 'Song A');
    assert.equal(list.songs[0].createdAt, 1764300000000);
    assert.deepEqual(list.deleted, []);

    const one = decodeJson<{ meta: typeof meta }>(await (await r.call('/api/songs/song-a')).text());
    assert.deepEqual(one.meta.chart, meta.chart);
    assert.ok(one.meta.analysis.novelty instanceof Float32Array, 'the onset curve is a Float32Array again');
    assert.deepEqual([...one.meta.analysis.novelty], [0.5, 0.25, -1, 3.75]);

    const a = await r.call('/api/songs/song-a/audio');
    assert.equal(a.headers.get('content-type'), 'application/octet-stream');
    assert.deepEqual(new Uint8Array(await a.arrayBuffer()), audio);
  } finally {
    await r.done();
  }
});

test('the library outlives the server: closed and opened again, the song is still there', async () => {
  const r = await rig();
  try {
    await r.call('/api/songs/song-a', { method: 'PUT', body: songBody('Song A', meta, audio) });
    await r.call('/api/settings/drumlab%3Av1', { method: 'PUT', body: JSON.stringify({ value: '{"lessons":{}}' }) });
    await r.reopen();
    const list = (await (await r.call('/api/songs')).json()) as { songs: { id: string }[] };
    assert.deepEqual(list.songs.map((s) => s.id), ['song-a']);
    assert.deepEqual(new Uint8Array(await (await r.call('/api/songs/song-a/audio')).arrayBuffer()), audio);
    assert.deepEqual(await (await r.call('/api/settings')).json(), { values: { 'drumlab:v1': '{"lessons":{}}' } });
  } finally {
    await r.done();
  }
});

test('saving again without audio updates the chart and keeps the audio', async () => {
  const r = await rig();
  try {
    await r.call('/api/songs/song-a', { method: 'PUT', body: songBody('Song A', meta, audio) });
    const next = { ...meta, settings: { ...meta.settings, level: 4 } };
    assert.equal((await r.call('/api/songs/song-a', { method: 'PUT', body: songBody('Song A', next, new Uint8Array()) })).status, 200);
    const one = decodeJson<{ meta: typeof meta }>(await (await r.call('/api/songs/song-a')).text());
    assert.equal(one.meta.settings.level, 4);
    assert.deepEqual(new Uint8Array(await (await r.call('/api/songs/song-a/audio')).arrayBuffer()), audio);
    // a song the library does not have yet needs its audio
    const bad = await r.call('/api/songs/song-b', { method: 'PUT', body: songBody('B', meta, new Uint8Array()) });
    assert.equal(bad.status, 400);
  } finally {
    await r.done();
  }
});

test('deleting a song removes it and remembers it, so a browser copy is not brought back', async () => {
  const r = await rig();
  try {
    await r.call('/api/songs/song-a', { method: 'PUT', body: songBody('Song A', meta, audio) });
    assert.equal((await r.call('/api/songs/song-a', { method: 'DELETE' })).status, 200);
    const list = (await (await r.call('/api/songs')).json()) as { songs: unknown[]; deleted: string[] };
    assert.deepEqual(list, { songs: [], deleted: ['song-a'] });
    assert.equal((await r.call('/api/songs/song-a')).status, 404);
    assert.equal((await r.call('/api/songs/song-a/audio')).status, 404);
    // copying from a browser (ifNew) skips a deleted song ...
    const copy = await r.call('/api/songs/song-a?ifNew=1', { method: 'PUT', body: songBody('Song A', meta, audio) });
    assert.deepEqual(await copy.json(), { saved: false });
    assert.equal((await r.call('/api/songs/song-a')).status, 404);
    // ... and a song the library already has
    await r.call('/api/songs/song-c', { method: 'PUT', body: songBody('C', meta, audio) });
    const again = await r.call('/api/songs/song-c?ifNew=1', { method: 'PUT', body: songBody('C (old copy)', meta, audio) });
    assert.deepEqual(await again.json(), { saved: false });
    const c = (await (await r.call('/api/songs/song-c')).json()) as { title: string };
    assert.equal(c.title, 'C', 'the library copy was not overwritten');
  } finally {
    await r.done();
  }
});

test('settings: saved, read back, removed; only the app’s own keys', async () => {
  const r = await rig();
  try {
    const put = (key: string, value: string | null) =>
      r.call(`/api/settings/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify({ value }) });
    assert.equal((await put('drumlab:cal-ms', '120')).status, 200);
    assert.equal((await put('drumlab:midimap:v1', '{"38":"snare"}')).status, 200);
    assert.deepEqual(await (await r.call('/api/settings')).json(), {
      values: { 'drumlab:cal-ms': '120', 'drumlab:midimap:v1': '{"38":"snare"}' },
    });
    await put('drumlab:cal-ms', null);
    assert.deepEqual(await (await r.call('/api/settings')).json(), { values: { 'drumlab:midimap:v1': '{"38":"snare"}' } });
    assert.equal((await put('other:thing', '1')).status, 400);
    assert.equal((await r.call('/api/settings/drumlab%3Ax', { method: 'PUT', body: '{"value":5}' })).status, 400);
  } finally {
    await r.done();
  }
});

test('only the app itself is answered: other sites, other host names and stray requests are refused', async () => {
  const r = await rig();
  try {
    await r.call('/api/songs/song-a', { method: 'PUT', body: songBody('Song A', meta, audio) });
    const plain = await fetch(`${r.base}/api/songs`); // no app header: what another site's page could send
    assert.equal(plain.status, 403);
    assert.equal((await r.call('/api/songs', { headers: { origin: 'https://example.com' } })).status, 403);
    assert.equal((await r.call('/api/songs', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    // a name that points at this computer (DNS rebinding) is not localhost (fetch cannot set Host, so plain http)
    const rebound = (host: string) =>
      new Promise<number>((done, fail) => {
        const req = request(`${r.base}/api/songs`, { headers: { ...H, host } }, (res) => {
          res.resume();
          done(res.statusCode ?? 0);
        });
        req.on('error', fail);
        req.end();
      });
    assert.equal(await rebound('attacker.example:5173'), 403);
    assert.equal(await rebound('localhost:5173'), 200);
    assert.equal(await rebound('192.168.1.20:5173'), 200, 'opened from a phone on the same network (--host)');
    assert.equal((await r.call('/api/songs', { headers: { origin: r.base } })).status, 200, 'the app’s own origin');
    assert.equal((await r.call('/api/songs', { headers: { 'sec-fetch-site': 'same-origin' } })).status, 200);
    // song ids are plain names
    assert.equal((await r.call('/api/songs/..%2Fetc', { method: 'PUT', body: songBody('x', meta, audio) })).status, 400);
    assert.equal((await r.call('/api/songs/song-a', { method: 'POST' })).status, 405);
    assert.equal((await r.call('/api/nothing')).status, 404);
    // anything else is the app's own pages, untouched
    assert.equal(await (await fetch(`${r.base}/index.html`)).text(), 'not the library');
  } finally {
    await r.done();
  }
});

test('without SQLite the library answers that it is unavailable, and the app keeps songs in the browser', async () => {
  const handle = libraryApi(() => Promise.reject(new Error('No such built-in module: node:sqlite')));
  const server = createServer((req, res) => handle(req, res, () => res.end()));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    // the app's first question gets a plain answer: no library here
    const res = await fetch(`${base}/api/library`, { headers: H });
    assert.equal(res.status, 200);
    const info = (await res.json()) as { file: null; error: string };
    assert.equal(info.file, null);
    assert.match(info.error, /not available/);
    // anything else is refused as unavailable
    assert.equal((await fetch(`${base}/api/songs`, { headers: H })).status, 503);
  } finally {
    await new Promise((ok) => server.close(ok));
  }
});

test('the library file lives with the user’s app data, or where JLL_DATA_DIR says', () => {
  assert.equal(defaultDataDir({}, 'darwin', '/Users/sam'), '/Users/sam/Library/Application Support/Jam Like a Legend');
  assert.equal(
    defaultDataDir({ APPDATA: 'C:/Users/sam/AppData/Roaming' }, 'win32', 'C:/Users/sam'),
    join('C:/Users/sam/AppData/Roaming', 'Jam Like a Legend'),
  );
  assert.equal(defaultDataDir({}, 'linux', '/home/sam'), '/home/sam/.local/share/jam-like-a-legend');
  assert.equal(defaultDataDir({ XDG_DATA_HOME: '/data' }, 'linux', '/home/sam'), '/data/jam-like-a-legend');
  assert.equal(defaultDataDir({ JLL_DATA_DIR: '/elsewhere' }, 'darwin', '/Users/sam'), '/elsewhere');
});

test('typed arrays survive the trip through JSON', () => {
  const v = { a: new Float32Array([1.5, -2, 1e-7]), b: [1, { c: new Float32Array(0) }], d: { $f32: 1 } };
  const back = decodeJson<typeof v>(encodeJson(v));
  assert.ok(back.a instanceof Float32Array);
  assert.deepEqual([...back.a], [...v.a]);
  assert.ok((back.b[1] as { c: Float32Array }).c instanceof Float32Array);
  assert.deepEqual(back.d, { $f32: 1 }, 'an ordinary object that merely looks similar is left alone');
});

test('two copies of progress combine: best results kept, nothing counted twice', () => {
  const rec = (stars: number, bestAcc: number, plays: number) => ({ stars, bestAcc, bestScore: Math.round(bestAcc * 1000), maxCombo: plays * 3, plays });
  const a: Progress = {
    lessons: { backbeat: rec(2, 0.8, 4), 'song-x:L2': rec(1, 0.65, 2) },
    streak: { count: 3, lastDay: '2026-11-26' },
    goal: { day: '2026-11-26', minutes: 4 },
  };
  const b: Progress = {
    lessons: { backbeat: rec(3, 0.92, 2), paradiddles: rec(1, 0.6, 1) },
    streak: { count: 1, lastDay: '2026-11-28' },
    goal: { day: '2026-11-28', minutes: 2.5 },
  };
  const m = mergeProgress(a, b);
  assert.deepEqual(m.lessons.backbeat, { stars: 3, bestAcc: 0.92, bestScore: 920, maxCombo: 12, plays: 4 });
  assert.deepEqual(Object.keys(m.lessons).sort(), ['backbeat', 'paradiddles', 'song-x:L2']);
  assert.deepEqual(m.streak, { count: 1, lastDay: '2026-11-28' }, 'the later day decides the streak');
  assert.deepEqual(m.goal, { day: '2026-11-28', minutes: 2.5 });
  assert.deepEqual(mergeProgress(b, a), m, 'order does not matter');
  assert.deepEqual(mergeProgress(m, m), m, 'merging again changes nothing (no plays counted twice)');
  assert.deepEqual(mergeProgress(m, a), m);
});
