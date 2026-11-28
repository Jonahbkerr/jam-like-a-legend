import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { GameEngine } from '../engine/game';
import type { GameMode, Hud, RunResult } from '../engine/game';
import type { Lesson } from '../engine/types';
import type { SongChart } from '../engine/transcribe';
import { sharedAudio } from '../engine/audio';
import { MidiManager, laneHints, loadLabelSource, loadPianoLayout, saveLabelSource } from '../engine/midi';
import { LANES, LANE_LABEL } from '../engine/types';
import type { Lane } from '../engine/types';
import Icon from './Icon';
import KitView from './KitView';
import { readSetting, writeSetting } from '../state/library';
import type { KitHandle, KitLabel } from './KitView';

interface Props {
  lesson: Lesson | null;
  song: { chart: SongChart; buffer: AudioBuffer; title: string } | null;
  /** start in practice mode (song cards' Practice button) */
  initialMode?: GameMode;
  /** a song's playable levels and the one being played */
  levels?: { level: number; name: string; notes: number }[];
  level?: number;
  onLevel?: (level: number, mode: GameMode) => void;
  onFinish: (r: RunResult) => void;
  onQuit: () => void;
}

const MIDI_LABEL: Record<string, string> = {
  'no-midi': 'MIDI unavailable — using keys',
  'midi:none': 'MIDI ready — no devices found',
  'midi-denied': 'MIDI blocked — using keys',
};

const SHOW_KIT_KEY = 'drumlab:show-kit';
// the drums are drawn in the chart's row labels; the full kit below is opt-in
const readShowKit = () => readSetting(SHOW_KIT_KEY) === '1';


const fmtSec = (s: number) => {
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${m}:${String(r).padStart(2, '0')}`;
};

export default function PlayView({ lesson, song, initialMode, levels, level, onLevel, onFinish, onQuit }: Props) {
  const engineRef = useRef<GameEngine | null>(null);
  if (!engineRef.current) engineRef.current = new GameEngine();
  const engine = engineRef.current;
  // dev builds: let automated tests read the clock and playhead
  if (import.meta.env.DEV) {
    (window as unknown as { __engine?: GameEngine }).__engine = engine;
  }

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const kitRef = useRef<KitHandle | null>(null);
  const [showKit, setShowKit] = useState(readShowKit);
  // the drums show the computer key or the piano key that plays them: whichever was played last
  const [labelSource, setLabelSource] = useState(loadLabelSource);
  const labelRef = useRef(labelSource);
  const [pianoLayout] = useState(loadPianoLayout);
  const hints = useMemo(() => laneHints(labelSource, pianoLayout), [labelSource, pianoLayout]);
  const kitLabels = useMemo(
    () => Object.fromEntries(LANES.map((l) => [l, { name: LANE_LABEL[l], hint: hints[l] }])) as Record<Lane, KitLabel>,
    [hints],
  );
  const [hud, setHud] = useState<Hud | null>(null);
  const hudRef = useRef<Hud | null>(null);
  const [mode, setMode] = useState<GameMode>(initialMode ?? 'performance');
  const [sectionIdx, setSectionIdx] = useState(-1);
  const [bpmMul, setBpmMul] = useState(1);
  const [speed, setSpeed] = useState(1);
  const [waitMode, setWaitMode] = useState(false);
  // songs carry their own beat; the click is opt-in there
  const [metronome, setMetronome] = useState(() => !(!lesson && !!song));
  const [midiStatus, setMidiStatus] = useState('checking MIDI…');
  const [menuOpen, setMenuOpen] = useState(false);
  const [calMs, setCalMs] = useState<number | null>(() => {
    const v = readSetting('drumlab:cal-ms');
    return v !== null ? Number(v) : null;
  });

  const onFinishRef = useRef(onFinish);
  onFinishRef.current = onFinish;

  const title = lesson?.title ?? song?.title ?? 'Lesson';
  const baseBpm = lesson?.bpm ?? song?.chart.bpm ?? 100;
  const sections = lesson?.sections ?? song?.chart.sections ?? [];
  const isSong = !lesson && !!song;
  // drums this lesson or song plays; the rest of the drawn kit is dimmed
  const inUse = useMemo(() => {
    const used = new Set((lesson?.notes ?? song?.chart.notes ?? []).map((n) => n.lane));
    return LANES.filter((l) => used.has(l));
  }, [lesson, song]);

  // wire engine callbacks once
  useEffect(() => {
    engine.onHud = (h) => {
      hudRef.current = h;
      setHud(h);
    };
    engine.onResult = (r) => onFinishRef.current(r);
    // the drawn kit: hits light a drum, misses flash it, next notes glow
    engine.onFlash = (lane, vel) => kitRef.current?.strike(lane, vel);
    engine.onMiss = (lane) => kitRef.current?.miss(lane);
    const cues = Object.fromEntries(LANES.map((l) => [l, 0])) as Record<Lane, number>;
    engine.onFrame = () => {
      const kit = kitRef.current;
      if (kit) kit.cue(engine.cueLevels(cues));
    };
    if (canvasRef.current) engine.attach(canvasRef.current);
    const savedCal = readSetting('drumlab:cal-ms');
    engine.setCalibration(savedCal !== null ? Number(savedCal) : null);
    const startMode = initialMode ?? 'performance';
    if (song) engine.loadSong(song.chart, song.buffer, startMode, { sectionIndex: -1, bpmMul: 1, waitMode: false, speed: 1 });
    else if (lesson) engine.load(lesson, startMode, { sectionIndex: -1, bpmMul: 1, waitMode: false, speed: 1 });
    engine.setMetronome(metronome);
    engine.start();
    return () => engine.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // MIDI + keyboard
  useEffect(() => {
    const mm = new MidiManager((lane, vel, at, source) => {
      engine.hit(lane, vel, at);
      if (source !== 'kit' && source !== labelRef.current) {
        labelRef.current = source;
        saveLabelSource(source);
        setLabelSource(source);
      }
    });
    mm.attachKeyboard();
    let cancelled = false;
    void mm.init().then((s) => {
      if (!cancelled) setMidiStatus(MIDI_LABEL[s] ?? `MIDI: ${s.split(':')[1]} device(s)`);
    });
    return () => {
      cancelled = true;
      mm.detach();
    };
  }, [engine]);

  useEffect(() => {
    engine.keyHints = hints;
  }, [engine, hints]);

  // clicking a drum on the drawn kit plays it, like the row labels do
  const padHit = useCallback((lane: Lane, at: number) => engine.hit(lane, 1, at), [engine]);

  const restart = useCallback(
    (m: GameMode, secIdx: number, bm: number, sp: number, wm: boolean) => {
      const opts = { sectionIndex: secIdx, bpmMul: bm, waitMode: wm, speed: sp };
      if (song) engine.loadSong(song.chart, song.buffer, m, opts);
      else if (lesson) engine.load(lesson, m, opts);
      engine.start();
      setMenuOpen(false);
    },
    [engine, lesson, song],
  );

  const openMenu = useCallback(() => {
    engine.pause();
    setMenuOpen(true);
  }, [engine]);

  const resume = useCallback(() => {
    engine.resume();
    setMenuOpen(false);
  }, [engine]);

  // the pause button and Space: with the settings panel open, play also closes it
  const togglePause = useCallback(() => {
    if (menuOpen) resume();
    else if (hudRef.current?.paused) engine.resume();
    else engine.pause();
  }, [engine, menuOpen, resume]);

  // dragging the timeline: hold the music while the thumb moves, carry on when it is let go
  const [scrub, setScrub] = useState<number | null>(null);
  const scrubbing = useRef(false);
  const startScrub = () => {
    if (scrubbing.current) return;
    scrubbing.current = true;
    const wasPlaying = hudRef.current ? !hudRef.current.paused : false;
    if (wasPlaying) engine.pause();
    const end = () => {
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      scrubbing.current = false;
      setScrub(null);
      if (wasPlaying) engine.resume();
    };
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  };

  const changeMode = (m: GameMode) => {
    setMode(m);
    setSectionIdx(-1);
    engine.setSection(-1);
    restart(m, -1, bpmMul, speed, waitMode);
  };

  const acc = hud ? Math.round(hud.accuracy * 100) : 0;
  const combo = hud?.combo ?? 0;
  // the timeline: where the run is, in song seconds or lesson beats
  const running = hud?.phase === 'countin' || hud?.phase === 'playing';
  const paused = !!hud?.paused;
  const canSeek = mode === 'practice' && running;
  const posStart = hud?.posStart ?? 0;
  const posEnd = hud?.posEnd ?? 0;
  const pos = scrub ?? hud?.pos ?? 0;
  const posLabel = isSong ? fmtSec(pos) : `Bar ${Math.floor(pos / 4) + 1}`;
  const endLabel = isSong ? fmtSec(posEnd) : `of ${Math.ceil(posEnd / 4)}`;
  const seekStep = isSong ? 5 : 4; // arrow keys: five seconds of a song, one bar of a lesson
  const midiOk = midiStatus.startsWith('MIDI:');
  const autoMs = Math.round(sharedAudio.latencySec() * 1000);

  // Esc opens and closes the settings panel; Space pauses and plays; the arrow keys jump (practice)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (menuOpen) resume();
        else openMenu();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // a focused control keeps its own keys: Space presses a button, arrows move a slider
      const tag = (e.target as HTMLElement | null)?.tagName;
      const onControl = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
      if (e.code === 'Space' && !onControl && tag !== 'BUTTON') {
        e.preventDefault();
        if (!e.repeat) togglePause();
      } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !onControl) {
        e.preventDefault();
        engine.seekBy(e.key === 'ArrowLeft' ? -seekStep : seekStep);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [engine, menuOpen, openMenu, resume, togglePause, seekStep]);

  return (
    <div className="play">
      <header className="play-bar">
        <div className="play-title">
          <button type="button" className="btn btn-quiet btn-icon" aria-label="Exit" title="Exit" onClick={onQuit}>
            <Icon name="close" />
          </button>
          <div style={{ minWidth: 0 }}>
            <div className="name">{title}</div>
            <div className="sub">{midiOk ? midiStatus.replace('MIDI: ', 'Kit connected · ') : 'Keyboard: D F J K L ; · U open hat'}</div>
          </div>
        </div>

        <div className="play-center">
          <div className="seg" role="group" aria-label="Mode">
            <button type="button" aria-pressed={mode === 'performance'} onClick={() => changeMode('performance')}>
              Perform
            </button>
            <button type="button" aria-pressed={mode === 'practice'} onClick={() => changeMode('practice')}>
              Practice
            </button>
          </div>
          <span className="tempo">
            <b>{hud?.bpm ?? baseBpm}</b> bpm{bpmMul !== 1 ? ` · ${Math.round(bpmMul * 100)}%` : ''}
          </span>
        </div>

        <div className="play-stats">
          <div className="stat">
            <span className="k">Accuracy</span>
            <span className="v">{acc}%</span>
          </div>
          <div className="stat">
            <span className="k">Streak</span>
            <span className={`v${combo >= 10 ? ' hot' : ''}`}>{combo}</span>
          </div>
          <div className="stat">
            <span className="k">Score</span>
            <span className="v">{(hud?.score ?? 0).toLocaleString()}</span>
          </div>
          <button type="button" className="btn btn-icon" aria-label="Settings" title="Settings (Esc)" onClick={menuOpen ? resume : openMenu}>
            <Icon name={menuOpen ? 'close' : 'sliders'} />
          </button>
        </div>
      </header>

      <div className="transport">
        <button
          type="button"
          className="btn btn-icon"
          aria-label={paused ? 'Play' : 'Pause'}
          title={paused ? 'Play (Space)' : 'Pause (Space)'}
          onClick={togglePause}
          disabled={!running}
        >
          <Icon name={paused ? 'play' : 'pause'} />
        </button>
        <span className="transport-time">{posLabel}</span>
        <input
          type="range"
          className="transport-seek"
          aria-label={isSong ? 'Position in the song' : 'Position in the lesson'}
          title={
            mode === 'practice'
              ? `Drag to jump to another part (or the left and right arrow keys)`
              : `Switch to Practice to jump to another part`
          }
          min={posStart}
          max={Math.max(posEnd, posStart + 0.01)}
          step={isSong ? 0.1 : 0.25}
          value={pos}
          style={{ '--fill': `${posEnd > posStart ? Math.min(100, Math.max(0, ((pos - posStart) / (posEnd - posStart)) * 100)) : 0}%` } as CSSProperties}
          disabled={!canSeek}
          onPointerDown={canSeek ? startScrub : undefined}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (scrubbing.current) setScrub(v);
            engine.seek(v);
          }}
        />
        <span className="transport-time end">{endLabel}</span>
      </div>

      <div className="stage">
        <div className="stage-chart">
          <canvas
            ref={canvasRef}
            onPointerDown={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              const lane = engine.laneAt(e.clientY - r.top);
              if (lane) engine.hit(lane, 1, e.timeStamp);
            }}
          />
        </div>
        {showKit && (
          <div className="stage-kit">
            <KitView ref={kitRef} labels={kitLabels} inUse={inUse} compact onPad={padHit} />
          </div>
        )}

        {menuOpen && (
          <>
            <div className="panel-scrim" onClick={resume} />
            <aside className="panel" aria-label="Settings">
              <div className="panel-head">
                <h2>Paused</h2>
                <span className="faint" style={{ fontSize: 12 }}>
                  Esc to resume
                </span>
              </div>
              <div className="panel-body">
                {levels && levels.length > 1 && onLevel && (
                  <div className="panel-group">
                    <label className="field">
                      Level
                      <select className="select" value={level} onChange={(e) => onLevel(Number(e.target.value), mode)}>
                        {levels.map((l) => (
                          <option key={l.level} value={l.level}>
                            {l.level}. {l.name} ({l.notes} notes)
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}

                {mode === 'practice' ? (
                  <div className="panel-group">
                    <label className="field">
                      Section
                      <select
                        className="select"
                        value={sectionIdx}
                        onChange={(e) => {
                          const i = Number(e.target.value);
                          setSectionIdx(i);
                          engine.setSection(i);
                          restart(mode, i, bpmMul, speed, waitMode);
                        }}
                      >
                        <option value={-1}>Whole {isSong ? 'song' : 'lesson'}</option>
                        {sections.map((sec, i) => (
                          <option key={i} value={i}>
                            {isSong
                              ? `${sec.name} (${fmtSec(sec.start)}–${fmtSec(sec.end)})`
                              : `${sec.name} (bars ${Math.floor(sec.start / 4) + 1}–${Math.ceil(sec.end / 4)})`}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      <span>
                        Tempo{' '}
                        <span className="field-hint mono">
                          {Math.round(baseBpm * bpmMul)} bpm · {Math.round(bpmMul * 100)}%
                        </span>
                      </span>
                      <input
                        type="range"
                        min={50}
                        max={120}
                        step={5}
                        value={Math.round(bpmMul * 100)}
                        onChange={(e) => {
                          const bm = Number(e.target.value) / 100;
                          setBpmMul(bm);
                          engine.setBpmMul(bm);
                        }}
                      />
                      {isSong && <span className="range-ends">Slowing a song lowers its pitch</span>}
                    </label>
                    <label className="check">
                      Wait for me on a miss
                      <input
                        type="checkbox"
                        checked={waitMode}
                        onChange={(e) => {
                          setWaitMode(e.target.checked);
                          engine.setWaitMode(e.target.checked);
                        }}
                      />
                    </label>
                  </div>
                ) : (
                  <p className="faint" style={{ fontSize: 12.5 }}>
                    Perform plays the full {isSong ? 'song' : 'lesson'} at full tempo and earns stars. Switch to Practice to jump to any
                    part, loop a section or slow it down.
                  </p>
                )}

                <div className="panel-group">
                  <label className="field">
                    <span>
                      Scroll speed <span className="field-hint mono">{Math.round(speed * 100)}%</span>
                    </span>
                    <input
                      type="range"
                      min={60}
                      max={160}
                      step={10}
                      value={Math.round(speed * 100)}
                      onChange={(e) => {
                        const sp = Number(e.target.value) / 100;
                        setSpeed(sp);
                        engine.setSpeed(sp);
                      }}
                    />
                  </label>
                  <label className="check">
                    Show the drum kit
                    <input
                      type="checkbox"
                      checked={showKit}
                      onChange={(e) => {
                        setShowKit(e.target.checked);
                        writeSetting(SHOW_KIT_KEY, e.target.checked ? '1' : '0');
                      }}
                    />
                  </label>
                  <label className="check">
                    Metronome
                    <input
                      type="checkbox"
                      checked={metronome}
                      onChange={(e) => {
                        setMetronome(e.target.checked);
                        engine.setMetronome(e.target.checked);
                      }}
                    />
                  </label>
                </div>

                <div className="panel-group">
                  <label className="field">
                    <span>
                      Audio delay{' '}
                      <span className="field-hint mono">{calMs === null ? `auto · ${autoMs} ms` : `${calMs} ms`}</span>
                    </span>
                    <input
                      type="range"
                      min={-100}
                      max={500}
                      step={5}
                      value={calMs ?? autoMs}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        setCalMs(v);
                        engine.setCalibration(v);
                        writeSetting('drumlab:cal-ms', String(v));
                      }}
                    />
                    <span className="field-hint">
                      How long your speakers or headphones take to play a sound. Hits judged late while you play on the beat: raise it.
                    </span>
                  </label>
                  {calMs !== null && (
                    <button
                      type="button"
                      className="btn btn-quiet"
                      style={{ alignSelf: 'flex-start' }}
                      onClick={() => {
                        setCalMs(null);
                        engine.setCalibration(null);
                        writeSetting('drumlab:cal-ms', null);
                      }}
                    >
                      Use the device value ({autoMs} ms)
                    </button>
                  )}
                </div>
              </div>
              <div className="panel-foot">
                <button type="button" className="btn btn-primary" onClick={resume}>
                  Resume
                </button>
                <button type="button" className="btn" onClick={() => restart(mode, sectionIdx, bpmMul, speed, waitMode)}>
                  Restart
                </button>
              </div>
            </aside>
          </>
        )}
      </div>
    </div>
  );
}
