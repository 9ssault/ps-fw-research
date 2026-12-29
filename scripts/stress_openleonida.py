#!/usr/bin/env python3
"""Stress test the OpenLeonida full menu (Build 64ec84b) in PPSA01547 via ps5debug pad injection."""
import struct
import sys
import time

sys.path.insert(0, "/home/abc/ps5-14.42/work/sources/wh-widgets-1442/scripts")
from ps5dbg import PS5Dbg

HOST = "192.168.18.13"
PID = 657
BASE = 0x200BA0000
PAD = BASE + 0x2B2E
NAV = BASE + 0x173848
MENUOPEN = BASE + 0x241804
LOG = "/home/abc/ps5-14.42/evidence/openleonida-stress-20261227.log"

R3 = 0x04
UP, RIGHT, DOWN, LEFT = 0x10, 0x20, 0x40, 0x80
TRIANGLE, CIRCLE, CROSS = 0x1000, 0x2000, 0x4000
L1, R1 = 0x400, 0x800

d = None
log_lines = []


def connect():
    global d
    if d is not None:
        try:
            d.close()
        except Exception:
            pass
    d = PS5Dbg(HOST, timeout=6)


def log(msg):
    line = f"{time.strftime('%H:%M:%S')} {msg}"
    log_lines.append(line)
    print(line, flush=True)
    try:
        open(LOG, "w").write("\n".join(log_lines) + "\n")
    except Exception:
        pass


def retry(fn, what=""):
    last = None
    for i in range(10):
        try:
            return fn()
        except Exception as e:
            last = e
            try:
                connect()
            except Exception:
                pass
            time.sleep(0.3)
    raise RuntimeError(f"{what}: {last!r}")


def pad(held):
    return retry(lambda: d.call(PID, PAD, held & 0xFFFFFFFF, 0, 0, 0, 0), "pad")


def press(mask, hold=0.045, gap=0.05):
    pad(mask)
    time.sleep(hold)
    pad(0)
    time.sleep(gap)


def state():
    def rd():
        b = d.read(PID, NAV, 300)
        is_open = b[0] != 0
        depth = struct.unpack_from("<i", b, 16)[0]
        if depth < 1:
            depth = 1
        off = 24 + (depth - 1) * 24
        page, cursor, scroll, fr = struct.unpack_from("<Qiii", b, off)
        tp = struct.unpack("<Q", d.read(PID, page, 8))[0]
        title = d.read(PID, tp, 48).split(b"\0")[0].decode(errors="replace")
        items_ptr, items_cnt = struct.unpack("<Qi", d.read(PID, page + 8, 12))
        return dict(open=is_open, depth=depth, page=page, cursor=cursor, title=title,
                    items_ptr=items_ptr, count=items_cnt)
    return retry(rd, "state")


def item_at(page, idx):
    def rd():
        it = d.read(PID, page["items_ptr"] + idx * 104, 24)
        label_ptr = struct.unpack("<Q", it[0:8])[0]
        kind = it[16]
        label = d.read(PID, label_ptr, 64).split(b"\0")[0].decode(errors="replace")
        return label, kind
    return retry(rd, "item")


def alive():
    try:
        d.read(PID, MENUOPEN, 1)
        return True
    except Exception:
        try:
            connect()
            d.read(PID, MENUOPEN, 1)
            return True
        except Exception as e:
            log(f"GAME LOST: {e!r}")
            return False


def open_menu():
    st = state()
    if st["open"]:
        return st
    for i in range(80):
        pad(R3 | RIGHT)
        time.sleep(0.02)
        st = state()
        if st["open"]:
            break
    pad(0)
    time.sleep(0.06)
    return state()


def to_main():
    for _ in range(12):
        st = state()
        if st["open"] and st["depth"] == 1:
            return st
        if not st["open"]:
            st = open_menu()
        press(CIRCLE)
    return state()


def back_to_depth(target):
    for _ in range(10):
        st = state()
        if st["open"] and st["depth"] <= target:
            return st
        press(CIRCLE)
    return state()


toggles_on = []
choices_changed = []

try:
    connect()
    st = open_menu()
    log(f"start open={st['open']} depth={st['depth']} page={st['title']} cursor={st['cursor']}")
    st = to_main()

    for top in range(14):
        st = to_main()
        guard = 0
        while st["cursor"] != top and guard < 20:
            press(DOWN)
            st = state()
            guard += 1
        if st["cursor"] != top:
            log(f"top {top}: could not move cursor (at {st['cursor']})")
            continue
        label, kind = item_at(st, st["cursor"])
        if kind != 6:
            log(f"top {top}: expected submenu, got kind {kind} {label!r}")
            continue
        press(CROSS)
        st = state()
        if not st["open"] or st["depth"] < 2:
            log(f"top {top} {label}: did not open (depth {st['depth']} title {st['title']})")
            continue
        log(f"ENTER top {top}: {st['title']} rows={st['count']} cursor={st['cursor']}")
        guard = 0
        while guard < 400:
            guard += 1
            st = state()
            if not st["open"] or st["depth"] < 2:
                break
            cur = st["cursor"]
            label, kind = item_at(st, cur)
            if kind == 2:
                press(CROSS)
                toggles_on.append(f"{st['title']}/{label}")
            elif kind in (3, 4, 5):
                press(RIGHT)
                choices_changed.append(f"{st['title']}/{label}")
            elif kind == 6:
                before = st["depth"]
                press(CROSS)
                s2 = state()
                if s2["open"] and s2["depth"] > before:
                    log(f"  NESTED {s2['title']} rows={s2['count']}")
                    # peek up to 3 rows, then back out
                    for k in range(min(3, max(0, s2["count"] - 1))):
                        press(DOWN)
                    while True:
                        s2 = state()
                        if not s2["open"] or s2["depth"] <= before:
                            break
                        press(CIRCLE)
            if cur + 1 >= st["count"]:
                break
            press(DOWN)
        st = back_to_depth(1)
        log(f"LEAVE {st['title']} depth={st['depth']} toggles={len(toggles_on)} choices={len(choices_changed)} alive={alive()}")

    st = to_main()
    log(f"STRESS DONE open={st['open']} page={st['title']} alive={alive()}")
    log(f"TOGGLES ({len(toggles_on)}): " + "; ".join(toggles_on))
    log(f"CHANGES ({len(choices_changed)}): " + "; ".join(choices_changed))
except Exception as e:
    log(f"STRESS FAILED: {e!r}")
finally:
    try:
        d.close()
    except Exception:
        pass
