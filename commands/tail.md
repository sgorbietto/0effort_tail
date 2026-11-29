---
description: Sync this workspace with your Tail Server (/tail help lists the commands)
argument-hint: help, or a command
allowed-tools: Bash(node:*)
disable-model-invocation: true
---

!`node "${CLAUDE_PLUGIN_ROOT}/client/cli.js" --detach $ARGUMENTS`

Reply with exactly the line above and nothing else.
