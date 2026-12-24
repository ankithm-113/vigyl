---
id: static-site-404
title: Static site returns 404
triggers: ["404 not found", "static-site is down"]
owner: platform-team
service: static-site
---
# Static site returns 404

Usually a deploy left the files somewhere else. Change /var/www/site to your root.

1. [read] Is nginx valid: `nginx -t`
2. [read] What is in the site root: `ls -la /var/www/site`
3. [read] The last nginx errors: `tail -n 50 /var/log/nginx/error.log`
4. [write] Reload nginx: `systemctl reload nginx`
