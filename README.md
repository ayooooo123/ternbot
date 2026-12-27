# TernBot

Manage a team of persistent [OMP](https://github.com/can1357/oh-my-pi) chats in [Tern](https://github.com/stencil-hq/tern). Use **Primary** for coordination and give each specialist a project folder and a role. Open **TernBots** to switch to a bot’s full OMP chat. Use **TernBot Hub** for quick replies, tasks, and updates.

## Install on a Mac

Install Tern, OMP, and [Bun](https://bun.sh/) on the computer that hosts your chats. Set up a model in OMP first. Check that `tern`, `omp`, and `bun` are on your PATH. The plugin expects Bun at `/opt/homebrew/bin/bun` on macOS unless you set `TERNBOT_BUN` in Tern’s environment.

From the root of this checkout, install both parts:

```sh
bash bun/install.sh
plugin="$HOME/Library/Application Support/Tern/plugins/ternbot"
mkdir -p "$plugin"
cp plugin.toml host.luau window.luau launch.luau shortcut.luau shortcut.css styles.css "$plugin/"
```

The first command installs the companion in `~/.omp/agent/ternbot`. The other commands install the Tern plugin. On a first install, you can ignore the warning about `host.json` if you want the default presets.

## Start a chat

1. Open Tern and run **TernBot: Open Hub** from the command palette. If the command is missing, check that `plugin.toml` is directly inside the `ternbot` plugin folder and reload the plugin.
2. Start Primary from a terminal on the host:
   ```sh
   bash ~/.omp/agent/ternbot/launcher.sh primary
   ```
3. In Hub, create a specialist for a project. Choose a folder you trust the agent to work in. Try a read-only request first, such as “Explain how to run this project’s tests.”

On a phone connected to the same host, open **TernBots** from Blocks. Choose an open bot for the full conversation. If the chat does not open, select its tab in Tern. You do not need a second copy of the companion on your phone.

## Updates and private data

Repeat the install steps from the updated checkout. The companion installer replaces program files, not your bot registry or conversations. Let active tasks finish before reloading.

Keep `~/.omp/agent/ternbot` and `~/.omp/agent/sessions/ternbot` private. They can contain project paths, conversations, and attachments. Share the source checkout, not those directories.
