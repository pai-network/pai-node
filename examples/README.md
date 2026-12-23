# Client configurations

Ready-made MCP settings that connect an AI client to your PAI home node. Each file adds one server, named `pai`. The client starts the node by itself; you run nothing.

| Client | File | Where it goes |
|---|---|---|
| Claude desktop app | [claude-desktop.json](claude-desktop.json) | Settings → Developer → Edit Config, which opens `claude_desktop_config.json` (on a Mac, in `~/Library/Application Support/Claude/`) |
| Claude Code | [claude-code.sh](claude-code.sh) | Run the command in a terminal |
| Codex | [codex.toml](codex.toml) | `~/.codex/config.toml` |
| Cursor | [cursor.json](cursor.json) | `~/.cursor/mcp.json` |

## Before you paste

The node gives you these same settings, already filled in, when you add an assistant: on the Assistants page of the app, or from `pai-node agent add`. Copying from there is the shortest way. Use the files here when you want to see the whole shape first, or when you set a client up by hand.

Two values are yours to fill in:

1. **`PAI_CLIENT_KEY`**: the client key the node showed once when you added the assistant. It starts with `paik_`. Each assistant has its own key; if you lost it, issue a new one ("New key" in the app, or `pai-node agent rotate-key`).
2. **`PAI_NODE_HOME`**: the folder that holds your node. The default is `.pai-node` in your home folder, written as a full path, such as `/Users/you/.pai-node`.

If the client already has other MCP servers, add the `pai` entry next to them instead of replacing the file. Then quit the client completely and open it again.

## If you installed with npm, or run from source

The files assume the Mac app in `/Applications`. With the npm package or a clone of this repository, change two lines and drop `ELECTRON_RUN_AS_NODE`:

```json
"command": "/path/to/node",
"args": ["/path/to/pai-node/dist/cli.js", "serve"],
"env": { "PAI_CLIENT_KEY": "paik_…", "PAI_NODE_HOME": "/Users/you/.pai-node" }
```

`which node` prints the first path. `pai-node agent add` prints all of it with your own paths, for the npm package as well.

## Check that it works

Say to the assistant:

> Call memory_categories and tell me which categories you may read and write.

It lists what you granted, and the node's Activity page shows a `memory_categories` entry from this assistant.

## Keep the key out of shared files

A configuration with a real key in it lets whoever holds it read and write memory as that assistant. Do not commit one to a repository or send it to anyone. The files here carry a placeholder, not a key.

The [guide](../docs/GUIDE.md) (section 5) walks through the same steps, screen by screen; [中文版](../docs/GUIDE.zh-CN.md).
