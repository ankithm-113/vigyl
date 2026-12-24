---
id: laravel-cache-stale
title: Laravel serves stale config or routes
triggers: ["route not defined", "config cached", "class not found"]
owner: platform-team
service: laravel-web
---
# Laravel serves stale config or routes

After a deploy the cached config, routes or views can be old.

1. [read] What is cached: `php artisan about`
2. [write] Clear the cached config: `php artisan config:clear`
3. [write] Clear the cached routes: `php artisan route:clear`
4. [write] Clear the compiled views: `php artisan view:clear`
