#!/usr/bin/env bash
set -euo pipefail

export WEBOX_ROOT="${WEBOX_ROOT:-/webox}"
export DISPLAY="${DISPLAY:-:1}"
export WEBOX_STATE_DIR="${WEBOX_STATE_DIR:-${WEBOX_ROOT}/state}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-${WEBOX_ROOT}/runtime}"
export WEBOX_XVFB_FBDIR="${WEBOX_XVFB_FBDIR:-${XDG_RUNTIME_DIR}/xvfb}"
export WEBOX_HOME="${WEBOX_HOME:-${WEBOX_STATE_DIR}/home}"
export HOME="$WEBOX_HOME"
export WECHAT_BIN="${WECHAT_BIN:-${WEBOX_ROOT}/wechat/opt/wechat/wechat}"

mkdir -p "$WEBOX_ROOT" "$WEBOX_STATE_DIR" "$XDG_RUNTIME_DIR" "$WEBOX_XVFB_FBDIR" "$HOME"
RUN_USER=""
if chown webox:webox "$WEBOX_STATE_DIR" "$XDG_RUNTIME_DIR" "$WEBOX_XVFB_FBDIR" "$HOME" 2>/dev/null; then
  ownership_marker="${WEBOX_STATE_DIR}/.webox-owned-v1"
  if [ ! -e "$ownership_marker" ]; then
    chown -R webox:webox "$WEBOX_STATE_DIR" "$XDG_RUNTIME_DIR" 2>/dev/null || true
    gosu webox touch "$ownership_marker" 2>/dev/null || true
  fi
  if gosu webox test -w "$HOME" 2>/dev/null; then
    RUN_USER="webox"
  fi
fi
chmod 700 "$XDG_RUNTIME_DIR"

run_as() {
  if [ -n "$RUN_USER" ]; then
    gosu "$RUN_USER" "$@"
  else
    "$@"
  fi
}

"${WEBOX_ROOT}/bin/identity.sh"

critical_pids=()
critical_names=()

register_critical() {
  critical_names+=("$1")
  critical_pids+=("$2")
}

stop_children() {
  trap - TERM INT EXIT
  for pid in "${critical_pids[@]}"; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}

terminate() {
  echo "[entrypoint] stopping"
  stop_children
  exit 143
}

wait_critical() {
  trap terminate TERM INT
  trap stop_children EXIT
  while true; do
    set +e
    wait -n
    local status=$?
    set -e
    for i in "${!critical_pids[@]}"; do
      local pid="${critical_pids[$i]}"
      if ! kill -0 "$pid" 2>/dev/null; then
        echo "[entrypoint] critical process exited: ${critical_names[$i]} pid=$pid status=$status" >&2
        stop_children
        exit "$status"
      fi
    done
  done
}

start_display() {
  install -d -m 1777 /tmp/.X11-unix
  run_as Xvfb "$DISPLAY" -screen 0 "${WEBOX_SCREEN:-1280x800x24}" -fbdir "$WEBOX_XVFB_FBDIR" -nolisten tcp &
  register_critical xvfb "$!"
  sleep 1

  run_as openbox &
  register_critical openbox "$!"

  run_as x11vnc \
    -display "$DISPLAY" \
    -forever \
    -shared \
    -nopw \
    -noshm \
    -listen 127.0.0.1 \
    -rfbport 5900 &
  register_critical x11vnc "$!"

  websockify --web=/usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900 &
  register_critical novnc "$!"

  local xsettings="${WEBOX_STATE_DIR}/xsettingsd.conf"
  cat > "$xsettings" <<'EOF'
Xft/Antialias 1
Xft/Hinting 1
Xft/HintStyle "hintslight"
Xft/RGBA "rgb"
Xft/DPI 98304
Gtk/FontName "WenQuanYi Micro Hei 10"
EOF
  [ -n "$RUN_USER" ] && chown "$RUN_USER:$RUN_USER" "$xsettings" 2>/dev/null || true
  run_as xsettingsd --config="$xsettings" &
}

start_wechat() {
  if [ ! -x "$WECHAT_BIN" ]; then
    echo "[entrypoint] bundled wechat binary is missing: $WECHAT_BIN" >&2
    exit 1
  fi
  local crashinfo="${XDG_RUNTIME_DIR}/crashinfo"
  run_as mkdir -p "$HOME/.xwechat" "$crashinfo"
  rm -rf "$HOME/.xwechat/crashinfo"
  run_as ln -s "$crashinfo" "$HOME/.xwechat/crashinfo"
  echo "[entrypoint] starting wechat"
  run_as dbus-run-session -- "$WECHAT_BIN" &
  register_critical wechat "$!"
}

start_db_proxy() {
  local script="${WEBOX_STATE_DIR}/wx-scripts/wx-db-proxy.ts"
  if [ ! -f "$script" ]; then
    return
  fi
  echo "[entrypoint] starting db proxy"
  run_as env WEBOX_DB_PROXY_SOCKET="${WEBOX_DB_PROXY_SOCKET:-${XDG_RUNTIME_DIR}/db.sock}" WEBOX_HOME="$HOME" /usr/local/bin/bun run "$script" &
  register_critical dbproxy "$!"
}

start_display
start_db_proxy
start_wechat
wait_critical
