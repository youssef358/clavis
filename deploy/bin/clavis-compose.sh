#!/bin/sh
# docker compose on the production stack, from anywhere: the project in /opt/clavis, with the
# CloudWatch logging laid over it. Run as root, which alone can read the env files.
#
#   sudo clavis-compose ps
#   sudo clavis-compose logs --tail 100 worker
set -eu

CLAVIS_DIR=${CLAVIS_DIR:-/opt/clavis}

exec docker compose --project-directory "$CLAVIS_DIR" \
  -f "$CLAVIS_DIR/compose.yml" -f "$CLAVIS_DIR/compose.aws.yml" "$@"
