# PS5 Firmware Research — 14.00 to 14.42

Research notes, reports and scripts for PlayStation 5 firmware, collected in one place.
Companion to [PS5SX3](https://github.com/9ssault/PS5SX3). All credits and attributions
live in [CREDITS.md](CREDITS.md) — nothing here is claimed as original where it isn't.

## Contents

### `docs/14.42/`
Own 14.42 research from the `ps5-14.42` workspace:

- `PROJECT_MEMORY.md` — dated research log (verified results, incidents, next steps)
- `REPORT.md` / `report.md` — full technical reports
- `evidence/` — per-run evidence notes: retail 14.42 full-chain success (2026-12-24),
  GPU scan/dump diagnostics, hypervisor probes, wh-widgets, OpenLeonida menu port,
  module dumps, cloud-gaming notes
- `kernel/` — `KERNEL-14.42.md` (kernel data layout, pager table, XOM findings),
  `HV-1442-PORT.md` (hypervisor port notes)
- `README.md` — merged userland chain readme (sources and pins)

### `docs/14.00-14.23-upstream-zigzagboi1/`
Top-level documents of the captured upstream research snapshot
[ZigZagBoi1/V14.00-v14.23-Research](https://github.com/ZigZagBoi1/V14.00-v14.23-Research)
(14.00 kernel R/W milestone, jailbreak chain status, changelog, contributors).
Filed for reference with original credits intact — see CREDITS.md.

### `docs/upstream-readmes/`
READMEs of the upstream chains this research builds on:
ElNino (`elnino/`) and Galberik/musquid userland (`galberik-musquid/`).

### `scripts/`
- `krw_stage_1440.js` — kernel R/W stage for 14.23/14.40 on the ProbeCore, by Jordy ([@jordyidk](https://github.com/jordyidk)); byte-identical, sha256 `abe03ede…`
- `dns.py`, `fakedns.py`, `selftest.sh` — host/DNS helpers and userland self-test
- `port_leonida_1442.py`, `port_discord_1442.py`, `stress_openleonida.py` — 14.42 payload porting/test scripts
- `kernel-1442.patch` — ps5-payload-sdk 14.42 crt patch

## Scope / exclusions

Text research only. **Not included:** firmware binaries/PUPs, decrypted module dumps,
payload ELFs, kernel images, capture logs/pcaps, or third-party source trees — those stay
in their upstream projects (pins and links in the docs and CREDITS.md). LAN addresses in
copied notes are redacted to `<lan-ip>`.

## Highlight

**2026-12-24 — full chain on retail 14.42:** WebKit FontRanges UAF → arbitrary R/W →
native kernel R/W → elfldr → Payload Manager v0.6.6 autoload. Evidence:
`docs/14.42/evidence/14.42-success-20261224.md`.

See [CREDITS.md](CREDITS.md).
