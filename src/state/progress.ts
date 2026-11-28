import type { RunResult } from '../engine/game';
import { levelId } from '../engine/transcribe';
import { readSetting, writeSetting } from './library';

export interface LessonRecord {
  stars: number;
  bestAcc: number;
  bestScore: number;
  maxCombo: number;
  plays: number;
}

export interface Progress {
  lessons: Record<string, LessonRecord>;
  streak: { count: number; lastDay: string | null };
  goal: { day: string; minutes: number };
}

// DrumLab was the project's first name: storage keys keep it so saved progress, songs and pad maps carry over
const KEY = 'drumlab:v1';
export const PROGRESS_KEY = KEY;
export const DAILY_GOAL_MIN = 5;

function todayStr(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
}

function yesterdayStr(): string {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
}

const EMPTY: Progress = {
  lessons: {},
  streak: { count: 0, lastDay: null },
  goal: { day: todayStr(), minutes: 0 },
};

function parseProgress(raw: string | null): Progress {
  try {
    if (!raw) return { ...EMPTY, goal: { ...EMPTY.goal } };
    const p = JSON.parse(raw) as Partial<Progress>;
    return {
      lessons: p.lessons ?? {},
      streak: p.streak ?? { count: 0, lastDay: null },
      goal: p.goal ?? { day: todayStr(), minutes: 0 },
    };
  } catch {
    return { ...EMPTY, goal: { ...EMPTY.goal } };
  }
}

export function loadProgress(): Progress {
  return parseProgress(readSetting(KEY));
}

export function saveProgress(p: Progress) {
  writeSetting(KEY, JSON.stringify(p));
}

/**
 * Two copies of progress combined (this browser's and the song library's):
 * the best result of each lesson and song level, the later streak and daily
 * goal. Plays take the larger count, not the sum, so combining the same
 * copies again changes nothing.
 */
export function mergeProgress(a: Progress, b: Progress): Progress {
  const lessons: Record<string, LessonRecord> = { ...a.lessons };
  for (const [id, r] of Object.entries(b.lessons)) {
    const m = lessons[id];
    lessons[id] = m
      ? {
          stars: Math.max(m.stars, r.stars),
          bestAcc: Math.max(m.bestAcc, r.bestAcc),
          bestScore: Math.max(m.bestScore, r.bestScore),
          maxCombo: Math.max(m.maxCombo, r.maxCombo),
          plays: Math.max(m.plays, r.plays),
        }
      : r;
  }
  const day = (d: string | null) => d ?? '';
  const sa = a.streak;
  const sb = b.streak;
  const streak =
    day(sa.lastDay) === day(sb.lastDay) ? { ...sa, count: Math.max(sa.count, sb.count) } : day(sa.lastDay) > day(sb.lastDay) ? sa : sb;
  const goal =
    a.goal.day === b.goal.day ? { ...a.goal, minutes: Math.max(a.goal.minutes, b.goal.minutes) } : a.goal.day > b.goal.day ? a.goal : b.goal;
  return { lessons, streak: { ...streak }, goal: { ...goal } };
}

/** mergeProgress() for the saved text (the song library hands settings over as text) */
export function mergeProgressText(mine: string, saved: string): string {
  return JSON.stringify(mergeProgress(parseProgress(mine), parseProgress(saved)));
}

/** Record a finished run. Performance runs earn stars/bests; every run feeds the daily goal. */
export function recordResult(
  p: Progress,
  lessonId: string,
  r: RunResult,
  isPerformance: boolean,
): Progress {
  const today = todayStr();
  const next: Progress = {
    lessons: { ...p.lessons },
    streak: { ...p.streak },
    goal: { ...p.goal },
  };

  const prev = next.lessons[lessonId] ?? {
    stars: 0,
    bestAcc: 0,
    bestScore: 0,
    maxCombo: 0,
    plays: 0,
  };
  if (isPerformance && r.completed) {
    next.lessons[lessonId] = {
      stars: Math.max(prev.stars, r.accuracy >= 0.9 ? 3 : r.accuracy >= 0.75 ? 2 : r.accuracy >= 0.6 ? 1 : 0),
      bestAcc: Math.max(prev.bestAcc, r.accuracy),
      bestScore: Math.max(prev.bestScore, r.score),
      maxCombo: Math.max(prev.maxCombo, r.maxCombo),
      plays: prev.plays + 1,
    };
  } else {
    next.lessons[lessonId] = { ...prev, plays: prev.plays + 1 };
  }

  // daily goal + streak
  const minutes = r.seconds / 60;
  if (next.goal.day !== today) {
    next.goal = { day: today, minutes };
  } else {
    next.goal = { day: today, minutes: next.goal.minutes + minutes };
  }
  if (next.streak.lastDay !== today) {
    if (next.streak.lastDay === yesterdayStr()) {
      next.streak = { count: next.streak.count + 1, lastDay: today };
    } else {
      next.streak = { count: 1, lastDay: today };
    }
  }
  return next;
}

export function starsForLesson(p: Progress, lessonId: string): number {
  return p.lessons[lessonId]?.stars ?? 0;
}

/** a song's next level to work on: the first without stars, else the top one */
export function nextSongLevel(p: Progress, songId: string, levels: { level: number }[]): number {
  const open = levels.find((l) => (p.lessons[levelId(songId, l.level)]?.stars ?? 0) === 0);
  return (open ?? levels[levels.length - 1])?.level ?? 1;
}
