#!/bin/sh
set -eu
umask 077
mkdir -p "$XDG_RUNTIME_DIR" "$HOME/.local/share/lm-runner"
unlock="$HOME/.local/share/lm-runner/keyring-passphrase"
if [ ! -f "$unlock" ]; then
  node --input-type=module -e '
    import { randomBytes } from "node:crypto";
    import { writeFileSync } from "node:fs";
    writeFileSync(process.argv[1], randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  ' "$unlock"
fi
dbus-daemon --session --fork --nopidfile --address="$DBUS_SESSION_BUS_ADDRESS"
gnome-keyring-daemon --unlock --components=secrets < "$unlock" > /dev/null
exec "$@"
