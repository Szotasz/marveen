#!/bin/bash
# ADMINPREREQNODEIMPL1218: the real install-linux.sh in a clean container of a real distro (real apt, real gpg, real
# package servers). Run by .github/workflows/linux-installer.yml, or by hand where docker and the network are allowed.
#   bash scripts/__tests__/install-linux-real-distros.container.sh prereq <image> <nodesource|distro>
#   bash scripts/__tests__/install-linux-real-distros.container.sh full   <image> <nodesource|distro>
# prereq: a wrong pinned key fingerprint stops the Node.js step; then --admin-prereq twice, and where node came from.
# full:   the whole --non-interactive install as a sudo user, until the dashboard answers. No secret: the Claude token
#         file holds a placeholder, so the agents cannot log in and the installer says so; the rest is real.
# No systemd in these containers: the services start through start.sh (nohup), not through the user units.
set -u
MODE="${1:-}"; IMG="${2:-}"; WANT="${3:-}"
case "$MODE:$WANT" in prereq:nodesource|prereq:distro|full:nodesource|full:distro) ;; *) sed -n '4,5p' "$0" >&2; exit 2 ;; esac
[ -n "$IMG" ] || exit 2
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail_t() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail_t "$1 (expected '$2', got '$3')"; fi; }
assert_contains() { case "$2" in *"$3"*) pass "$1" ;; *) fail_t "$1 (missing '$3')" ;; esac; }

CONTAINERS=()
cleanup() { [ "${#CONTAINERS[@]}" -eq 0 ] || docker rm -f "${CONTAINERS[@]}" >/dev/null 2>&1; }
trap cleanup EXIT
C=""
# A VPS-like base: the image plus sudo and the CA certificates; the checkout is copied in, owned by root.
fresh() {
  C=$(docker run -d -e TERM=xterm -e MARVEEN_LANG=en "$IMG" sleep 7200) || exit 2
  CONTAINERS+=("$C")
  x 'apt-get update -qq >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq sudo ca-certificates >/dev/null' \
    || { echo "the base packages did not install: the distro's servers, not the installer"; exit 2; }
  x 'mkdir -p /opt/m' && docker cp -q "$REPO/install-linux.sh" "$C:/opt/m/" && docker cp -q "$REPO/install-lang.sh" "$C:/opt/m/" || exit 2
  x 'chown -R root:root /opt/m && chmod -R go-w /opt/m' || exit 2
}
x() { docker exec -i "$C" bash -c "$1" </dev/null; }

KEYRING=/usr/share/keyrings/nodesource.gpg
SOURCES=/etc/apt/sources.list.d/nodesource.sources
PINNED="$(sed -n 's/^NODESOURCE_KEY_FPR="\([0-9A-F]\{40\}\)"$/\1/p' "$REPO/install-linux.sh")"
assert_eq "the installer pins one 40-digit fingerprint" 40 "${#PINNED}"

# Where the INSTALLED nodejs came from: the repository line apt prints under the "***" version.
node_origin() { x 'apt-cache policy nodejs | awk "/^ \*\*\* /{on=1; next} on && /https?:/{print \$2; exit}"'; }
assert_node() {
  local major origin
  major=$(x 'node -p "process.versions.node.split(\".\")[0]"')
  if [ "${major:-0}" -ge 20 ] 2>/dev/null; then pass "node >= 20 ($(x 'node --version'))"; else fail_t "node >= 20 (got '${major}')"; fi
  if x 'npm --version >/dev/null'; then pass "npm runs ($(x 'npm --version'))"; else fail_t "npm runs"; fi
  origin=$(node_origin)
  if [ "$WANT" = nodesource ]; then
    assert_eq "nodejs came from NodeSource" "https://deb.nodesource.com/node_22.x" "$origin"
    assert_eq "the keyring holds the pinned key and no other" "$PINNED" \
      "$(x "gpg --with-colons --show-keys $KEYRING 2>/dev/null | awk -F: '/^pub:/{p=1; next} p && /^fpr:/{print \$10; p=0}'")"
  else
    case "$origin" in ''|*nodesource*) fail_t "nodejs came from the distro (got '$origin')" ;; *) pass "nodejs came from the distro ($origin)" ;; esac
    assert_eq "no NodeSource file was written" none "$(x "ls $KEYRING $SOURCES 2>/dev/null || echo none")"
  fi
}

run_prereq() {
  echo "A. another pinned fingerprint: the Node.js step stops and nothing is trusted"
  fresh
  x '. /etc/os-release; echo "  $PRETTY_NAME $(dpkg --print-architecture)"'
  docker image inspect --format '  {{join .RepoDigests " "}}' "$IMG"
  x 'sed -i "s/^NODESOURCE_KEY_FPR=.*/NODESOURCE_KEY_FPR=\"0000000000000000000000000000000000000000\"/" /opt/m/install-linux.sh'
  assert_eq "the copy pins another key" 1 "$(x 'grep -c "^NODESOURCE_KEY_FPR=\"0\{40\}\"$" /opt/m/install-linux.sh')"
  # The distro's own node needs no key. A sources file on disk (a partial first run) sends that distro down the same step.
  [ "$WANT" = distro ] && x "touch $SOURCES"
  OUT=$(x 'cd /root && bash /opt/m/install-linux.sh --admin-prereq 2>&1; echo "rc=$?"')
  assert_contains "rc 1" "$OUT" "rc=1"
  assert_contains "says the key is not the known one, with the key it got" "$OUT" "$PINNED"
  assert_eq "no keyring was written" none "$(x "ls $KEYRING 2>/dev/null || echo none")"
  assert_eq "node was not installed" none "$(x 'command -v node || echo none')"
  [ "$FAIL" -eq 0 ] || printf '%s\n' "$OUT" | tail -40

  echo "B. --admin-prereq on a clean $IMG"
  fresh
  OUT=$(x 'cd /root && bash /opt/m/install-linux.sh --admin-prereq 2>&1; echo "rc=$?"')
  assert_contains "rc 0" "$OUT" "rc=0"
  assert_node
  FIRST=$(x 'node --version')
  echo "C. again"
  OUT2=$(x 'cd /root && bash /opt/m/install-linux.sh --admin-prereq 2>&1; echo "rc=$?"')
  assert_contains "rc 0" "$OUT2" "rc=0"
  assert_contains "nothing left to install" "$OUT2" "every package was already there"
  assert_eq "the same node" "$FIRST" "$(x 'node --version')"
  [ "$FAIL" -eq 0 ] || printf '%s\n---- second run\n%s\n' "$OUT" "$OUT2" | tail -80
}

run_full() {
  echo "The whole install on a clean $IMG, until the dashboard answers"
  fresh
  x '. /etc/os-release; echo "  $PRETTY_NAME $(dpkg --print-architecture)"'
  docker image inspect --format '  {{join .RepoDigests " "}}' "$IMG"
  x 'useradd -m -s /bin/bash owner && echo "owner ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/owner && mkdir /home/owner/marveen'
  docker cp -q "$REPO/." "$C:/home/owner/marveen/" || exit 2
  x 'mkdir -p /home/owner/marveen/store && echo no-login-in-this-test > /home/owner/marveen/store/.claude-oauth-token && chmod 600 /home/owner/marveen/store/.claude-oauth-token && chown -R owner: /home/owner'
  docker exec -i -u owner -w /home/owner/marveen "$C" bash -c \
    'HOME=/home/owner USER=owner MARVEEN_OWNER_NAME="Teszt Elek" MARVEEN_CHANNEL=gromzo MARVEEN_BOT_NAME=Marveen MARVEEN_SWAP=n timeout 2400 bash install-linux.sh --non-interactive; echo "rc=$?"' \
    </dev/null 2>&1 | tee /tmp/linux-installer-full.log
  OUT=$(cat /tmp/linux-installer-full.log)
  echo ""
  assert_contains "rc 0" "$(printf '%s\n' "$OUT" | tail -1)" "rc=0"
  assert_node
  CODE=000
  for _ in $(seq 1 30); do
    CODE=$(x 'curl -s -o /dev/null -w "%{http_code}" --max-time 5 http://localhost:3420/')
    [ "$CODE" = 200 ] && break
    sleep 2
  done
  assert_eq "the dashboard answers" 200 "$CODE"
  assert_eq "its API refuses a call without the token" 401 "$(x 'curl -s -o /dev/null -w "%{http_code}" --max-time 5 http://localhost:3420/api/agents')"
  assert_eq "its API answers with the install's own token" 200 \
    "$(x 'curl -s -o /dev/null -w "%{http_code}" --max-time 20 -H "Authorization: Bearer $(cat /home/owner/marveen/store/.dashboard-token)" http://localhost:3420/api/agents')"
  if [ "$FAIL" -ne 0 ]; then echo "---- boot.log, dashboard.log"; x 'cd /home/owner/marveen/store && tail -40 boot.log dashboard.log'; fi
}

"run_$MODE"
echo ""
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
