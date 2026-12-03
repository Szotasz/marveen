#!/bin/bash
W="$1"; KEYFD="$2"; shift 2
[ -d "$W" ] || { echo "sandbox: no workdir $W" >&2; exit 2; }
case "$KEYFD" in
    -) ;;
    *[!0-9]*|'') echo "sandbox: the key is passed as an open fd number (or -), not as a path" >&2; exit 2 ;;
    *) [ -e "/proc/$$/fd/$KEYFD" ] || { echo "sandbox: fd $KEYFD is not open" >&2; exit 2; } ;;
esac
exec {hosts_fd}< <(printf '127.0.0.1\tlocalhost\n127.0.1.1\t%s\n::1\tlocalhost ip6-localhost ip6-loopback\n' "$(uname -n)")
etc=(--tmpfs /etc --ro-bind /etc/ld.so.cache /etc/ld.so.cache --ro-bind /etc/passwd /etc/passwd
     --ro-bind /etc/group /etc/group --ro-bind /etc/alternatives /etc/alternatives --ro-bind-data "$hosts_fd" /etc/hosts
     --ro-bind-try /etc/services /etc/services --ro-bind-try /etc/protocols /etc/protocols
     --ro-bind-try /etc/nsswitch.conf /etc/nsswitch.conf --ro-bind-try /etc/localtime /etc/localtime
     --ro-bind-try /etc/ssl/certs /etc/ssl/certs --ro-bind-try /etc/ssl/openssl.cnf /etc/ssl/openssl.cnf
     --remount-ro /etc)
args=(--die-with-parent --unshare-all --new-session
      --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/sbin /sbin
      --symlink usr/lib /lib --symlink usr/lib64 /lib64
      "${etc[@]}" --proc /proc --dev /dev --size 536870912 --tmpfs /tmp
      --size 536870912 --tmpfs /home --dir /home/agent --bind "$W" /work --chdir /work)
cli_path=
cl_real=$(readlink -f /usr/bin/claude 2>/dev/null)
if [ -f "$cl_real" ]; then
    case "$cl_real" in
        /usr/*) ;;
        *) args+=(--ro-bind "$cl_real" /run/cli/claude); cli_path=/run/cli: ;;
    esac
fi
[ -n "${AGENT_SCRIPT:-}" ] && args+=(--ro-bind "$AGENT_SCRIPT" /run/agent.sh)
[ -n "${PROXY_SOCK:-}" ] && args+=(--ro-bind "$PROXY_SOCK" /run/zai-proxy.sock)
[ "$KEYFD" != "-" ] && args+=(--ro-bind-data "$KEYFD" /run/zai-token)
if [ -n "${NODE_MODULES:-}" ]; then
    mkdir -p "$W/node_modules" && args+=(--overlay-src "$NODE_MODULES" --tmp-overlay /work/node_modules)
fi
exec env -i PATH=${cli_path}/usr/local/bin:/usr/bin:/bin HOME=/home/agent LANG=C.UTF-8 TERM=dumb \
    /usr/bin/bwrap "${args[@]}" "$@"
