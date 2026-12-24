---
id: node-api-memory
title: Node API memory keeps growing
triggers: ["javascript heap out of memory", "memory almost full"]
owner: platform-team
service: node-api
---
# Node API memory keeps growing

Find out before restarting: a restart hides the leak until next time.

1. [read] Memory of the node processes: `ps -o pid,rss,etime,command -C node`
2. [read] Out-of-memory kills: `journalctl -k -n 50 --no-pager`
3. [write] Restart it: `systemctl restart node-api`
