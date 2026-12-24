# shellcheck shell=sh
# State store: the encrypted state of one fence, on branch `state` of its Git repo.
# Source this file, then call state_open <owner>/<name>. Every function returns non-zero on failure.
# The state file is $STATE_DIR/state.json. OpenTofu encrypts it before it gets here.

umask 077
STATE_REF=refs/heads/state
LOCK_REF=refs/heads/lock

_git() { git -C "$STATE_DIR/repo.git" -c user.name=fence -c user.email=fence@localhost -c commit.gpgsign=false "$@"; }
_fail() { echo "fence: $*" >&2; return 1; }

# Prints the commit of a remote ref, or nothing if the ref does not exist. Fails if the remote does not answer.
_remote() { _out=$(_git ls-remote "$STATE_REMOTE" "$1") || { _fail "cannot read $STATE_REMOTE"; return 1; }; printf '%s' "${_out%%	*}"; }

state_open() {
  STATE_DIR="${FENCE_HOME:-$HOME/.local/state/fence}/$1"
  STATE_REMOTE=${FENCE_REMOTE:-https://github.com/$1.git}
  STATE_FILE="$STATE_DIR/state.json"
  mkdir -p "$STATE_DIR" && { [ -d "$STATE_DIR/repo.git" ] || git init -q --bare "$STATE_DIR/repo.git"; }
}

# Writes the content of the main branch to $1. This is the definition of the fence.
state_definition() {
  _git fetch -q "$STATE_REMOTE" refs/heads/main || { _fail "cannot read the main branch of $STATE_REMOTE"; return 1; }
  rm -rf "$1" && mkdir -p "$1" && _git archive FETCH_HEAD > "$1.tar" && tar -xf "$1.tar" -C "$1" && rm "$1.tar"
}

state_holder() {
  _lock=$(_remote "$LOCK_REF") || return 1
  [ -n "$_lock" ] || { echo "nobody"; return 0; }
  _git fetch -q "$STATE_REMOTE" "$LOCK_REF" && _git log -1 --format=%s "$_lock"
}

# The push creates the ref. Git refuses it if another commit is already there.
state_lock() {
  _tree=$(_git mktree </dev/null) || return 1
  # The random line keeps two locks from the same second apart: equal commits would both succeed.
  _lock=$(printf '%s since %s\n\n%s\n' "${FENCE_HOLDER:-$(id -un)@$(hostname)}" "$(date -u +%FT%TZ)" "$(od -An -N16 -tx1 /dev/urandom)" | _git commit-tree "$_tree") || return 1
  if _git push -q "$STATE_REMOTE" "$_lock:$LOCK_REF" 2>/dev/null; then echo "$_lock" > "$STATE_DIR/lock"; return; fi
  _holder=$(state_holder) || return 1
  _fail "cannot lock. Current holder: $_holder"
}

# Releases only the lock that this machine took.
state_unlock() {
  [ -f "$STATE_DIR/lock" ] || { _fail "this machine does not hold the lock"; return 1; }
  _lock=$(cat "$STATE_DIR/lock")
  _git push -q --force-with-lease="$LOCK_REF:$_lock" "$STATE_REMOTE" ":$LOCK_REF" && rm "$STATE_DIR/lock"
}

# Releases the lock of any holder. The caller must confirm with the user first.
state_break() {
  _lock=$(_remote "$LOCK_REF") || return 1
  [ -z "$_lock" ] || _git push -q --force-with-lease="$LOCK_REF:$_lock" "$STATE_REMOTE" ":$LOCK_REF" || return 1
  rm -f "$STATE_DIR/lock"
}

# True if the local file differs from the last state that was pulled or pushed.
state_dirty() {
  [ -f "$STATE_FILE" ] || return 1
  [ -s "$STATE_DIR/base" ] || return 0
  [ "$(_git hash-object "$STATE_FILE")" != "$(_git rev-parse "$(cat "$STATE_DIR/base"):state.json")" ]
}

state_pull() {
  if state_dirty; then _fail "$STATE_FILE was not pushed. Push it before the next run"; return 1; fi
  _head=$(_remote "$STATE_REF") || return 1
  if [ -n "$_head" ]; then
    _git fetch -q "$STATE_REMOTE" "$STATE_REF" && _git cat-file blob "$_head:state.json" > "$STATE_FILE.new" && mv "$STATE_FILE.new" "$STATE_FILE" || return 1
  else
    rm -f "$STATE_FILE"
  fi
  printf '%s' "$_head" > "$STATE_DIR/base"
}

# True if the remote already has this state, because the reply to an earlier push was lost.
_pushed_before() {
  _new=$(_remote "$STATE_REF") && [ -n "$_new" ] && _git fetch -q "$STATE_REMOTE" "$STATE_REF" &&
    [ "$(_git rev-parse "$_new:state.json")" = "$_blob" ]
}

# No force: Git refuses the push if another run pushed after our pull.
state_push() {
  state_dirty || return 0
  _base=$(cat "$STATE_DIR/base" 2>/dev/null)
  _blob=$(_git hash-object -w "$STATE_FILE") && _tree=$(printf '100644 blob %s\tstate.json\n' "$_blob" | _git mktree) || return 1
  _new=$(_git commit-tree "$_tree" ${_base:+-p "$_base"} -m "state: update") || return 1
  _git push -q "$STATE_REMOTE" "$_new:$STATE_REF" 2>"$STATE_DIR/push.log" || _pushed_before || { cat "$STATE_DIR/push.log" >&2; _fail "state not pushed. The only copy is $STATE_FILE"; return 1; }
  printf '%s' "$_new" > "$STATE_DIR/base"
}
