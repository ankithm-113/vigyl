---
id: nextjs-500-errors
title: Next.js returns 500 errors
triggers: ["internal server error", "unhandled runtime error"]
owner: platform-team
service: nextjs-web
---
# Next.js returns 500 errors

A server component or API route throws. Find which one before restarting.

1. [read] The last errors in the log: `journalctl -u nextjs -n 200 --no-pager`
2. [read] Does the home page answer: `curl -sS -m 5 -I http://127.0.0.1:3000/`
3. [read] Memory of the server process: `ps -o pid,rss,etime,command -C node`
4. [write] Restart it: `systemctl restart nextjs`
