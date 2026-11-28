/**
 * The app's side of the song library (server/library.ts): one SQLite file on
 * this computer that keeps songs, progress and kit settings for every port and
 * build of the app. Browser storage belongs to one address, so on its own it
 * loses everything when the port changes. Without the library (an older
 * Node.js, or the app served as plain files) everything stays in the browser.
 */

const HEADERS: Record<string, string> = { 'x-jam-like-a-legend': '1' };

export interface LibraryInfo {
  /** where the library file is */
  file: string;
}

let probe: Promise<LibraryInfo | null> | null = null;
let problem: string | null = null;

/** the library, if this copy of the app has one (asked once per page load) */
export function libraryInfo(): Promise<LibraryInfo | null> {
  probe ??= fetch('/api/library', { headers: HEADERS, signal: AbortSignal.timeout(4000) })
    .then(async (r) => {
      // a static host may answer any address with the app's page: that is not the library
      if (!r.ok || !(r.headers.get('content-type') ?? '').includes('json')) return null;
      const info = (await r.json()) as { file?: unknown; error?: unknown };
      if (typeof info.error === 'string') problem = info.error;
      return typeof info.file === 'string' ? { file: info.file } : null;
    })
    .catch(() => null);
  return probe;
}

/** why the server's library could not open, once libraryInfo() has answered null (null: this server has none) */
export function libraryProblem(): string | null {
  return problem;
}

/** a request to the library; a 404 comes back for the caller to read, any other failure throws */
export async function api(path: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<Response> {
  const r = await fetch(path, { ...init, headers: { ...HEADERS, ...init.headers } });
  if (!r.ok && r.status !== 404) {
    let why = `error ${r.status}`;
    try {
      why = ((await r.json()) as { error?: string }).error ?? why;
    } catch {
      // not JSON
    }
    throw new Error(`Song library: ${why}`);
  }
  return r;
}

// ─────────────────────────────────────────── JSON that keeps typed arrays

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** JSON in which a Float32Array (a song analysis' onset curve) stays one: written as {"$f32": base64} */
export function encodeJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v instanceof Float32Array ? { $f32: toBase64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) } : v,
  );
}

export function decodeJson<T>(text: string): T {
  return JSON.parse(text, (_key, v: unknown) => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (typeof o.$f32 === 'string' && Object.keys(o).length === 1) return new Float32Array(fromBase64(o.$f32).buffer);
    }
    return v;
  }) as T;
}

// ─────────────────────────────────────────── settings and progress

/** the app's settings keys (its first name, kept so settings saved under it carry over) */
const PREFIX = 'drumlab:';
/** settings are copied to the library: it answered when the app started */
let mirrored = false;
let queue: Promise<unknown> = Promise.resolve();

export function readSetting(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** save a setting in this browser and, when the app has one, in the library; null removes it */
export function writeSetting(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // browser storage unavailable (private mode): the library copy still counts
  }
  if (mirrored) pushSetting(key, value);
}

/** in order, so a slider's last value is the one kept */
function pushSetting(key: string, value: string | null) {
  queue = queue
    .then(() =>
      api(`/api/settings/${encodeURIComponent(key)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value }),
      }),
    )
    .catch((e: unknown) => console.warn('Could not save a setting in the song library', e));
}

function browserKeys(): string[] {
  try {
    return Object.keys(localStorage).filter((k) => k.startsWith(PREFIX));
  } catch {
    return [];
  }
}

/**
 * Run before the app starts. Settings saved in the library replace this
 * browser's copies (keys in `merge` are combined instead, such as progress),
 * and settings only this browser has are saved in the library. From then on
 * writeSetting() saves to both.
 */
export async function syncSettings(merge: Record<string, (mine: string, saved: string) => string> = {}): Promise<void> {
  if (!(await libraryInfo())) return;
  try {
    const r = await api('/api/settings', { signal: AbortSignal.timeout(4000) });
    const { values } = (await r.json()) as { values: Record<string, string> };
    for (const [key, saved] of Object.entries(values)) {
      const mine = readSetting(key);
      const next = mine !== null && mine !== saved && merge[key] ? merge[key](mine, saved) : saved;
      try {
        localStorage.setItem(key, next);
      } catch {
        // browser storage unavailable: the app reads its defaults
      }
      if (next !== saved) pushSetting(key, next);
    }
    for (const key of browserKeys()) if (!(key in values)) pushSetting(key, readSetting(key));
    mirrored = true;
  } catch (e) {
    console.warn('Settings stay in this browser: the song library did not answer', e);
  }
}
