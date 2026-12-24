#!/bin/sh
# Tests the wait for OAS with a fake curl. Each line of $STATES is one answer: status, pendingRestart, applied, desired, lastError.
set -u
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
failed=0
ok() { if [ "$1" = "$2" ]; then echo "ok   $3"; else echo "FAIL $3: expected '$2', got '$1'"; failed=1; fi; }
cat > "$tmp/curl" <<'T'
#!/bin/sh
cat >/dev/null
case "$*" in *restart*) echo restart >> "$STATES.log"; exit 0;; esac
IFS=, read -r s p a d e < "$STATES"; sed 1d "$STATES" > "$STATES.n"; mv "$STATES.n" "$STATES"
printf '{"status":"%s","pendingRestart":%s,"appliedRevision":%s,"desiredRevision":%s,"lastError":"%s"}' "$s" "$p" "$a" "$d" "$e"
T
printf '#!/bin/sh\n' > "$tmp/sleep"; chmod +x "$tmp/curl" "$tmp/sleep"
export PATH="$tmp:$PATH" STATES="$tmp/states" OAS_URL=http://oas OAS_OPERATOR_KEY=k SETTLE_TRIES=3
settle() { printf "$1" > "$STATES"; : > "$STATES.log"; sh "$root/modules/oas/settle.sh" a1 >"$tmp/out" 2>&1; }

settle 'updating,false,1,2,\nready,false,2,2,\n'; ok "$?" 0 "waits for the last revision"
settle 'ready,true,1,1,\nready,false,1,1,\n'; ok "$?$(cat "$STATES.log")" 0restart "restarts for new secrets"
settle 'updating,true,1,3,rolled back: build failed\n'; ok "$?$(grep -c 'build failed' "$tmp/out")" 11 "a rollback fails and shows the reason"
settle 'error,true,null,1,no image\nupdating,true,null,2,\nready,false,2,2,\n'; ok "$?$(cat "$STATES.log")" 0restart "an error gets one restart"
settle 'error,true,null,1,no image\nerror,true,null,2,no image\n'; ok "$?$(grep -c 'no image' "$tmp/out")" 11 "a second error fails and shows the reason"
settle 'deleting,false,1,1,\n'; ok "$?" 1 "a deleted agent fails at once"
settle 'updating,false,1,2,\nupdating,false,1,2,\nupdating,false,1,2,\n'; ok "$?" 1 "stops after the limit"
exit $failed
