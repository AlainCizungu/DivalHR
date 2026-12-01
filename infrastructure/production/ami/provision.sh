#!/usr/bin/env bash
# OPS-PROD-003: installs the pinned runtime of the production host. Runs inside the image build only.
set -euo pipefail

manifest="${1:?usage: provision.sh MANIFEST}"
# shellcheck disable=SC1090
source "$manifest"

fetch() { # name url sha256 destination
  local name="$1" url="$2" sha="$3" dest="$4"
  [[ "$url" != REPLACE_ME && "$sha" != REPLACE_ME && "$sha" =~ ^[0-9a-f]{64}$ ]] || { echo "STOP: $name is not pinned in the manifest" >&2; exit 2; }
  [[ "$url" == https://* ]] || { echo "STOP: $name must be fetched over https" >&2; exit 2; }
  curl -fsSL --proto '=https' --tlsv1.2 -o "$dest" "$url"
  echo "$sha  $dest" | sha256sum -c - >/dev/null || { echo "STOP: $name checksum mismatch" >&2; rm -f "$dest"; exit 3; }
}

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y --no-install-recommends ca-certificates curl unzip xz-utils jq chrony unattended-upgrades docker.io
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Node.js (>= 24.21 and < 25 is enforced below, whatever the pin says).
fetch node "$NODE_URL" "$NODE_SHA256" "$work/node.tar.xz"
tar -xJf "$work/node.tar.xz" -C /usr/local --strip-components=1
node -e 'const [a,b]=process.versions.node.split(".").map(Number); if(a!==24||b<21){console.error("STOP: Node "+process.versions.node+" is outside >=24.21 <25");process.exit(4)}'

# AWS CLI v2.
fetch awscli "$AWSCLI_URL" "$AWSCLI_SHA256" "$work/awscli.zip"
unzip -q "$work/awscli.zip" -d "$work/awscli"
"$work/awscli/aws/install" --update

# CloudWatch agent.
fetch cwagent "$CWAGENT_URL" "$CWAGENT_SHA256" "$work/cwagent.deb"
dpkg -i "$work/cwagent.deb"

# Docker Compose plugin.
fetch compose "$DOCKER_COMPOSE_URL" "$DOCKER_COMPOSE_SHA256" "$work/docker-compose"
install -d /usr/local/lib/docker/cli-plugins
install -m 0755 "$work/docker-compose" /usr/local/lib/docker/cli-plugins/docker-compose

# Session Manager agent: present from the base image's snap or package; ensure it runs.
if ! (systemctl list-unit-files | grep -q amazon-ssm-agent); then
  snap install amazon-ssm-agent --classic
fi
systemctl enable amazon-ssm-agent
systemctl enable docker chrony
echo "provision: complete"
