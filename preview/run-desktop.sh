#!/usr/bin/env bash
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
port="${1:-0}"
if [[ ! "$port" =~ ^[0-9]{1,5}$ ]] || (( 10#$port > 65535 )); then
  echo "Usage: bash preview/run-desktop.sh [port; 0 chooses a free port]" >&2
  exit 2
fi
if [[ ! -x "$repo/server/node_modules/.bin/tsx" ]]; then
  echo "Install the server dependencies first: npm --prefix server ci" >&2
  exit 2
fi
for command in ffmpeg ffprobe; do
  command -v "$command" >/dev/null || { echo "Missing $command" >&2; exit 2; }
done

runtime="$(mktemp -d /tmp/blipp-desktop.XXXXXX)"
app_pid=
postgres_started=
cleanup() {
  if [[ -n "$app_pid" ]]; then
    kill "$app_pid" 2>/dev/null || true
    wait "$app_pid" 2>/dev/null || true
  fi
  if [[ -n "$postgres_started" ]]; then
    pg_ctl -D "$runtime/db" -m fast -w stop >/dev/null || return
  fi
  rm -rf -- "$runtime"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ -z "${BLIPP_DESKTOP_DATABASE_URL:-}" ]]; then
  for command in initdb pg_ctl createdb; do
    command -v "$command" >/dev/null || { echo "Missing $command. Install postgresql-server or set BLIPP_DESKTOP_DATABASE_URL." >&2; exit 2; }
  done
  mkdir "$runtime/socket"
  initdb -D "$runtime/db" -U blipp_desktop --auth-local=trust --auth-host=scram-sha-256 >/dev/null
  if ! pg_ctl -D "$runtime/db" -l "$runtime/postgres.log" \
    -o "-c listen_addresses= -c unix_socket_directories=$runtime/socket" -w start >/dev/null; then
    cat "$runtime/postgres.log" >&2
    exit 1
  fi
  postgres_started=yes
  createdb -h "$runtime/socket" -U blipp_desktop blipp_desktop
  export BLIPP_DESKTOP_DATABASE_URL="postgresql://blipp_desktop@localhost/blipp_desktop?host=$runtime/socket"
fi
export BLIPP_DESKTOP_PORT="$port"
export BLIPP_DESKTOP_DATA="$runtime"
cd "$repo/server"
node --import tsx src/desktop.ts &
app_pid=$!
wait "$app_pid"
