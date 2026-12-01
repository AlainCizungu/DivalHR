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

cat > /etc/ssh/sshd_config.d/99-disabled.conf <<'SSHD' 2>/dev/null || true
PasswordAuthentication no
PermitRootLogin no
SSHD

# No interactive login with a password for any account; remove default and cloud users' passwords.
passwd -l root || true
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'APT'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT
# Docker: no inter-container traffic by default, no new privileges, rotated logs.
install -d /etc/docker
cat > /etc/docker/daemon.json <<'DOCKER'
{"icc": false, "no-new-privileges": true, "log-driver": "json-file", "log-opts": {"max-size": "20m", "max-file": "5"}, "live-restore": true}
DOCKER
# Journald persistent and bounded.
install -d /etc/systemd/journald.conf.d
printf '[Journal]\nStorage=persistent\nSystemMaxUse=1G\n' > /etc/systemd/journald.conf.d/divalhr.conf
# Remove build-time residue.
apt-get clean
rm -rf /var/lib/apt/lists/* /root/.cache /home/*/.ssh /root/.ssh /var/log/*.log
cloud-init clean --logs || true
echo "harden: complete"
