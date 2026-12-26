# AGENTS.md

## Repo vs Live Runtime Directory

- **Never edit `~/.omp/agent/ternbot` directly** for code changes. Edit tracked sources in this repo (`bun/`), then sync with:
  ```bash
  ./bun/install.sh
  ```
- `bun/install.sh` atomically copies only the 14 tracked files into `$TERNBOT_DIR` (default `~/.omp/agent/ternbot`) and leaves user/runtime state untouched (`bots.json`, `feed*.json`, `runtime/`, `sock/`, `attachments/`, `suggestions.json`, `host.json`, `hive.jsonl`, `hive-state.json`, `soul/<id>.md`).
- Machine-specific prompt rules live in untracked `$TERNBOT_DIR/host.json` (read via `hostRule()` in `bun/registry.ts`). Keep tracked sources generic—never hardcode hostnames, paths, or device IDs.

## Verification Commands

Run all Bun unit tests from the repo root:

```bash
bun test bun/autosleep.test.ts bun/feed.test.ts bun/hive.test.ts bun/reconnect.test.ts
```

## Reload Boundaries

- **Bun companion (`bun/*.ts`, `bun/*.sh`):** Run `./bun/install.sh`, then `bun ~/.omp/agent/ternbot/cli.ts reload` to reconnect live OMP sessions.
- **Tern plugin (`plugin.toml`, `host.luau`, `window.luau`, `styles.css`):** Reload the plugin in Tern. `window.luau` checks `tern.runtime.os == "ios"` and disables host CLI calls on iOS; keep PTY Hub (`hub.ts`) compatible with mobile/web clients.

## Core Invariants

- **Session continuation (`threadSessionId`):** When an OMP session compacts or continues under a new session file, `bun/extension.ts` checks `matchesBotSession()` (`bun/feed.ts`) and records `threadSessionId` in `TernBotRuntimeRecord` so replies still route to the bot's registered Hub thread.
- **Live traces (`TraceBuilder`):** `bun/extension.ts` builds bounded thinking/tool traces (`TernBotTrace`) in `runtime/*.json` while a bot is working, attaches the final trace to the bot's `TernBotFeedItem` on reply, and clears `activity`/`trace` when idle.
- **Delivery receipts (`TernBotReceipt`):** `sent` → `delivered` → `seen` → `done` are set exclusively by the harness (`bun/extension.ts` / `bun/registry.ts`), never by model output.
