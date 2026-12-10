#!/usr/bin/env bash
set -euo pipefail

fail() { printf '%s\n' "$1" >&2; exit 1; }

mode=${1:-}
[[ $# == 1 && ( "$mode" == check-swr || "$mode" == deploy-swr ) ]] || fail 'Invalid SWR SSH operation.'
[[ "${SOURCE_SHA:-}" =~ ^[a-f0-9]{40}$ ]] || fail 'SWR release requires a verified source SHA.'
prefix=${TSP_SWR_IMAGE_PREFIX:-}
swr_prefix='^swr\.[a-z0-9]+(-[a-z0-9]+)*\.myhuaweicloud\.com/[a-z0-9]+([._-][a-z0-9]+)*/[a-z0-9]+([._-][a-z0-9]+)*$'
[[ "$prefix" =~ $swr_prefix ]] || fail 'Configure a valid TSP_SWR_IMAGE_PREFIX before requesting a SWR deployment.'
api=${API_IMAGE:-} web=${WEB_IMAGE:-}
[[ "$api" == "$prefix-api@"* && "${api#"$prefix-api@"}" =~ ^sha256:[a-f0-9]{64}$ &&
   "$web" == "$prefix-web@"* && "${web#"$prefix-web@"}" =~ ^sha256:[a-f0-9]{64}$ ]] || fail 'Expected pinned API and Web digests in the configured SWR namespace.'
[[ "${DEPLOY_HOST:-}" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]+$ && "${DEPLOY_USER:-}" =~ ^[a-z_][a-z0-9_-]*$ && "$DEPLOY_USER" != root ]] || fail 'Configure the restricted SWR deployment account and host.'
port=${DEPLOY_PORT:-22}
[[ "$port" =~ ^[0-9]{1,5}$ ]] && ((10#$port >= 1 && 10#$port <= 65535)) || fail 'Invalid production SSH port.'
[[ -n "${DEPLOY_KEY:-}" && -n "${DEPLOY_KNOWN_HOSTS:-}" ]] || fail 'Configure the SWR deployment SSH key and verified host keys.'

umask 077
ssh_dir=$(mktemp -d "${RUNNER_TEMP:?RUNNER_TEMP is required}/tsp-swr-ssh.XXXXXXXX")
trap 'rm -f -- "$ssh_dir/key" "$ssh_dir/known-hosts"; rmdir -- "$ssh_dir"' EXIT
printf '%s\n' "$DEPLOY_KEY" > "$ssh_dir/key"
printf '%s\n' "$DEPLOY_KNOWN_HOSTS" > "$ssh_dir/known-hosts"
unset DEPLOY_KEY DEPLOY_KNOWN_HOSTS
ssh-keygen -l -f "$ssh_dir/known-hosts" >/dev/null

receipt=$(ssh -T -i "$ssh_dir/key" -p "$port" \
  -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 \
  -o UserKnownHostsFile="$ssh_dir/known-hosts" \
  "$DEPLOY_USER@$DEPLOY_HOST" "$mode $SOURCE_SHA $API_IMAGE $WEB_IMAGE")
printf '%s\n' "$receipt" | node -e '
  const assert = require("node:assert/strict");
  const receipt = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const [mode, revision] = process.argv.slice(1);
  const statuses = mode === "check-swr" ? ["preflight-ok"] : ["deployed", "already-current"];
  assert.ok(statuses.includes(receipt.status), "Unexpected SWR server receipt");
  assert.equal(receipt.revision, revision, "SWR server did not verify the requested revision");
  for (const role of ["api", "web"]) assert.match(receipt[role], /^sha256:[a-f0-9]{64}$/u);
  console.log(JSON.stringify(receipt));
' "$mode" "$SOURCE_SHA"
