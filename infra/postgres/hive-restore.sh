#!/bin/sh
# hive-restore [--in-place] <backup> [moment|immediate|""] [timeline]
#
# Restores a WAL-G base backup into a fresh data directory, set to replay the archived log up to
# <moment> (ISO 8601, UTC), to the end of the backup itself (immediate) or to the end of the archive,
# then promote.
#
# Without --in-place: the entry point of a throw-away container (a restore drill or a point-in-time
# copy), never the live one. It restores into its own directory and starts Postgres there without
# archiving, because the copy's log must not mix with the live hive's in the storage.
#
# With --in-place: the live hive's own data directory (the postgres volume, the live container
# stopped) is emptied and refilled, and nothing is started. The live container then starts on it
# with its usual flags, replays the log and archives again on a new timeline. `hive backup restore`
# does this, only after a safety backup of what it replaces.
set -eu

IN_PLACE=""
if [ "${1:-}" = "--in-place" ]; then
  IN_PLACE=1
  shift
fi
BACKUP="${1:?usage: hive-restore [--in-place] <backup name or LATEST> [moment|immediate]}"
MOMENT="${2:-}"
# recovery_target_time refuses a time zone abbreviation, and the Z of ISO 8601 is one: write the offset.
MOMENT=$(printf '%s' "$MOMENT" | sed 's/T/ /; s/Z$/+00/')
# The timeline to follow; without it Postgres takes the newest in the archive, which after an abandoned
# restore may not be the hive's present one.
TIMELINE="${3:-}"
if [ -n "$IN_PLACE" ]; then
  DATA=/var/lib/postgresql/data
else
  DATA=/var/lib/postgresql/restore
fi

mkdir -p "$DATA"
if [ -n "$IN_PLACE" ]; then
  echo "hive-restore: emptying $DATA"
  find "$DATA" -mindepth 1 -delete
fi
chown postgres:postgres "$DATA"
chmod 700 "$DATA"

echo "hive-restore: fetching $BACKUP"
gosu postgres wal-g backup-fetch "$DATA" "$BACKUP"

gosu postgres touch "$DATA/recovery.signal"
{
  echo "restore_command = 'wal-g wal-fetch %f %p'"
  if [ -z "$IN_PLACE" ]; then
    echo "archive_mode = 'off'"
  fi
  if [ "$MOMENT" = "immediate" ]; then
    echo "recovery_target = 'immediate'"
    echo "recovery_target_action = 'promote'"
  elif [ -n "$MOMENT" ]; then
    echo "recovery_target_time = '$MOMENT'"
    echo "recovery_target_action = 'promote'"
  fi
  if [ -n "$TIMELINE" ]; then
    echo "recovery_target_timeline = '$TIMELINE'"
  fi
} | gosu postgres tee -a "$DATA/postgresql.auto.conf" > /dev/null

if [ -n "$IN_PLACE" ]; then
  echo "hive-restore: ready; the live container replays the log${MOMENT:+ up to $MOMENT} when it starts"
  exit 0
fi

echo "hive-restore: replaying the log${MOMENT:+ up to $MOMENT}"
exec gosu postgres postgres -D "$DATA" \
  -c archive_mode=off \
  -c listen_addresses='*' \
  -c shared_preload_libraries=pg_stat_statements
