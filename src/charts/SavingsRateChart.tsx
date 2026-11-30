import {
  Canvas,
  DashPathEffect,
  Group,
  Line,
  Path,
  rect,
  usePathValue,
  vec,
  type SkPathBuilder,
} from '@shopify/react-native-skia';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, useWindowDimensions, View, type LayoutChangeEvent } from 'react-native';
import {
  GestureDetector,
  useCompetingGestures,
  usePanGesture,
  useTapGesture,
} from 'react-native-gesture-handler';
import {
  Easing,
  useDerivedValue,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import { formatMonth, formatShortMonth, parseMonthKey } from '@/insights/dates';
import type { MonthFlow, SavingsRate } from '@/insights/savingsRate';
import { tick } from '@/lib/haptics';
import { formatMoneyRounded } from '@/lib/money';
import { useTilt } from '@/lib/useTilt';
import { colors, motion, spacing, type } from '@/theme/tokens';

import { barAt, buildBarChart, type BarSlot } from './geometry';
import { LINE_LABEL_HEIGHT, placeLineLabels } from './lineLabels';
import { ALPHA_LEVELS } from './particles';
import {
  DEFAULT_TUBE,
  FRONT_END,
  frontY,
  packTube,
  popScale,
  sloshX,
  sloshY,
  tubeLayers,
  type TubeLayer,
} from './tube';

interface SavingsRateChartProps {
  rate: SavingsRate;
  height?: number;
  /** Called with `true` from the moment a finger lands on the chart until it lifts. */
  onScrubbingChange?: (scrubbing: boolean) => void;
  /**
   * Whether the chart is on screen. The months fill each time it comes into view, and the
   * particles only slosh with the phone's tilt while it's showing.
   */
  visible?: boolean;
}

const TOP = 14;
const BOTTOM = 6;
/** Room on the right for the line labels. */
const LABEL_WIDTH = 40;
/** How far the months you're not looking at fade back. */
const DIMMED = 0.28;
/** How long a month takes to pop down from what came in to what was kept. */
const POP_MS = 1600;
/** Months pop one after another on first showing, this far apart. */
const POP_STAGGER = 110;
/** Corner radius of the track that shows what came in, and of the shortfall's outline. */
const TRACK_RADIUS = 4;
/** How strongly the track shows: enough to see the top of what came in, no more. */
const TRACK_OPACITY = 0.07;
/** The most of the chart's height a shortfall below zero can take before it's cut off. */
const FLOOR = 1 / 3;
/** The zigzag that marks a shortfall cut off at the bottom of the chart: tooth width and height. */
const BREAK_TOOTH = 5;
const BREAK_DEPTH = 3;
/** How strongly the shortfall's outline and its faint fill show. */
const SHORTFALL_LINE = 0.55;
const SHORTFALL_FILL = 0.07;

interface MonthBar {
  slot: BarSlot;
  /** SVG path of the faint track from zero up to what came in, or '' if nothing did. */
  track: string;
  /** Screen y of the top of what came in, where the beads start popping. */
  inY: number;
  /** Where the popping front stops: what was kept, or the bottom of the shortfall. */
  targetY: number;
  /** True when the shortfall runs past the bottom of the chart and is cut off there. */
  broken: boolean;
  /** The tube's beads, filled up to what came in, with when each pops. */
  layers: TubeLayer[];
}

/** "29%", or "-9%" when more went out than came in. */
export function formatRate(rate: number | null): string {
  return rate === null ? '–' : `${Math.round(rate * 100)}%`;
}

/** "+$2,049", "-$258" or "$0", in whole dollars. */
export function formatSaved(cents: number): string {
  const dollars = Math.round(cents / 100);
  if (dollars === 0) return '$0';
  return dollars > 0 ? `+${formatMoneyRounded(cents)}` : formatMoneyRounded(cents);
}

/** The line under the headline when a month is chosen. */
function describeMonth(month: MonthFlow): string {
  const name = formatMonth(parseMonthKey(month.month));
  if (month.rate === null) return `Nothing came in during ${name}`;
  const cameIn = formatMoneyRounded(month.moneyIn);
  return month.rate < 0
    ? `${name}: spent ${formatRate(-month.rate)} more than the ${cameIn} that came in`
    : `${name}: saved ${formatRate(month.rate)} of ${cameIn}`;
}

/** The line under the headline for the average month. */
function describeAverage(rate: SavingsRate): string {
  const { months, average } = rate;
  const first = months[0];
  const last = months[months.length - 1];
  const span =
    first && last
      ? `, ${formatShortMonth(parseMonthKey(first.month))} to ${formatShortMonth(parseMonthKey(last.month))}`
      : '';
  if (average === null) return `Nothing came in${span}`;
  return average < 0
    ? `A month on average${span}: spent ${formatRate(-average)} more than came in`
    : `A month on average${span}: saved ${formatRate(average)}`;
}

/** A month in full, for screen readers. */
function speakMonth(month: MonthFlow): string {
  return `${formatMonth(parseMonthKey(month.month))}: ${formatSaved(month.kept)} of ${formatMoneyRounded(month.moneyIn)} that came in`;
}

/** A track from zero up to `topY`, its top corners rounded. */
function trackPath(x0: number, x1: number, topY: number, zeroY: number): string {
  if (zeroY - topY < 0.5) return '';
  const r = Math.min(TRACK_RADIUS, (x1 - x0) / 2, zeroY - topY);
  return `M ${x0} ${zeroY} V ${topY + r} Q ${x0} ${topY} ${x0 + r} ${topY} H ${x1 - r} Q ${x1} ${topY} ${x1} ${topY + r} V ${zeroY} Z`;
}

/** Draws the outline of a shortfall from zero down to `bottomY`, with a zigzag if it's cut off. */
function drawShortfall(
  builder: SkPathBuilder,
  x0: number,
  x1: number,
  zeroY: number,
  bottomY: number,
  broken: boolean,
) {
  'worklet';
  if (bottomY - zeroY < 0.5) return;
  builder.moveTo(x0, zeroY);
  if (broken) {
    const teeth = Math.max(2, Math.round((x1 - x0) / BREAK_TOOTH));
    const step = (x1 - x0) / teeth;
    builder.lineTo(x0, bottomY);
    for (let i = 1; i <= teeth; i++) {
      builder.lineTo(x0 + step * i, i % 2 === 1 ? bottomY - BREAK_DEPTH : bottomY);
    }
  } else {
    const r = Math.min(TRACK_RADIUS, (x1 - x0) / 2, bottomY - zeroY);
    builder.lineTo(x0, bottomY - r);
    builder.quadTo(x0, bottomY, x0 + r, bottomY);
    builder.lineTo(x1 - r, bottomY);
    builder.quadTo(x1, bottomY, x1, bottomY - r);
  }
  builder.lineTo(x1, zeroY);
}

/**
 * What you kept each month, in dollars, against what came in.
 *
 * Each month is a tube filled with beads up to what came in. What went out pops the beads from
 * the top down, and what's left is what was kept. A month where more went out than came in pops
 * every bead, and the shortfall carries on below zero as an empty red outline, cut off with a
 * zigzag if it runs past the bottom of the chart. The headline is the average month; tap a month
 * to read it (and watch it play again), drag across to compare, and tap it again to go back to
 * the average. Tilt the phone and the top of each pile sloshes.
 */
export function SavingsRateChart({
  rate,
  height = 230,
  onScrubbingChange,
  visible = true,
}: SavingsRateChartProps) {
  const [width, setWidth] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  // How many times each month has been tapped, to fill it again.
  const [replays, setReplays] = useState<Record<number, number>>({});
  // The month last tapped, which fills on its own straight away.
  const [tapped, setTapped] = useState<number | null>(null);
  // How many times the chart has come into view; the months fill again each time.
  const [visits, setVisits] = useState(0);
  const [wasVisible, setWasVisible] = useState(false);
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (visible) {
      setVisits((v) => v + 1);
      setTapped(null);
    }
  }
  const reduceMotion = useReducedMotion();
  const tilt = useTilt(visible && !reduceMotion);
  const { months, averageKept } = rate;

  const geometry = useMemo(
    () =>
      buildBarChart(
        months.map((m) => m.kept),
        width,
        height,
        { top: TOP, bottom: BOTTOM, left: 0, right: LABEL_WIDTH },
        // Room for the tracks: everything that came in.
        {
          reference: months.length > 0 ? averageKept : null,
          include: months.map((m) => m.moneyIn),
          floor: FLOOR,
        },
      ),
    [months, averageKept, width, height],
  );
  const bars: MonthBar[] = useMemo(
    () =>
      geometry.bars.map((slot, i) => {
        const month = months[i];
        const { zeroY, floorY } = geometry;
        const inY = geometry.y(month?.moneyIn ?? 0);
        // What was kept, held between zero and what came in, where the front stops popping.
        const keptY = Math.max(Math.min(slot.y, zeroY), inY);
        const targetY = Math.min(slot.y, floorY);
        const beads = packTube(slot.x0, slot.x1, inY, zeroY, { ...DEFAULT_TUBE, seed: 101 + i });
        return {
          slot,
          track: trackPath(slot.x0, slot.x1, inY, zeroY),
          inY,
          targetY,
          broken: slot.y > floorY + 0.5,
          layers: tubeLayers(beads, inY, keptY, Math.max(targetY, inY), 7 + i),
        };
      }),
    [geometry, months],
  );

  // The tracks grow out of the zero line the first time they're seen, and whenever the data
  // changes after that.
  const progress = useSharedValue(0);
  const seen = visits > 0;
  useEffect(() => {
    if (reduceMotion) {
      progress.value = 1;
      return;
    }
    if (!seen) return;
    progress.value = 0;
    progress.value = withTiming(1, { duration: motion.chart, easing: Easing.out(Easing.cubic) });
  }, [bars, seen, progress, reduceMotion]);
  const { zeroY } = geometry;
  // The labels grow with the system text size, so the room they need does too.
  const { fontScale } = useWindowDimensions();
  const labelTops = placeLineLabels(
    zeroY,
    geometry.referenceY,
    height,
    LINE_LABEL_HEIGHT * Math.max(1, fontScale),
  );
  const clip = useDerivedValue(() =>
    rect(0, zeroY * (1 - progress.value), width, height * progress.value),
  );

  const active = useSharedValue(-1);
  const slots = geometry.bars;

  const onSelect = useCallback((index: number) => {
    setSelected(index < 0 ? null : index);
    tick();
  }, []);
  const onTap = useCallback(
    (index: number) => {
      onSelect(index);
      // Tapping a month fills it again.
      if (index < 0) return;
      setTapped(index);
      setReplays((r) => ({ ...r, [index]: (r[index] ?? 0) + 1 }));
    },
    [onSelect],
  );
  const onScrubbing = useCallback(
    (scrubbing: boolean) => onScrubbingChange?.(scrubbing),
    [onScrubbingChange],
  );

  const pan = usePanGesture({
    // Sideways drags move between months; up and down is left for the page to scroll.
    activeOffsetX: [-6, 6],
    failOffsetY: [-14, 14],
    onBegin: () => {
      'worklet';
      scheduleOnRN(onScrubbing, true);
    },
    onUpdate: (event) => {
      'worklet';
      const index = barAt(slots, event.x);
      if (index !== active.value) {
        active.value = index;
        scheduleOnRN(onSelect, index);
      }
    },
    onFinalize: () => {
      'worklet';
      scheduleOnRN(onScrubbing, false);
    },
  });
  const tap = useTapGesture({
    onActivate: (event) => {
      'worklet';
      const index = barAt(slots, event.x);
      // Tapping the month you're on goes back to the average.
      const next = index === active.value ? -1 : index;
      active.value = next;
      scheduleOnRN(onTap, next);
    },
  });
  const gesture = useCompetingGestures(pan, tap);

  const onLayout = (event: LayoutChangeEvent) => setWidth(event.nativeEvent.layout.width);
  const month = selected !== null ? months[selected] : undefined;
  const shownKept = month ? month.kept : averageKept;
  const caption = month ? describeMonth(month) : describeAverage(rate);

  return (
    <View>
      <View style={styles.header}>
        <Text
          style={[styles.saved, Math.round(shownKept / 100) < 0 && { color: colors.negative }]}
          accessibilityLiveRegion="polite"
        >
          {formatSaved(shownKept)}
        </Text>
        <Text style={styles.caption}>{caption}</Text>
      </View>
      <GestureDetector gesture={gesture}>
        <View
          style={{ height }}
          onLayout={onLayout}
          accessible
          accessibilityRole="image"
          accessibilityLabel={`What you kept each month. Average ${formatSaved(averageKept)}. ${months
            .map(speakMonth)
            .join('. ')}.`}
        >
          {width > 0 ? (
            <Canvas style={StyleSheet.absoluteFill}>
              <Group clip={clip}>
                {bars.map((bar, i) => (
                  <Bar
                    key={months[i]?.month ?? i}
                    index={i}
                    bar={bar}
                    zeroY={zeroY}
                    active={active}
                    tilt={tilt}
                    ready={seen}
                    trigger={`${visits}:${replays[i] ?? 0}`}
                    delay={
                      tapped === i ? 80 : (visits > 1 ? 250 : motion.chart * 0.7) + i * POP_STAGGER
                    }
                    reduceMotion={reduceMotion}
                  />
                ))}
              </Group>
              {/* Break even: above it you kept money, below it more went out than came in. */}
              <Line
                p1={vec(0, zeroY)}
                p2={vec(width - LABEL_WIDTH + 4, zeroY)}
                color={colors.textMuted}
                strokeWidth={1}
              />
              {geometry.referenceY !== null ? (
                <Line
                  p1={vec(0, geometry.referenceY)}
                  p2={vec(width - LABEL_WIDTH + 4, geometry.referenceY)}
                  color={colors.textFaint}
                  opacity={0.6}
                  strokeWidth={1}
                >
                  {/* The average is a guide, so it stays quieter than the break-even line. */}
                  <DashPathEffect intervals={[2, 4]} />
                </Line>
              ) : null}
            </Canvas>
          ) : null}
          {labelTops.average !== null ? (
            <Text style={[styles.lineLabel, styles.averageLabel, { top: labelTops.average }]}>
              Avg
            </Text>
          ) : null}
          {/* Pushed apart from "Avg" when the average sits close to zero, above or below. */}
          <Text style={[styles.lineLabel, { top: labelTops.zero }]}>$0</Text>
        </View>
      </GestureDetector>
      <View style={styles.months}>
        {months.map((m, i) => (
          <Text
            key={m.month}
            style={[
              styles.month,
              { left: (slots[i]?.cx ?? 0) - 20 },
              selected === i && styles.monthSelected,
            ]}
          >
            {formatShortMonth(parseMonthKey(m.month))}
          </Text>
        ))}
      </View>
    </View>
  );
}

interface BarProps {
  index: number;
  bar: MonthBar;
  zeroY: number;
  /** The chosen month, or -1. */
  active: SharedValue<number>;
  tilt: SharedValue<number>;
  /** False until the chart has been on screen, so the months wait, full, to be seen. */
  ready: boolean;
  /** Changes whenever the month should play again: the chart coming into view, or a tap. */
  trigger: string;
  /** How long to wait before popping. */
  delay: number;
  reduceMotion: boolean;
}

/**
 * One month: the track of what came in, filled with beads that pop from the top down to what was
 * kept, and the outline of any shortfall below zero, all faded back while another month is chosen.
 */
function Bar({ index, bar, zeroY, active, tilt, ready, trigger, delay, reduceMotion }: BarProps) {
  const pop = useSharedValue(reduceMotion ? 1 : 0);
  const { track, inY, targetY, broken, layers, slot } = bar;

  useEffect(() => {
    if (reduceMotion) {
      pop.value = 1;
      return;
    }
    pop.value = 0;
    if (!ready) return;
    pop.value = withDelay(
      delay,
      withTiming(1, { duration: POP_MS, easing: Easing.inOut(Easing.quad) }),
    );
    // `delay` is left out on purpose: it changes with the tap that also changes `trigger`, and
    // a new delay alone shouldn't play the month again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, trigger, layers, reduceMotion, pop]);

  const opacity = useDerivedValue(() => (active.value < 0 || active.value === index ? 1 : DIMMED));
  // The shortfall grows down from zero once the front has popped every bead and carries on.
  const shortfall = usePathValue((builder) => {
    'worklet';
    if (targetY <= zeroY) return;
    const t = pop.value;
    const bottom = Math.max(zeroY, frontY(t, inY, targetY));
    drawShortfall(builder, slot.x0, slot.x1, zeroY, bottom, broken && t >= FRONT_END);
  });

  return (
    <Group opacity={opacity}>
      {track ? <Path path={track} color={colors.text} opacity={TRACK_OPACITY} /> : null}
      {targetY > zeroY ? (
        <>
          <Path path={shortfall} color={colors.negative} opacity={SHORTFALL_FILL} />
          <Path
            path={shortfall}
            color={colors.negative}
            opacity={SHORTFALL_LINE}
            style="stroke"
            strokeWidth={1}
          />
        </>
      ) : null}
      {layers.map((layer, level) =>
        layer.xs.length > 0 ? (
          <BeadLayer
            key={level}
            layer={layer}
            slot={slot}
            zeroY={zeroY}
            pop={pop}
            tilt={tilt}
            opacity={ALPHA_LEVELS[level] ?? 1}
          />
        ) : null,
      )}
    </Group>
  );
}

interface BeadLayerProps {
  layer: TubeLayer;
  slot: BarSlot;
  zeroY: number;
  pop: SharedValue<number>;
  tilt: SharedValue<number>;
  opacity: number;
}

/**
 * One opacity level of a tube's beads: each pops when the front reaches it, unless it's kept, and
 * the kept surface sloshes as the phone tilts.
 */
function BeadLayer({ layer, slot, zeroY, pop, tilt, opacity }: BeadLayerProps) {
  const { xs, ys, rs, pops, weights } = layer;
  const { x0, x1, cx } = slot;
  const path = usePathValue((builder) => {
    'worklet';
    const t = pop.value;
    const g = tilt.value;
    for (let i = 0; i < xs.length; i++) {
      const scale = popScale(t, pops[i] ?? 0);
      if (scale <= 0) continue;
      const x = xs[i] ?? 0;
      const y = ys[i] ?? 0;
      const r = (rs[i] ?? 1) * scale;
      const weight = weights[i] ?? 0;
      if (g === 0 || weight === 0) {
        builder.addCircle(x, y, r);
        continue;
      }
      builder.addCircle(sloshX(x, weight, g, x0, x1), sloshY(y, x, weight, g, cx, zeroY), r);
    }
  });
  return <Path path={path} color={colors.accent} opacity={opacity} />;
}

const styles = StyleSheet.create({
  header: {
    alignItems: 'center',
    marginBottom: spacing.lg,
  },
  saved: {
    ...type.moneyLarge,
    color: colors.text,
    fontVariant: ['tabular-nums'],
  },
  caption: {
    ...type.caption,
    color: colors.textMuted,
    marginTop: spacing.xs,
  },
  lineLabel: {
    ...type.caption,
    position: 'absolute',
    right: 0,
    width: LABEL_WIDTH - 8,
    color: colors.textMuted,
    fontSize: 11,
  },
  averageLabel: {
    color: colors.textFaint,
  },
  months: {
    height: 20,
    marginTop: spacing.sm,
  },
  month: {
    ...type.caption,
    position: 'absolute',
    width: 40,
    textAlign: 'center',
    color: colors.textFaint,
  },
  monthSelected: {
    color: colors.text,
    fontWeight: '600',
  },
});
