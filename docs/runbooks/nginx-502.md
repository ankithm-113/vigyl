---
id: nginx-502
title: nginx returns 502 Bad Gateway
triggers: ["502 bad gateway", "upstream prematurely closed", "connect() failed (111: connection refused) while connecting to upstream", "no live upstreams"]
owner: platform-team
service: web
---
# nginx returns 502 Bad Gateway

nginx is up but cannot reach the app behind it. Either the upstream is down, it
listens on a different port, or it is too slow and nginx gives up.

Change the port (`3000`) and the unit name (`app`) to your own.

1. [read] Is nginx itself healthy: `systemctl status nginx --no-pager`
2. [read] The last upstream errors: `tail -n 50 /var/log/nginx/error.log`
3. [read] Is anything listening on the upstream port: `ss -ltnp`
4. [read] Does the app answer directly: `curl -sS -m 5 -I http://127.0.0.1:3000/`
5. [read] Is the nginx config valid: `nginx -t`
6. [write] Restart the app behind nginx: `systemctl restart app`
7. [write] Reload nginx (keeps open connections): `systemctl reload nginx`
8. [read] Check the site answers again: `curl -sS -m 5 -I http://127.0.0.1/`
