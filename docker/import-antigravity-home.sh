#!/bin/sh
# Run with the old instance stopped. The old home is mounted read-only.
set -eu
umask 077
if [ ! -d /legacy-home/.gemini ] && [ ! -d /legacy-home/.local/share/lm-runner ]; then
  echo "No Antigravity profile found in /legacy-home" >&2
  exit 1
fi
if [ -e /data/antigravity ] || [ -L /data/antigravity ]; then
  echo "Destination /data/antigravity already exists. Existing profile preserved." >&2
  exit 1
fi
stage=$(mktemp -d /data/.antigravity-import.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
cp -a /legacy-home/. "$stage/"
mv -T "$stage" /data/antigravity
