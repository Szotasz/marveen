#!/bin/bash
# HOSTINGERDOCKER1107: the container's start. The code first (atomic, verified: a mismatch stops the start), then the
# first-boot seeds, then supervisor runs the dashboard, the main agent's channels.sh and the two timers.
set -u
# HOSTINGERROUTERENV1208: the Hostinger AI Router key of the compose environment goes to first-boot.sh only, which moves
# it into the vault once. Out of the environment here, before anything starts: the code sync, supervisor, the dashboard
# and every agent it starts run without it (exec below replaces this shell with an environment that lacks it).
ROUTER_KEY_IN="${MARVEEN_HOSTINGER_ROUTER_KEY-}"
unset MARVEEN_HOSTINGER_ROUTER_KEY
# DOCKERSEEDREFRESH1108: the old tree's seed sources, kept before the swap for first-boot's seed refresh. Its failure only
# skips that refresh this time.
bash /opt/marveen-docker/seed-snapshot.sh || echo "entrypoint: WARN: the seed snapshot failed; the seed refresh is skipped this time"
python3 -I /opt/marveen-docker/code-sync.py || { echo "entrypoint: the code sync failed; nothing is started"; exit 1; }
MARVEEN_HOSTINGER_ROUTER_KEY="$ROUTER_KEY_IN" bash /opt/marveen-docker/first-boot.sh || { echo "entrypoint: the first-boot setup failed; nothing is started"; exit 1; }
unset ROUTER_KEY_IN
exec /usr/bin/supervisord -n -c /opt/marveen-docker/supervisord.conf
