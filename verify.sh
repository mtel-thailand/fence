#!/bin/sh
# All checks. Offline: they use fakes and mocks. CI runs the same file.
set -eu
cd "$(dirname "$0")"
step() { echo "== $*"; }

step versions
v=$(cat VERSION)
grep -q "\"version\": \"$v\"" mcp/package.json || { echo "mcp/package.json does not have version $v"; exit 1; }
grep -q "^## $v\$" CHANGELOG.md || { echo "CHANGELOG.md has no section for $v"; exit 1; }

step shell
shellcheck -e SC2015,SC2016 -x fence tests/fence.sh verify.sh
for t in fence state-git settle; do sh "tests/$t.sh"; done

step worker
node --test tests/spec-team.test.mjs

step mcp
npm ci --prefix mcp --ignore-scripts --no-audit --no-fund
npm test --prefix mcp

step tofu
tofu fmt -check -recursive
TF_DATA_DIR=$(mktemp -d); trap 'rm -rf "$TF_DATA_DIR"' EXIT
export TF_DATA_DIR TF_VAR_state_path=unused TF_VAR_passphrase=only-for-tests-0123456789
tofu init -input=false -lockfile=readonly -var-file=examples/hello/fence.tfvars >/dev/null
tofu test -test-directory=tests -var-file=examples/hello/fence.tfvars
echo "all checks passed"
