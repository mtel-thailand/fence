#!/bin/sh
# Tests the fence command with a local Git server and fake tofu, gh and curl.
# The fake tofu keeps "resources" as lines in the state file and logs its calls.
set -u
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
failed=0
ok() { if [ "$1" = "$2" ]; then echo "ok   $3"; else echo "FAIL $3: expected '$2', got '$1'"; failed=1; fi; }
mkdir "$tmp/bin"
cat > "$tmp/bin/tofu" <<'T'
#!/bin/sh
echo "$*" >> "$LOG"
s=$TF_VAR_state_path; all=" $* "
case $all in *" -chdir="*) shift;; esac
case $1 in
  init) exit 0;;
  plan) case $all in *" -detailed-exitcode "*) exit "${DRIFT:-0}";; esac; exit 0;;
  console) echo '"{\"owner\":\"acme\",\"name\":\"shop\"}"'; exit 0;;
  state) cat "$s" 2>/dev/null; exit 0;;
  output) case $all in *" secrets "*) [ -s "$s.secrets" ] || exit 1; cat "$s.secrets";; *) echo '[]';; esac; exit 0;;
  destroy) [ -n "${STUCK:-}" ] && { echo stuck > "$s"; exit 0; }; : > "$s"; exit 0;;
  apply) case $all in *"-target=terraform_data.secrets"*) printf '%s' "$TF_VAR_secrets" > "$s.secrets"; echo secrets >> "$s"; exit "${APPLY:-0}";; esac
    case $all in *" -refresh-only "*) exit 0;; esac
    case $all in *"active=false"*) echo repo > "$s";; *) printf 'repo\nagent\n' > "$s";; esac
    [ -n "${BREAK_REMOTE:-}" ] && mv "$FENCE_REMOTE" "$FENCE_REMOTE.gone"
    exit "${APPLY:-0}";;
esac
T
printf '#!/bin/sh\necho "gh $*" >> "$LOG"\n' > "$tmp/bin/gh"
chmod +x "$tmp/bin/"*
export PATH="$tmp/bin:$PATH" LOG="$tmp/log" FENCE_HOLDER=tester
export FENCE_PASSPHRASE=p

new() { # a fence repo with the hello example on main
  export FENCE_REMOTE="$tmp/$1.git" FENCE_HOME="$tmp/$1"; : > "$LOG"
  git init -q --bare -b main "$FENCE_REMOTE"; git clone -q "$FENCE_REMOTE" "$tmp/$1.src" 2>/dev/null
  cp -R "$root/examples/hello/." "$tmp/$1.src"
  git -C "$tmp/$1.src" add -A; git -C "$tmp/$1.src" -c user.name=t -c user.email=t@t commit -qm x; git -C "$tmp/$1.src" push -q origin HEAD:main
}
fence() { "$root/fence" "$@" >"$tmp/out" 2>&1; }
refs() { git -C "$FENCE_REMOTE" for-each-ref --format='%(refname:short)' | tr '\n' ' '; }
state() { git -C "$FENCE_REMOTE" show state:state.json 2>/dev/null | tr '\n' ' '; }
calls() { grep -cE "$1" "$LOG"; }

new dry
for c in setup sync teardown; do fence "$c" acme/shop --dry-run; ok "$?" 0 "dry run: $c succeeds"; done
fence teardown acme/shop --wipe --dry-run; ok "$?" 0 "dry run: wipe succeeds"
ok "$(refs)" "main " "dry run: no lock and no state"
ok "$(calls ' (apply|destroy) ')" 0 "dry run: never applies"
ok "$(calls ' plan .*-destroy')" 1 "dry run: wipe shows a destroy plan"

new life
fence setup acme/shop; ok "$?" 0 "setup succeeds"
ok "$(state)" "repo agent " "setup: state is in the fence repo"
ok "$(refs)" "main state " "setup: lock is free"
(export DRIFT=2; fence setup acme/shop); ok "$?" 1 "setup: a remaining difference is a failure"
fence sync acme/shop; ok "$?" 0 "sync succeeds"
fence teardown acme/shop; ok "$?" 0 "teardown succeeds"
ok "$(state)" "repo " "teardown: the project repo stays in the state"
ok "$(calls '^gh repo delete')" 0 "teardown: deletes no repo"

new partial
(export APPLY=1; fence setup acme/shop); ok "$?" 1 "failed setup: reports the failure"
ok "$(state)" "repo agent " "failed setup: partial state is pushed"
ok "$(refs)" "main state " "failed setup: lock is free"

new push
(export BREAK_REMOTE=1; fence setup acme/shop); ok "$?" 1 "failed push: reports the failure"
mv "$FENCE_REMOTE.gone" "$FENCE_REMOTE"
ok "$(refs)" "lock main " "failed push: lock stays"
ok "$(tr '\n' ' ' < "$FENCE_HOME/acme/shop/state.json")" "repo agent " "failed push: local state is kept"
fence sync acme/shop --dry-run; ok "$?" 1 "failed push: dry run refuses"
fence setup acme/shop; ok "$?" 1 "failed push: setup refuses"
fence recover acme/shop; ok "$?" 0 "failed push: recover succeeds"
ok "$(state)$(refs)" "repo agent main state " "failed push: recover pushes and unlocks"

new wipe
fence setup acme/shop
echo wrong | fence teardown acme/shop --wipe; ok "$?" 1 "wipe: a wrong name stops it"
ok "$(calls ' destroy ')$(calls '^gh repo delete')" 00 "wipe: a wrong name deletes nothing"
echo hello | (export STUCK=1; fence teardown acme/shop --wipe); ok "$?" 1 "wipe: leftovers are a failure"
ok "$(calls '^gh repo delete')$(state)" "0stuck " "wipe: leftovers keep the fence repo"
echo hello | fence teardown acme/shop --wipe; ok "$?" 0 "wipe succeeds"
ok "$(calls '^gh repo delete acme/shop --yes')" 1 "wipe: deletes the fence repo last"
ok "$(ls "$FENCE_HOME/acme")" "" "wipe: removes the local copy"

fence setup; ok "$?" 2 "usage: a fence is required"
fence setup ../x; ok "$?" 2 "usage: the fence must be owner/name"
(unset FENCE_PASSPHRASE; new nokey; export FENCE_NO_KEYCHAIN=1; fence setup acme/shop); ok "$?" 1 "a missing passphrase stops the run"

ln -s "$root/fence" "$tmp/link"
"$tmp/link" >"$tmp/out" 2>&1; ok "$(head -1 "$tmp/out")" "Usage:" "runs through a symbolic link"
case $("$tmp/link" --version) in "fence $(cat "$root/VERSION") ("*) ok 1 1 "shows its version";; *) ok wrong "" "shows its version";; esac

new bots
printf '#!/bin/sh\ncat >/dev/null; echo "browser $(printf %%s "$FENCE_JOB" | jq -c "[.action,.owner,.repo,(.roles|keys),.apps]")" >> "$LOG"; exit "${BROWSER:-0}"\n' > "$tmp/bin/browser-harness"; chmod +x "$tmp/bin/browser-harness"
fence bots acme/shop; ok "$?" 1 "bots: need a bots.json"
echo '{"po":{"issues":"write"}}' > "$tmp/bots.src/bots.json"; git -C "$tmp/bots.src" add -A; git -C "$tmp/bots.src" -c user.name=t -c user.email=t@t commit -qm b; git -C "$tmp/bots.src" push -q origin HEAD:main
jq -n '{GITHUB_APP_PO:({id:1,key:"k"}|tojson)}' | fence secret acme/shop --json
fence bots acme/shop; ok "$?$(refs)" "0main state " "bots: succeed and free the lock"
ok "$(grep '^browser' "$LOG")" 'browser ["create","acme","shop",["po"],{"po":{"id":1,"key":"k"}}]' "bots: get the known Apps"
(export BROWSER=1; echo hello | fence teardown acme/shop --wipe); ok "$?$(calls ' destroy ')$(refs)" "10main state " "wipe: stops first if an App cannot be deleted"
echo hello | fence teardown acme/shop --wipe; ok "$?$(calls '^browser ."delete"')$(calls '^gh repo delete')" 021 "wipe: deletes the Apps"

new secret
echo 'a "quoted" value' | fence secret acme/shop OAS_OPERATOR_KEY; ok "$?" 0 "secret: stores a value"
echo '{"B":"two","C":"three"}' | fence secret acme/shop --json; ok "$?" 0 "secret: stores several values"
ok "$(jq -c . "$FENCE_HOME/acme/shop/state.json.secrets")" '{"OAS_OPERATOR_KEY":"a \"quoted\" value","B":"two","C":"three"}' "secret: keeps the earlier values"
ok "$(grep -c 'quoted' "$LOG")$(grep -c quoted "$tmp/out")" 00 "secret: never shows in arguments or output"
ok "$(refs)$(calls ' apply .*-target=terraform_data.secrets')" "main state 2" "secret: changes only the secrets and frees the lock"
echo | fence secret acme/shop B; ok "$(jq -r 'keys|join(",")' "$FENCE_HOME/acme/shop/state.json.secrets")" "C,OAS_OPERATOR_KEY" "secret: an empty value removes it"
fence secret acme/shop 'bad name' </dev/null; ok "$?" 2 "secret: refuses a bad name"
exit $failed
