---
id: nextjs-down
title: Next.js app is down
triggers: ["nextjs-web is down", "econnrefused 127.0.0.1:3000"]
owner: platform-team
service: nextjs-web
---
# Next.js app is down

Change the unit name (nextjs) to yours.

1. [read] Is the service running: `systemctl status nextjs --no-pager`
2. [read] Its last log lines: `journalctl -u nextjs -n 80 --no-pager`
3. [read] Is anything on port 3000: `ss -ltnp`
4. [write] Restart it: `systemctl restart nextjs`
