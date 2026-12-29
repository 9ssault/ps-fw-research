#!/usr/bin/env python3
# tools/dns.py — DNS hijack for the PS5 User's Guide WebView. sudo, binds 0.0.0.0:53.
import socket, struct, sys, threading

LISTEN   = "0.0.0.0"
UPSTREAM = "9.9.9.9"                      # survives some ISP hijacks; 1.1.1.1 also fine
FAKE_IP  = bytes((192, 168, 18, 16))      # THIS box — measured on mlan0
HOOKS = (
    b"manuals.playstation.net",
    b"docs.dl.playstation.net",
    b"manuals.playstation.com",
    b"ps5manual.net",
    b"manuals.playstation.net.",
)

def parse_qname(data):
    p, name = 12, b""
    while data[p]:
        n = data[p]
        name += data[p+1:p+1+n] + b"."
        p += n + 1
    return name.lower(), struct.unpack("!H", data[p+1:p+3])[0], data[12:p+5]

def fake_a(data, qtail):
    hdr = data[0:2] + b"\x81\x80" + data[4:6] + b"\x00\x01\x00\x00\x00\x00" + b"\x00\x00"
    ans = b"\xc0\x0c\x00\x01\x00\x01\x00\x00\x00\xb4\x00\x04" + FAKE_IP
    return hdr + qtail + ans

def nodata(data, qtail):
    # NOERROR/AA with zero answers, RA=0 -> forces v4 fallback in the console resolver
    hdr = data[0:2] + b"\x84\x80" + data[4:6] + b"\x00\x00\x00\x00\x00\x00" + b"\x00\x00"
    return hdr + qtail

def handle(data, addr, sock):
    try:
        name, qtype, qtail = parse_qname(data)
    except Exception:
        return
    if qtype == 1 and any(h in name for h in HOOKS):
        print(f"[dns] A  {name.decode(errors='replace')} -> 192.168.18.16  (from {addr[0]})", flush=True)
        sock.sendto(fake_a(data, qtail), addr); return
    if qtype == 28 and any(h in name for h in HOOKS):
        print(f"[dns] AAAA {name.decode(errors='replace')} -> NODATA  (from {addr[0]})", flush=True)
        sock.sendto(nodata(data, qtail), addr); return
    up = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); up.settimeout(2)
    try:
        up.sendto(data, (UPSTREAM, 53)); sock.sendto(up.recvfrom(4096)[0], addr)
    except Exception:
        pass
    finally:
        up.close()

s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind((LISTEN, 53))
print("[dns] up on :53 — hijacking", b", ".join(HOOKS).decode(), "-> 192.168.18.16", flush=True)
while True:
    d, a = s.recvfrom(4096)
    threading.Thread(target=handle, args=(d, a, s), daemon=True).start()
