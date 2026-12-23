#!/bin/sh
set -eu

# Render, Railway and Docker named volumes can mount /app/data as root-owned.
# Fix the ownership, then run the API as the unprivileged node user.
if [ "$(id -u)" = "0" ]; then
  mkdir -p /app/data
  chown -R node:node /app/data
  exec gosu node "$@"
fi

exec "$@"
