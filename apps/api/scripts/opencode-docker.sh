#!/bin/sh
# Runs OpenCode as an ACP agent (`opencode acp`, JSON-RPC on stdin and stdout) inside the
# requesting user's container ($LADDU_CONTAINER), with this turn's caller, bot API address, time
# zone and OpenCode config (OPENCODE_CONFIG_CONTENT). Like scripts/codex-docker.sh: the persona
# (AGENTS.md plus AGENTS.local.md) becomes OpenCode's global instructions, laddu's commands go on
# PATH, built-in and team skills are linked into ~/.agents/skills (which OpenCode reads too), and
# personal and accepted shared skills are linked into OpenCode's skills directory, with explicit
# preferences taking priority over the defaults. The person's own MCP
# servers (~/.laddu/opencode.json, from `connections`) and keys (~/.laddu/keys, in the
# environment) are added. The process is named
# opencode[turn=$LADDU_TURN] so a cancelled turn can end exactly this run.
# Keys shared with them are exported as in scripts/codex-docker.sh (`share key-env`, worked out for each turn).
exec docker exec -i -e LADDU_CALLER -e LADDU_KEY_CHOICE -e LADDU_API -e LADDU_TIMEZONE -e LADDU_TURN -e OPENCODE_CONFIG_CONTENT "$LADDU_CONTAINER" bash -c '
  config="$HOME/.config/opencode" &&
  mkdir -p "$config" "$CODEX_HOME/skills" &&
  { cat /opt/laddu/persona/AGENTS.md
    notes=/opt/laddu/persona-local; [ -d "$notes" ] || notes=/opt/laddu/persona
    if [ -f "$notes/AGENTS.local.md" ]; then printf "\n\n"; cat "$notes/AGENTS.local.md"; fi
  } > "$config/AGENTS.md" &&
  # Older installs linked the entire personal folder. Project links separately so
  # an explicit preference never changes anything in the personal folder.
  if [ -L "$config/skills" ]; then rm "$config/skills"; fi &&
  mkdir -p "$config/skills" &&
  find "$config/skills" -mindepth 1 -maxdepth 1 -type l -delete &&
  for skill in "$CODEX_HOME"/skills/*/; do
    if [ -f "$skill/SKILL.md" ]; then ln -sfn "${skill%/}" "$config/skills/$(basename "$skill")"; fi
  done &&
  mkdir -p "$HOME/.local/bin" && ln -sfn /opt/laddu/runtime/bin/* "$HOME/.local/bin/" &&
  mkdir -p "$HOME/.agents/skills" &&
  for pair in laddu:/opt/laddu/persona/skills team:$notes/skills.local; do
    link="$HOME/.agents/skills/${pair%%:*}" source="${pair#*:}"
    if [ -d "$source" ]; then ln -sfn "$source" "$link"; else rm -f "$link"; fi
  done &&
  { /opt/laddu/runtime/bin/share link-skills "$config/skills" --flat || true; } &&
  for key in "$HOME"/.laddu/keys/*; do
    case "${key##*/}" in [A-Z]*) case "${key##*/}" in *[!A-Z0-9_]*) ;; *) export "${key##*/}=$(cat "$key")" 2>/dev/null || true ;; esac ;; esac
  done &&
  shared_keys=$(/opt/laddu/runtime/bin/share key-env) &&
  for pair in $shared_keys; do
    name="${pair%%=*}" file="${pair#*=}"
    [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] || continue
    if [ -z "$file" ]; then
      unset "$name" 2>/dev/null || true
    elif ! value=$(cat "$file") || ! export "$name=$value" 2>/dev/null; then
      if [ -n "$LADDU_KEY_CHOICE" ]; then exit 1; fi
      unset "$name" 2>/dev/null || true
    fi
  done &&
  if [ -f "$HOME/.laddu/opencode.json" ]; then export OPENCODE_CONFIG="$HOME/.laddu/opencode.json"; fi &&
  cd "$HOME/workspace" &&
  PATH="$HOME/.local/bin:$PATH" OPENCODE_ENABLE_EXA=1 OPENCODE_DISABLE_AUTOUPDATE=1 \
    OPENCODE_DISABLE_CLAUDE_CODE=1 OPENCODE_DISABLE_LSP_DOWNLOAD=1 \
    exec -a "opencode[turn=$LADDU_TURN]" opencode acp'
