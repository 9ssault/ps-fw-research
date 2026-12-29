# OpenLeonidaMenu — full menu build for PPSA01547 01.003.001 / fw 14.42

Date: 2026-12-27
Source: https://github.com/jamesst20/OpenLeonidaMenu
Branch: `leonida-menu` (the full menu; `main` is the barebone base)
Commit: `64ec84bf2dd77be0d0d5de4e726bd01ee770fd4b` (2026-12-27 16:26:54 -0500, "feat(menu): add contextual adult actions and animations")
Version: 0.5.0 (base 0.5.0)

## Artifacts

| File | Size | SHA-256 |
|---|---|---|
| `OpenLeonidaMenu/build/release/OpenLeonidaMenu-v0.5.0-64ec84b.elf` | 3,704,016 B | `a5db242e26ef847f5c20410aa9f6dd3ae365c65db5e78ccff3a7c007ff70c2fd` |
| `OpenLeonidaMenu/build/openleonida.elf` (debug) | 5,953,400 B | `771f3b2dc315702dddff755567cb532e470c7d041d8622330d88e7f63a5c92bb` |

ELF: 64-bit LSB PIE, x86-64, FreeBSD ABI, 4 program headers, RWE load + RW load + DYNAMIC.
Build ID embedded: `64ec84b`.

## What is in it (full menu vs barebone)

The barebone `main` has only About, Misc, Settings. `leonida-menu` adds 12 more page groups (15 folders, 174 menu `.cpp`, 82 test files; diff `main..leonida-menu` = 422 files, +69,726 lines):

| Page | Contents |
|---|---|
| Self | God mode, health, consumables, movement, flying, jetpack, abilities, forcefield, stealth, body/face shape, outfits/wardrobe, model changer (animals), possess/clone, hunger |
| Stats | Cash, bank, relationship, Jason & Lucia profile/fitness |
| Wanted Level | Set/clear/freeze stars, police behaviour |
| Vehicle | Spawn, game-ready looks, garage customize, paints, handling, stance/wheels, plate text, repair/refuel/wash on enter, protection, towing, driving, engine sound, UFO, disguise, theft, tuning, tyre smoke |
| Teleport | Waypoint, places, hidden maps, 108 buildings, saved locations, teleport back, height, vehicles |
| Weapon | Give weapons/ammo, aimbot, special bullets, fun guns, recoil, crosshair, gun modes, weapon editor, no limits, flamethrower |
| World | Weather, time, gravity, sky/physics, traffic, density, chaos, zombies, blood, snow, water, fans, ped god mode, doors/safes |
| Object Spooner | Spawn objects, peds & animals, around, made list |
| Bodyguard | Guards, formations, weapons, attackers, pets, convoy, chauffeur, companions, lookalike, parked car |
| Animations | Play animations, clips, paired animations, face/walk, favourites |
| Particles | Particle effects |
| Misc | HUD, camera, screen effects, ESP, inspector, map, missions, radio/my music, night goggles, wireframe, nearby people/vehicles/objects, quick events |
| Settings | Themes, colours/fonts, layout/size/position, hotkeys, quick wheel, active mods, open buttons |
| About | Version info |

## Base/loader: unchanged from the working barebone release

- `git diff main leonida-menu -- base/loader` = empty; loader sources, hooks, hidden-code path, offsets identical.
- Only base delta vs v0.5 base tag: `c53ed35 fix(inventory): change the parts of the gun in the hands, of a stored one` (weapon_part core fix, 4 files).
- Offsets: `base/offsets/01.003.001.json` (title_ids PPSA01547, PPSA29660, PPSA38500) and `menu/offsets/01.003.001.json` both present.
- Console `loader.log` from the working base ELF (Build ID `d11efae6`): firmware `0x14420001`, PPSA01547 01.003.001, "the code is hidden, its size ok, routines 4/4, controller ok", "hooks: script, controller, render, image and sound in place", "core: [ol] ready to play".

## SDK

The repo needs a recent ps5-payload-sdk (loader references `KERNEL_ADDRESS_DMAP_BASE`, `KERNEL_OFFSET_VMSPACE_VM_PMAP`, `kernel_proc_copyin`).
- `ps5-payload-sdk-1442/` — binary SDK (upstream v0.50 release layout) with `target/lib/crt1.o` rebuilt from upstream SDK HEAD (`ps5-payload-sdk-src/crt`, 2026-12-27, includes 14.42 case `0x14420000` and dynamic DMAP discovery). Export set identical to v0.50 crt1.o; only adds the missing kernel helpers.
- `ps5-payload-sdk-src/` — upstream sdk source clone used to build crt1.o (`make -C crt`).

## Build commands

```sh
cd ~/ps5-14.42/OpenLeonidaMenu
PS5_PAYLOAD_SDK=~/ps5-14.42/ps5-payload-sdk-1442 make -j8        # build/openleonida.elf
PS5_PAYLOAD_SDK=~/ps5-14.42/ps5-payload-sdk-1442 make release    # build/release/OpenLeonidaMenu-v0.5.0-64ec84b.elf
PS5_PAYLOAD_SDK=~/ps5-14.42/ps5-payload-sdk-1442 make test CXX_TEST=clang++
```

Logs: `evidence/build-openleonida.log`, `evidence/build-release-openleonida.log`, `evidence/test-openleonida.log`.

## Tests

- base: 304 passed
- loader: 48 passed
- hidden: 5 passed
- python tools: 11 passed
- menu: see test log (run in progress / result recorded below)

## Deploy (not run against the console)

```sh
PS5_PAYLOAD_SDK=~/ps5-14.42/ps5-payload-sdk-1442 make deploy PS5_HOST=<lan-ip>
# or: python3 -m http.server / curl PUT to elfldr :9021
```
Console at 2026-12-27: <lan-ip> ports 744/2121/9021/8097/8098 open; game not running at check time.
