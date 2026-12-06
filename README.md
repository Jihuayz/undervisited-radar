# Undervisited Radar

A Node.js (TypeScript, stdlib only) forecaster for the make.fun competition
"Undervisited Radar: Rank the Next Roblox Breakout".

It reads one snapshot JSON of Roblox game records and writes a ranked list of
at most 10 eligible game ids (visits < 25,000) most likely to pass 100,000
visits within the 30 days after the snapshot.

## Run

The grader runs:

```
node main.ts
```

with `MAKEFUN_INPUT_DIR` (default `/input`) holding exactly one `<id>.in` file
and `MAKEFUN_OUTPUT_DIR` (default `/output`) to receive `<id>.out`.

For local testing the same paths can be given explicitly:

```
node main.ts --input examples/p01.in --output /tmp/p01.out
```

No network access, no dependencies, deterministic output, well inside the
2-second cap (pure arithmetic over ~300 games).

## Model

Each eligible game is scored by a **predicted 30-day total**
`visits + level * H`, where `level` is a robust recent daily-visits level and
`H` is an effective number of days of future visits implied by the game's
growth. Games are ranked by predicted total, and only games whose predicted
total clears a bar are emitted (at most 10); if none clears it, the answer is
an empty list — that is how no-breakout weeks are handled.

- **Established games (5+ days of history).** Level is the mean of the last
  three clean days, capped at twice the median of the last seven. Growth is
  the log-linear slope of daily visits, fitted on spike-cleaned days. The
  projection is a damped exponential: daily visits keep growing at the fitted
  rate for about `D` days, then flatten — `H` is the 30-day sum of that curve
  (a flat game gets `H = 30`, a 15%/day grower gets `H` well over 100).
- **Spike guard.** A day is a spike when it jumps to more than 3.5x the
  median of the preceding five days and more than 3x the game's baseline
  (25th percentile of its daily visits). Spike days and the whole elevated
  tail after them are excluded from level and slope: a one-day spike that
  fades is worth its baseline, not its peak.
- **New launches (4 or fewer days of history).** There is no trend to fit, so
  the level is the recent daily mean capped at `LCAP` (launch-day peaks decay
  fast — very high launch levels break out less often than moderate ones) and
  `H` is a base horizon scaled by staying power (favorites share and session
  length, both noisy signals of whether players stick around) and by the
  launch's own short trend (rising launches break out far more than falling
  ones).
- **Week kind.** The platform drift is estimated as the median, over
  established games, of (mean daily visits in the second half of the window)
  / (mean in the first half). It cleanly separates no-breakout weeks (~0.85),
  quiet weeks (~0.93), normal weeks (~1.0) and viral weeks (~1.2). Drift
  shifts every game's growth rate up or down and scales the launch horizon,
  so the same game is projected much stronger in a viral week than in a
  quiet one. It also self-calibrates how many picks are emitted: viral weeks
  put many games over the bar (up to 10 picks), quiet weeks only a few, and
  no-breakout weeks none at all.

## Validation

Tuned on the kit's 12 practice snapshots (1200-combination random search plus
coordinate refinement; the chosen point sits on a broad plateau, not a
knife-edge). Verified with the kit's own checker — all 13 public examples
pass (ex1 needs 1.0, the rest 0.4):

| case | score | case | score | case | score |
| ---- | ----- | ---- | ----- | ---- | ----- |
| ex1  | 1.000 | p05  | 0.494 | p09  | 0.669 |
| p01  | 0.613 | p06  | 0.586 | p10  | 1.000 |
| p02  | 1.000 | p07  | 0.697 | p11  | 1.000 |
| p03  | 0.765 | p08  | 0.763 | p12  | 1.000 |
| p04  | 0.509 |      |       |      |       |

Mean 0.777, 13/13 pass. The three no-breakout weeks (p10–p12) correctly
produce empty lists; the loudest game in each stays just under the 110,000
bar (96k–104k predicted).

Final constants: growth window `D = 15` days, horizon scale 1.15, drift
shift 1.0, launch horizon 55 days, launch drift exponent 2, launch level cap
700, favorites weight 1.0, session weight 2.0, launch trend exponent 0.8,
pick bar 110,000.

Timing: about 0.3 s of CPU per case including Node startup (measured on a
heavily loaded machine, where wall time is dominated by CPU contention, not
by this program), far inside the 2-second cap. Output is byte-identical
across runs (deterministic sort with id tie-break, no randomness, no clock).

## License

MIT — see LICENSE.
