# PS5 14.42 — WebKit-to-HEN engagement report

- **Date:** 2026-12-24
- **Target:** retail PlayStation 5, firmware `26.08-14.42.00` (`AppleWebKit/605.1.15`), User's Guide WebView (`manuals.playstation.net`)
- **Console:** `<lan-ip>`; **host:** `<lan-ip>` (HTTPS `:443`, fake DNS `:53`)
- **Outcome:** full chain succeeded — kernel root credentials, kernel read/write, jitshm RWX, `elfldr.elf` executed, Payload Manager v0.6.6 fetched and launched; `nexHEN` v1.10 + kstuff payloads served under `/payloads/` for Payload Manager autoload.
- **Primary evidence:** `evidence/host-merged-20261224.log` (sha256 `7fa183a7f917e9f9aa12347b93576d1bc3ac46733bbeaf26544b708ef6a13dc4`), `evidence/14.42-success-20261224.md` (sha256 `a7f29fabc8dadd114ef2919bbc0f991788c6db689d51e169bab2ed205a546dac`)

## 1. Findings

### F1 — `CSSSegmentedFontFace::fontRanges` UAF is live on 14.42

- **Severity:** critical (initial arbitrary native code execution)
- **Affected asset:** `libSceNKWebKit.sprx`, `CSSSegmentedFontFace::fontRanges`; upstream CVE-2026-112651, fix `425cd4e565` absent on 14.42
- **Reproduction:** `FontFace.prototype.then` getter re-enters `fontRanges` during `measureText()` with new font sizes, forcing `m_cache` HashMap growth and freeing the `0x350` bucket array; an 828-character JS string reclaims the bucket as a controlled `FontRanges`.
- **Evidence:** `HANDOFF_BEGIN cf=0x0000001000278240` (seq 251), `HANDOFF_READY wrapper=0x000000100196f668|backing=0x0000001000278240` (seq 366), rid `rmy1vqkte-372c6d2532194a80`.
- **Impact:** WebContent arbitrary read/write and native ROP bootstrap.
- **Remediation:** apply upstream fix `425cd4e565`.

### F2 — FontRanges native handoff yields full arbitrary R/W and clean-return ROP

- **Severity:** critical
- **Affected asset:** WebContent process (`SceNKWebProcess`), `libSceNKWebKit.sprx` + `libkernel_web.sprx`
- **Reproduction:** calibrated heap -> fake `Font`/`GlyphPage`/Cairo cache-hit -> stack pivot -> clean-return ROP; 14.42 offsets in `userland/document/en/ps5/src/firmware/offsets/14.42.js` (sha256 `3adf7aa2…`, `calibrated: true`).
- **Evidence:** `✓ FontRanges: client buckets harvested` (seq 109), `✓ FontRanges: observer client found` (seq 168), `✓ FontRanges: native handoff ready` (seq 365).
- **Impact:** arbitrary memory access in WebContent and native syscall execution via `p12` parked-thread call engine.
- **Remediation:** CFI/shadow-stack enforcement, heap hardening.

### F3 — `/dev/dce`-class GPU-copy kernel write primitive on 14.42

- **Severity:** critical (userland → kernel)
- **Affected asset:** PS5 kernel (`FreeBSD`-derived), GPU DMA copy path and fd-table reclaim
- **Reproduction:** `p12fd-free-reclaim` lands fd-table payloads in GPU-shared pages; 7-page scan on 14.42 (`p12fd-scan-guard|fw=14.42|pages=7`, seq 967) finds 0x54–0x55 payload entries per page; forged pipe/fd operations give kernel read/write.
- **Evidence:** `p12proc-allproc|addr=0xffffffffc6299ea0|first=0xfffffe6d31078cf0|ok=1` (seq 1038); `p12esc2-root|va=0xffffffffc6b1b510|ptr=0xfffffe690c839fe0|ok=1` (seq 1070); `p12esc2-sdk-rw|val=expect=0x1122334455667788|ok=1` (seq 1207); `VERDICT P12FD_GPU_WRITE|...|jx=0x1122334455667788|jxOk=1` (seq 1225).
- **Impact:** root `ucred`, kernel read/write, jitshm RWX mapping, arbitrary ELF execution in kernel context.
- **Remediation:** validate GPU DMA source/destination ranges and fd-table memory against user-controlled pages; enforce kernel write protection.

### F4 — Arbitrary ELF execution via `elfldr` on `:9021`

- **Severity:** critical (persistent-per-boot homebrew execution)
- **Affected asset:** `elfldr.elf` (sha256 `64f883bd…`), served uncompressed as `application/octet-stream`
- **Reproduction:** top-level navigation to `http://127.0.0.1:9021/?uri=https://manuals.playstation.net/payloads/pldmgr_v0.6.6.elf` after elfldr binds `:9021`.
- **Evidence:** `[LOG] GET /elfldr.elf 200`; `p12esc2-elx-fetch|url=/elfldr.elf|status=200|len=394480|magic=7f454c46` (seq 1215); `p12esc2-elx-loaded|entry=0x2016b4788|bias=0x2016b0000|rwx=1` (seq 1217); `p12esc2-elx-ret|out=0` (seq 1224); `[LOG] GET /payloads/pldmgr_v0.6.6.elf 200`.
- **Impact:** Payload Manager v0.6.6 launched (web UI `:8084`), HEN loader reachable.
- **Remediation:** kernel-enforced ELF signature verification / secure boot chain.

## 2. Chain timeline (successful run)

Source: `evidence/host-merged-20261224.log`, rid `rmy1vqkte-372c6d2532194a80`, 1230 beacons (seq 1..1230).

| seq | beacon | meaning |
|---:|---|---|
| 109 | `✓ FontRanges: client buckets harvested` | UAF heap groom done |
| 168 | `✓ FontRanges: observer client found` | native handoff target |
| 251 | `HANDOFF_BEGIN cf=0x1000278240` | native stage entered |
| 365 | `✓ FontRanges: native handoff ready` | ROP/sandbox escape ready |
| 967 | `p12fd-scan-guard\|fw=14.42\|pages=7` | 14.42 scan cap active |
| 1008 / 1010 | `✓ jitshm: create` / `✓ jitshm: RWX alias` | RWX memory |
| 1035 | `p12fs-guard\|fw=14.42\|skip=1` | optional FS walk skipped |
| 1038 | `p12proc-allproc\|addr=0xffffffffc6299ea0\|ok=1` | 14.40-derived allproc offset valid on 14.42 |
| 1070 | `p12esc2-root\|ok=1` | root credentials |
| 1082 | `✓ jitshm: code execution proven` | native execution |
| 1182 | `p12esc2-elf-exec\|magic=0x1122334455667788\|ok=1` | ELF execution proven |
| 1207 | `p12esc2-sdk-rw\|ok=1` | kernel read/write proven |
| 1215 | `p12esc2-elx-fetch\|url=/elfldr.elf\|status=200\|len=394480` | elfldr loaded |
| 1217 | `p12esc2-elx-loaded\|entry=0x2016b4788\|rwx=1` | image mapped |
| 1224 | `p12esc2-elx-ret\|out=0` | elfldr clean return |
| 1228 | `=== Jailbreak complete — loading PS5 Payload Manager v0.6.6 now… ===` | autoload fired |
| 1230 | `FR-READ` | final heap diagnostic |

## 3. Payloads and HEN / kstuff status

| file | size | sha256 | support |
|---|---:|---|---|
| `userland/elfldr.elf` | 394480 | `64f883bd4270f5d265df0761913db550dbe9e8910169e2e637033ed954bebea5` | PS5 Payload SDK elfldr, `:9021` |
| `userland/payloads/nexHEN-PS5.elf` | 2108872 | `7ca88ac3bb30e45476188df820c33b652bb245baf06f8c910ea5a714c26e131b` | `ItsJokerZz/nexHEN` v1.10; PS5 "any with a kernel exploit"; served for Payload Manager autoload |
| `userland/payloads/kstuff.elf` | 2004280 | `9eaf97eb17fe570ae8d30d553ff4b980252304ee06826070a5c565245e20bdcf` | `EchoStretch/kstuff-ng` v1.05 official; 1.00–13.60, runtime firmware ID check |
| `userland/payloads/kstuff-1423.elf` | 2088928 | `92c9ee3ef134a5945c9f4ff21520cb38c12eef7625f49b30a301d1a5cb8f5b41` | community 14.23 kstuff-ng (`alias-1423`) |
| `userland/payloads/pldmgr_v0.6.6.elf` | 2845144 | `a8034055d6f9beaf4dffa4601d6505172579ab0c5f16874966f3bae89efce39f` | Payload Manager v0.6.6, verified up on console |

**14.42 kstuff:** no public ELF as of 2026-12-24. EchoStretch demonstrated `kstuff-ng 1.05` on 14.42 with FPKG on 2026-12-23 (credit `@Cryptosensei019`), but the build is private; official v1.05 refuses 14.42's firmware ID (`FPKG patch does not support system firmware 0x%08x`). `nexHEN` provides the HEN toolbox without kstuff; FPKG support awaits a public 14.42 kstuff build.

## 4. Failure surface and fixes applied

| run (rid) | symptom | cause | fix |
|---|---|---|---|
| `rmy1v8joi-…` | panic after `p12fs-open-uhid` (seq 1091) | optional `getdirentries` on `/user/home/<id>` | guard `p12fs` block on 14.42 (`p12fs-guard`) |
| `rmy1vjpu4-…` | `VERDICT P12FD_ENTRY_MISS` (seq 991) | free-reclaim `ftB=0\|clB=0` | reload retry (probabilistic reclaim) |
| `rmy1vlusf-…` | panic at `p12fd-pg15` (seq 1068) | 40 deeper GPU-copy pages with `pays=0` reading fault-prone memory | cap p12fd scan to 7 pages on 14.42 (`p12fd-scan-guard`) |
| `rmy1vmmkx-…` | `P12FD_ENTRY_MISS` | free-reclaim miss | reload retry |

## 5. Build and verification

- Host: `cd ~/ps5-14.42/userland && ./LAUNCH.sh <lan-ip>` (Python), or `node tools/host.js --ip <lan-ip> --root . --upstream <lan-ip>`.
- Self-test: `./scripts/selftest.sh` -> `SELFTEST PASS` (all JS `node --check`, `host.py` compile, krw-stage pin, live HTTPS 200 for all chain scripts and ELFs with `application/octet-stream` and real `Content-Length`, no gzip).
- Post-success UI: `src/main.js` clears the console to a blank white screen (`goWhite()`) before the top-level navigation to elfldr; `document/en/ps5/white.html` is the standalone pure-white page.

## 6. Detection mirror (Class E)

| technique | telemetry | invariant / catching control |
|---|---|---|
| FontFace `then` re-entrancy + `m_cache` rehash | WebContent heap allocation spike around `measureText` + rapid `FontFace.loaded` resolution | CFI on `FontRanges` vtable; validate `m_cache` bucket lifetime under re-entrancy |
| GPU DMA copy / fd-table forgery | unexpected DMA writes into user-shared pages from WebContent; fd-table entries with kernel-space `f_cred` | DMA IOMMU isolation between WebContent and GPU; kernel page-table write protection |
| jitshm RWX + unsigned ELF from `127.0.0.1:9021` | `jitshm_create` + `jitshm_alias` with RWX from WebContent, followed by HTTP GET `/elfldr.elf` | restrict `jitshm_create` to signed/system callers; audit loopback ELF fetches from sandboxed processes |
