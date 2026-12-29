# Credits and attribution

Everything in this repo that is not original work is credited below. Upstream docs are
filed with their original authorship intact (`docs/14.00-14.23-upstream-zigzagboi1/`,
`docs/upstream-readmes/`). No firmware binaries, payload ELFs or third-party source
trees are redistributed here — pins/links only.

## This repository

- **9ssault / assault** — compilation of this research repo; 14.42 work in `docs/14.42/`
  (chain integration, kernel data-segment/HV recon notes, wh-widgets 14.42 rebuild,
  payload port scripts in `scripts/`, research log).

## 14.00–14.23 upstream research (captured snapshot)

Source: [ZigZagBoi1/V14.00-v14.23-Research](https://github.com/ZigZagBoi1/V14.00-v14.23-Research),
top-level documents filed under `docs/14.00-14.23-upstream-zigzagboi1/` with its LICENSE.

- **ZigZagBoi1** — project lead ([@ZigZagBoi1](https://github.com/ZigZagBoi1))
- **Rithik Janarthanan** ([@ng643](https://github.com/ng643)) — WebKit fingerprint, capability map, crash oracle
- **4TheDoctor** ([@4TheDoctor](https://github.com/4TheDoctor))
- **Portablelle** ([@Portablelle](https://github.com/Portablelle)) — p161 blob fix, 81400 false-positive retraction
- **Unkown607** ([@Unkown607](https://github.com/Unkown607)) — PRs #9, #31, #34-35, #58
- **cobrajet302gt** ([@cobrajet302gt](https://github.com/cobrajet302gt))
- **kaydzer0305-png** ([@kaydzer0305-png](https://github.com/kaydzer0305-png))
- **pastawithpesto** ([@pastawithpesto](https://github.com/pastawithpesto)) — upstream WebKit research
- **wsjardijn** ([@wsjardijn](https://github.com/wsjardijn))
- **Arjun Dhir** ([@ArjunD717](https://github.com/ArjunD717)) — send_probe parity, Lua syntax gate, AIO retraction
- **Rajkamal** ([@jsrkamal2002](https://github.com/jsrkamal2002)) — parse_beacons, boundary fixes, sysent contracts
- **sanechkin79** ([@sanechkin79](https://github.com/sanechkin79)) — retail 14.00 datapoints
- **Guilherme Athayde** ([@guiathayde](https://github.com/guiathayde)) — collision-capture path fix
- **hex0x42424242** ([@hex0x42424242](https://github.com/hex0x42424242)) — offline bench, EVFILT-15 lead, sys622 probe

## Userland chains the 14.42 research builds on

- **ElNino** (BreadJS/elnino, merged pin `c326be5`) — **BreadJS, Ascend & GK1899** (authors);
  **SSN / Jaden Miller** — userland R/W; **TFujiwara**, **discodrew**, **UnknownLabs** community;
  PR credit **n13ldo**. GPLv3 (see upstream LICENSE).
- **Galberik 2.0 / musquid-krw userland** — previous chain and retail-measured 14.42 offsets
  cross-check (MIT). Filed upstream README under `docs/upstream-readmes/galberik-musquid/`.
- **`krw_stage_1440.js`** (`scripts/`) — kernel R/W stage for PS5 14.23/14.40 on the ProbeCore,
  by **Jordy** ([@jordyidk](https://github.com/jordyidk), [slopkit](https://github.com/jordyidk/slopkit)).
  Filed byte-identical, sha256 `abe03ededc086781f08b74da15fc14fc633bc505bcf667ccb66daeb4cdc00025`
  (390018 bytes).

## Payloads and tools referenced (not redistributed)

- **elfldr + Payload Manager (pldmgr v0.6.6)** — via ElNino chain
- **nexHEN v1.10** — ItsJokerZz/nexHEN
- **kstuff-ng v1.05** — EchoStretch/kstuff-ng; 14.42 demo credited to @Cryptosensei019 (private build);
  kstuff-1423 community build — gringoestrangeiro/elaborto
- **OpenLeonidaMenu** — jamesst20/OpenLeonidaMenu (`leonida-menu` @ `64ec84b`, v0.5.0); 14.42 testing notes in `docs/14.42/evidence/`
- **ps5-discord-ng** — geodox/ps5-discord-ng (MIT); 14.42 port attempt notes in `docs/14.42/`
- **ps5-payload-sdk** — upstream SDK; 14.42 crt patch authored for this research (`scripts/kernel-1442.patch`)
- **wh-widgets** — upstream release 26.12.22a-beta; 14.42 rebuild notes in `docs/14.42/evidence/14.42-wh-widgets.md`
- **ftpsrv** — drakmor fork (self-decryption route used for module dumps)
- **ps5debug / ps5debug-NG** — console read/debug tooling used for dumps and tests
- **Byepervisor-Reborn / ps5-hv-bypass-porting** — hypervisor porting references in `docs/14.42/kernel/HV-1442-PORT.md`
- **garlic-savemgr, Spotless (incl. PR #17)** — payloads ported/tested on 14.42, notes in `docs/14.42/PROJECT_MEMORY.md`

## Disclaimer

Research and educational documentation. Not affiliated with Sony Interactive Entertainment,
SCE, RPCS3, or any upstream project above. Firmware is a trademark of its respective owner.
