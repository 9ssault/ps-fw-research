#!/usr/bin/env python3
"""Patch ps5-discord-ng.elf (1.0.5 / 26.12.24a, commit 736e810) to add FW 14.40 + 14.42.

The upstream FW_PROFILES table (19 x 0x100 entries, 11.00..14.23) is followed immediately
by other objects, so two new entries + the 14.40/14.42 dispatch are placed in the unused
0x640 bytes at the end of LOAD1 (vaddr 0x51f9c0..0x520000, file 0x5239c0..0x524000):
  - LOAD0 (RWE) p_filesz/p_memsz extended 0x3c8b15 -> 0x3cc000: 12-byte `lea rax,[profile]; jmp 98d3`
    stubs at 0x3c8b20 (14.40) and 0x3c8b40 (14.42) in the zero gap
  - LOAD1 (RW) p_filesz/p_memsz extended 0x1539c0 -> 0x154000
  - .note.gnu.build-id (vaddr 0x51f9a0..0x51f9c0) overwritten by 2 R_X86_64_RELATIVE entries
    for the profile `name` pointers; DT_RELASZ 0x389a0 -> 0x389d0 (RELACOUNT stays 9460)
  - jump table copy at 0x51f9e0 (0x43 entries) + two `lea rax,[profile]; jmp 98d3` stubs
  - profiles at 0x51fb40 (14.40) and 0x51fc40 (14.42), names "14.40"/"14.42" at 0x51fd40/48
  - main: `cmp ecx,0x23` at 0x97d4 -> 0x42; `lea rax,[jump_table]` at 0x97d9 -> new table

14.42 profile values (derived from live 14.42 modules, see evidence/14.42-modules/NOTES.md):
  DiscordAccessor, mono, SceDiscordDaemon = 14.22 offsets (signature-verified)
  ScePartyDaemon shifted +0x360 (pd_token_job 0x23ec30, pd_join_start 0x242670,
  pd_on_csus 0x2429d0, pd_get_userctx 0x246310, pd_get_sec 0x23a3e0, pd_str_assign 0x2200,
  pd_canary_ptr 0xd405b0, pd_log_ring 0xd69b88)
  libdiscord (ld_*) still 14.22 candidate values (module not mapped on idle console)
"""
import hashlib
import struct
import sys

SRC = "ps5-discord-ng.elf"
DST = "ps5-discord-ng-14.42.elf"
DELTA = 0x4000  # file offset = vaddr + DELTA for every LOAD in this binary

assert (0x4000, 0x3d0000, 0x524000) == (0x4000, 0x3d0000, 0x524000)


def main(src=SRC, dst=DST):
    f = bytearray(open(src, "rb").read())
    assert len(f) == 0x663a58, hex(len(f))

    def r(va, n):
        return bytes(f[va + DELTA:va + DELTA + n])

    def w(va, b):
        o = va + DELTA
        assert o + len(b) <= len(f)
        f[o:o + len(b)] = b

    # --- sanity: layout assumptions ---
    assert r(0x97d4, 3) == bytes.fromhex("83 f9 23")
    assert r(0x97d9, 7) == bytes.fromhex("48 8d 05 00 0d 49 00")
    assert r(0x45cf00 + 0x08, 8) == struct.pack("<II", 0x1422, 1)
    note = r(0x51f9a0, 0x20)
    assert note[12:16] == b"GNU\x00", note.hex()
    assert all(b == 0 for b in r(0x51f9c0, 0x640))

    # --- 1) extend LOAD0 (RWE) into its zero gap and LOAD1 into the slack ---
    ph0 = 0x40
    ph1 = 0x40 + 56
    assert struct.unpack("<QQ", f[ph0 + 0x20:ph0 + 0x30]) == (0x3c8b15, 0x3c8b15)
    assert struct.unpack("<QQ", f[ph1 + 0x20:ph1 + 0x30]) == (0x1539c0, 0x1539c0)
    assert all(b == 0 for b in r(0x3c8b15, 0x3cc000 - 0x3c8b15))
    struct.pack_into("<QQ", f, ph0 + 0x20, 0x3cc000, 0x3cc000)
    struct.pack_into("<QQ", f, ph1 + 0x20, 0x154000, 0x154000)

    # --- new layout ---
    RELA_E1 = 0x51f9a0
    RELA_E2 = 0x51f9b8
    TABLE = 0x51f9e0        # LOAD1 (RW, data)
    STUB40 = 0x3c8b20       # LOAD0 gap (RWE, code)
    STUB42 = 0x3c8b40
    PROF40 = 0x51fb40       # LOAD1 (RW, data)
    PROF42 = 0x51fc40
    STR40 = 0x51fd40
    STR42 = 0x51fd48

    # --- 2) two RELATIVE relocations for the name pointers (overwrite build-id note) ---
    rela = struct.pack("<QQq", PROF40, 8, STR40) + struct.pack("<QQq", PROF42, 8, STR42)
    assert len(rela) == 0x30
    w(RELA_E1, rela)

    # --- 3) DT_RELASZ / DT_RELACOUNT ---
    dyn = 0x4e4000
    tags = {}
    for i in range(0, 0x160, 16):
        tag, val = struct.unpack("<QQ", f[dyn + i:dyn + i + 16])
        tags[tag] = (dyn + i, val)
    assert tags[8][1] == 0x389a0 and tags[0x6ffffff9][1] == 0x24f4
    # RELACOUNT counts only the leading R_X86_64_RELATIVE run (9460 of 9660 entries, then 200
    # GLOB_DAT), so it stays 9460; the RT ld processes our appended entries via DT_RELASZ.
    struct.pack_into("<QQ", f, tags[8][0], 8, 0x389d0)

    # --- 4) jump table copy (0x43 entries: 0x1400..0x1442) ---
    old_base = 0x49a4e0
    old = struct.unpack("<36i", r(old_base, 0x24 * 4))
    entries = []
    for i in range(0x43):
        if i < 0x24:
            target = old_base + old[i]
        elif i == 0x40:
            target = STUB40
        elif i == 0x42:
            target = STUB42
        else:
            target = 0x9860  # unsupported-firmware abort
        assert -0x80000000 <= target - TABLE < 0x80000000
        entries.append(target - TABLE)
    w(TABLE, struct.pack(f"<{len(entries)}i", *entries))

    # --- 5) stubs: lea rax,[rip+profile]; jmp 0x98d3 ---
    def stub(va, prof):
        code = b"\x48\x8d\x05" + struct.pack("<i", prof - (va + 7))
        code += b"\xe9" + struct.pack("<i", 0x98d3 - (va + 12))
        assert len(code) == 12
        return code

    w(STUB40, stub(STUB40, PROF40))
    w(STUB42, stub(STUB42, PROF42))

    # --- 6) profiles: copy 14.22 entry (vaddr 0x45cf00), retarget pd fields / version ---
    base = bytearray(r(0x45cf00, 0x100))
    assert base[0x98:0x9c] == struct.pack("<I", 1)  # uctx_v2
    pdt = dict(
        pd_token_job=0x23ec30, pd_join_start=0x242670, pd_on_csus=0x2429d0,
        pd_get_userctx=0x246310, pd_str_assign=0x2200, pd_get_sec=0x23a3e0,
        pd_canary_ptr=0xd405b0, pd_log_ring=0xd69b88,
    )
    for va, fw in ((PROF40, 0x1440), (PROF42, 0x1442)):
        e = bytearray(base)
        struct.pack_into("<Q", e, 0x00, 0)           # name ptr placeholder (relocated)
        struct.pack_into("<II", e, 0x08, fw, 1)
        for i, k in enumerate(("pd_token_job", "pd_join_start", "pd_on_csus",
                               "pd_get_userctx", "pd_str_assign", "pd_get_sec",
                               "pd_canary_ptr", "pd_log_ring")):
            struct.pack_into("<I", e, 0x64 + i * 4, pdt[k])
        w(va, bytes(e))
    w(STR40, b"14.40\x00")
    w(STR42, b"14.42\x00")

    # --- 6b) 14.42 mmap hint fix ---
    # remote_mmap_rwx builds mmap(addr=0, len, RW, MAP_PRIVATE|MAP_ANON, -1, 0) from the
    # 32-byte constant at 0x49ba00: [r10=flags, r9=off, r8=fd, rdi=addr]. On 14.42 the
    # raw syscall with addr=0 returns -1 in SceShellUI (log: remote_mmap(8192) failed
    # rc=0 ret=0xffffffffffffffff); ps5debug's alloc (hint 0x4000, prot 7) lands at 0x4000.
    assert r(0x49ba00, 32) == struct.pack("<4q", 0x1002, 0, -1, 0)
    w(0x49ba18, struct.pack("<Q", 0x4000))          # rdi = addr hint 0x4000

    # --- 7) dispatch patch in main ---
    w(0x97d4, bytes.fromhex("83 f9 42"))            # cmp ecx,0x42
    disp = TABLE - 0x97e0
    w(0x97d9, b"\x48\x8d\x05" + struct.pack("<i", disp))
    # note: 0x97e9.. handlers unchanged; the old table is now unused for 14.xx

    open(dst, "wb").write(f)
    print(hashlib.sha256(f).hexdigest(), dst, len(f))
    return 0


if __name__ == "__main__":
    sys.exit(main(*(sys.argv[1:3] or (SRC, DST))))
