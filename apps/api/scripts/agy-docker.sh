#!/bin/sh
# Runs Antigravity CLI (`agy`, Google's own build) with this script's arguments inside the
# requesting user's container ($LADDU_CONTAINER), with this turn's caller, bot API address and
# time zone: ACP turns, model lists, sign-in (`agy acp --login`) and logout (agy.ts). Like
# scripts/codex-docker.sh: the persona (AGENTS.md plus AGENTS.local.md) becomes Antigravity's
# global ~/.gemini/AGENTS.md, laddu's commands go on PATH, and built-in, team and personal skills
# ($CODEX_HOME/skills, which win on a name clash) are linked one by one into
# ~/.gemini/config/skills, then skills others shared with them (/opt/laddu/shared) under names still free. Their keys (~/.laddu/keys) are in the environment (a GEMINI_API_KEY
# among them, if they'd rather pay per use than sign in). The wrapper gives Antigravity a private
# MCP configuration with the keys selected for this turn.
# The process is named agy[turn=$LADDU_TURN] so a cancelled turn can end exactly this run.
# Keys shared with them are exported as in scripts/codex-docker.sh (`share key-env`, worked out for each turn).
exec docker exec -i -e LADDU_CALLER -e LADDU_KEY_CHOICE -e LADDU_API -e LADDU_TIMEZONE -e LADDU_TURN "$LADDU_CONTAINER" bash -c '
  config="$HOME/.gemini" &&
  mkdir -p "$config/config/skills" "$config/antigravity-cli" "$CODEX_HOME/skills" "$HOME/.laddu" &&
  { cat /opt/laddu/persona/AGENTS.md
    notes=/opt/laddu/persona-local; [ -d "$notes" ] || notes=/opt/laddu/persona
    if [ -f "$notes/AGENTS.local.md" ]; then printf "\n\n"; cat "$notes/AGENTS.local.md"; fi
  } > "$config/AGENTS.md" &&
  mkdir -p "$HOME/.local/bin" && ln -sfn /opt/laddu/runtime/bin/* "$HOME/.local/bin/" &&
  export PATH="$HOME/.local/bin:$PATH" &&
  find "$config/config/skills" -mindepth 1 -maxdepth 1 -type l -delete &&
  for source in /opt/laddu/persona/skills "$notes/skills.local" "$CODEX_HOME/skills"; do
    for skill in "$source"/*/; do
      if [ -f "$skill/SKILL.md" ]; then ln -sfn "${skill%/}" "$config/config/skills/$(basename "$skill")"; fi
    done
  done &&
  agy_keys=() &&
  for key in "$HOME"/.laddu/keys/*; do
    name="${key##*/}"
    if [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] && value=$(cat "$key") && export "$name=$value" 2>/dev/null; then
      agy_keys+=(--key "$name")
    fi
  done &&
  shared_keys=$(/opt/laddu/runtime/bin/share key-env) &&
  for pair in $shared_keys; do
    name="${pair%%=*}" file="${pair#*=}"
    [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] || continue
    if [ -n "$file" ] && value=$(cat "$file") && export "$name=$value" 2>/dev/null; then
      agy_keys+=(--key "$name")
    else
      if [ -n "$file" ] && [ -n "$LADDU_KEY_CHOICE" ]; then exit 1; fi
      unset "$name" 2>/dev/null || true
    fi
  done &&
  { /opt/laddu/runtime/bin/share link-skills "$config/config/skills" --flat || true; } &&
  if [ "$(readlink "$config/config/mcp_config.json")" = "$HOME/.laddu/agy-mcp.json" ]; then
    rm -f "$config/config/mcp_config.json"
  fi &&
  rm -f "$HOME/.laddu/agy-mcp.json" &&
  cd "$HOME/workspace" &&
  export BROWSER=true &&
  if [ "$1" = acp ] && [ "$2" != --login ] && [ -n "$LADDU_CALLER" ]; then
    exec connections agy-run "${agy_keys[@]}" "$@"
  else
    exec -a "agy[turn=$LADDU_TURN]" agy "$@"
  fi' agy "$@"
