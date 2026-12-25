---
id: node-api-down
title: Node API is down
triggers: ["node-api is down", "econnrefused", "crash loop"]
owner: platform-team
service: node-api
---
# Node API is down

Change the unit name (node-api) and the port to yours.

1. [read] Is the service running: `systemctl status node-api --no-pager`
2. [read] Its last log lines: `journalctl -u node-api -n 100 --no-pager`
3. [read] Does the health endpoint answer: `curl -sS -m 5 http://127.0.0.1:3000/health`
4. [write] Restart it: `systemctl restart node-api`
