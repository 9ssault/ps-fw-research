# f-suite verdict — PS5 14.42 (full pass, beacons live)
Source: evidence/host-fsuite-rerun.log (2026-12-19, suite chained f3→f10→f1→f2 end-to-end)

| page | arm | verdict |
|---|---|---|
| f3 canvas-discriminator | r1 wrapper entry | **PATCHED** — getter=1, inner=outer=same=true, no distinct wrapper |
| f4 canvas-doublefree | double-free→ArrayBuffer, spray 200 | all arms survived, ALIAS NONE |
| f5 canvas-infoleak | A pixel readback / C grad-pattern / D toDataURL / E | all survived, aliases → spray[-1] sentinel (no match) |
| f6 canvas-leak3 | all phases | survived, ALIAS NONE ×4 |
| f7 canvas-bmr | getContext('bmr')=null, webgl=null | no BMR context on 14.42; 2d shared-state confirmed (ctx2.lw=9999) — not a bug, spec |
| f8 canvas-intermid | all phases | survived, complete |
| f9 canvas-statestack | all phases | survived, complete |
| f10 apng-two-arm | CTL + A1a/A1b/A1c/A2 | groomed+freed, A2 fields intact {lw:9001.5,ml:10,ga:1}, ALIAS NONE |
| f1 base-magic | RES-n2 / L1 / L2 | 0x0, 0x0, NOLEAK |
| f2 slots-gadgets | RVA source | NEEDRVA ×12 → HALT-5 (no RVA on 14.42) |

## Verdict
The 14.00-derivation f-suite is **dead on 14.42 at three independent levels**:
1. entry patched (f3), 2. zero alias/leak across f4-f10 (all survived, all ALIAS NONE),
3. no RVA source for f2. No crash ever produced. The working 14.42 private webkit
primitive is a different bug class — not canvas, not this entry path.
Corollary: index.html's probe730 hang on 14.42 is consistent — it rides the patched entry.
