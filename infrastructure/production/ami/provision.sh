#!/usr/bin/env bash
# OPS-PROD-003: installs the pinned runtime of the production host. Runs inside the image build only, with no internet path:
# every file was uploaded from the operator's verified download and is verified again here against the manifest.
set -euo pipefail

manifest="${1:?usage: provision.sh MANIFEST ARTIFACT_DIR}"
artifacts="${2:?usage: provision.sh MANIFEST ARTIFACT_DIR}"
# shellcheck disable=SC1090
source "$manifest"

need() { # NAME FILE SHA256 : the uploaded file must match its pinned checksum
  local name="$1" file="$artifacts/$2" sha="$3"
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || { echo "STOP: $name is not pinned in the manifest" >&2; exit 2; }
  [[ -f "$file" ]] || { echo "STOP: $name was not uploaded" >&2; exit 2; }
  echo "$sha  $file" | sha256sum -c - >/dev/null || { echo "STOP: $name checksum mismatch" >&2; exit 3; }
}

export DEBIAN_FRONTEND=noninteractive
# Every manifest entry that was uploaded must match its pinned checksum before anything is installed.
names="$(sed -n 's/^\([A-Z0-9_]*\)_URL=.*/\1/p' "$manifest")"
[[ -n "$names" ]] || { echo "STOP: the manifest pins nothing" >&2; exit 2; }
for n in $names; do
  file_var="${n}_FILE"
  sha_var="${n}_SHA256"
  need "$n" "${!file_var}" "${!sha_var}"
done

# Baseline tools (git, python3, curl, openssl): the pinned package files are installed only when the base image lacks a tool.
for tool in git python3 curl openssl; do
  if ! command -v "$tool" >/dev/null; then
    compgen -G "$artifacts/deb-*.deb" >/dev/null || { echo "STOP: $tool is missing and no pinned package was uploaded" >&2; exit 2; }
    dpkg -i "$artifacts"/deb-*.deb
    break
  fi
done

# Node.js: at least 24.21 and below 25, whatever the pin says.
tar -xJf "$artifacts/$NODE_FILE" -C /usr/local --strip-components=1
node -e 'const [a,b]=process.versions.node.split(".").map(Number); if(a!==24||b<21){console.error("STOP: Node "+process.versions.node+" is outside >=24.21 <25");process.exit(4)}'

# AWS CLI v2 (python3 unpacks the archive; the installer scripts are made executable explicitly).
work="$(mktemp -d)"
python3 -m zipfile -e "$artifacts/$AWSCLI_FILE" "$work"
chmod -R a+rX "$work/aws"
chmod a+x "$work/aws/install" "$work/aws/dist/aws" "$work/aws/dist/aws_completer"
"$work/aws/install" --update
rm -rf "$work"

# CloudWatch agent.
dpkg -i "$artifacts/$CWAGENT_FILE"

# Docker Engine (static binaries) and the Compose plugin.
tar -xzf "$artifacts/$DOCKER_FILE" -C /usr/local/bin --strip-components=1
groupadd -f docker
cat > /etc/systemd/system/containerd.service <<'UNIT'
[Unit]
Description=containerd
After=network.target
[Service]
ExecStart=/usr/local/bin/containerd
Delegate=yes
KillMode=process
Restart=always
LimitNOFILE=1048576
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/docker.service <<'UNIT'
[Unit]
Description=Docker Engine
After=network-online.target containerd.service
Requires=containerd.service
[Service]
ExecStart=/usr/local/bin/dockerd --host=unix:///var/run/docker.sock --group=docker
Restart=always
LimitNOFILE=1048576
Delegate=yes
KillMode=process
[Install]
WantedBy=multi-user.target
UNIT
install -d /usr/local/lib/docker/cli-plugins
install -m 0755 "$artifacts/$COMPOSE_FILE" /usr/local/lib/docker/cli-plugins/docker-compose

# Session Manager agent: present in the base image; ensure it is enabled.
if ! (systemctl list-unit-files | grep -q amazon-ssm-agent); then
  echo "STOP: the Session Manager agent is missing from the base image" >&2
  exit 5
fi
systemctl enable amazon-ssm-agent docker containerd
echo "provision: complete"
