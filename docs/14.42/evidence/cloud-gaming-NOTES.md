# Cloud gaming on PS5 14.42 — 2026-12-25

## Installed + live-tested (PS5 14.42, ShadowMountPlus directory homebrew)

### PSBox Cloud Gaming v1.9.9 (Xbox Cloud Gaming) — WORKS
- Source: https://github.com/RafaelNGP/psbox-cloud-gaming release v1.9.9
- Package: PPSA99810.zip, 90,924,819 B, sha256 1f74e85fa6471dd3fb63284a2283c6a12ab38e91545ac7c4243c1c7e4e1b3d0e
  (matches release .sha256). Unzipped 143,603,745 B / 1116 files -> /data/homebrew/PPSA99810
- ShadowMountPlus registered it: [REG] Installed NEW! result=0x00000000 (20:05:40), title list 45 entries.
- Launched via local wh-bridge /__launch (127.0.0.1:8097) from helper work/payloads/launch_uri.elf
  (elfldr :9021 -> http://<lan-ip>:8099/launch_uri.elf) with URI psgm:play?id=PPSA99810.
- Live log /data/psbox/xcloud.log: Vulkan GPU ready (570 ms), display 3840x2160@59.94 Hz, 3-image
  swapchain, pad 0/1 opened, keyboard/mouse opened, 13 allowed CPUs, sign-in code shown
  (https://www.microsoft.com/link, expires 900 s). Web server bind(8080) failed errno 48 because
  Homebrew Launcher already owns :8080 (non-fatal, SmartGlass companion unavailable).
- Sign-in code is only rendered on screen; log does not contain the digits.
- Overwatch 2 is NOT on Xbox Cloud Gaming: catalog.gamepass.com product C1C4DZJPBC2V (Overwatch)
  has XCloudTitleId=null, Streamability={"WithGPU":false}, XCloudOfferings={}. PC product
  9P36DQX6W9CS likewise. So PSBox cannot play Overwatch 2.

### OpenNOW PS5 0.4.9 (GeForce NOW) — INSTALLED, LAUNCHED, RUNNING
- Source: https://github.com/OpenCloudGaming/OpenNOW-PS5 release 0.4.9
- Package: OpenNOW-PS5-0.4.9.zip, 28,701,806 B, sha256 2dba3dbc97d017acc407ebb967d183ff0303796a72ef321bb8b5b3a557ebf492
  (matches release SHA256SUMS). 73,737,737 B / 56 files -> /data/homebrew/PPSA99082
- ShadowMountPlus: [ACTION] Installing: OpenNOW PS5 (PPSA99082) 20:08:46, registered NEW result=0.
- Launched with work/payloads/launch_opennow.elf (URI psgm:play?id=PPSA99082) at 20:20:18:
  [GAME] started: PPSA99082 pid=188 app_id=0x0000201A; PSBox pid=186 stopped cleanly.
- GeForce NOW has Overwatch 2 (Battle.net). Sign-in is NVIDIA device-code on screen
  (static-login.nvidia.com/service/gfn/pin). Saved data lives in sandbox /download0/opennow (not /data).
- Accounts/logs not reachable over FTP (sandbox).

## Launch helper
- work/payloads/launch_uri.c / launch_uri.elf: default psgm:play?id=PPSA99810.
- work/payloads/launch_opennow.c / launch_opennow.elf: default psgm:play?id=PPSA99082.
- Why: wh-bridge /__launch is local-only (non-local GET -> 403). The helper runs on the console
  via elfldr and HTTP-GETs 127.0.0.1:8097/__launch?uri=<encoded>. Build:
  /tmp/opencode/sdk1442/bin/prospero-clang -O2 -o launch_uri.elf launch_uri.c -lkernel_sys
