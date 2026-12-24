---
id: laravel-500-errors
title: Laravel returns 500 errors
triggers: ["500 server error", "whoops, something went wrong"]
owner: platform-team
service: laravel-web
---
# Laravel returns 500 errors

Run from the app folder. Change php8.2-fpm to your unit.

1. [read] The last application errors: `tail -n 80 storage/logs/laravel.log`
2. [read] Is PHP-FPM running: `systemctl status php8.2-fpm --no-pager`
3. [read] Can it reach the database: `php artisan migrate:status`
4. [write] Restart PHP-FPM: `systemctl restart php8.2-fpm`
