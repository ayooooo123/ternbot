#!/usr/bin/env bash
# Installs the TernBot Bun companion into $TERNBOT_DIR (default ~/.omp/agent/ternbot).
# Copies tracked sources only. Data (bots.json, feed*.json, runtime/, sock/,
# attachments/, suggestions.json, host.json, hive.jsonl, hive-state.json) is never touched.
#
# The Hub draws through Tern's TypeScript SDK, pinned to one exact release that matches the
# installed Tern. Its npm tarball is fetched by exact URL, checked against the pinned sha512
# (any mismatch stops the install before anything changes) and unpacked into
# $dest/node_modules/@stencil-hq/tern. No package manager and no package.json are involved.
#
# Before replacing anything the previous install is kept in $dest/.rollback/.
# Undo, one command:  bun/install.sh --rollback
set -euo pipefail
src="$(cd "$(dirname "$0")" && pwd)"
dest="${TERNBOT_DIR:-$HOME/.omp/agent/ternbot}"
files=(attachments.ts catchup.ts cli.ts extension.ts feed.ts forward.ts hive.ts hive-ingest.ts hub.ts hubwire.ts hygiene.ts inbox.ts ipc.ts live.ts registry.ts snapshot.ts suggest.ts tern-extras.ts types.ts hub-launch.sh launcher.sh)
# Files earlier installs had that this one no longer ships.
retired=(tsp.ts)
sdk_version=1.0.3
sdk_url="https://registry.npmjs.org/@stencil-hq/tern/-/tern-${sdk_version}.tgz"
sdk_sha512="ohL/6SkMPDQlfZ7B5StkHvjmzvE4dCts8wl3UbHHF7axCi/4zibryIyjc51dZwRVCUnZVoRXZ6dRIfqZPBYmoA=="
sdk_dir="$dest/node_modules/@stencil-hq/tern"
back="$dest/.rollback"

if [[ "${1:-}" == "--rollback" ]]; then
	[[ -f "$back/files.txt" ]] || { echo "no rollback saved in $back" >&2; exit 1; }
	while IFS= read -r f; do
		if [[ -e "$back/src/$f" ]]; then cp "$back/src/$f" "$dest/.$f.install" && mv -f "$dest/.$f.install" "$dest/$f"; else rm -f "$dest/$f"; fi
	done <"$back/files.txt"
	if [[ -d "$back/node_modules" ]]; then
		rm -rf "$dest/node_modules" && cp -R "$back/node_modules" "$dest/node_modules"
	else
		rm -rf "$dest/node_modules"
	fi
	echo "rolled back $dest to the install saved in $back"
	exit 0
fi

mkdir -p "$dest"

# 1. Fetch and verify the SDK first: nothing in $dest changes unless it checks out.
if [[ "$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$sdk_dir/package.json" 2>/dev/null | head -1)" != "$sdk_version" ]]; then
	tmp="$(mktemp -d)"
	trap 'rm -rf "$tmp"' EXIT
	curl -fsSL --proto '=https' "$sdk_url" -o "$tmp/sdk.tgz"
	got="$(openssl dgst -sha512 -binary "$tmp/sdk.tgz" | base64 | tr -d '\n')"
	if [[ "$got" != "$sdk_sha512" ]]; then
		echo "SDK tarball sha512 mismatch: got $got, want $sdk_sha512; nothing installed" >&2
		exit 1
	fi
	tar -xzf "$tmp/sdk.tgz" -C "$tmp"
	sdk_new="$tmp/package"
else
	sdk_new=""
fi

# 2. Save what this install replaces; a reinstall of the same files keeps the older save.
same=$([[ -z "$sdk_new" ]] && echo 1 || echo 0)
for f in "${files[@]}"; do cmp -s "$src/$f" "$dest/$f" || same=0; done
for f in "${retired[@]}"; do [[ -e "$dest/$f" ]] && same=0; done
if [[ "$same" == 0 ]]; then
	rm -rf "$back" && mkdir -p "$back/src"
	printf '%s\n' "${files[@]}" "${retired[@]}" >"$back/files.txt"
	for f in "${files[@]}" "${retired[@]}"; do
		if [[ -e "$dest/$f" ]]; then cp "$dest/$f" "$back/src/$f"; fi
	done
	if [[ -d "$dest/node_modules" ]]; then cp -R "$dest/node_modules" "$back/node_modules"; fi
fi

# 3. Install.
if [[ -n "$sdk_new" ]]; then
	mkdir -p "$(dirname "$sdk_dir")"
	rm -rf "$sdk_dir.install"
	cp -R "$sdk_new" "$sdk_dir.install"
	rm -rf "$sdk_dir" && mv "$sdk_dir.install" "$sdk_dir"
fi
for f in "${files[@]}"; do
	tmpf="$dest/.$f.install"
	cp "$src/$f" "$tmpf"
	mv -f "$tmpf" "$dest/$f"
done
for f in "${retired[@]}"; do rm -f "$dest/$f"; done
chmod +x "$dest/launcher.sh" "$dest/hub-launch.sh"
echo "installed ${#files[@]} files and @stencil-hq/tern@$sdk_version into $dest (undo: $0 --rollback)"
if [[ ! -f "$dest/host.json" ]]; then
	echo "warning: $dest/host.json is missing; presets use generic host rules (keys: labOffload, fleetScope, fleetDevice, autoresearchOffload)" >&2
fi
