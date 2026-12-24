#!/bin/sh
# Waits until OAS applied the last revision of each container. Restarts a container first if its secrets changed.
# OpenTofu cannot do this: a failed wait there would leave a new container outside the state.
# Usage: OAS_URL=... OAS_OPERATOR_KEY=... settle.sh <id>...
set -eu
# The key goes through standard input, so that it does not show in the process list.
api() { printf 'header = "Authorization: Bearer %s"\n' "$OAS_OPERATOR_KEY" | curl -sS --fail-with-body --retry 3 -m 30 -K - "$@"; }
for id in "$@"; do
  agent="$OAS_URL/api/control/v1/agents/$id"
  n=0 restarted=''
  while :; do
    now=$(api "$agent" | jq -r '[.status, .pendingRestart, (.appliedRevision == .desiredRevision), .lastError // ""] | join("|")')
    case $now in
      # After a failed update, OAS returns to the old configuration and soon removes this message.
      *"|rolled back: "*) echo "  $id: ${now#*|*|*|}" >&2; exit 1;;
      deleted\|* | deleting\|*) echo "  $id: deleted outside fence. Run setup again." >&2; exit 1;;
      error\|*) # A new container without its secrets can fail, so it gets one restart.
        [ -z "$restarted" ] || { echo "  $id: ${now#*|*|*|}" >&2; exit 1; }
        echo "  $id: restart after an error"; restarted=1; api -X POST "$agent/restart" >/dev/null;;
      ready\|true\|*) echo "  $id: restart for new secrets"; api -X POST "$agent/restart" >/dev/null;;
      ready\|false\|true\|*) echo "  $id: ready"; break;;
    esac
    n=$((n + 1))
    # An image build can take several minutes.
    [ "$n" -lt "${SETTLE_TRIES:-240}" ] || { echo "  $id: not ready: $now" >&2; exit 1; }
    sleep 5
  done
done
