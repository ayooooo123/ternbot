# TernBot

TernBot is a Tern plugin and Bun companion that lets you run, monitor, and chat with multiple OMP coding-agent bots from a single Hub or roster view. It is built for developers using Tern and OMP who want quick replies, task delegation, and live tool-call traces across parallel agent sessions.

## Architecture

TernBot splits UI rendering from host-side process management over a local Unix socket and CLI boundary:

```mermaid
flowchart LR
  subgraph Tern["Tern Client / Host (Luau)"]
    W["window.luau<br/>Commands & Hub launcher"]
    H["host.luau<br/>Hub & Bots blocks"]
  end

  subgraph Companion["Host Companion (~/.omp/agent/ternbot)"]
    CLI["bun/cli.ts<br/>Control & snapshot CLI"]
    HUB["bun/hub.ts<br/>PTY TSP Hub UI"]
    REG["bun/registry.ts<br/>bots.json, feed.json, runtime/"]
  end

  subgraph Agents["OMP Agent Sessions"]
    EXT["bun/extension.ts<br/>OMP companion extension"]
  end

  W -->|spawns hub-launch.sh / runs cli.ts| HUB
  H -->|runs cli.ts| CLI
  HUB -->|runs cli.ts| CLI
  CLI <-->|Unix sockets in sock/| EXT
  CLI --> REG
  EXT --> REG
```

- **Tern plugin (`plugin.toml`, `host.luau`, `window.luau`, `styles.css`):** Registers the `hub` (`✨ TernBot Hub`) and `bots` (`TernBots`) blocks and launches the host PTY Hub (`hub-launch.sh`).
- **Bun companion (`bun/`):** Installed into `~/.omp/agent/ternbot` (or `$TERNBOT_DIR`). `cli.ts` manages bot lifecycle, snapshots, attachments, and IPC; `hub.ts` renders the interactive TSP Hub; `extension.ts` runs inside each OMP session to handle Unix-socket prompts, delivery receipts, and live traces.

## Install and Reload

1. Sync the tracked Bun companion files into `~/.omp/agent/ternbot` (preserves runtime data such as `bots.json`, `feed.json`, `runtime/`, `sock/`, `attachments/`, and `host.json`):

```bash
./bun/install.sh
```

Expected output:

```text
installed 14 files into /path/to/home/.omp/agent/ternbot
```

2. Reload live bots after updating `bun/` sources so running OMP sessions pick up the new companion code:

```bash
bun ~/.omp/agent/ternbot/cli.ts reload
```

Expected output (JSON):

```json
{"ok":true,"reloaded":["..."],"skipped":[]}
```

3. For plugin UI changes (`plugin.toml`, `host.luau`, `window.luau`, `styles.css`), reload the TernBot plugin in Tern.

### Environment overrides

- `TERNBOT_DIR`: Companion install and state directory (default `~/.omp/agent/ternbot`).
- `TERNBOT_BUN`: Path to the `bun` binary used by `host.luau` and `window.luau` (defaults to `/opt/homebrew/bin/bun` on macOS, `bun` elsewhere).
- `TERNBOT_HUB_LAUNCH`: Override for the Hub launcher script (default `$HOME/.omp/agent/ternbot/hub-launch.sh`).

## Running Tests

Run the Bun test suite from the repository root:

```bash
bun test bun/autosleep.test.ts bun/feed.test.ts bun/hive.test.ts bun/reconnect.test.ts
```

Or run all test files in `bun/`:

```bash
bun test bun/
```

## Key Files

| Path | Role |
| --- | --- |
| `plugin.toml` | Tern plugin manifest (`hub` and `bots` fullscreen blocks). |
| `host.luau` | Tern host plugin UI for the Hub and Bots roster blocks. |
| `window.luau` | Tern window commands, Hub tab focus/launch, and CLI bridge. |
| `styles.css` | Stylesheet for the Tern plugin blocks. |
| `bun/install.sh` | Atomic installer copying tracked companion files into `$TERNBOT_DIR`. |
| `bun/cli.ts` | Host CLI (`snapshot`, `roster`, `send`, `stop`, `sleep`, `wake`, `reload`, `reconnect`, `create`, `spawn-preset`, `delete`, `open-hub`, `open-chat`, `browser`). |
| `bun/hub.ts` | Native PTY TSP Hub interface for desktop, mobile, and web Tern clients. |
| `bun/extension.ts` | OMP companion extension: Unix socket server, `SOUL.md` voice loading, delivery receipts, and live trace recording. |
| `bun/registry.ts` | Registry (`bots.json`), feed (`feed.json`), runtime records (`runtime/`), socket paths (`sock/`), and presets (`lab`, `ship`, `fleet`, `scout`, `custom`). |
| `bun/ipc.ts` | Unix domain socket client/server helpers for CLI ↔ extension messaging. |
| `bun/feed.ts` | Session matching (`matchesBotSession`) and bounded live trace builder (`TraceBuilder`). |
| `bun/types.ts` | Shared TypeScript types for registry, runtime, feed, traces, and IPC messages. |
| `bun/attachments.ts` | Attachment resolution, clipboard/recent pickers, and inline image handling. |
| `bun/hive.ts` | Shared hive context ingestion and formatting (`hive-ingest.ts`). |
| `bun/tsp.ts` | TSP surface layout and UTF-16 input helpers for `hub.ts`. |
| `bun/launcher.sh`, `bun/hub-launch.sh` | Host wrapper scripts for launching bot sessions and the PTY Hub. |
