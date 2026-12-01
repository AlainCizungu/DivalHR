#!/usr/bin/env bash
# OPS-PROD-003: baseline hardening of the production host image. Runs inside the image build only.
set -euo pipefail

cat > /etc/sysctl.d/60-divalhr-hardening.conf <<'SYSCTL'
net.ipv4.conf.all.rp_filter = 1
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.all.accept_source_route = 0
net.ipv4.tcp_syncookies = 1
net.ipv6.conf.all.accept_redirects = 0
kernel.kptr_restrict = 2
kernel.dmesg_restrict = 1
fs.protected_hardlinks = 1
fs.protected_symlinks = 1
SYSCTL

passwd -l root || true
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'APT'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT
install -d /etc/docker
cat > /etc/docker/daemon.json <<'DOCKER'
{"icc": false, "no-new-privileges": true, "log-driver": "json-file", "log-opts": {"max-size": "20m", "max-file": "5"}, "live-restore": true}
DOCKER
install -d /etc/systemd/journald.conf.d
printf '[Journal]\nStorage=persistent\nSystemMaxUse=1G\n' > /etc/systemd/journald.conf.d/divalhr.conf
# Remove build-time residue: no keys, host keys, credentials, logs or caches stay in the image.
apt-get clean
rm -rf /var/lib/apt/lists/* /root/.cache /root/.aws /home/*/.ssh /root/.ssh /etc/ssh/ssh_host_* /var/log/*.log
cloud-init clean --logs || true
echo "harden: complete"
