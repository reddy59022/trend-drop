#!/usr/bin/env bash
# Local MongoDB for the local-database E2E suite.
#
# The E2E harness (server/e2eServer.js) creates and re-seeds only the
# `trenddrop-e2e` database; nothing else on this server is touched.
#
# Usage:
#   scripts/local-mongo.sh start     # fork mongod on 127.0.0.1:27017
#   scripts/local-mongo.sh stop
#   scripts/local-mongo.sh status
#
# Binary/data locations default to ~/.local and can be overridden:
#   MONGOD_BIN=/path/to/mongod MONGO_DATA_DIR=/path/to/db scripts/local-mongo.sh start
#
# Installing the binary once (macOS):
#   brew tap mongodb/brew && brew install mongodb-community@7.0
# If Homebrew cannot build it for this macOS version, any official mongod
# 7.x binary works — copy it to $MONGOD_BIN.
set -euo pipefail

MONGOD_BIN="${MONGOD_BIN:-$HOME/.local/bin/mongod}"
MONGO_ROOT="${MONGO_ROOT:-$HOME/.local/var/mongodb}"
MONGO_DATA_DIR="${MONGO_DATA_DIR:-$MONGO_ROOT/data}"
MONGO_LOG="${MONGO_LOG:-$MONGO_ROOT/log/mongod.log}"
PORT="${MONGO_PORT:-27017}"
PID_MATCH="mongod --dbpath $MONGO_DATA_DIR"

running() { pgrep -f "$PID_MATCH" >/dev/null 2>&1; }

case "${1:-status}" in
  start)
    if running; then
      echo "mongod already running on 127.0.0.1:$PORT (data: $MONGO_DATA_DIR)"
      exit 0
    fi
    [ -x "$MONGOD_BIN" ] || { echo "mongod not found at $MONGOD_BIN — see header for install steps" >&2; exit 1; }
    mkdir -p "$MONGO_DATA_DIR" "$(dirname "$MONGO_LOG")"
    "$MONGOD_BIN" --dbpath "$MONGO_DATA_DIR" --bind_ip 127.0.0.1 --port "$PORT" \
      --logpath "$MONGO_LOG" --fork >/dev/null
    sleep 1
    running && echo "mongod started on 127.0.0.1:$PORT (data: $MONGO_DATA_DIR)" \
      || { echo "mongod failed to start; see $MONGO_LOG" >&2; exit 1; }
    ;;
  stop)
    if running; then
      pkill -f "$PID_MATCH" && echo "mongod stopped"
    else
      echo "mongod is not running"
    fi
    ;;
  status)
    if running; then
      echo "mongod running on 127.0.0.1:$PORT (data: $MONGO_DATA_DIR)"
      nc -z 127.0.0.1 "$PORT" && echo "port $PORT reachable"
    else
      echo "mongod is not running"
      exit 1
    fi
    ;;
  *)
    echo "usage: $0 {start|stop|status}" >&2
    exit 2
    ;;
esac
