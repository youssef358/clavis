#!/usr/bin/env bash
# The nightly dump, started by clavis-backup.timer at 03:00 UTC: pg_dump of the clavis database
# in custom format to /var/backups/clavis, read back with pg_restore --list, then uploaded to
# s3://<bucket>/postgres/ as the server's AWS user, which may write there and nowhere else. A dump
# that fails or does not read back is never uploaded. Local copies older than three days are
# removed; the bucket's lifecycle rule deletes the uploaded ones after 30 days.
#
#   sudo systemctl start clavis-backup.service     # a dump now
#   sudo journalctl -u clavis-backup.service       # how the last ones went
set -euo pipefail
umask 077

CLAVIS_DIR=/opt/clavis
BACKUP_DIR=/var/backups/clavis
AWS_CLI_IMAGE=amazon/aws-cli:2.42.1

set -a
# shellcheck source=/dev/null
. "$CLAVIS_DIR/.env"
set +a
if [[ -z ${CLAVIS_BACKUP_BUCKET:-} ]]; then
  echo "backup: CLAVIS_BACKUP_BUCKET is empty in $CLAVIS_DIR/.env" >&2
  exit 1
fi
region=${CLAVIS_AWS_REGION:-eu-north-1}

compose() {
  docker compose --project-directory "$CLAVIS_DIR" \
    -f "$CLAVIS_DIR/compose.yml" -f "$CLAVIS_DIR/compose.aws.yml" "$@"
}

mkdir -p "$BACKUP_DIR"
rm -f "$BACKUP_DIR"/*.partial
name="clavis-$(date -u +%Y-%m-%dT%H%MZ).dump"

compose exec -T postgres pg_dump --username postgres --format custom --dbname clavis \
  >"$BACKUP_DIR/$name.partial"
compose exec -T postgres pg_restore --list <"$BACKUP_DIR/$name.partial" >/dev/null
mv "$BACKUP_DIR/$name.partial" "$BACKUP_DIR/$name"

docker run --rm -v /root/.aws:/root/.aws:ro -v "$BACKUP_DIR:/backup:ro" "$AWS_CLI_IMAGE" \
  s3 cp "/backup/$name" "s3://$CLAVIS_BACKUP_BUCKET/postgres/$name" \
  --region "$region" --sse AES256 --only-show-errors

find "$BACKUP_DIR" -maxdepth 1 -name 'clavis-*.dump' -mtime +2 -delete
echo "backup: $name uploaded to s3://$CLAVIS_BACKUP_BUCKET/postgres/"
