#!/usr/bin/env bash
set -euo pipefail

# Report tag/digest pairs on stdout so the release can compare snapshots.
image=ghcr.io/caporro/lmr
reference="$image:${1:?supply an existing tag to test}"
anonymous="$RUNNER_TEMP/antigravity-anonymous"
mkdir -p "$anonymous"
printf '%s\n' '{"auths":{"ghcr.io":{}}}' > "$anonymous/config.json"
if docker --config "$anonymous" pull --platform linux/amd64 "$reference" > "$anonymous/pull.log" 2>&1; then
  echo "Anonymous pull unexpectedly succeeded for $reference" >&2
  exit 1
fi
if ! grep -Eiq 'unauthorized|authentication required|pull access denied|denied:|registry: (denied|forbidden)' "$anonymous/pull.log"; then
  cat "$anonymous/pull.log" >&2
  exit 1
fi
echo "Anonymous pull denied for $reference" >&2

config="${DOCKER_CONFIG:-$HOME/.docker}/config.json"
tags=$(skopeo list-tags --authfile "$config" "docker://$image" | jq -er '.Tags | sort[]')
while IFS= read -r tag; do
  digest=$(docker buildx imagetools inspect "$image:$tag" --format '{{.Manifest.Digest}}')
  [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]
  printf '%s %s\n' "$tag" "$digest"
done <<< "$tags"
