---
id: disk-almost-full
title: Disk almost full
triggers: ["disk almost full", "no space left on device", "disk usage"]
owner: platform-team
---
# Disk almost full

Vigyl's health monitor raises "Disk almost full" above `monitor.disk_percent`.
Find what grew before deleting anything: the usual suspects are logs, old build
output and Docker images.

1. [read] How full is each filesystem: `df -h`
2. [read] Largest directories under the workspace: `du -sh ./* | sort -rh | head -15`
3. [read] Journal size: `journalctl --disk-usage`
4. [read] Docker's own usage: `docker system df`
5. [write] Keep only two days of the system journal: `journalctl --vacuum-time=2d`
6. [destructive] Remove unused Docker images, containers and build cache: `docker system prune -af`
7. [read] Check the space came back: `df -h`
