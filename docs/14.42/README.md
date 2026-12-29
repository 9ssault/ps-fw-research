# PS5 Userland — merged Galberik 2.0 / ElNino c326be5 + 14.40/14.42 kernel RW stage

Userland-only WebKit FontRanges UAF chain plus the native kernel bootstrap and
Payload Manager autoload, serving firmware `13.60` through `14.42`.

## Sources and pins

| Source | Pin | Where it landed |
|---|---|---|
| BreadJS/elnino `c326be5ad87724737ba687ec0beee4270e64b0a1` (merge PR #39, 2026-12-24T17:18:05Z) | patch `5285884d…` | `document/en/ps5/`, `tools/host.js`, `elfldr.elf`, `payloads/pldmgr_v0.6.6.elf`, `LICENSE.elnino-gplv3` |
| `krw_stage_1440.js` (kernel RW stage for 14.23/14.40 on the ProbeCore) | `abe03ededc086781f08b74da15fc14fc633bc505bcf667ccb66daeb4cdc00025` (390018 bytes) | `document/en/ps5/src/native/krw_stage_1440.js` (byte-identical) |
| Galberik 2.0 (previous userland chain, 14.42 measured offsets) | filed whole | `legacy/ps5.galberik-2.0/`, `legacy/README.galberik-2.0.md`, `LICENSE` (MIT) |

The commit's three patches applied here:
- `d53b08f` — 14.40 offsets/calibration, native chain support, `arw.js` heap
  ceiling `0x1080000000`, `fontranges-entry.js` 14.40 RVAs, `boot.fast.js` fake
  client WeakPtrImpl + GOT/longjmp/mprotect slots.
- `6047542` — elfldr + Payload Manager v0.6.6 updated for 14.40.
- `5a3e50c` — `tools/host.js` local DNS + HTTPS host helper.
Plus `eb72762` — Payload Manager autoload over `http://127.0.0.1:9021/?uri=`.
`379cc72` (GPLv3 LICENSE) is filed as `LICENSE.elnino-gplv3`; the original
Galberik MIT `LICENSE` stays in force for this bundle.

## HEN and kstuff payloads

All payloads are served uncompressed as `application/octet-stream` from `payloads/`, with their real `Content-Length`. `src/main.js` auto-loads `pldmgr_v0.6.6.elf` through elfldr's `http://127.0.0.1:9021/?uri=` endpoint right after the chain completes; `nexHEN-PS5.elf`, `kstuff.elf` and `kstuff-1423.elf` are served for adding to Payload Manager's autoload list.

| file | size | sha256 | source / support |
|---|---:|---|---|
| `payloads/nexHEN-PS5.elf` | 2108872 | `7ca88ac3bb30e45476188df820c33b652bb245baf06f8c910ea5a714c26e131b` | `ItsJokerZz/nexHEN` v1.10 release (digest verified); PS5 "any with a kernel exploit"; toolbox, Debug Settings, plugin/payload loader; FPKG features rely on kstuff |
| `payloads/kstuff.elf` | 2004280 | `9eaf97eb17fe570ae8d30d553ff4b980252304ee06826070a5c565245e20bdcf` | `EchoStretch/kstuff-ng` v1.05 release (`kstuff.elf.sha256` verified); declares 1.00–13.60 and checks firmware ID at runtime |
| `payloads/kstuff-1423.elf` | 2088928 | `92c9ee3ef134a5945c9f4ff21520cb38c12eef7625f49b30a301d1a5cb8f5b41` | community 14.23 kstuff-ng (`gringoestrangeiro/elaborto`), `alias-1423` FPKG path; 14.23-specific |
| `payloads/pldmgr_v0.6.6.elf` | 2845144 | `a8034055d6f9beaf4dffa4601d6505172579ab0c5f16874966f3bae89efce39f` | `BreadJS/elnino` commit `c326be5` |

**14.42 kstuff status (2026-12-24):** EchoStretch demonstrated `kstuff-ng 1.05` on 14.42 with full FPKG support on 2026-12-23 (credit @Cryptosensei019), but that adapted build is private and unreleased. The official public v1.05 declares 1.00–13.60 and will refuse the 14.42 firmware ID (`FPKG patch does not support system firmware 0x%08x`). No public 14.42 kstuff ELF exists yet. Loading `nexHEN-PS5.elf` works without kstuff for the HEN toolbox; FPKG/homebrew-signed loading requires a 14.42 kstuff build once released.

## 14.42 profile

`src/firmware/offsets/14.42.js` and `src/firmware/calibration/14.42.js` were
derived from the measured 14.40 profile, cross-checked against all 20 shared
ROP/GOT/vtable values in `legacy/ps5.galberik-2.0/src/chain/profiles.js`, and
confirmed end-to-end on retail 14.42 (`evidence/14.42-success-20261224.md`):
`p12proc-allproc|ok=1`, root creds, kernel RW, jitshm RWX, elfldr executed
cleanly, Payload Manager v0.6.6 fetched and launched. `boot.fast.js` and
`fontranges-entry.js` treat `14.42` in the `14.40` firmware family, and
`boot.fast.js` caps the p12fd GPU-copy scan to 7 pages and skips the optional
p12fs directory walk on 14.42.

## Kernel RW stage contract

`src/native/krw_stage_1440.js` exports `window.WK1423KrwStage` (`run`,
`imageStart`, `plan`, `pagesOf`, `writeRanges`, `clobberedPages`, `pteAddress`,
`flagAddress`, `floodLike`, `UCRED`, `KSYM`, `ptHelpers`) and is inert until
`run(proven, options, onStep)` is called. It is loaded by `src/main.js` after
`fontranges-entry.js`; `src/native/krw-loader.js` exposes
`runKrwStage1440(proven, options, onStep)` and `krwStage1440Status()`.

The stage consumes a `proven` context opened by `window.WK1423ProbeCore.open()`.
The ProbeCore companion module is **not** included in either source; the loader
checks for `WK1423ProbeCore.open` and for `proven.firmware`/`proven.pid` and
throws `KRW-PROBECORE-MISSING` or `KRW-PROVEN-MISSING` with the exact required
member list instead of guessing kernel addresses. Fulfilling that dependency
means supplying the ProbeCore module built against the `/dev/dce` record layout
(`DCE_PATH`, `DCE_RECORD`, `CMD_HANDLE`, `OFF`, `SYS`, `UC`) and live `pid`.

## Launch

Python host (primary, root privileges for :443 and udp/:53):

```sh
cd ~/ps5-14.42/userland
./LAUNCH.sh <lan-ip>
```

Node host helper from commit `5a3e50c` (alternative, same cert and document root):

```sh
cd ~/ps5-14.42/userland
node tools/host.js --ip <lan-ip> --root . --upstream <lan-ip>
```

Both send `Cache-Control: no-store`, serve `.elf` as `application/octet-stream`
with the real `Content-Length` and no gzip (elfldr's `sceHttp` fetch requires
raw bytes), and map `/document/<locale>/ps5/*` to `document/en/ps5/*`.

Console DNS primary = host IP, secondary = `0.0.0.0`; User's Guide accepts the
local certificate once. After the native chain brings up elfldr on
`127.0.0.1:9021`, `src/main.js` navigates to
`http://127.0.0.1:9021/?uri=https://<location.host>/payloads/pldmgr_v0.6.6.elf`
to auto-load Payload Manager v0.6.6; configure `nexHEN-PS5.elf` in its autoload list.

## Self-test

```sh
find userland/document/en/ps5 -name '*.js' -exec node --check {} +
node --check userland/tools/host.js
python3 -m py_compile userland/host.py
```

## White page and report

On success `src/main.js` calls `goWhite()` — strips the console UI and styles to a blank white screen before the top-level navigation to elfldr (whose empty `text/plain` response is white). `document/en/ps5/white.html` is the standalone pure-white page. The full engagement write-up with findings, beacon timeline, payload hashes, failure surface and detection mirror is in `~/ps5-14.42/report.md`.

## Failure table

| symptom | cause | fix |
|---|---|---|
| `KRW-PROBECORE-MISSING` | `WK1423ProbeCore` companion module not loaded | load the ProbeCore module before calling `runKrwStage1440` |
| `KRW-PROVEN-MISSING` | no live `firmware`/`pid` in `proven` | pass the ProbeCore-opened proven context |
| `404 /payloads/pldmgr_v0.6.6.elf` | node host run from wrong `--root` | pass `--root ~/ps5-14.42/userland` |
| corrupt/truncated pldmgr download | gzip applied by a CDN | serve from this host (`https://<location.host>/payloads/...`), no CDN |
| 14.42 reports `offsets: placeholder values` | native-only 14.42 offsets derived from 14.40 | confirm the four native fields on retail 14.42 and flip `calibrated: true` |
