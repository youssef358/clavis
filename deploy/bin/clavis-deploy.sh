#!/usr/bin/env bash
# Deploys the images of one commit. The Deploy workflow runs it over SSH as the `deploy` user,
# whose key may run nothing else, through sudo, with the release's files as a tarball on stdin:
#
#   tar -C deploy -czf - compose.yml compose.aws.yml Caddyfile postgres bin systemd \
#     | ssh deploy@<server> <commit sha>
#
# It installs those files in /opt/clavis, pulls the commit's images, and starts the stack in
# order: Postgres and Temporal, the migrations, the worker and the chat service, the API, the
# web-app, then Caddy, each waiting for its health check. Last, it asks https://$CLAVIS_DOMAIN/healthz
# through Caddy. A failed step stops it there: what was running keeps running, and migrations,
# which only ever add, stay applied. The tag is recorded in .env only once every step passed.
set -euo pipefail
umask 022

CLAVIS_DIR=/opt/clavis
AWS_CLI_IMAGE=amazon/aws-cli:2.42.1

fail() {
  echo "deploy: $*" >&2
  exit 1
}
step() { echo "deploy: $*"; }

sha=${1:-}
[[ $sha =~ ^[0-9a-f]{40}$ ]] || fail "expected one argument, the full 40-character commit SHA"

exec 9>/run/lock/clavis-deploy.lock
flock -n 9 || fail "another deploy is running"

[[ -f $CLAVIS_DIR/.env ]] || fail "$CLAVIS_DIR/.env is missing"
for name in postgres migrate api worker chat web; do
  [[ -f $CLAVIS_DIR/env/$name.env ]] || fail "$CLAVIS_DIR/env/$name.env is missing"
done

set -a
# shellcheck source=/dev/null
. "$CLAVIS_DIR/.env"
set +a
[[ -n ${CLAVIS_REGISTRY:-} ]] || fail "CLAVIS_REGISTRY is empty in $CLAVIS_DIR/.env"
[[ -n ${CLAVIS_DOMAIN:-} ]] || fail "CLAVIS_DOMAIN is empty in $CLAVIS_DIR/.env"
region=${CLAVIS_AWS_REGION:-eu-north-1}

step "receiving the release files of $sha"
release=$CLAVIS_DIR/releases/$sha
rm -rf "$release.partial"
mkdir -p "$release.partial"
tar -xzf - -C "$release.partial" --no-same-owner
for file in compose.yml compose.aws.yml Caddyfile postgres/init/01-roles.sh \
  bin/clavis-backup.sh bin/clavis-compose.sh systemd/clavis-backup.service \
  systemd/clavis-backup.timer; do
  [[ -f $release.partial/$file ]] || fail "the release has no $file"
done
rm -rf "$release"
mv "$release.partial" "$release"

step "installing them in $CLAVIS_DIR"
install -m 644 "$release/compose.yml" "$release/compose.aws.yml" "$release/Caddyfile" "$CLAVIS_DIR/"
install -d -m 755 "$CLAVIS_DIR/postgres/init" "$CLAVIS_DIR/bin"
install -m 755 "$release/postgres/init/01-roles.sh" "$CLAVIS_DIR/postgres/init/"
install -m 755 "$release/bin/clavis-backup.sh" "$release/bin/clavis-compose.sh" "$CLAVIS_DIR/bin/"
install -m 644 "$release/systemd/clavis-backup.service" "$release/systemd/clavis-backup.timer" \
  /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now clavis-backup.timer >/dev/null

compose() {
  CLAVIS_IMAGE_TAG=$sha docker compose --project-directory "$CLAVIS_DIR" \
    -f "$CLAVIS_DIR/compose.yml" -f "$CLAVIS_DIR/compose.aws.yml" "$@"
}

step "logging in to $CLAVIS_REGISTRY"
docker run --rm -v /root/.aws:/root/.aws:ro "$AWS_CLI_IMAGE" \
  ecr get-login-password --region "$region" |
  docker login --username AWS --password-stdin "$CLAVIS_REGISTRY" >/dev/null

step "pulling the images"
compose pull --quiet

step "starting Postgres and Temporal"
compose up -d --wait --wait-timeout 180 postgres temporal

step "applying the migrations"
compose run --rm --no-deps migrate

step "starting the worker and the chat service"
compose up -d --wait --wait-timeout 300 --no-deps worker chat

step "starting the API"
compose up -d --wait --wait-timeout 180 --no-deps api

step "starting the web-app"
compose up -d --wait --wait-timeout 120 --no-deps web

step "starting Caddy"
compose up -d --wait --wait-timeout 60 --no-deps caddy

step "asking https://$CLAVIS_DOMAIN/healthz"
healthy=false
for _ in $(seq 1 30); do
  if curl -fsS --max-time 10 --resolve "$CLAVIS_DOMAIN:443:127.0.0.1" \
    "https://$CLAVIS_DOMAIN/healthz" >/dev/null 2>&1; then
    healthy=true
    break
  fi
  sleep 5
done
[[ $healthy == true ]] || fail "https://$CLAVIS_DOMAIN/healthz did not answer through Caddy"

if grep -q '^CLAVIS_IMAGE_TAG=' "$CLAVIS_DIR/.env"; then
  sed -i "s/^CLAVIS_IMAGE_TAG=.*/CLAVIS_IMAGE_TAG=$sha/" "$CLAVIS_DIR/.env"
else
  echo "CLAVIS_IMAGE_TAG=$sha" >>"$CLAVIS_DIR/.env"
fi

# Images no container uses, pulled more than three days ago, and all but the last five releases.
docker image prune -af --filter "until=72h" >/dev/null
find "$CLAVIS_DIR/releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' |
  sort -rn | tail -n +6 | cut -d' ' -f2- | xargs -r rm -rf

step "deployed $sha"
compose ps --format 'table {{.Service}}\t{{.Status}}'
