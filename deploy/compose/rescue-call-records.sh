#!/usr/bin/env bash
# Call records PostgreSQL refused are in a folder of the FreeSWITCH container. Before zc_cdr_spool was a volume (152),
# that folder was deleted whenever the container was created again. Use this once, when moving to that version:
#
#   docker compose stop freeswitch                     # a stopped container still has the files
#   ./rescue-call-records.sh save /root/call-records   # before anything creates the container again
#   ... the release: migration 152, then freeswitch and cdr-recovery ...
#   ./rescue-call-records.sh load /root/call-records   # cdr-recovery loads each call that is not in cdrs yet
#
# The files hold phone numbers: they are made readable for the current user only, and only counts are printed.
# Running load twice is harmless. Delete the saved folder when `load` has been checked.
# FS_CONTAINER names the container when it is not the one of this stack.
set -euo pipefail
umask 077
usage() { sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
[ $# -eq 2 ] || usage
dir=$(realpath -m "$2")
cd "$(dirname "$0")"
where=/var/log/freeswitch/cdr-pg-csv
fs=${FS_CONTAINER:-$(docker compose ps -aq freeswitch | head -1)}
[ -n "$fs" ] || { echo "no freeswitch container found (set FS_CONTAINER)" >&2; exit 1; }

case "$1" in
  save)
    [ ! -e "$dir" ] || { echo "$dir exists already: give a new folder" >&2; exit 1; }
    mkdir -p "$dir"
    if ! err=$(docker cp "$fs:$where/." "$dir" 2>&1 >/dev/null); then
      rmdir "$dir"
      case "$err" in
        *"ould not find"* | *"o such"*) echo "the container has no $where: nothing to save"; exit 0 ;;
      esac
      echo "NOT saved: $err" >&2
      exit 1
    fi
    chmod -R u+rwX,go= "$dir"
    total=0
    for f in "$dir"/*; do
      [ -f "$f" ] || continue
      n=$(grep -c '^INSERT INTO' "$f" || true)
      none=$(grep -c 'VALUES (null,' "$f" || true)
      echo "$(basename "$f"): $n rows, $none of them without a company"
      total=$((total + n))
    done
    echo "saved $total rows in $dir"
    [ -z "$(find "$dir" -name '*.csv*' -size +0)" ] || echo "WARNING: .csv files are kept here but cannot be loaded: they do not name their columns" >&2
    ;;
  load)
    docker exec "$fs" sh -c 'grep -q " $1 " /proc/mounts' sh "$where" \
      || { echo "$where is not a volume in this container: release that first" >&2; exit 1; }
    i=0
    for f in "$dir"/cdr-spool.sql*; do
      [ -s "$f" ] || continue
      i=$((i + 1))
      # its own name: never the one FreeSWITCH writes to. Owner and name are set before cdr-recovery may see it.
      docker cp "$f" "$fs:$where/rescue.tmp" >/dev/null 2>&1 || { echo "cannot copy $(basename "$f") into the container" >&2; exit 1; }
      docker exec -u 0 "$fs" sh -c 'chown "$(stat -c %u:%g "$1")" "$1/rescue.tmp" && chmod 600 "$1/rescue.tmp" && mv "$1/rescue.tmp" "$1/cdr-spool.sql.rescued-$2"' \
        sh "$where" "$(date +%s)-$i"
    done
    echo "$i files handed over. Within two minutes: docker compose logs --since 5m cdr-recovery"
    ;;
  *) usage ;;
esac
