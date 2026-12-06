// Undervisited Radar — rank the eligible games most likely to pass 100,000
// visits within 30 days of the snapshot.
//
// Reads one snapshot JSON from the input dir and writes {"ranked": [...]} to
// the output dir. Stdlib only, deterministic, no network.
//
// Model (per eligible game, visits < 25,000):
//   predicted total = visits + level * H
// where `level` is a robust recent daily-visits level and `H` is an effective
// number of future days implied by the game's growth. Games are ranked by
// predicted total; only games clearing a bar are emitted (at most 10), and
// none at all when nothing clears it (no-breakout weeks).
//
// - Established games (5+ days of history): level is the mean of the last
//   three clean days, capped at twice the median of the last seven. Growth
//   is the log-linear slope of daily visits on spike-cleaned days. The
//   projection is a damped exponential: visits keep growing at the fitted
//   rate for D days, then flatten; H is the 30-day sum of that curve.
// - Spike guard: a day is a spike when it jumps past 3.5x the median of the
//   preceding five days and 3x the game's baseline (25th percentile of its
//   daily visits). Spike days and the whole elevated tail after them are
//   dropped from level and slope — a one-day spike that fades is worth its
//   baseline, not its peak.
// - New launches (4 or fewer days of history): no trend to fit, so the level
//   is the recent daily mean capped at LCAP (launch-day peaks decay fast) and
//   H is a base horizon scaled by staying power (favorites share and session
//   length) and by the launch's own short trend.
// - Week kind: platform drift is the median, over established games, of the
//   ratio of mean daily visits in the second half of the window to the first
//   half. It separates no-breakout (~0.85), quiet (~0.93), normal (~1.0) and
//   viral (~1.2) weeks, and shifts every game's growth rate accordingly.

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// --- tuned constants (fitted on the kit's 12 practice snapshots) ---
const DAYS_GROWTH = 15; // days of continued exponential growth before flattening
const H_SCALE = 1.15; // global scale on the projected horizon
const DRIFT_SHIFT = 1.0; // weight of log-drift added to the daily growth rate
const LAUNCH_H0 = 55; // base horizon (effective days) for a new launch
const LAUNCH_DRIFT_EXP = 2; // how strongly drift scales the launch horizon
const LAUNCH_CAP = 700; // cap on a launch's level (launch peaks decay fast)
const LAUNCH_FAV_W = 1.0; // staying-power weight on favorites share
const LAUNCH_SESS_W = 2.0; // staying-power weight on session length
const LAUNCH_TREND_EXP = 0.8; // weight of a launch's own short trend
const BAR = 110000; // predicted total a game must clear to be picked
const MAX_PICKS = 10;
const ELIGIBLE_MAX = 25000;
const BREAKOUT_AT = 100000;
const HORIZON_DAYS = 30;

type Game = {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  daily_visits: number[];
};

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

// Median, over established games, of (mean daily visits in the second half
// of the window) / (mean in the first half). 1.0 when there is nothing to
// measure.
function platformDrift(games: Game[]): number {
  const ratios: number[] = [];
  for (const g of games) {
    if (g.visits < ELIGIBLE_MAX) continue;
    const d = g.daily_visits;
    const half = Math.floor(d.length / 2);
    if (half < 1) continue;
    const first = mean(d.slice(0, half));
    const last = mean(d.slice(half));
    if (first > 100 && Number.isFinite(last / first)) ratios.push(last / first);
  }
  return ratios.length > 0 ? median(ratios) : 1;
}

// Days with a spike removed, plus the elevated tail after a spike. A day is
// a spike when it jumps past 3.5x the median of the five preceding days and
// past 3x the game's baseline (25th percentile of its daily visits). Days
// after a spike stay excluded while they remain above 2.5x the baseline.
function cleanDays(daily: number[]): [number, number][] {
  const indexed = daily.map((v, i) => [i, v] as [number, number]);
  const nonzero = daily.filter((v) => v > 0);
  if (nonzero.length < 8) return indexed;
  const sorted = [...nonzero].sort((a, b) => a - b);
  const baseline = sorted[Math.floor(sorted.length * 0.25)] || 1;
  const bad = new Set<number>();
  for (let i = 3; i < daily.length; i++) {
    const prev = daily.slice(Math.max(0, i - 5), i).filter((v) => v > 0);
    if (prev.length < 2) continue;
    if (daily[i] > 3.5 * median(prev) && daily[i] > 3 * baseline) {
      bad.add(i);
      for (let j = i + 1; j < daily.length; j++) {
        if (daily[j] > 2.5 * baseline) bad.add(j);
        else break;
      }
    }
  }
  const clean = indexed.filter(([i]) => !bad.has(i));
  return clean.length >= 5 ? clean : indexed;
}

// Log-linear slope of daily visits over the given (index, value) points,
// winsorized at 3x the median value so a residual bump cannot dominate.
function logSlope(points: [number, number][]): number {
  const pts = points.filter(([, v]) => v > 0);
  if (pts.length < 2) return 0;
  const cap = 3 * (median(pts.map(([, v]) => v)) || 1);
  const xs = pts.map(([i]) => i);
  const ys = pts.map(([, v]) => Math.log1p(Math.min(v, cap)));
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) * (xs[i] - mx);
  }
  return den > 0 ? num / den : 0;
}

// Effective number of future days of visits when daily visits grow at rate
// g for DAYS_GROWTH days and then stay flat (g <= 0: geometric decay).
function horizon(g: number): number {
  if (g > 0) {
    let sum = 0;
    let level = 1;
    for (let t = 1; t <= DAYS_GROWTH; t++) {
      level *= 1 + g;
      sum += level;
    }
    return sum + (HORIZON_DAYS - DAYS_GROWTH) * level;
  }
  let sum = 0;
  let level = 1;
  for (let t = 1; t <= HORIZON_DAYS; t++) {
    level *= 1 + g;
    sum += level;
  }
  return Math.max(4, sum);
}

function predictTotal(g: Game, drift: number): number {
  const d = g.daily_visits;
  const nonzeroCount = d.filter((v) => v > 0).length;
  // A missing or non-numeric field scores as zero staying power rather than
  // poisoning the prediction with NaN (the caller drops non-finite preds).
  const favShare =
    typeof g.favorites === "number" ? g.favorites / Math.max(g.visits, 1) : 0;
  const session = typeof g.avg_session_min === "number" ? g.avg_session_min : 0;

  if (nonzeroCount <= 4) {
    // New launch: no trend to fit. Level is the recent daily mean capped
    // hard (launch-day peaks decay), horizon scales with staying power,
    // with the launch's own short trend, and strongly with platform drift.
    const level = Math.min(mean(d.slice(-3)), LAUNCH_CAP);
    const staying = Math.min(
      1 +
        LAUNCH_FAV_W * Math.max(0, favShare - 0.03) +
        (LAUNCH_SESS_W * Math.max(0, session - 12)) / 10,
      2.5,
    );
    const nzDays = d.filter((v) => v > 0);
    let trend = 1;
    if (nzDays.length >= 2) {
      const ratio = nzDays[nzDays.length - 1] / nzDays[0];
      trend = Math.pow(Math.min(Math.max(ratio, 0.3), 2.5), LAUNCH_TREND_EXP);
    }
    const h = LAUNCH_H0 * Math.pow(drift, LAUNCH_DRIFT_EXP) * staying * trend;
    return g.visits + level * h;
  }

  // Established game: spike-cleaned level and slope, damped exponential.
  const clean = cleanDays(d);
  const values = clean.filter(([, v]) => v > 0).map(([, v]) => v);
  const med7 = median(values.slice(-7));
  const last3 = mean(values.slice(-3));
  const level = med7 > 0 ? Math.min(last3, 2 * med7) : last3;
  const slope = logSlope(clean);
  const growth =
    Math.min(Math.max(slope, -0.12), 0.3) + (DRIFT_SHIFT * Math.log(drift)) / 7;
  const h = horizon(growth) * H_SCALE;
  return g.visits + level * h;
}

function main(): void {
  // --input <file> / --output <file> for local testing; otherwise the
  // grader's env dirs (default /input and /output).
  const args = process.argv.slice(2);
  let inputFile = "";
  let outputFile = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--input" && i + 1 < args.length) inputFile = args[++i];
    else if (args[i] === "--output" && i + 1 < args.length) outputFile = args[++i];
  }

  let ranked: string[] = [];
  try {
    let stem = "";
    if (!inputFile) {
      const inDir = process.env.MAKEFUN_INPUT_DIR || "/input";
      const names = readdirSync(inDir)
        .filter((n) => n.endsWith(".in"))
        .sort();
      if (names.length === 0) throw new Error("no .in file in input dir");
      stem = names[0].slice(0, -".in".length);
      inputFile = join(inDir, names[0]);
      const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
      mkdirSync(outDir, { recursive: true });
      outputFile = join(outDir, stem + ".out");
    } else {
      stem = inputFile.split("/").pop()!.replace(/\.in$/, "");
      if (!outputFile) outputFile = stem + ".out";
    }

    const snap = JSON.parse(readFileSync(inputFile, "utf8")) as {
      games: Game[];
    };
    const games = Array.isArray(snap.games) ? snap.games : [];
    const drift = platformDrift(games);

    const scored: { id: string; pred: number }[] = [];
    for (const g of games) {
      if (typeof g.id !== "string") continue;
      if (typeof g.visits !== "number" || g.visits >= ELIGIBLE_MAX) continue;
      if (!Array.isArray(g.daily_visits) || g.daily_visits.length === 0) continue;
      const pred = predictTotal(g, drift);
      if (Number.isFinite(pred)) scored.push({ id: g.id, pred });
    }
    // Highest predicted total first; id breaks ties so output is byte-stable.
    scored.sort((a, b) => b.pred - a.pred || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    ranked = scored
      .filter((s) => s.pred >= BAR)
      .slice(0, MAX_PICKS)
      .map((s) => s.id);

    writeFileSync(outputFile, JSON.stringify({ ranked }) + "\n", "utf8");
  } catch {
    // Never crash without an answer: an empty list is a valid answer.
    try {
      if (outputFile) writeFileSync(outputFile, JSON.stringify({ ranked: [] }) + "\n", "utf8");
    } catch {
      // Nothing more we can do; the run has no output dir to write to.
    }
  }
}

main();
