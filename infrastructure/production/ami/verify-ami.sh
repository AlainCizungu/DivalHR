#!/usr/bin/env bash
# OPS-PROD-003: checks the contract of a built image on a test instance reached through Session Manager.
# Prints one PASS or FAIL per property and exits non-zero on any FAIL. Reads only; changes nothing.
set -uo pipefail
fail=0
check() { # name command...
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then echo "PASS $name"; else echo "FAIL $name"; fail=1; fi
}
check "no SSH server installed" bash -c '! dpkg -s openssh-server 2>/dev/null | grep -q "^Status: install ok installed"'
check "nothing listens on port 22" bash -c '! ss -ltn | grep -q ":22 "'
check "the Session Manager agent is enabled" systemctl is-enabled amazon-ssm-agent
check "Node.js is 24.x and at least 24.21" node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a===24&&b>=21?0:1)'
check "AWS CLI v2 is installed" bash -c 'aws --version 2>&1 | grep -q "aws-cli/2"'
check "the CloudWatch agent is installed" dpkg -s amazon-cloudwatch-agent
check "Docker Engine is installed and enabled" bash -c 'docker --version && systemctl is-enabled docker'
check "Docker has the hardened daemon settings" grep -q '"icc": false' /etc/docker/daemon.json
check "Docker Compose plugin is installed" docker compose version
check "git is installed" git --version
check "python3 is installed" python3 --version
check "curl is installed" curl --version
check "openssl is installed" openssl version
check "no authorized keys remain" bash -c '! find /root /home -name authorized_keys -size +0 2>/dev/null | grep -q .'
check "no SSH host keys remain" bash -c '! ls /etc/ssh/ssh_host_* 2>/dev/null | grep -q .'
check "the root account is locked" bash -c 'passwd -S root | grep -q " L "'
check "automatic security updates are configured" test -s /etc/apt/apt.conf.d/20auto-upgrades
check "no cloud credentials are present" bash -c '! find /root /home -maxdepth 3 -name credentials -path "*.aws*" 2>/dev/null | grep -q .'
check "no application, image or secret material is baked in" bash -c '[ -z "$(docker images -q 2>/dev/null)" ] && [ ! -e /opt/divalhr ] && [ ! -e /etc/divalhr ] && ! find /root /home /opt /srv /var/lib -name "*.env" -o -name "*.pem" 2>/dev/null | grep -q .'
exit "$fail"
