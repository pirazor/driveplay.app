#!/bin/sh
# DrivePlay backend supervisor: runs `server/` from the GitHub branch and keeps
# it up to date, so shipping the backend is just a push to `main`.
#
#   sh supervise.sh                       install the branch's current code, then run it
#   sh supervise.sh run DIR TREE REV      run an installed release (used internally)
#
# Every UPDATE_CHECK_SECONDS it asks GitHub where the branch is. When `server/`
# has changed it installs the new code beside the running one, starts it once
# on a spare port to prove it boots, and only then switches (about a second of
# downtime). A release that fails to install or boot is skipped and the running
# one stays up. Pushes that do not touch `server/` change nothing here.
#
# The supervisor is part of the release: after a switch the new release's copy
# of this script takes over, so changes to it ship the same way.
#
# It does not provision the container (git, yt-dlp, cookies): that is the
# compose file's start-up command, and so is every environment variable.
set -u

REPO_URL="${REPO_URL:-https://github.com/pirazor/driveplay.app.git}"
BRANCH="${REPO_BRANCH:-main}"
CHECK_SECONDS="${UPDATE_CHECK_SECONDS:-120}"
ROOT="${DRIVEPLAY_ROOT:-/opt/driveplay}"
RELEASES="$ROOT/releases"
SMOKE_PORT="${SMOKE_PORT:-18787}"

log() { echo ">>> $*"; }

remote_rev() { git ls-remote "$REPO_URL" "refs/heads/$BRANCH" 2>/dev/null | cut -f1; }

# Clone the branch. Sets REV (commit) and TREE (identity of its `server/` folder).
fetch_branch() {
  rm -rf "$ROOT/work"
  mkdir -p "$ROOT"
  git clone -q --depth 1 -b "$BRANCH" "$REPO_URL" "$ROOT/work" || return 1
  REV=$(git -C "$ROOT/work" rev-parse HEAD) || return 1
  TREE=$(git -C "$ROOT/work" rev-parse HEAD:server) || return 1
  SHORT=$(echo "$REV" | cut -c1-7)
}

# Turn the fetched clone into a release folder with its dependencies. Sets RELEASE.
install_release() {
  RELEASE="$RELEASES/$TREE"
  if [ ! -f "$RELEASE/.ready" ]; then
    rm -rf "$RELEASE"
    mkdir -p "$RELEASES"
    cp -r "$ROOT/work/server" "$RELEASE" || return 1
    (cd "$RELEASE" && npm install --omit=dev --no-audit --no-fund >/dev/null) || return 1
    touch "$RELEASE/.ready"
  fi
  rm -rf "$ROOT/work"
}

# Start a release on the spare port and wait for /health to answer.
smoke() {
  (cd "$1" && PORT="$SMOKE_PORT" CHANNEL_CHECK_MINUTES=0 exec node src/index.js >/dev/null 2>&1) &
  smoke_pid=$!
  result=1
  for _try in 1 2 3 4 5 6 7 8 9 10; do
    sleep 1
    kill -0 "$smoke_pid" 2>/dev/null || break
    if node -e "fetch('http://127.0.0.1:$SMOKE_PORT/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"; then
      result=0
      break
    fi
  done
  kill "$smoke_pid" 2>/dev/null
  wait "$smoke_pid" 2>/dev/null
  return "$result"
}

start_node() {
  (cd "$dir" && RELEASE_REV="$running" exec node src/index.js) &
  pid=$!
}

run() {
  dir=$1
  tree=$2
  running=$3 # the commit this release was installed from
  seen=$3    # the newest commit of the branch already looked at
  bad=""
  pid=""
  trap 'log "stopping"; [ -n "$pid" ] && kill "$pid" 2>/dev/null; wait; exit 0' TERM INT

  # Earlier releases are no longer needed.
  for old in "$RELEASES"/*; do
    [ "$old" = "$dir" ] || rm -rf "$old"
  done

  log "running $(echo "$running" | cut -c1-7) from $BRANCH (checking for updates every ${CHECK_SECONDS}s)"
  start_node
  waited=0
  while :; do
    sleep 5
    waited=$((waited + 5))
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid"
      log "media-proxy exited with $?; starting it again"
      sleep 2
      start_node
      continue
    fi
    [ "$waited" -ge "$CHECK_SECONDS" ] || continue
    waited=0

    latest=$(remote_rev)
    if [ -z "$latest" ] || [ "$latest" = "$seen" ]; then continue; fi
    if ! fetch_branch; then
      log "could not fetch $BRANCH; will try again"
      continue
    fi
    if [ "$TREE" = "$tree" ]; then
      seen=$REV
      log "$BRANCH is at $SHORT; the backend is unchanged"
      continue
    fi
    if [ "$TREE" = "$bad" ]; then
      seen=$REV
      continue
    fi
    log "backend changed on $BRANCH ($SHORT): installing"
    if ! install_release || ! smoke "$RELEASE"; then
      log "release $SHORT did not install or start; keeping the running one"
      bad=$TREE
      seen=$REV
      rm -rf "$RELEASES/$TREE" "$ROOT/work"
      continue
    fi
    log "switching to $SHORT"
    kill "$pid" 2>/dev/null
    wait "$pid" 2>/dev/null
    exec sh "$RELEASE/deploy/supervise.sh" run "$RELEASE" "$TREE" "$REV"
  done
}

if [ "${1:-}" = "run" ]; then
  run "$2" "$3" "$4"
fi

# First start: install whatever the branch holds now. There is nothing to fall
# back to yet, so keep trying until it works.
until fetch_branch && install_release; do
  log "could not install $BRANCH from $REPO_URL; retrying in 15s"
  sleep 15
done
exec sh "$RELEASE/deploy/supervise.sh" run "$RELEASE" "$TREE" "$REV"
