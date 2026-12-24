---
id: static-site-cert
title: Static site certificate problem
triggers: ["certificate has expired", "ssl certificate problem", "cert_watch"]
owner: platform-team
service: static-site
---
# Static site certificate problem

certbot renews Let us Encrypt certificates; a dry run first.

1. [read] Which certificates and when they expire: `certbot certificates`
2. [read] Would renewal work: `certbot renew --dry-run`
3. [write] Renew: `certbot renew`
4. [write] Reload nginx to use it: `systemctl reload nginx`
