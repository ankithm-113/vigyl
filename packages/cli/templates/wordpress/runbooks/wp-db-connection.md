---
id: wp-db-connection
title: WordPress cannot reach its database
triggers: ["error establishing a database connection", "wordpress-db is down"]
owner: platform-team
service: wordpress-db
---
# WordPress cannot reach its database

Check the database before touching WordPress. Change mysql to mariadb if that is yours.

1. [read] Is the database running: `systemctl status mysql --no-pager`
2. [read] Is it listening: `ss -ltnp`
3. [read] The last database errors: `journalctl -u mysql -n 50 --no-pager`
4. [read] How full is the disk: `df -h`
5. [write] Restart the database: `systemctl restart mysql`
