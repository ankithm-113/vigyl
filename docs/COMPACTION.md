# Context compaction

Long command output, logs and evidence are compacted before they reach a
model, so it sees the lines that matter instead of whichever end happened to
fit. On by default (`context.compaction`).

## Where it applies

| Place | Before | Now, when the text is over the budget |
|---|---|---|
| Self-heal patch request | the last `self_heal.context_lines` (80) lines | the same number of lines, compacted from the whole retained output (500 lines) |
| Self-heal classification | the last 80 lines only | the same; and only if they hold no recognisable error, the compacted whole output is classified instead |
| Log analyzer prompt | the newest lines up to 120,000 characters | compacted to 120,000 characters |
| Investigate check output | the first 4,000 characters | compacted to 4,000 characters, keeping lines that name the incident's words |
| Investigate log evidence | the first 6,000 characters | compacted to 6,000 characters |

Text within the budget reaches the model exactly as before: compaction only
acts where the old code would have cut.

## What is kept and dropped

Kept, exactly as printed, in this order when space is short:

1. the last lines (half the budget for self-heal, 30 elsewhere, 100 for logs);
2. every line a monitor classification rule matches (the error lines);
3. stack frames and `file:line` references inside the workspace;
4. the first 10 lines;
5. lines that share a word with the request or incident.

Dropped: blank lines, progress bars and spinners, and repeats. A repeated
line is kept once, followed by `[vigyl: the line above came N more times]`
(lines that differ only in digits count as repeats; an error line folds only
into an exact copy of itself). Every gap is marked in place as
`[vigyl: N lines dropped]`, and the last line says what was dropped and why.

## Measured

`self-heal` fix rate on the sandbox fixtures with gpt-4o-mini, compaction off
(last 80 lines) and on, with the plain output and with 150 lines of cleanup
output printed after the error (2 runs each, 2026-12-25):

| Fixture | Plain, last 80 | Plain, compacted | Long, last 80 | Long, compacted |
|---|---|---|---|---|
| `sum.js` subtracts (assertion) | 2/2 | 2/2 | 0/2 (no patch offered) | 2/2 |
| `cart/tax.js` rate of 10 (assertion) | 2/2 | 2/2 | 0/2 | 2/2 |
| `ts/src/greet.ts` type error (tsc) | 2/2 | 2/2 | 0/2 | 2/2 |

Plain output is under the budget, so the model got the same text both ways.
With the long output the last 80 lines held only cleanup lines: nothing to
classify, no file to read, no patch. Compacted, the error and its frame were
kept and each fixture was fixed on the first patch.
