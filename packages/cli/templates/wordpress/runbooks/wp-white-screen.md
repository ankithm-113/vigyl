---
id: wp-white-screen
title: WordPress shows a blank page
triggers: ["white screen of death", "critical error on this website"]
owner: platform-team
service: wordpress-web
---
# WordPress shows a blank page

Usually a plugin or theme broke after an update. Run from the WordPress root; wp is WP-CLI.

1. [read] The last PHP errors: `tail -n 50 /var/log/php8.2-fpm.log`
2. [read] Which plugins are active: `wp plugin list --status=active`
3. [read] Is the core intact: `wp core verify-checksums`
4. [write] Turn off every plugin (turn them back on one by one): `wp plugin deactivate --all`
