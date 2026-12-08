#!/usr/bin/env bash
# deploy-guard.sh: update a Docker swarm service, watch its deep health check, and roll back when it goes bad.
#
# docs/setup.md "Deploying with a health guard" says how to wire it. Everything comes from the environment;
# nothing here names a real host or service.
#
#   SERVICE            the swarm service, e.g. mystack_app (required)
#   HEALTH_URL         the new deployment's deep health check, e.g. https://mp.example.com/api/health/deep (required)
#   IMAGE              the image to deploy, e.g. ghcr.io/owner/repo:abc1234. Without it the guard only watches a
#                      service someone else just updated (and still rolls it back).
#   EXPECT_REVISION    the commit the new image was built from (GIT_SHA): the guard waits until the health check
#                      reports it, so it never judges the old container. Optional.
#   START_TIMEOUT_S    how long the new version may take to answer (default 300)
#   WATCH_MINUTES      how long to watch it once it answers (default 10; WATCH_S in seconds wins)
#   INTERVAL_S         seconds between polls (default 15)
#   MAX_FAILURES       consecutive unhealthy polls before rolling back (default 3)
#   ROLLBACK_IMAGE     the image to go back to when `docker service rollback` can't (default: the image before the update)
#   SLACK_WEBHOOK_URL  a Slack incoming webhook for the outcome (optional; rollbacks always, success with NOTIFY_SUCCESS=1)
#   DRY_RUN=1          print the docker commands instead of running them (and treat the service as updated)
#
# The docker CLI talks to the swarm manager it is pointed at: locally, or DOCKER_HOST=ssh://user@manager.
# Exit status: 0 healthy, 1 rolled back, 2 bad usage, 3 the rollback failed too.
set -euo pipefail

SERVICE="${SERVICE:-}"
HEALTH_URL="${HEALTH_URL:-}"
IMAGE="${IMAGE:-}"
EXPECT_REVISION="${EXPECT_REVISION:-}"
START_TIMEOUT_S="${START_TIMEOUT_S:-300}"
WATCH_MINUTES="${WATCH_MINUTES:-10}"
INTERVAL_S="${INTERVAL_S:-15}"
MAX_FAILURES="${MAX_FAILURES:-3}"
ROLLBACK_IMAGE="${ROLLBACK_IMAGE:-}"
SLACK_WEBHOOK_URL="${SLACK_WEBHOOK_URL:-}"
NOTIFY_SUCCESS="${NOTIFY_SUCCESS:-0}"
DRY_RUN="${DRY_RUN:-0}"
CURL_TIMEOUT_S="${CURL_TIMEOUT_S:-10}"
WATCH_S="${WATCH_S:-$((WATCH_MINUTES * 60))}"

log() { printf '%s deploy-guard: %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }

if [[ -z "$SERVICE" || -z "$HEALTH_URL" ]]; then
  log "SERVICE and HEALTH_URL are required (see the top of $0)"
  exit 2
fi

docker_() {
  if [[ "$DRY_RUN" == "1" ]]; then
    log "dry run: docker $*"
  else
    docker "$@"
  fi
}

notify() {
  local text="$1"
  [[ -z "$SLACK_WEBHOOK_URL" ]] && return 0
  local body
  body=$(TEXT="$text" node -e 'process.stdout.write(JSON.stringify({ text: process.env.TEXT }))' 2>/dev/null ||
    printf '{"text":"%s"}' "$(printf '%s' "$text" | sed 's/\\/\\\\/g; s/"/\\"/g')")
  curl -fsS -m "$CURL_TIMEOUT_S" -X POST -H 'content-type: application/json' --data "$body" "$SLACK_WEBHOOK_URL" >/dev/null ||
    log "could not post to Slack"
}

current_image() {
  if [[ "$DRY_RUN" == "1" ]]; then
    echo "${ROLLBACK_IMAGE:-unknown}"
  else
    docker service inspect --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}' "$SERVICE"
  fi
}

# One poll: prints "<http status> <body>"; the status is 000 when nothing answered.
poll() {
  local out status
  out=$(curl -sS -m "$CURL_TIMEOUT_S" -H 'cache-control: no-cache' -w '\n%{http_code}' "$HEALTH_URL" 2>/dev/null || true)
  status="${out##*$'\n'}"
  [[ "$status" =~ ^[0-9]{3}$ ]] || status=000
  printf '%s %s' "$status" "${out%$'\n'*}"
}

# A field of the health JSON, without jq (the guard may run on a bare host): revision, ok, problems.
field() {
  BODY="$1" FIELD="$2" node -e '
    try {
      const v = JSON.parse(process.env.BODY)[process.env.FIELD]
      process.stdout.write(Array.isArray(v) ? v.join("; ") : String(v ?? ""))
    } catch { process.stdout.write("") }' 2>/dev/null || true
}

rollback() {
  local why="$1"
  log "rolling back $SERVICE: $why"
  if docker_ service rollback --detach=false "$SERVICE"; then
    notify ":rewind: Rolled back $SERVICE${IMAGE:+ from $IMAGE}: $why"
    exit 1
  fi
  if [[ -n "$ROLLBACK_IMAGE" ]] && docker_ service update --detach=false --with-registry-auth --image "$ROLLBACK_IMAGE" "$SERVICE"; then
    notify ":rewind: Rolled back $SERVICE to $ROLLBACK_IMAGE: $why"
    exit 1
  fi
  notify ":rotating_light: $SERVICE is unhealthy and the rollback failed: $why. Someone needs to look now."
  exit 3
}

# ── Update ───────────────────────────────────────────────────────────────────
if [[ -n "$IMAGE" ]]; then
  previous=$(current_image)
  ROLLBACK_IMAGE="${ROLLBACK_IMAGE:-$previous}"
  log "updating $SERVICE: $previous -> $IMAGE"
  if ! docker_ service update --detach=false --with-registry-auth --image "$IMAGE" "$SERVICE"; then
    rollback "docker service update failed"
  fi
else
  log "watching $SERVICE (updated elsewhere)"
fi

# ── Wait for the new version to answer ───────────────────────────────────────
deadline=$((SECONDS + START_TIMEOUT_S))
while :; do
  read -r status body <<<"$(poll)"
  revision=$(field "$body" revision)
  if [[ "$status" == "200" || "$status" == "503" ]] && [[ -z "$EXPECT_REVISION" || "$revision" == "$EXPECT_REVISION" ]]; then
    log "the new version answers (revision ${revision:-unknown}, HTTP $status)"
    break
  fi
  if ((SECONDS >= deadline)); then
    rollback "the new version did not answer within ${START_TIMEOUT_S}s (last HTTP $status, revision ${revision:-none})"
  fi
  sleep "$INTERVAL_S"
done

# ── Watch ────────────────────────────────────────────────────────────────────
end=$((SECONDS + WATCH_S))
failures=0
while ((SECONDS < end)); do
  read -r status body <<<"$(poll)"
  if [[ "$status" == "200" ]]; then
    failures=0
  else
    failures=$((failures + 1))
    problems=$(field "$body" problems)
    log "unhealthy ($failures/$MAX_FAILURES): HTTP $status ${problems:+- $problems}"
    if ((failures >= MAX_FAILURES)); then
      rollback "health failed $failures times in a row (HTTP $status${problems:+: $problems})"
    fi
  fi
  sleep "$INTERVAL_S"
done

log "$SERVICE healthy for ${WATCH_S}s${IMAGE:+ on $IMAGE}"
if [[ "$NOTIFY_SUCCESS" == "1" ]]; then notify ":white_check_mark: Deployed $SERVICE${IMAGE:+ ($IMAGE)}: healthy for ${WATCH_S}s"; fi
exit 0
