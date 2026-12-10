#!/bin/sh
# Runs OpenCode as an ACP agent (`opencode acp`, JSON-RPC on stdin and stdout) inside the
# requesting user's container ($LADDU_CONTAINER), with this turn's caller, bot API address, time
# zone and OpenCode config (OPENCODE_CONFIG_CONTENT). Like scripts/codex-docker.sh: the persona
# (AGENTS.md plus AGENTS.local.md) becomes OpenCode's global instructions, laddu's commands go on
# PATH, built-in and team skills are linked into ~/.agents/skills (which OpenCode reads too), and
# personal skills stay in $CODEX_HOME/skills, linked in as OpenCode's own, skills others shared with
# them go in ~/.agents/skills/shared (theirs win on a name clash); the person's own MCP
# servers (~/.laddu/opencode.json, from `connections`) and keys (~/.laddu/keys, in the
# environment) are added. The process is named
# opencode[turn=$LADDU_TURN] so a cancelled turn can end exactly this run.
# Keys shared with them are exported as in scripts/codex-docker.sh (`share key-env`, worked out for each turn).
exec docker exec -i -e LADDU_CALLER -e LADDU_API -e LADDU_TIMEZONE -e LADDU_TURN -e OPENCODE_CONFIG_CONTENT "$LADDU_CONTAINER" bash -c '
  config="$HOME/.config/opencode" &&
  mkdir -p "$config" "$CODEX_HOME/skills" &&
  { cat /opt/laddu/persona/AGENTS.md
    notes=/opt/laddu/persona-local; [ -d "$notes" ] || notes=/opt/laddu/persona
    if [ -f "$notes/AGENTS.local.md" ]; then printf "\n\n"; cat "$notes/AGENTS.local.md"; fi
  } > "$config/AGENTS.md" &&
  ln -sfn "$CODEX_HOME/skills" "$config/skills" &&
  mkdir -p "$HOME/.local/bin" && ln -sfn /opt/laddu/runtime/bin/* "$HOME/.local/bin/" &&
  mkdir -p "$HOME/.agents/skills" &&
  for pair in laddu:/opt/laddu/persona/skills team:$notes/skills.local; do
    link="$HOME/.agents/skills/${pair%%:*}" source="${pair#*:}"
    if [ -d "$source" ]; then ln -sfn "$source" "$link"; else rm -f "$link"; fi
  done &&
  { /opt/laddu/runtime/bin/share link-skills "$HOME/.agents/skills/shared" || true; } &&
  for key in "$HOME"/.laddu/keys/*; do
    case "${key##*/}" in [A-Z]*) case "${key##*/}" in *[!A-Z0-9_]*) ;; *) export "${key##*/}=$(cat "$key")" 2>/dev/null || true ;; esac ;; esac
  done &&
  for pair in $(/opt/laddu/runtime/bin/share key-env 2>/dev/null); do
    name="${pair%%=*}" file="${pair#*=}"
    case "$name" in [A-Z]*) case "$name" in *[!A-Z0-9_]*) ;; *) export "$name=$(cat "$file")" 2>/dev/null || true ;; esac ;; esac
  done &&
  if [ -f "$HOME/.laddu/opencode.json" ]; then export OPENCODE_CONFIG="$HOME/.laddu/opencode.json"; fi &&
  cd "$HOME/workspace" &&
  PATH="$HOME/.local/bin:$PATH" OPENCODE_ENABLE_EXA=1 OPENCODE_DISABLE_AUTOUPDATE=1 \
    OPENCODE_DISABLE_CLAUDE_CODE=1 OPENCODE_DISABLE_LSP_DOWNLOAD=1 \
    exec -a "opencode[turn=$LADDU_TURN]" opencode acp'
