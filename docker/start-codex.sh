#!/bin/sh
set -eu
umask 077
if [ -n "${LRP_TOKEN_FILE:-}" ]; then
  LRP_TOKEN=$(cat "$LRP_TOKEN_FILE")
  export LRP_TOKEN
fi
if [ -n "${LRP_SECRETS_KEY_FILE:-}" ]; then
  LRP_SECRETS_KEY=$(cat "$LRP_SECRETS_KEY_FILE")
  export LRP_SECRETS_KEY
fi
mkdir -p "$CODEX_HOME"
# Account login persists in CODEX_HOME; do not bake credentials into the image.
exec "$@"
