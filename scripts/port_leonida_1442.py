#!/usr/bin/env python3
"""Port LeonidaLoader.elf (firmware dispatch tops out at 14.22) to 14.42.

14.40/14.42 use the same kernel offset block as 14.00-14.22 (verified against
ps5debug-NG.elf, ps5-discord-ng.elf and kstuff-ng-14.40-14.42.elf, all of
which route 0x14400000/0x14420000 to the identical KERNEL_ADDRESS_* table:
  TEXT_BASE   = data_base - 0xce0000
  ALLPROC     = data_base + 0x28d9ea0
  SECFLAGS    = data_base + 0xda4064
  ROOTVNODE   = data_base + 0x315b510
  BUS_DATA    = data_base + 0x20a8878
  VMSPACE     P_ROOT=0x1d0  VM_PMAP=0x2e8
Only the firmware-version dispatch needs widening.

Patch (VA -> file offset = VA + 0x4000):
  0x2392  cmp ebx,0x140fffff -> cmp ebx,0x1442ffff   (range covers 14.40/14.42)
  0x28cb  jne -> jb (unsigned) at 0x28ca              (accept 0x14000000..0x1442ffff)
"""
import hashlib
import sys

SRC = "LeonidaLoader.elf"
DST = "LeonidaLoader-14.42.elf"
TEXT_OFF = 0x4000


def main(src=SRC, dst=DST):
    data = bytearray(open(src, "rb").read())

    def put(va, old, new):
        off = va + TEXT_OFF
        got = bytes(data[off:off + len(old)])
        if got != old:
            raise SystemExit(f"VA 0x{va:x}: expected {old.hex(' ')}, got {got.hex(' ')}")
        data[off:off + len(new)] = new

    # 0x2398 jle 0x28b8 catches everything <= the cmp immediate.
    put(0x2392, bytes.fromhex("81 fb ff ff 0f 14"), bytes.fromhex("81 fb ff ff 42 14"))
    # 0x28c4 cmp ebx,0x14000000; 0x28ca 0f 85 (jne) -> 0f 82 (jb): reject < 0x14000000,
    # fall through to the 14.xx offset block with everything above it.
    put(0x28cb, bytes.fromhex("85"), bytes.fromhex("82"))

    with open(dst, "wb") as f:
        f.write(data)
    print(hashlib.sha256(data).hexdigest(), dst, len(data))
    return 0


if __name__ == "__main__":
    sys.exit(main(*(sys.argv[1:3] or (SRC, DST))))
