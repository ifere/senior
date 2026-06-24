#!/usr/bin/env bash
# Senior — end-to-end functional proof.
# Starts the real daemon with the Cactus model, sends real diffs, and verifies
# it returns genuine (non-stub) analysis. Measures latency. Exits non-zero on failure.
#
# Usage:
#   CACTUS_MODEL_PATH=/path/to/functiongemma-270m-it \
#   CACTUS_LIB_DIR=/path/to/cactus/build \
#   scripts/functional-test.sh
set -uo pipefail
cd "$(dirname "$0")/.."

MODEL="${CACTUS_MODEL_PATH:-/Users/chilly/Dev/cactus/weights/functiongemma-270m-it}"
LIBDIR="${CACTUS_LIB_DIR:-/Users/chilly/Dev/cactus/cactus/build}"
DAEMON="daemon/target/release/senior-daemon"
SOCK="/tmp/senior-functest-$$.sock"
LOG="/tmp/senior-functest-$$.log"

fail() { echo "❌ FAIL: $1"; pkill -f "$SOCK" 2>/dev/null; rm -f "$SOCK"; exit 1; }

echo "── Senior functional test ──"
[ -x "$DAEMON" ] || fail "daemon binary not found at $DAEMON (build it: CACTUS_LIB_DIR=$LIBDIR cargo build --release in daemon/)"
[ -d "$MODEL" ] || fail "model dir not found: $MODEL"

rm -f "$SOCK"
DYLD_FALLBACK_LIBRARY_PATH="$LIBDIR" CACTUS_MODEL_PATH="$MODEL" \
  SENIOR_SOCKET_PATH="$SOCK" RUST_LOG=info "$DAEMON" >"$LOG" 2>&1 &
DPID=$!
trap 'kill $DPID 2>/dev/null; rm -f "$SOCK"' EXIT

for i in $(seq 1 30); do [ -S "$SOCK" ] && break; sleep 1; done
[ -S "$SOCK" ] || fail "daemon never created socket (see $LOG)"
sleep 2
if grep -q "running in stub mode" "$LOG"; then fail "daemon loaded in STUB mode — model not loaded (see $LOG)"; fi
grep -q "Cactus LLM loaded" "$LOG" || fail "no 'Cactus LLM loaded' line — model did not load (see $LOG)"
echo "✓ real Cactus model loaded"

DIFF='diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -10,7 +10,7 @@ export function verifyToken(t){\n-  return hmac(t) === expected\n+  return crypto.timingSafeEqual(Buffer.from(hmac(t)), Buffer.from(expected))\n@@ -20,0 +21,3 @@\n+export function logout(){ session.clear() }\n'

SOCK="$SOCK" DIFF="$DIFF" python3 - "$@" <<'PY'
import socket, json, os, time, sys
sock, diff = os.environ["SOCK"], os.environ["DIFF"].encode().decode("unicode_escape")
def analyze(n):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.settimeout(900); s.connect(sock)
    req = {"type":"analyze_diff","payload":{"diff":diff,"files_touched":["src/auth.ts"],"active_file":"src/auth.ts","trigger":"save"}}
    t0 = time.time(); s.sendall((json.dumps(req)+"\n").encode())
    buf = b""
    while b"\n" not in buf:
        d = s.recv(65536)
        if not d: break
        buf += d
    dt = time.time()-t0; s.close()
    return dt, json.loads(buf.split(b"\n")[0].decode())

print("running 3 analyses (first includes one-time model warm-up)...")
lat=[]; last=None
for i in range(3):
    dt, resp = analyze(i)
    lat.append(dt); last=resp
    print(f"  analysis #{i+1}: {dt:6.1f}s  type={resp.get('type')}")

p = last.get("payload", {})
ok = True
if last.get("type") != "analysis_result": print("❌ not an analysis_result:", json.dumps(p)[:300]); ok=False
summ = p.get("summary", [])
joined = " ".join(summ) if isinstance(summ,list) else str(summ)
if not summ: print("❌ empty summary"); ok=False
if "Stub" in joined or "CACTUS_MODEL_PATH" in joined: print("❌ STUB output detected:", joined[:200]); ok=False
if not p.get("risk_level"): print("❌ no risk_level"); ok=False

print("\n── steady-state (warm) latency:", f"{min(lat[1:]):.1f}s..{max(lat[1:]):.1f}s ──")
print("── sample analysis ──")
print("  risk_level:", p.get("risk_level"))
print("  summary:", summ)
print("  risk_reasons:", p.get("risk_reasons"))
print("  impacted_files:", [f.get("path") if isinstance(f,dict) else f for f in p.get("impacted_files",[])])
print("  confidence:", p.get("confidence"))
sys.exit(0 if ok else 1)
PY
RC=$?
[ $RC -eq 0 ] && echo "✅ PASS: senior produces real analysis" || echo "❌ FAIL (rc=$RC)"
exit $RC
