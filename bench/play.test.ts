/**
 * The play engine on a fake audio clock: practice tempo, section loops,
 * pause and seeking. No browser: the engine's audio layer and the music
 * player's AudioContext are replaced with fakes the test steps by hand.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GameEngine } from '../src/engine/game';
import type { GameMode, Hud, RunResult } from '../src/engine/game';
import type { SongChart } from '../src/engine/transcribe';
import type { Lane, Lesson } from '../src/engine/types';

interface FakeSource {
  playbackRate: { value: number };
  /** buffer offset (s) it was started at; null until start() */
  offset: number | null;
  stopped: boolean;
  onended: (() => void) | null;
  buffer: unknown;
  connect(): void;
  start(when: number, offset: number): void;
  stop(): void;
}

/** an engine wired to a hand-stepped clock; `step(sec)` runs frames of 10 ms */
function rig(latency = 0) {
  const clock = { t: 10 };
  const sources: FakeSource[] = [];
  const clicks: number[] = [];
  const ctx = {
    get currentTime() {
      return clock.t;
    },
    sampleRate: 44100,
    createBufferSource(): FakeSource {
      const s: FakeSource = {
        playbackRate: { value: 1 },
        offset: null,
        stopped: false,
        onended: null,
        buffer: null,
        connect() {},
        start(_when, offset) {
          s.offset = offset;
        },
        stop() {
          s.stopped = true;
          // a real source fires `ended` when stopped, a moment later
          const cb = s.onended;
          if (cb) queueMicrotask(cb);
        },
      };
      sources.push(s);
      return s;
    },
  };
  const audio = {
    ensure() {},
    time: () => clock.t,
    context: () => ctx,
    output: () => ({}),
    latencySec: () => latency,
    sampleRate: () => 44100,
    click: (t: number) => void clicks.push(t),
    hit() {},
  };

  let frame: ((ms: number) => void) | null = null;
  Object.assign(globalThis, {
    requestAnimationFrame: (cb: (ms: number) => void) => {
      frame = cb;
      return 1;
    },
    cancelAnimationFrame: () => {
      frame = null;
    },
  });

  const engine = new GameEngine();
  (engine as unknown as { audio: typeof audio }).audio = audio;
  let hud: Hud | null = null;
  let result: RunResult | null = null;
  engine.onHud = (h) => (hud = h);
  engine.onResult = (r) => (result = r);

  const step = (sec: number) => {
    const n = Math.round(sec / 0.01);
    for (let i = 0; i < n; i++) {
      clock.t += 0.01;
      const cb = frame;
      if (cb) cb(clock.t * 1000);
    }
  };
  /** run frames until the count-in is over */
  const untilPlaying = () => {
    for (let i = 0; i < 3000 && hud?.phase !== 'playing'; i++) step(0.01);
    assert.equal(hud?.phase, 'playing', 'the count-in ended');
  };
  const live = () => sources.filter((s) => s.offset !== null && !s.stopped);
  const player = () => (engine as unknown as { player: { position: number } | null }).player;
  return {
    engine,
    clock,
    /** forget the last screen state, so `untilPlaying` waits for the next run's count-in */
    clearHud: () => (hud = null),
    sources,
    clicks,
    step,
    untilPlaying,
    live,
    player,
    hud: () => hud!,
    result: () => result,
  };
}

const buffer = { duration: 24, sampleRate: 44100, numberOfChannels: 1 } as unknown as AudioBuffer;

/** a 24 s song at 120 bpm: a beat every half second, a kick on every beat, two 4 s sections */
function song(): SongChart {
  const beats = Array.from({ length: 48 }, (_, i) => i * 0.5);
  return {
    id: 'test-song',
    title: 'Test',
    bpm: 120,
    durationSec: 24,
    countInBeats: 4,
    notes: beats.filter((t) => t >= 2 && t < 22).map((t) => ({ t, lane: 'kick' as Lane })),
    sections: [
      { start: 4, end: 8, name: 'A' },
      { start: 8, end: 12, name: 'B' },
    ],
    beats,
    downbeat: 0,
  };
}

function loadSong(r: ReturnType<typeof rig>, mode: GameMode, opts: { sectionIndex?: number; bpmMul?: number } = {}) {
  r.clearHud();
  r.engine.loadSong(song(), buffer, mode, { sectionIndex: opts.sectionIndex ?? -1, bpmMul: opts.bpmMul ?? 1, waitMode: false, speed: 1 });
  r.engine.start();
}

/** how fast the music is moving: song seconds per real second, measured over one second */
function measuredRate(r: ReturnType<typeof rig>): number {
  const a = r.player()!.position;
  r.step(1);
  return r.player()!.position - a;
}

test('a song restarted at a practice tempo plays its music at that tempo', () => {
  // what the Section menu does: the tempo slider is at 70%, then a section is
  // picked, which reloads the song with that tempo and starts it again
  const r = rig();
  loadSong(r, 'practice', { sectionIndex: 0, bpmMul: 0.7 });
  r.untilPlaying();
  assert.equal(r.hud().bpm, 84, 'the screen says 84 bpm (70% of 120)');
  assert.equal(r.live().length, 1);
  assert.equal(r.live()[0].playbackRate.value, 0.7, 'the music itself plays at 70%');
  assert.ok(Math.abs(measuredRate(r) - 0.7) < 0.02, 'the playhead moves at 70%');
});

test('a tempo set while a section loops stays through the loop and a restart', () => {
  const r = rig();
  loadSong(r, 'practice', { sectionIndex: 0 });
  r.untilPlaying();
  r.engine.setBpmMul(0.5);
  assert.ok(Math.abs(measuredRate(r) - 0.5) < 0.02, 'slows at once');
  // section A is 4 s of music: at 50% it comes round again within 8 s
  const before = r.sources.length;
  r.step(9);
  assert.ok(r.sources.length > before, 'the section looped');
  assert.ok(r.player()!.position >= 4 && r.player()!.position < 8, 'still inside the section');
  assert.equal(r.live()[0].playbackRate.value, 0.5, 'still 50% after the loop');
  // Restart in the menu: same song, same tempo
  loadSong(r, 'practice', { sectionIndex: 0, bpmMul: 0.5 });
  r.untilPlaying();
  assert.equal(r.live().length, 1);
  assert.equal(r.live()[0].playbackRate.value, 0.5, 'still 50% after Restart');
});

test('switching mode in the middle of a song stops the music that was playing', async () => {
  // the Perform / Practice buttons reload the song while it plays
  const r = rig();
  loadSong(r, 'performance');
  r.untilPlaying();
  r.step(3);
  assert.equal(r.live().length, 1);
  loadSong(r, 'practice');
  assert.equal(r.live().length, 0, 'nothing plays during the new count-in');
  r.untilPlaying();
  assert.equal(r.live().length, 1, 'one copy of the song plays, not two');
  // the stopped copy must not be taken for the song reaching its end
  await new Promise((done) => setTimeout(done, 0));
  assert.equal((r.engine as unknown as { backingDone: boolean }).backingDone, false);
});

/** where the run is right now (what is heard); the screen's copy is refreshed ten times a second */
const pos = (r: ReturnType<typeof rig>) => (r.engine as unknown as { beatNow(): number }).beatNow();

/** step until the heard position reaches `at`, then hit the drum */
function hitAt(r: ReturnType<typeof rig>, at: number, lane: Lane = 'kick') {
  for (let i = 0; i < 6000 && pos(r) < at - 0.004; i++) r.step(0.01);
  r.engine.hit(lane, 1);
}

test('pause stops the music and the chart; play carries on from the same place', () => {
  const r = rig();
  loadSong(r, 'performance');
  r.untilPlaying();
  r.step(3);
  r.engine.pause();
  assert.equal(r.hud().paused, true);
  assert.equal(r.live().length, 0, 'the music stopped');
  const at = pos(r);
  r.step(5);
  assert.ok(Math.abs(pos(r) - at) < 0.001, 'the chart stays put while paused');
  r.engine.resume();
  assert.equal(r.hud().paused, false);
  assert.equal(r.live().length, 1);
  assert.ok(Math.abs(r.live()[0].offset! - at) < 0.02, 'the music picks up where it stopped');
  r.step(1);
  assert.ok(Math.abs(pos(r) - (at + 1)) < 0.03, 'and the chart moves with it');
});

test('the screen is told where the song is and how long it is', () => {
  const r = rig();
  loadSong(r, 'practice');
  r.step(0.2);
  assert.deepEqual([r.hud().posStart, r.hud().posEnd], [0, 24], 'a whole song: 0 to its length');
  r.untilPlaying();
  r.step(2);
  assert.ok(Math.abs(r.hud().pos - 2) < 0.12, 'within one refresh of the true position');
  loadSong(r, 'practice', { sectionIndex: 1 });
  r.step(0.2);
  assert.deepEqual([r.hud().posStart, r.hud().posEnd], [8, 12], 'a looped section: its own start and end');
});

test('seeking in practice jumps the music and the chart, and skipped notes are not misses', () => {
  const r = rig();
  loadSong(r, 'practice');
  r.untilPlaying();
  r.step(1);
  r.engine.seek(12);
  assert.ok(Math.abs(r.player()!.position - 12) < 0.02, 'the music jumped');
  assert.ok(Math.abs(pos(r) - 12) < 0.02, 'the chart jumped');
  assert.equal(r.live().length, 1, 'still playing');
  r.step(0.6);
  assert.equal(r.hud().accuracy, 0);
  const res = () => r.engine as unknown as { misses: number; hits: number };
  assert.equal(res().misses, 1, 'only the note that went by after the jump is a miss, not the 20 skipped ones');
  hitAt(r, 13);
  assert.equal(res().hits, 1, 'notes after the jump can be played');
});

test('seeking while paused moves the chart and stays paused', () => {
  const r = rig();
  loadSong(r, 'practice');
  r.untilPlaying();
  r.step(1);
  r.engine.pause();
  for (const to of [5, 9, 15.5, 7]) r.engine.seek(to); // dragging the slider
  assert.equal(r.hud().paused, true);
  assert.equal(r.live().length, 0, 'no music while paused');
  assert.ok(Math.abs(pos(r) - 7) < 0.001);
  r.step(2);
  assert.ok(Math.abs(pos(r) - 7) < 0.001, 'still paused');
  r.engine.resume();
  assert.ok(Math.abs(r.live()[0].offset! - 7) < 0.001, 'play starts at the new place');
  r.step(1);
  assert.ok(Math.abs(pos(r) - 8) < 0.03);
});

test('seeking back lets notes be played again, and accuracy never passes 100%', () => {
  const r = rig();
  loadSong(r, 'practice');
  r.untilPlaying();
  for (const t of [2, 2.5, 3, 3.5]) hitAt(r, t);
  assert.equal(r.hud().accuracy, 1);
  r.engine.seek(1.8);
  for (const t of [2, 2.5, 3, 3.5]) hitAt(r, t);
  assert.equal((r.engine as unknown as { hits: number }).hits, 8, 'the same four notes, played twice');
  assert.equal(r.hud().accuracy, 1, '8 perfect hits out of 8 tries');
});

test('a looped section keeps accuracy at or below 100%', () => {
  const r = rig();
  loadSong(r, 'practice', { sectionIndex: 0 });
  r.untilPlaying();
  for (let pass = 0; pass < 3; pass++) {
    for (const t of [4, 4.5, 5, 5.5, 6, 6.5, 7, 7.5]) hitAt(r, t);
    for (let i = 0; i < 400 && pos(r) > 4.2; i++) r.step(0.01); // round to the start again
  }
  hitAt(r, 4.5);
  assert.ok(r.hud().accuracy <= 1, `accuracy ${r.hud().accuracy}`);
  assert.ok(r.hud().accuracy > 0.8, `accuracy ${r.hud().accuracy}`);
});

test('seeking is for practice: a scored run ignores it', () => {
  const r = rig();
  loadSong(r, 'performance');
  r.untilPlaying();
  r.step(1);
  r.engine.seek(12);
  assert.ok(Math.abs(pos(r) - 1) < 0.03);
  assert.ok(r.player()!.position < 1.1);
});

test('seeking during the count-in starts play at that place', () => {
  const r = rig();
  loadSong(r, 'practice');
  r.step(0.3);
  assert.equal(r.hud().phase, 'countin');
  r.engine.seek(10);
  assert.equal(r.hud().phase, 'playing');
  assert.equal(r.live().length, 1);
  assert.ok(Math.abs(r.live()[0].offset! - 10) < 0.001);
  r.step(1);
  assert.ok(Math.abs(pos(r) - 11) < 0.03);
});

test('with slow speakers, what is heard after a seek is the playhead minus the delay, and the clock never runs back', () => {
  const r = rig(0.2); // 200 ms of output latency
  loadSong(r, 'practice');
  r.untilPlaying();
  r.step(1);
  const clock = () => (r.engine as unknown as { now(): number }).now();
  let last = clock();
  for (const to of [6, 14, 3, 9]) {
    r.engine.seek(to);
    assert.ok(clock() >= last - 1e-9, 'the game clock did not jump back');
    last = clock();
  }
  r.step(1);
  assert.ok(Math.abs(r.player()!.position - 10) < 0.03, 'the playhead is 1 s past the seek');
  assert.ok(Math.abs(pos(r) - 9.8) < 0.03, 'what is heard is 200 ms behind it');
  // a note is judged against what is heard: the kick at 10 s is due 200 ms from now
  hitAt(r, 10);
  assert.equal((r.engine as unknown as { perfects: number }).perfects, 1);
});

test('seeking past the last note ends a practice run instead of hanging', () => {
  const r = rig();
  loadSong(r, 'practice');
  r.untilPlaying();
  r.engine.seek(23.5);
  r.step(3);
  assert.ok(r.result(), 'the run finished');
  assert.equal(r.result()!.misses, 0, 'nothing skipped was counted');
});

/** an 8-bar lesson at 120 bpm with a snare on every beat */
function lesson(): Lesson {
  return {
    id: 'test-lesson',
    title: 'Test lesson',
    pathId: 'grooves',
    difficulty: 1,
    bpm: 120,
    desc: '',
    totalBeats: 32,
    countInBeats: 4,
    notes: Array.from({ length: 32 }, (_, i) => ({ t: i, lane: 'snare' as Lane })),
    sections: [{ start: 8, end: 16, name: 'Bars 3–4' }],
  };
}

test('lessons seek and pause too, counted in beats', () => {
  const r = rig();
  r.engine.load(lesson(), 'practice', { sectionIndex: -1, bpmMul: 1, waitMode: false, speed: 1 });
  r.engine.start();
  r.untilPlaying();
  assert.deepEqual([r.hud().posStart, r.hud().posEnd], [0, 32]);
  r.engine.seek(16);
  assert.ok(Math.abs(pos(r) - 16) < 0.03);
  r.step(1); // 2 beats at 120 bpm
  assert.ok(Math.abs(pos(r) - 18) < 0.05);
  r.engine.pause();
  r.engine.seekBy(-8);
  assert.ok(Math.abs(pos(r) - 10) < 0.05, 'back two bars');
  r.step(1);
  assert.ok(Math.abs(pos(r) - 10) < 0.05, 'still paused');
  r.engine.resume();
  hitAt(r, 11, 'snare');
  assert.equal((r.engine as unknown as { hits: number }).hits, 1);
});
