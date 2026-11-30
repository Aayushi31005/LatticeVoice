#!/bin/bash
set -e

cd "$(dirname "$0")"
PORT="${PORT:-8000}"
URL="http://localhost:${PORT}"

if curl --fail --silent "${URL}/api/health" >/dev/null 2>&1; then
  open "$URL"
  exit 0
fi

PORT="$PORT" python3 -m backend.app &
server_pid=$!
cleanup() {
  kill "$server_pid" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

ready=0
for attempt in {1..40}; do
  if curl --fail --silent "${URL}/api/health" >/dev/null 2>&1; then
    ready=1
    break
  fi
  if ! kill -0 "$server_pid" 2>/dev/null; then
    wait "$server_pid"
  fi
  sleep 0.25
done

if [ "$ready" -ne 1 ]; then
  echo "LatticeVoice did not start on port ${PORT}. Check whether that port is already in use."
  exit 1
fi

open "$URL"
echo "LatticeVoice is running at ${URL}. Keep this Terminal window open during the demo."
wait "$server_pid"
