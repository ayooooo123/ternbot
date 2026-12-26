#!/usr/bin/env bash
# Installs the TernBot Bun companion into $TERNBOT_DIR (default ~/.omp/agent/ternbot).
# Copies tracked sources only. Data (bots.json, feed*.json, runtime/, sock/,
# attachments/, suggestions.json, host.json, hive.jsonl, hive-state.json) is never touched.
set -euo pipefail
src="$(cd "$(dirname "$0")" && pwd)"
dest="${TERNBOT_DIR:-$HOME/.omp/agent/ternbot}"
mkdir -p "$dest"
files=(attachments.ts catchup.ts cli.ts extension.ts feed.ts forward.ts hive.ts hive-ingest.ts hub.ts hubwire.ts hygiene.ts ipc.ts ledger-types.ts ledger.ts live.ts probes.ts promises.ts registry.ts release-wake.ts score.ts snapshot.ts suggest.ts tsp.ts types.ts hub-launch.sh launcher.sh)
for f in "${files[@]}"; do
	tmp="$dest/.$f.install"
	cp "$src/$f" "$tmp"
	mv -f "$tmp" "$dest/$f"
done
chmod +x "$dest/launcher.sh" "$dest/hub-launch.sh"
echo "installed ${#files[@]} files into $dest"
if [[ ! -f "$dest/host.json" ]]; then
	echo "warning: $dest/host.json is missing; presets use generic host rules (keys: labOffload, fleetScope, fleetDevice, autoresearchOffload)" >&2
fi
