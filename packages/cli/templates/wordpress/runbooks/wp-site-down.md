---
id: wp-site-down
title: WordPress site is down
triggers: ["wordpress-home is down", "502 bad gateway", "connection refused"]
owner: platform-team
service: wordpress-web
---
# WordPress site is down

The web server or PHP-FPM stopped. Change the unit names (nginx, php8.2-fpm) to yours.

1. [read] Is the web server running: `systemctl status nginx --no-pager`
2. [read] Is PHP-FPM running: `systemctl status php8.2-fpm --no-pager`
3. [read] The last web server errors: `tail -n 50 /var/log/nginx/error.log`
4. [read] Does the site answer locally: `curl -sS -m 5 -I http://127.0.0.1/`
5. [write] Restart PHP-FPM: `systemctl restart php8.2-fpm`
6. [write] Reload the web server: `systemctl reload nginx`
