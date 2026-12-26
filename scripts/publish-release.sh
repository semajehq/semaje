#!/usr/bin/env bash
# Publish component releases that are already committed and tagged locally, then land the
# platform pin bump once every image exists on GHCR.
#
#   scripts/publish-release.sh --dry-run   check local state only, no network
#   scripts/publish-release.sh             push, wait for images, open + merge the pin PR
#
# Each RELEASES entry is repo:tag:image-tag[,image-tag...]. The script never runs
# `git push --tags` (semaje-meeting-bot carries ScreenApp's upstream tags) and pushes only
# the one named tag per repo.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ORG=semajehq
RELEASES=(
  "semaje-stt:v2.1.0:2.1.0,2.1.0-cuda"
  "semaje-meeting-bot:v1.0.1:1.0.1"
  "semaje-web:v2.1.0:2.1.0"
)
PIN_BRANCH=release/pins-2.1.0
WAIT_MIN=${WAIT_MIN:-90}
DRY=0
[[ "${1:-}" == "--dry-run" ]] && DRY=1

log() { printf '%s %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { log "FAIL: $*"; exit 1; }

check_local() { # repo tag
  local dir="$ROOT/$1" tag="$2"
  [[ -d "$dir/.git" ]] || die "$1: no checkout at $dir"
  [[ "$(git -C "$dir" branch --show-current)" == main ]] || die "$1: not on main"
  local head tagc
  head=$(git -C "$dir" rev-parse HEAD)
  tagc=$(git -C "$dir" rev-parse "$tag^{commit}" 2>/dev/null) || die "$1: tag $tag missing"
  [[ "$head" == "$tagc" ]] || die "$1: $tag is ${tagc:0:7}, main HEAD is ${head:0:7}"
  [[ "$(git -C "$dir" cat-file -t "$tag")" == tag ]] || die "$1: $tag is not annotated"
  log "$1: $tag -> ${head:0:7} on main, $(git -C "$dir" rev-list --count origin/main..main) commit(s) to push"
}

image_exists() { # image tag ; an anonymous pull token works for public GHCR packages
  local token
  token=$(curl -fsS "https://ghcr.io/token?scope=repository:$ORG/$1:pull" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p') || return 1
  curl -fsS -o /dev/null -I \
    -H "Authorization: Bearer $token" \
    -H "Accept: application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.docker.distribution.manifest.v2+json" \
    "https://ghcr.io/v2/$ORG/$1/manifests/$2"
}

for r in "${RELEASES[@]}"; do IFS=: read -r repo tag _ <<<"$r"; check_local "$repo" "$tag"; done
pdir="$ROOT/semaje"
git -C "$pdir" rev-parse --verify -q "$PIN_BRANCH" >/dev/null || die "semaje: branch $PIN_BRANCH missing"
log "semaje: $PIN_BRANCH has $(git -C "$pdir" rev-list --count origin/main.."$PIN_BRANCH") commit(s) for the pin PR"
if (( DRY )); then log "dry run: local state is ready"; exit 0; fi

gh auth status >/dev/null 2>&1 || die "gh is not signed in (gh auth status)"

for r in "${RELEASES[@]}"; do
  IFS=: read -r repo tag _ <<<"$r"
  if git -C "$ROOT/$repo" ls-remote --exit-code --tags origin "refs/tags/$tag" >/dev/null 2>&1; then
    log "$repo: $tag already on origin, not pushing"
  else
    git -C "$ROOT/$repo" push origin main
    git -C "$ROOT/$repo" push origin "refs/tags/$tag"
    log "$repo: pushed main and $tag"
  fi
done

deadline=$(( $(date +%s) + WAIT_MIN * 60 ))
for r in "${RELEASES[@]}"; do
  IFS=: read -r repo _ images <<<"$r"
  for t in ${images//,/ }; do
    until image_exists "$repo" "$t"; do
      (( $(date +%s) < deadline )) || die "ghcr.io/$ORG/$repo:$t not published after ${WAIT_MIN}m; see gh run list -R $ORG/$repo"
      sleep 30
    done
    log "ghcr.io/$ORG/$repo:$t exists"
  done
done

git -C "$pdir" push -u origin "$PIN_BRANCH"
cd "$pdir"
url=$(gh pr view "$PIN_BRANCH" --json url -q .url 2>/dev/null || true)
[[ -n "$url" ]] || url=$(gh pr create --head "$PIN_BRANCH" --base main \
  --title "Pin STT 2.1.0, web 2.1.0 and meeting bot 1.0.1" \
  --body "Compose and .env.example defaults move to the images published from semaje-stt v2.1.0, semaje-web v2.1.0 and semaje-meeting-bot v1.0.1. Each image was checked on ghcr.io before this PR was opened.")
log "pin PR: $url"
# A new PR has no checks for a few seconds; "no checks reported" is not a failure.
for _ in $(seq 1 40); do
  [[ -n "$(gh pr checks "$PIN_BRANCH" --json name -q '.[].name' 2>/dev/null)" ]] && break
  sleep 15
done
gh pr checks "$PIN_BRANCH" --watch --fail-fast || die "pin PR checks failed: $url"
gh pr merge "$PIN_BRANCH" --merge
log "DONE: releases published and pins merged"
