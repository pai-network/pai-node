#!/bin/sh
# Adds the PAI home node to Claude Code for this user, in every project.
# Put your own client key and node folder in first.
claude mcp add-json pai '{
  "command": "/Applications/PAI.app/Contents/MacOS/PAI",
  "args": ["/Applications/PAI.app/Contents/Resources/app/node/dist/cli.js", "serve"],
  "env": {
    "ELECTRON_RUN_AS_NODE": "1",
    "PAI_CLIENT_KEY": "paik_REPLACE_WITH_YOUR_CLIENT_KEY",
    "PAI_NODE_HOME": "/Users/you/.pai-node"
  }
}' --scope user
