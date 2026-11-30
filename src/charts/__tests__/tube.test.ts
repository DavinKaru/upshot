import {
  DEFAULT_TUBE,
  FRONT_END,
  frontY,
  NEVER,
  packTube,
  POP_SHARE,
  popScale,
  sloshX,
  sloshY,
  tubeLayers,
  type Bead,
} from '../tube';

const { gap, bigR } = DEFAULT_TUBE;

function overlaps(beads: readonly Bead[]): number {
  let count = 0;
  for (let i = 0; i < beads.length; i++) {
    for (let j = i + 1; j < beads.length; j++) {
      const a = beads[i] as Bead;
      const b = beads[j] as Bead;
      if (Math.hypot(a.x - b.x, a.y - b.y) < a.r + b.r + gap - 1e-6) count++;
    }
  }
  return count;
}

describe('packTube', () => {
  // A month's tube on a phone: about 35 points wide, $7,676 coming in at about 180 points tall.
  const tube = packTube(20, 55, 20, 200);

  it('gives the same tube every time for the same seed, and a different one for another', () => {
    expect(packTube(20, 55, 20, 200)).toEqual(tube);
    expect(packTube(20, 55, 20, 200, { ...DEFAULT_TUBE, seed: 12 })).not.toEqual(tube);
  });

  it('never lets two beads overlap or touch', () => {
    expect(tube.length).toBeGreaterThan(300);
    expect(overlaps(tube)).toBe(0);
  });

  it('keeps every bead inside the tube', () => {
    for (const b of tube) {
      expect(b.x - b.r).toBeGreaterThanOrEqual(20 - 1e-9);
      expect(b.x + b.r).toBeLessThanOrEqual(55 + 1e-9);
      expect(b.y + b.r).toBeLessThanOrEqual(200 + 1e-9);
      expect(b.y - b.r).toBeGreaterThanOrEqual(20 - 1e-9);
    }
  });

  it('fills right up to the top and rests on the floor', () => {
    const highest = Math.min(...tube.map((b) => b.y - b.r));
    expect(highest - 20).toBeLessThan(bigR * 2 + gap);
    expect(tube.some((b) => 200 - (b.y + b.r) < 1e-6)).toBe(true);
  });

  it('spreads beads evenly from the bottom to the top', () => {
    const bottom = tube.filter((b) => b.y > 110).length;
    const top = tube.filter((b) => b.y <= 110).length;
    expect(bottom / top).toBeGreaterThan(0.85);
    expect(bottom / top).toBeLessThan(1.2);
    // No band a few beads tall is left empty.
    for (let y = 30; y < 190; y += 10) {
      expect(tube.filter((b) => b.y >= y && b.y < y + 10).length).toBeGreaterThan(5);
    }
  });

  it('uses the same number of beads for the same number of dollars', () => {
    const short = packTube(20, 55, 140, 200).length;
    const tall = packTube(20, 55, 80, 200).length;
    expect(tall / short).toBeGreaterThan(1.8);
    expect(tall / short).toBeLessThan(2.2);
  });

  it('lists the bottom beads first', () => {
    for (let i = 1; i < tube.length; i++) {
      expect((tube[i] as Bead).y).toBeLessThanOrEqual((tube[i - 1] as Bead).y);
    }
  });

  it('holds up across tube sizes and seeds', () => {
    for (const [x0, x1, topY, seed] of [
      [0, 8, 100, 1],
      [0, 12, 150, 2],
      [0, 60, 10, 3],
      [5, 40, 196, 4],
    ] as const) {
      const beads = packTube(x0, x1, topY, 200, { ...DEFAULT_TUBE, seed });
      expect(overlaps(beads)).toBe(0);
      for (const b of beads) {
        expect(b.x - b.r).toBeGreaterThanOrEqual(x0 - 1e-9);
        expect(b.x + b.r).toBeLessThanOrEqual(x1 + 1e-9);
        expect(b.y - b.r).toBeGreaterThanOrEqual(topY - 1e-9);
      }
    }
  });

  it('draws nothing for a tube with no height or too narrow for a bead', () => {
    expect(packTube(20, 55, 200, 200)).toEqual([]);
    expect(packTube(20, 55, 210, 200)).toEqual([]);
    expect(packTube(20, 22, 20, 200)).toEqual([]);
  });

  it('packs a tall tube quickly', () => {
    const start = Date.now();
    for (let i = 0; i < 6; i++) packTube(0, 40, 0, 260, { ...DEFAULT_TUBE, seed: i });
    // Six months of the tallest tubes the chart draws, well under a frame's worth of a second.
    expect(Date.now() - start).toBeLessThan(600);
  });
});

describe('tubeLayers', () => {
  const tube = packTube(20, 55, 20, 200);
  const all = (layers: ReturnType<typeof tubeLayers>, key: 'ys' | 'pops' | 'weights') =>
    layers.flatMap((l) => l[key]);

  it('puts every bead in exactly one layer', () => {
    const layers = tubeLayers(tube, 20, 120, 120);
    expect(layers.reduce((n, l) => n + l.xs.length, 0)).toBe(tube.length);
    for (const l of layers) {
      expect(
        new Set([l.xs.length, l.ys.length, l.rs.length, l.pops.length, l.weights.length]).size,
      ).toBe(1);
    }
  });

  it('keeps the beads below what was kept and pops the rest by the end of the front', () => {
    const layers = tubeLayers(tube, 20, 120, 120);
    const ys = all(layers, 'ys');
    const pops = all(layers, 'pops');
    ys.forEach((y, i) => {
      const pop = pops[i] as number;
      if (y >= 120) expect(pop).toBe(NEVER);
      else {
        expect(pop).toBeGreaterThanOrEqual(0);
        expect(pop).toBeLessThanOrEqual(FRONT_END);
      }
    });
  });

  it('pops from the top down', () => {
    const layers = tubeLayers(tube, 20, 120, 120);
    const ys = all(layers, 'ys');
    const pops = all(layers, 'pops');
    const popAt = (from: number, to: number) => {
      const times = pops.filter((_, i) => (ys[i] as number) >= from && (ys[i] as number) < to);
      return times.reduce((a, b) => a + b, 0) / times.length;
    };
    expect(popAt(20, 40)).toBeLessThan(popAt(60, 80));
    expect(popAt(60, 80)).toBeLessThan(popAt(100, 120));
  });

  it('pops everything when more went out than came in, before the front passes zero', () => {
    // The shortfall carries the front on to 260, below zero at 200.
    const layers = tubeLayers(tube, 20, 200, 260);
    const pops = all(layers, 'pops');
    expect(pops.every((p) => p !== NEVER)).toBe(true);
    const zeroAt = ((200 - 20) / (260 - 20)) * FRONT_END;
    expect(Math.max(...pops)).toBeLessThanOrEqual(zeroAt + 0.03);
  });

  it('keeps every bead when nothing went out', () => {
    expect(all(tubeLayers(tube, 20, 20, 20), 'pops').every((p) => p === NEVER)).toBe(true);
  });

  it('lets only the top of what was kept slosh', () => {
    const layers = tubeLayers(tube, 20, 120, 120);
    const ys = all(layers, 'ys');
    all(layers, 'weights').forEach((w, i) => {
      const y = ys[i] as number;
      expect(w).toBeGreaterThanOrEqual(0);
      expect(w).toBeLessThanOrEqual(1);
      if (y > 140) expect(w).toBe(0);
    });
  });
});

describe('popScale', () => {
  it('keeps a bead whole until it pops, then swells and bursts to nothing', () => {
    expect(popScale(0.2, 0.3)).toBe(1);
    expect(popScale(0.3, 0.3)).toBe(1);
    expect(popScale(0.3 + POP_SHARE * 0.35, 0.3)).toBeGreaterThan(1.4);
    expect(popScale(0.3 + POP_SHARE * 0.9, 0.3)).toBeLessThan(0.4);
    expect(popScale(0.3 + POP_SHARE, 0.3)).toBeCloseTo(0);
    expect(popScale(1, 0.3)).toBe(0);
  });

  it('never pops a kept bead', () => {
    expect(popScale(1, NEVER)).toBe(1);
  });

  it('is never negative', () => {
    for (let t = 0; t <= 1; t += 0.01) expect(popScale(t, 0.5)).toBeGreaterThanOrEqual(0);
  });
});

describe('frontY', () => {
  it('moves from what came in to where it ends, steadily, and stops there', () => {
    expect(frontY(0, 20, 120)).toBe(20);
    expect(frontY(FRONT_END / 2, 20, 120)).toBeCloseTo(70);
    expect(frontY(FRONT_END, 20, 120)).toBe(120);
    expect(frontY(1, 20, 120)).toBe(120);
    expect(frontY(-1, 20, 120)).toBe(20);
  });
});

describe('slosh', () => {
  it('leaves beads alone when the phone is level', () => {
    expect(sloshX(30, 1, 0, 10, 50)).toBe(30);
    expect(sloshY(60, 45, 1, 0, 30, 180)).toBe(60);
  });

  it('drifts the surface towards the low side, but never out of the tube', () => {
    expect(sloshX(30, 1, 0.5, 10, 50)).toBeGreaterThan(30);
    expect(sloshX(30, 1, -0.5, 10, 50)).toBeLessThan(30);
    expect(sloshX(49, 1, 1, 10, 50)).toBe(50);
    expect(sloshX(11, 1, -1, 10, 50)).toBe(10);
  });

  it('raises the surface on the low side and lowers it on the high side', () => {
    // Right side down: the right of the tube rises (smaller y), the left falls.
    expect(sloshY(60, 45, 1, 0.5, 30, 180)).toBeLessThan(60);
    expect(sloshY(60, 15, 1, 0.5, 30, 180)).toBeGreaterThan(60);
    // Beads deep in the pile don't move.
    expect(sloshY(170, 45, 0, 0.5, 30, 180)).toBe(170);
    expect(sloshX(30, 0, 1, 10, 50)).toBe(30);
  });

  it('never lets a bead sink below zero', () => {
    expect(sloshY(175, 10, 1, 1, 30, 180)).toBeLessThanOrEqual(180);
  });
});
