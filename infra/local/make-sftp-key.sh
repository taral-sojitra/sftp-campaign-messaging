#!/usr/bin/env bash
# Creates the key pair the local SFTP container trusts (infra/local/sftp/client_key[.pub]).
set -euo pipefail
dir="$(cd "$(dirname "$0")" && pwd)/sftp"
mkdir -p "$dir/data"
chmod 777 "$dir/data" # the container's user (uid 1001) renames files to .end
if [[ -f "$dir/client_key" ]]; then
  echo "Key already exists: $dir/client_key"
else
  ssh-keygen -t ed25519 -N '' -C 'scm-local' -f "$dir/client_key" >/dev/null
  echo "Created $dir/client_key"
fi
