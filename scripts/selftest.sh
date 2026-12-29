#!/usr/bin/env bash
# Self-test for the merged userland bundle: syntax, pins, live HTTPS serving.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${SELFTEST_PORT:-18443}"
cd "$ROOT"

echo '== syntax =='
find document/en/ps5 -name '*.js' -print0 | xargs -0 -n1 node --check
node --check tools/host.js
python3 - <<'PY'
compile(open('host.py', 'rb').read(), 'host.py', 'exec')
print('host.py compile OK')
PY

echo '== pins =='
EXPECTED='abe03ededc086781f08b74da15fc14fc633bc505bcf667ccb66daeb4cdc00025'
ACTUAL="$(sha256sum document/en/ps5/src/native/krw_stage_1440.js | awk '{print $1}')"
[ "$ACTUAL" = "$EXPECTED" ] || { echo "krw_stage_1440.js pin mismatch: $ACTUAL"; exit 1; }
echo "krw_stage_1440.js sha256 $ACTUAL OK"

echo '== live HTTPS =='
python3 -u host.py --ip 127.0.0.1 --port "$PORT" --no-dns > /tmp/opencode/userland-selftest.log 2>&1 &
PID=$!
trap 'kill "$PID" 2>/dev/null || true' EXIT
sleep 1
for p in \
  /document/en/ps5/index.html \
  /document/en/ps5/src/main.js \
  /document/en/ps5/src/firmware/offsets/14.42.js \
  /document/en/ps5/src/native/krw_stage_1440.js \
  /document/en/ps5/src/native/krw-loader.js \
  /elfldr.elf \
  /payloads/nexHEN-PS5.elf \
  /payloads/kstuff.elf \
  /payloads/kstuff-1423.elf \
  /payloads/pldmgr_v0.6.6.elf; do
  code="$(curl -sk --max-time 8 -o /dev/null -w '%{http_code} %{size_download}' "https://127.0.0.1:$PORT$p")"
  case "$code" in
    200\ *) echo "OK  $code $p" ;;
    *) echo "FAIL $code $p"; exit 1 ;;
  esac
done
echo 'SELFTEST PASS'
