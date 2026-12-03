#!/bin/bash
# Fixed Z.ai launcher; entered only inside the mandatory isolated namespace.
set -u
M="$1"; shift
[ -r /run/zai-token ] && [ -S /run/zai-proxy.sock ] || exit 2
python3 -c '
import socket, threading
def pump(a, b):
    try:
        while (d := a.recv(65536)):
            b.sendall(d)
        b.shutdown(socket.SHUT_WR)
    except OSError:
        a.close(); b.close()
L = socket.socket()
L.bind(("127.0.0.1", 18080))
L.listen(64)
print("ready", flush=True)
while True:
    c, _ = L.accept()
    u = socket.socket(socket.AF_UNIX)
    try:
        u.connect("/run/zai-proxy.sock")
    except OSError:
        c.close()
        continue
    threading.Thread(target=pump, args=(c, u), daemon=True).start()
    threading.Thread(target=pump, args=(u, c), daemon=True).start()
' < /dev/null > /tmp/bridge.log 2>&1 &
for _ in $(seq 100); do grep -q ready /tmp/bridge.log 2>/dev/null && break; sleep 0.1; done
grep -q ready /tmp/bridge.log || { echo "agent: the egress bridge did not start" >&2; cat /tmp/bridge.log >&2; exit 2; }
export HTTPS_PROXY=http://127.0.0.1:18080 HTTP_PROXY=http://127.0.0.1:18080
export ANTHROPIC_AUTH_TOKEN="$(cat /run/zai-token)"
export ANTHROPIC_BASE_URL=https://api.z.ai/api/anthropic
export ANTHROPIC_MODEL="$M" CLAUDE_CONFIG_DIR=/home/agent/.claude
export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 PYTHONDONTWRITEBYTECODE=1
mkdir -p "$CLAUDE_CONFIG_DIR"
exec claude -p --output-format stream-json --verbose --dangerously-skip-permissions --model "$M" --setting-sources user "$@"
