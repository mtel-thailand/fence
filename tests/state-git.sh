#!/bin/sh
# Tests state/git.sh against a local Git server. Each machine is one FENCE_HOME.
set -u
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
failed=0
ok() { if [ "$1" = "$2" ]; then echo "ok   $3"; else echo "FAIL $3: expected '$2', got '$1'"; failed=1; fi; }
on() { m=$1; shift; FENCE_HOME="$tmp/$m" FENCE_REMOTE="$tmp/$remote" FENCE_HOLDER="$m" sh -c '. "$0/state/git.sh"; state_open acme/shop && "$@"' "$root" "$@"; }
file() { echo "$tmp/$1/acme/shop/state.json"; }
new() { remote=$1; git init -q --bare "$tmp/$remote"; }

new start.git
on a state_pull; ok "$?" 0 "start: pull succeeds"
ok "$(cat "$(file a)" 2>/dev/null)" "" "start: no local state"

new share.git
on b1 state_lock; on b1 state_pull; echo one > "$(file b1)"; on b1 state_push; ok "$?" 0 "share: first push"
echo two > "$(file b1)"; on b1 state_push; on b1 state_unlock
on b2 state_pull; ok "$(cat "$(file b2)")" two "share: second machine has the newest state"

new lock.git
on c1 state_lock; ok "$?" 0 "lock: first holder"
out=$(on c2 state_lock 2>&1); ok "$?" 1 "lock: second holder refused"
case $out in *c1*) r=yes;; *) r=no;; esac; ok "$r" yes "lock: names the holder"
on c1 state_lock 2>/dev/null; ok "$?" 1 "lock: same machine refused too"
on c2 state_unlock 2>/dev/null; on c2 state_lock 2>/dev/null; ok "$?" 1 "lock: other holder cannot release it"
on c1 state_unlock; on c2 state_lock; ok "$?" 0 "lock: free after release"
on c1 state_break; on c1 state_lock; ok "$?" 0 "lock: stale lock can be broken"

new keep.git
on d state_lock; on d state_pull; echo one > "$(file d)"; on d state_push
echo two > "$(file d)"; mv "$tmp/keep.git" "$tmp/gone.git"
on d state_push 2>/dev/null; ok "$?" 1 "keep: push to an unreachable repo fails"
mv "$tmp/gone.git" "$tmp/keep.git"
on d state_pull 2>/dev/null; ok "$?" 1 "keep: pull refuses to overwrite"
ok "$(cat "$(file d)")" two "keep: local state unchanged"
on d state_push; on d2 state_pull; ok "$(cat "$(file d2)")" two "keep: a later push recovers"

new lost.git
on g state_pull; echo one > "$(file g)"; cp "$tmp/g/acme/shop/base" "$tmp/base"; on g state_push
cp "$tmp/base" "$tmp/g/acme/shop/base"   # as if the reply to the push was lost
(export GIT_COMMITTER_DATE="2030-01-01T00:00:00Z"; on g state_push); ok "$?" 0 "lost reply: the same state counts as pushed"
on g state_pull; ok "$?" 0 "lost reply: the next pull works"

new race.git
on e1 state_pull; on e2 state_pull; echo one > "$(file e1)"; echo two > "$(file e2)"
on e1 state_push; on e2 state_push 2>/dev/null; ok "$?" 1 "race: stale push refused"

remote=missing.git
on f state_pull 2>/dev/null; ok "$?" 1 "unreachable: pull fails"
ok "$(find "$(file g)" -perm 600)" "$(file g)" "files are private"
exit $failed
