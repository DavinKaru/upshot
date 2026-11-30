import { createRandom, type Random } from '@/lib/random';

import { ALPHA_LEVELS } from './particles';

/**
 * The savings bars as tubes of beads, kept free of React and Skia so it can be unit tested.
 *
 *  - **Packing**: each month's tube is filled with beads from zero up to what came in, once, the
 *    way beads poured into a glass would settle. The beads are evenly spread, so the same number
 *    of dollars always takes the same number of beads.
 *  - **Popping**: what went out pops the beads like bubbles, from the top down. What's left is
 *    what was kept. A month that spent more than came in pops every bead, and the shortfall
 *    carries on below zero as an empty outline.
 *  - **Sloshing**: tilt the phone and the top layer of beads leans the way of gravity. The
 *    beads underneath stay put, like a settled pile.
 */

export interface Bead {
  x: number;
  y: number;
  r: number;
  /** 0–1, bucketed into a few opacity levels for drawing. */
  alpha: number;
}

export interface TubeOptions {
  /** The space left between neighbouring beads, in points. */
  gap: number;
  /** Most beads are between these radii. */
  minR: number;
  maxR: number;
  /** The chance a bead is a big one, between `maxR` and `bigR`. */
  bigChance: number;
  bigR: number;
  /** How many places each bead is tried before it settles in the lowest. */
  tries: number;
  seed: number;
}

export const DEFAULT_TUBE: TubeOptions = {
  gap: 1.1,
  minR: 0.8,
  maxR: 1.6,
  bigChance: 0.05,
  bigR: 2.4,
  tries: 4,
  seed: 11,
};

/** A tube stops filling once this many beads in a row have found no room. */
const MISSES_TO_STOP = 60;
/** A safety limit on the beads in one tube, however big it is. */
const MAX_BEADS = 6000;

function beadRadius(random: Random, options: TubeOptions): number {
  return random.chance(options.bigChance)
    ? random.between(options.maxR, options.bigR)
    : random.between(options.minR, options.maxR);
}

function beadAlpha(random: Random): number {
  const roll = random.next();
  return roll < 0.55 ? 1 : roll < 0.85 ? 0.8 : 0.55;
}

/**
 * Fills a tube from `zeroY` up to `topY` (screen coordinates, so `topY` is the smaller), between
 * `x0` and `x1`. Beads are dropped one at a time: each is tried in a few places across the tube and
 * settles where it falls lowest, resting on the floor or on the beads below. Nothing overlaps and
 * nothing pokes out of the tube. Bottom beads come first. The same seed gives the same tube.
 */
export function packTube(
  x0: number,
  x1: number,
  topY: number,
  zeroY: number,
  options: TubeOptions = DEFAULT_TUBE,
): Bead[] {
  const width = x1 - x0;
  if (width < options.maxR * 2 || zeroY - topY < options.minR * 2) return [];
  const random = createRandom(options.seed);
  const beads: Bead[] = [];
  // Beads are filed by column, so a falling bead only checks the beads it could touch.
  const reach = options.bigR * 2 + options.gap;
  const columns: Bead[][] = Array.from({ length: Math.ceil(width / reach) + 1 }, () => []);
  const columnOf = (x: number) => Math.min(Math.floor((x - x0) / reach), columns.length - 1);

  // Where a bead of radius `r` dropped at `x` comes to rest: the highest point it touches.
  const landing = (x: number, r: number): number => {
    let rest = zeroY - r;
    const column = columnOf(x);
    for (let c = Math.max(column - 1, 0); c <= Math.min(column + 1, columns.length - 1); c++) {
      for (const b of columns[c] as Bead[]) {
        const touch = r + b.r + options.gap;
        const dx = b.x - x;
        if (Math.abs(dx) >= touch || b.y - touch >= rest) continue;
        const y = b.y - Math.sqrt(touch * touch - dx * dx);
        if (y < rest) rest = y;
      }
    }
    return rest;
  };

  let misses = 0;
  while (misses < MISSES_TO_STOP && beads.length < MAX_BEADS) {
    const r = beadRadius(random, options);
    let best: { x: number; y: number } | null = null;
    for (let i = 0; i < options.tries; i++) {
      const x = random.between(x0 + r, x1 - r);
      const y = landing(x, r);
      if (best === null || y > best.y) best = { x, y };
    }
    const alpha = beadAlpha(random);
    if (best === null || best.y - r < topY) {
      misses += 1;
      continue;
    }
    misses = 0;
    const bead = { x: best.x, y: best.y, r, alpha };
    beads.push(bead);
    (columns[columnOf(bead.x)] as Bead[]).push(bead);
  }
  return beads.sort((a, b) => b.y - a.y);
}

/** The share of the pop each bead spends popping; the rest moves the popping front down. */
export const POP_SHARE = 0.16;
/** The front reaches where it's going by this point of the pop, leaving the last beads to burst. */
export const FRONT_END = 1 - POP_SHARE;
/** How many points of beads under the kept surface lean when the phone tilts. */
export const SURFACE_DEPTH = 10;
/** How steeply the surface tilts per g of sideways gravity. */
export const SLOSH_SLOPE = 0.9;
/** How far, in points, the loosest beads drift per g of sideways gravity. */
export const SLOSH_SHIFT = 10;
/** Stands in for "never" as a bead's pop time, since it has to cross to the UI thread as a number. */
export const NEVER = 2;

/** One opacity level of a tube's beads, as plain arrays that copy cheaply to the UI thread. */
export interface TubeLayer {
  xs: number[];
  ys: number[];
  rs: number[];
  /** When the bead pops, as a point (0–1) in the pop, or `NEVER` for a bead that's kept. */
  pops: number[];
  /** 1 on the kept surface, falling to 0 `SURFACE_DEPTH` below it. Only the surface sloshes. */
  weights: number[];
}

/**
 * Splits a tube's beads into opacity layers and works out when each pops. The popping front
 * moves from `inY` (the top of what came in) to `targetY` (what was kept, or the bottom of the
 * shortfall); beads above `keptY` pop as it passes them, a little raggedly, and the rest stay.
 */
export function tubeLayers(
  beads: readonly Bead[],
  inY: number,
  keptY: number,
  targetY: number,
  seed = 3,
): TubeLayer[] {
  const random = createRandom(seed);
  const travel = targetY - inY;
  const layers: TubeLayer[] = ALPHA_LEVELS.map(() => ({
    xs: [],
    ys: [],
    rs: [],
    pops: [],
    weights: [],
  }));
  for (const bead of beads) {
    let level = 0;
    for (let i = 1; i < ALPHA_LEVELS.length; i++) {
      if (
        Math.abs((ALPHA_LEVELS[i] ?? 1) - bead.alpha) <
        Math.abs((ALPHA_LEVELS[level] ?? 1) - bead.alpha)
      ) {
        level = i;
      }
    }
    const layer = layers[level] as TubeLayer;
    const jitter = random.between(-0.025, 0.025);
    const kept = bead.y >= keptY;
    const reached = travel > 0 ? (bead.y - inY) / travel : 0;
    layer.xs.push(bead.x);
    layer.ys.push(bead.y);
    layer.rs.push(bead.r);
    layer.pops.push(kept ? NEVER : Math.min(Math.max(reached * FRONT_END + jitter, 0), FRONT_END));
    layer.weights.push(kept ? Math.max(0, 1 - (bead.y - keptY) / SURFACE_DEPTH) : 1);
  }
  return layers;
}

/**
 * How big a bead is at `t` (0–1) of the pop, as a share of its size, when it pops at `at`: whole
 * until then, then it swells a little and bursts to nothing. 0 means it's gone.
 */
export function popScale(t: number, at: number): number {
  'worklet';
  if (t <= at) return 1;
  const s = (t - at) / POP_SHARE;
  if (s >= 1) return 0;
  return s < 0.35 ? 1 + 0.45 * (s / 0.35) : 1.45 * (1 - (s - 0.35) / 0.65);
}

/** Where the popping front is at `t` (0–1) of the pop, moving from `inY` to `targetY`. */
export function frontY(t: number, inY: number, targetY: number): number {
  'worklet';
  const f = t >= FRONT_END ? 1 : t <= 0 ? 0 : t / FRONT_END;
  return inY + (targetY - inY) * f;
}

/** A bead's x once sloshed by `tilt` (sideways gravity in g, right side down positive). */
export function sloshX(x: number, loose: number, tilt: number, x0: number, x1: number): number {
  'worklet';
  const moved = x + tilt * SLOSH_SHIFT * loose;
  return moved < x0 ? x0 : moved > x1 ? x1 : moved;
}

/**
 * A bead's y once sloshed: the surface rises on the low side and dips on the high side,
 * pivoting on the tube's centre `cx`. Nothing sinks below zero.
 */
export function sloshY(
  y: number,
  x: number,
  weight: number,
  tilt: number,
  cx: number,
  zeroY: number,
): number {
  'worklet';
  const moved = y - tilt * (x - cx) * SLOSH_SLOPE * weight;
  return Math.min(moved, zeroY);
}
