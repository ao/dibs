#!/bin/bash
# User data for a Dibs pool builder (scripts/ec2/pool.sh passes it to run-instances, with
# __IDLE_MINUTES__ filled in). cloud-init runs it once, as root, at the instance's first boot.
#
# It installs the idle watchdog, so that EVERY pool instance has one from its first minute, whether it
# came from the pool's AMI or from plain Ubuntu, and whether or not anything else ever reaches it:
#
#   /usr/local/sbin/dibs-idle, every minute (dibs-idle.timer): an instance with no SSM command
#   or session running for IDLE_MINUTES powers itself off. Pool instances are launched with
#   InstanceInitiatedShutdownBehavior=terminate, so powering off ends the instance and its disk,
#   and nothing is left to bill. All work reaches a builder through SSM (scripts/ec2/builder.sh),
#   and SSM runs each command in an `ssm-document-worker` process for exactly as long as it runs,
#   so "no worker" is "no work". A process a finished command left behind does not count.
#   The last-activity stamp is in /run, a tmpfs, so every boot starts the count again.
#
# Then, on an instance from the pool's AMI, it reads the baked toolchain, caches and seed target once
# in the background. A volume made from a snapshot fetches each block from S3 the first time it is
# read; reading them all now, in parallel, means the first build mostly finds them local.
set -eu

# SSM is the only way in. Ubuntu's sshd listens on every interface; the security group admits
# nothing and no key is installed, but a listener nobody may use is better not there at all.
systemctl disable --now ssh.socket ssh.service >/dev/null 2>&1 || true

cat >/etc/dibs-idle.conf <<'EOF'
IDLE_MINUTES=__IDLE_MINUTES__
EOF

cat >/usr/local/sbin/dibs-idle <<'EOF'
#!/bin/bash
# dibs-idle: power this pool builder off after IDLE_MINUTES with no SSM command or session.
# Installed by scripts/ec2/pool-userdata.sh; see there.
IDLE_MINUTES=30
[ -f /etc/dibs-idle.conf ] && . /etc/dibs-idle.conf
stamp=/run/dibs-idle.last
if [ ! -f "$stamp" ] || pgrep -f 'ssm-(document|session)-worker' >/dev/null; then
  touch "$stamp"
  exit 0
fi
idle=$((($(date +%s) - $(stat -c %Y "$stamp")) / 60))
if [ "$idle" -ge "$IDLE_MINUTES" ]; then
  logger -t dibs-idle "no SSM command for $idle minutes (limit $IDLE_MINUTES); powering off"
  systemctl poweroff
fi
EOF
chmod 755 /usr/local/sbin/dibs-idle

cat >/etc/systemd/system/dibs-idle.service <<'EOF'
[Unit]
Description=Dibs pool builder: power off when idle (scripts/ec2/pool-userdata.sh)

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/dibs-idle
EOF

cat >/etc/systemd/system/dibs-idle.timer <<'EOF'
[Unit]
Description=Dibs pool builder: the idle check, every minute

[Timer]
OnBootSec=1min
OnUnitActiveSec=1min
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now dibs-idle.timer

# Only an instance from the pool's AMI has a seed; plain Ubuntu has nothing worth reading ahead.
# pool.sh fills in 0 here for DIBS_POOL_HYDRATE=0, which is how the read-ahead was measured.
if [ "__HYDRATE__" != 0 ] && [ -d /home/builder/work/.seed ]; then
  systemd-run --unit=dibs-hydrate --nice=10 -p IOSchedulingClass=best-effort -p IOSchedulingPriority=7 \
    /bin/bash -c 'find /home/builder/work/.seed /home/builder/.cargo /home/builder/.rustup /home/builder/dibs-fuzz \
      /home/builder/.cache/ms-playwright /usr/local/lib/node_modules -type f -print0 2>/dev/null |
      xargs -0 -P 32 -n 256 cat >/dev/null 2>&1; date +%s >/run/dibs-hydrated'
fi
