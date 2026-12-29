# PS5 14.42 kernel dump — consolidated notes

Console: <lan-ip> (retail 14.42, CFI-2015 B01X), ps5debug-NG TCP :744, klog TCP :3232, elfldr :9021.
Latest boot DATA_BASE: `0xffffffffc2820000`.

## Files in this folder

| file | size | sha256 | what |
|---|---:|---|---|
| `kernel-14.42-data.bin` | 51,912,768 | `98d93cc13fff19ee92c2d51e1dcd89c78fae10611f3ee51ee2913437f326ab44` | full readable kernel image: `.rodata` + `.data` + `.bss` |
| `kernel-14.42-data.base` | 19 B | — | `0xffffffffc2820000` (DATA_BASE of that boot) |
| `SHA256SUMS` | — | — | checksum |

Region: `DATA_BASE + 0x0 .. +0x3182040` (0x3182040 = 51.9 MB). Read via `CMD_KERN_READ` (0xBDCC0002)
in 0x100000 chunks; clean, no panic.

## Image layout (same sizes as 14.22/14.23 KIMUNAKI image)

| segment | offset from DATA_BASE | size | notes |
|---|---:|---:|---|
| `.text` (R-X) | -0x0CE0000 .. 0x0 | 0x0CE0000 | execute-only (XOM); reading faults/panics -> NOT in dump |
| `.rodata` (R--) | +0x0 .. +0x0DA5000 | 0x0DA5000 | dumped (SDK's KERNEL_ADDRESS_DATA_BASE points here) |
| `.data` (RW-) | +0x0DA5000 .. +0x2081C28 | filesz 0x12DCC28 | dumped |
| `.bss` | +0x2081C28 .. +0x3182040 | memsz total 0x23DD040 | dumped; BSS ends +0x3182040 |

Runtime address = link base + slide. Link-time: text 0xffffffff80210000, rodata/base 0xffffffff80ef0000,
data 0xffffffff81c95000; BSS end link 0xffffffff84072040.

## Spot checks on kernel-14.42-data.bin (DATA_BASE 0xffffffffc2820000)

- allproc (+0x28D9EA0)       = 0xffffe462155059e0 (kernel heap ptr)
- rootvnode (+0x315B510)     = 0xffffe4620ace7de0 (kernel heap ptr)
- security_flags (+0xDA4064) = 0x0100000000000017
- build string (+0xDD4380)   = `r231233/releases/14.42 Dec 10 2026 11:49:12`
- last nonzero byte          = +0x3182030

## Known 14.42 offsets (relative to DATA_BASE unless noted)

- `TEXT_BASE       = DATA_BASE - 0x0CE0000`
- `ALLPROC         = DATA_BASE + 0x28D9EA0`
- `SECURITY_FLAGS  = DATA_BASE + 0x0DA4064`
- `ROOTVNODE       = DATA_BASE + 0x315B510`
- `BUS_DATA_DEVICES= DATA_BASE + 0x2098228`
- `VMSPACE_P_ROOT  = 0x1d0`
- `KERNEL_ADDRESS_PRISON0 = kernel_get_ucred_prison(0)`
- pagerops table (`pagertab`): `DATA_BASE + 0xE13E00`; slot 2 = vnodepagerops, slot 7 = selfpagerops.
  Run2 table pointers: slot2 `0xffffffffc3d66400`, slot7 `0xffffffffc3d5da50`.
  Swap slot2=slot7 for mmap, restore after -> kernel SELF pager decrypts SELF files (ftpsrv / ps5-self-pager).
- `kernel_pmap` / pmap: link 0xffffffff83d88ff8 (14.22), not needed here.

## Read channel and safety boundary (ps5debug-NG :744)

Frame: `<u32 0xFFAABBCC><u32 cmd><u32 len><body>`; reply `<u32 status>` + bytes; success `0x80000000`.
- `0xBDCC0001` KERN_BASE -> u64 DATA_BASE (ASLR changes per boot).
- `0xBDCC0002` KERN_READ `<u64 addr><u32 len>` -> data.
- `0xBDCC0003` KERN_WRITE.
- Kernel read only safe inside the kernel image data mapping (`DATA_BASE .. +0x3182040`). Reads below
  DATA_BASE (text) or outside the mapping hang/panic the console. Incidents:
  - 0xffffffff816f0000 (wrong guess) -> panic
  - 0xffffffff8d082408 (text pointer) -> timeout/panic
  - 0xffffffff819d0000 (assumed kbase, wrong) -> panic

## Re-dump recipe

```python
import socket, struct, hashlib
MAGIC = 0xFFAABBCC
s = socket.create_connection(('<lan-ip>', 744), timeout=10)
def recvn(n):
    b = bytearray()
    while len(b) < n: b += s.recv(n - len(b))
    return bytes(b)
def cmd(c, body=b''):
    s.sendall(struct.pack('<III', MAGIC, c, len(body)) + body)
    return struct.unpack('<I', recvn(4))[0]
st = cmd(0xBDCC0001); base = struct.unpack('<Q', recvn(8))[0]
END = 0x3182040
out = bytearray()
for off in range(0, END, 0x100000):
    ln = min(0x100000, END - off)
    st = cmd(0xBDCC0002, struct.pack('<QI', base + off, ln))
    assert st == 0x80000000
    out += recvn(ln)
open('kernel-14.42-data.bin', 'wb').write(out)
print(hex(base), len(out), hashlib.sha256(out).hexdigest())
```

## Incidents / history

- 2026-12-25T00:59Z unified ps5-self-pager with `mode=full` (recursive /system + /system_ex) caused console
  offline/panic after ~5s (392 files, 156 MB, 112 zero-byte SELFs). Small self-pager modes work (common lib
  279 files; shellcore 35,525,204 B -> evidence/14.42-modules/SceShellCore.elf).
- 2026-12-25T01:10Z run2 partial 0x2900000 dumped; 01:12Z extended to full 0x3182040 using layout sizes.
- Earlier boot (0xffffffff8db00000) partial 41 MiB dump `4b0fe003…` and this folder's old partials removed in
  cleanup; old files archived under `old/` only if needed (can delete).

## Checksum note

Live `.bss` changes between reads (kernel log ring, counters, heap pointers), so the sha256 differs per
dump even on the same boot/DATA_BASE. The file currently in this folder was re-dumped after cleanup:
`98d93cc13fff19ee92c2d51e1dcd89c78fae10611f3ee51ee2913437f326ab44` (51,912,768 B). Spot checks still:
allproc 0xffffe462155059e0, rootvnode 0xffffe4620ace7de0, security_flags 0x0100000000000017,
build string r231233/releases/14.42 Dec 10 2026 11:49:12.
