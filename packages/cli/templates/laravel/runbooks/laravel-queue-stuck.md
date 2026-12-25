---
id: laravel-queue-stuck
title: Laravel queue is stuck
triggers: ["jobs are not processing", "queue worker stopped", "max attempts exceeded"]
owner: platform-team
service: laravel-queue
---
# Laravel queue is stuck

Change the unit name (laravel-worker) to yours.

1. [read] Is the worker running: `systemctl status laravel-worker --no-pager`
2. [read] Failed jobs: `php artisan queue:failed`
3. [write] Tell workers to restart after their current job: `php artisan queue:restart`
4. [destructive] Delete every failed job (read them first): `php artisan queue:flush`
