# Hypervisor exploit on 14.42 — port notes (Byepervisor-Reborn path)

Goal: S3-resume `startup_mp` AP reset-vector / NPT bug from PS5Dev/Byepervisor-Reborn on 14.42
-> hypervisor R/W, XOM off, kernel text readable/writable, Linux boot path.
Unit: CFI-2015 regular -> HV loader PA 0x062800000 (Pro = 0x8E0800000).

Public state (Dec 2026): Byepervisor-Reborn supports 13.60/13.20/13.00; README says 14.00 could work with
mods. No public 14.42 HV exploit. Porting kit gzimbric/ps5-hv-bypass-porting has ledger 9.60/11.60/12.20.
TheFlow's private HV bug reported to Sony Sept 2026; 14.20 (Oct 21) may have patched it.
Cloned: /tmp/opencode/Byepervisor-Reborn, /tmp/opencode/ps5-hv-bypass-porting.

## Coordinate conversion
Byepervisor offset tables are relative to kernel text link base 0xffffffff80210000
(runtime KERNEL_ADDRESS_TEXT_BASE = DATA_BASE - 0xCE0000 on 14.42).
kstuff-ng offset values are DATA_BASE-relative (negative = text below DATA_BASE); convert:
  Byepervisor_table_value = kstuff_value + 0xCE0000   (works for 13.60 with +0xCC0000 too;
  verified: doreti_iret -0xA90893 + 0xCE0000 = 0x24F76D; IDT 0x2EF4300 + shift = 0x3BB4300 on 13.60).

## 14.42 anchors derived (kstuff 14_23 layout identical to 14.42)
  KERNEL_SYM_IDT_ARRAY   0x3BE4300   (data 0x2F04300)
  KERNEL_SYM_COMMON_TSS  0x3BE7000   (data 0x2F07000)
  KERNEL_SYM_PMAP_STORE  0x3B78FF8   (data 0x2E98FF8)
  PCPU_ARRAY             0x3BF8F80   (data 0x2F18F80)
  SYSENTS                0x0E9A950   (data 0x1BA950)
  SYSENTVEC              0x1ACDDB8   (data 0xDEDDB8)
  KERNEL_GADGET_IRETQ    0x24F76D    (doreti_iret -0xA90893 + 0xCE0000)
  DATA_CAVE candidate    data+0x2400000 -> table 0x30E0000 (zero .bss region in dump)

## Still missing for 14_42.h
- text symbols: SYS_GETUID, PRINTF, ACPI_SLEEP_MACHDEP_HOOK, HV_MP_STARTUP_CALL, MP_STARTUP_INIT_VECTOR
- gadgets: pivot add rsp,0x28;ret, pop rax/rcx/rdi/rsi/rdx/r8/rsp, st [rcx],r8, st [rdi+8],rcx,
  or [rcx],eax, set dr7, st [rcx],rdx, st [rcx],rax, mov rax,rsi, mov rax,rdi, rep movsb, cld,
  ret tramp, dbreg_resume  (need 14.42 kernel text bytes or the 14.42 offset table in a built payload)
- DMPML4I, DMPDPI, PML4PML4I variables (kdldmap uses them)
- HV symbols HV_SYM_HEAP_BASE (0x83028 on 13.60), HV_SYM_PCPUS (0x82A60 on 13.60) -> need 14.42 HV image
- truth test: whether S3 resume startup_mp bug survives 14.42 (rest-mode cycle; can hard-reset console)

## Sources of text/HV image to try
- kstuff-ng-14.40-14.42.elf embeds 14.40/14.42 tables (file offsets 0x14f580 and 0x152520 show 14_42
  values: allproc/idt/gdt/tss at 0x14f580; pcpu/doreti_iret/sysentvec at 0x152520), but no Byepervisor gadgets.
- kernel text is XOM for CMD_KERN_READ (panics) — needs GPU/exploit reading or HV access itself.
- 14.42 PUP: ~/ps5-14.42/fw/PS5UPDATE-14.42.PUP (1.27 GB, inner encrypted); ps5-pup-decrypt only works
  same-version via USB on console.

## PUP-decrypt route attempt (2026-12-25T03:20Z)
- Uploaded 14.42 PUP (1,266,327,552 B) to console /data/safe.PS5UPDATE.PUP via FTP (234.6 s).
- Built ps5-pup-decrypt (zecoxao) with modern gcc: added -fno-stack-protector -fcommon and fixed
  decrypt_pups prototype; paths changed to /data/safe.PS5UPDATE.PUP -> /data/%s.dec; debug socket
  <lan-ip>:9023.
- Loading via elfldr :9021 gives SIGSEGV (signal 11) within ~5 ms, before connecting to :9023.
  Klog: "# signal: 11 (SIGSEGV) # proc name: ps5_pup_decrypt.elf". Likely old payload-args ABI
  (old payloads expect payload_args* in rdi; modern elfldr/SDK passes r14) — tried mov rdi,r14
  fallback in crt0.s, still crashed. Needs port to modern ps5-payload-sdk crt (payload_main wrapper
  using payload_get_args()) or another PUP decrypter.
- NEXT: write SDK wrapper: compile decrypt.c/decryptio.c/encryptsrv.c with sdk1442 libc and call the
  existing payload_main(payload_get_args()) from a normal SDK main(), or find a maintained PUP
  decrypt payload. PUP still sits at /data/safe.PS5UPDATE.PUP.

## PUP decrypt — modern SDK port result (2026-12-25T03:30Z)
- Rebuilt decrypt.c/decryptio.c/encryptsrv.c with sdk1442 (old headers compile fine; -fcommon) + new
  source/sdk_main.c that assigns f_* globals directly to SDK libc/libkernel/libSceNet functions and calls
  decrypt_pups("/data/safe.PS5UPDATE.PUP","/data/%s.dec").
- ps5_pup_decrypt_sdk.elf (140,248 B) loads under elfldr, runs and exits 0 cleanly.
- Trace (/data/pup_trace.txt): "SDK PUP decrypt start / Opening /data/safe.PS5UPDATE.PUP / Seeked to position 0 /
  Failed to f_open /dev/pup_update0!".
- /dev has NO pup_update0 (or any pup/update/encrypt device) on 14.42 via FTP listing (only deci_* etc).
  So Sony's PUP decrypt device is not exposed on 14.42 -> this route is blocked for now.

## dmap + page-table walk result (2026-12-25T03:35Z)
- Derived dmap symbols from 13.60 layout +0x10000 delta:
  DMPML4I data 0x2E99294 = 0x1c8, DMPDPI 0x2E99298 = 0x188, PML4PML4I data 0x2E97E4C = 0x12a,
  PML4_SLOT data 0x2E97E60 = 0x79d4000 (physical address of kernel PML4).
- dmap base = 0xffffe46200000000; ps5debug CMD_KERN_READ on dmap+PA works: reading PA 0x2820000
  matches kernel data dump offset 0 (DATA_BASE physical = 0x2820000). Kernel image VA→PA walk:
  pml4@0x79d4000; DATA_BASE 0xffffffffc2820000 -> PA 0x2820000; text VA 0xffffffffc1b40000 -> PTE
  phys 0x1b40000 (flags 0x400000001b40101).
- XOM CONFIRMED at hypervisor/NPT level: PA range 0x1b40000..0x281f000 (kernel text physical)
  read through dmap returns the SAME fixed 16 bytes (00 79 dc 80 08 00 00 00 f8 38 72 1d 08 00 00 00)
  for every page/offset. Text is mapped to a dummy/poison page on read; dmap physical reads cannot
  dump kernel text. The 13.5 MB "text dump" from a 1MB-chunk read was this repeated page — discarded.
- Other dmap reads work: PA 0x100000 has rodata ASCII strings, PA 0x2820000 matches data dump,
  PA 0x10000000 random data, PA 0x100000000/0x200000000 data. PA 0x62800000 at runtime holds
  normal PS5 userland/DMA data, not the HV loader (loader present only during S3 resume path).
- Consequence: kernel text cannot be dumped from kernel R/W even via dmap/page tables; XOM is
  enforced by the hypervisor's NPT. Byepervisor port still blocked on text symbols/gadgets until
  a hypervisor-level primitive exists or HV image is obtained from elsewhere (PUP device absent).
