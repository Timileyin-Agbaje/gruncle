#!/usr/bin/env bash
# Install Gruncle on a Sprite. From your own machine:
#   sprite exec -s <sprite> -- bash -c "curl -fsSL https://raw.githubusercontent.com/Timileyin-Agbaje/gruncle/main/install.sh | bash"
# (or run the curl line inside the Sprite). Hints it prints use the from-your-machine form.
# Safe to re-run: it updates the code, keeps existing secrets, and restarts the service.
# Env: GRUNCLE_REF (branch, default main), GRUNCLE_REPO (git URL), GRUNCLE_HOME (default ~/gruncle).
set -uo pipefail

REPO_URL="${GRUNCLE_REPO:-https://github.com/Timileyin-Agbaje/gruncle.git}"
REF="${GRUNCLE_REF:-main}"
HOME_DIR="${GRUNCLE_HOME:-$HOME/gruncle}"
BIN_DIR="$HOME/.local/bin"
LOG="$HOME/gruncle-install.log"
PORT=8080
: > "$LOG"

if [ -t 1 ]; then G=$'\e[32m'; R=$'\e[31m'; D=$'\e[2m'; B=$'\e[1m'; N=$'\e[0m'; else G=""; R=""; D=""; B=""; N=""; fi
ok()   { printf '%s✓%s %s%s%s\n' "$G" "$N" "$1" "${2:+  $D$2$N}" ""; }
fail() { printf '%s✗%s %s\n    fix: %s\n' "$R" "$N" "$1" "$2"; FAILED=1; }
stop() { printf '\nStopped: fix the ✗ above, then run the install again. Details: %s\n' "$LOG"; exit 1; }
FAILED=0

echo "${B}Gruncle's moving in. Wipe your feet.${N}"

# 1. Tools this Sprite should already have.
missing=""
for t in sprite-env git node npm openssl curl; do command -v "$t" >/dev/null 2>&1 || missing="$missing $t"; done
if [ -n "$missing" ]; then fail "Tools:$missing missing" "run this inside a Sprite (sprite exec or sprite console); Sprites ship with these"; stop; fi
INFO="$(sprite-env info 2>>"$LOG")"
SPRITE_NAME="$(node -e 'console.log(JSON.parse(process.argv[1]).sprite_name)' "$INFO" 2>>"$LOG")"
SPRITE_URL="$(node -e 'console.log(JSON.parse(process.argv[1]).sprite_url)' "$INFO" 2>>"$LOG")"
ok "Sprite" "$SPRITE_NAME · $SPRITE_URL"

# 2. Code.
if [ -d "$HOME_DIR/.git" ]; then
  if git -C "$HOME_DIR" fetch -q origin "$REF" >>"$LOG" 2>&1 && git -C "$HOME_DIR" checkout -q "$REF" >>"$LOG" 2>&1 && git -C "$HOME_DIR" pull -q --ff-only origin "$REF" >>"$LOG" 2>&1; then
    ok "Code" "updated $HOME_DIR ($REF @ $(git -C "$HOME_DIR" rev-parse --short HEAD))"
  else
    fail "Code: could not update $HOME_DIR" "commit or stash local changes in $HOME_DIR, then rerun"; stop
  fi
elif git clone -q --branch "$REF" "$REPO_URL" "$HOME_DIR" >>"$LOG" 2>&1; then
  ok "Code" "cloned to $HOME_DIR ($REF @ $(git -C "$HOME_DIR" rev-parse --short HEAD))"
else
  fail "Code: git clone $REPO_URL failed" "check the Sprite can reach github.com (cat /.sprite/policy/network.json), then rerun"; stop
fi

# 3. Dependencies.
if (cd "$HOME_DIR" && npm install --no-audit --no-fund --loglevel=error >>"$LOG" 2>&1) && [ -x "$HOME_DIR/node_modules/.bin/tsx" ]; then
  ok "Dependencies" "npm install"
else
  fail "Dependencies: npm install failed" "see $LOG, then rerun"; stop
fi

# 4. Secrets (kept if they already exist).
ENV_FILE="$HOME_DIR/.env"
touch "$ENV_FILE" && chmod 600 "$ENV_FILE"
added=""
for k in WEBHOOK_SECRET POLL_SECRET; do
  grep -q "^$k=." "$ENV_FILE" || { echo "$k=$(openssl rand -hex 32)" >> "$ENV_FILE"; added="$added $k"; }
done
if [ -n "$added" ]; then ok "Secrets" "created$added in $ENV_FILE"; else ok "Secrets" "kept the existing ones in $ENV_FILE"; fi

# 5. Connectors: GitHub plus at least one model connector.
CHECK="$(cd "$HOME_DIR" && node --input-type=module -e '
const res = await fetch("https://api.sprites.dev/v1/gateway/list").catch((e) => ({ ok: false, status: String(e) }));
if (!res.ok) { console.log(JSON.stringify({ error: `gateway list: ${res.status}` })); process.exit(0); }
const conns = (await res.json()).connections ?? [];
const has = (p) => conns.some((c) => (c.gateway_base_url ?? "").includes(`/gateway/${p}/`));
const account = conns.map((c) => /\/account\/([^/]+)\//.exec(c.request_scopes_url ?? c.manage_url ?? "")?.[1]).find(Boolean);
const link = (p) => account ? `https://sprites.dev/account/${account}/connect/${p}` : "https://sprites.dev → Account → Connectors";
const models = ["anthropic", "openai", "ollama", "openrouter"].filter(has);
console.log(JSON.stringify({ github: has("github"), models, links: { github: link("github"), anthropic: link("anthropic"), openai: link("openai"), ollama: link("ollama") } }));
' 2>>"$LOG")"
jget() { node -e 'const o=JSON.parse(process.argv[1] || "{}"); const v=process.argv[2].split(".").reduce((a,k)=>a?.[k],o); console.log(Array.isArray(v)?v.join(", "):v ?? "")' "$1" "$2" 2>>"$LOG"; }
field() { jget "$CHECK" "$1"; }
if [ -n "$(field error)" ]; then fail "Connectors: $(field error)" "gateway calls only work inside a Sprite; rerun there"; stop; fi
conn_ok=1
if [ "$(field github)" = "true" ]; then ok "GitHub connector"; else fail "GitHub connector: not set up" "connect GitHub at $(field links.github), then rerun"; conn_ok=0; fi
if [ -n "$(field models)" ]; then ok "Model connector" "$(field models)"
else fail "Model connector: none" "connect one of: Anthropic $(field links.anthropic) · OpenAI $(field links.openai) · Ollama $(field links.ollama); then rerun"; conn_ok=0; fi
[ "$conn_ok" = 1 ] || stop

# 5b. One tiny model call: a connector can list models and still refuse every call (no credits).
MODEL="$("$HOME_DIR/node_modules/.bin/tsx" --env-file="$ENV_FILE" "$HOME_DIR/scripts/model-check.ts" "$SPRITE_NAME" 2>>"$LOG" | tail -1)"
if [ "$(jget "$MODEL" ok)" = "true" ]; then ok "Model call" "$(jget "$MODEL" detail)"
elif [ -n "$MODEL" ]; then fail "Model call: $(jget "$MODEL" detail)" "$(jget "$MODEL" fix)"
else fail "Model call: the check itself failed" "see $LOG, then run the install again"; fi

# 6. Service.
if sprite-env services get gruncle >/dev/null 2>&1; then
  sprite-env services restart gruncle >>"$LOG" 2>&1
else
  sprite-env services create gruncle --dir "$HOME_DIR" --cmd "$HOME_DIR/node_modules/.bin/tsx" \
    --args "--env-file=$ENV_FILE,src/server.ts" --http-port "$PORT" --no-stream >>"$LOG" 2>&1
fi
healthy=0
for _ in $(seq 1 30); do curl -fs "http://localhost:$PORT/health" >/dev/null 2>&1 && { healthy=1; break; }; sleep 1; done
if [ "$healthy" = 1 ]; then
  ok "Service" "gruncle on :$PORT, $(grep -o 'model: .*' /.sprite/logs/services/gruncle.log 2>/dev/null | tail -1)"
else
  fail "Service: not answering /health" "read the log: sprite exec -s $SPRITE_NAME -- tail -n 30 /.sprite/logs/services/gruncle.log; then: sprite exec -s $SPRITE_NAME -- gruncle update"
fi

# 7. The gruncle command.
mkdir -p "$BIN_DIR" && ln -sf "$HOME_DIR/bin/gruncle" "$BIN_DIR/gruncle"
case ":$PATH:" in
  *":$BIN_DIR:"*) ok "CLI" "gruncle → $BIN_DIR/gruncle" ;;
  *) fail "CLI: $BIN_DIR is not on PATH" "echo 'export PATH=\"$BIN_DIR:\$PATH\"' >> ~/.bashrc, then open a new shell" ;;
esac

# 8. Public URL (GitHub must reach /webhook without signing in).
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$SPRITE_URL/health")"
if [ "$code" = 200 ]; then ok "Public URL" "$SPRITE_URL"
else fail "Public URL: $SPRITE_URL answers $code (sign-in required)" "on your machine: sprite -s $SPRITE_NAME config update --url-auth public"; fi

echo
if [ "$FAILED" = 0 ]; then
  echo "Next, on your machine:"
  echo "  sprite exec -s $SPRITE_NAME -- gruncle watch <owner/repo>"
  echo "  ${D}then: sprite exec -s $SPRITE_NAME -- gruncle status   (or gruncle doctor)${N}"
  echo
  echo "Shortcut for your machine, so it's just: gruncle watch <owner/repo>"
  echo "  alias gruncle='sprite exec -s $SPRITE_NAME -- gruncle'"
  echo "  ${D}add that line to ~/.bashrc or ~/.zshrc to keep it${N}"
  echo "${B}Alright, I'm on the porch. Send me your pull requests and don't make me come in there.${N}"
else
  echo "Almost: fix the ✗ above, then run the install again."
  echo "${B}I'll wait. I'm good at waiting. Ask anyone.${N}"
  exit 1
fi
