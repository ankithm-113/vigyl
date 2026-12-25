---
id: django-static-missing
title: Django static files return 404
triggers: ["static files 404", "missing staticfiles manifest entry"]
owner: platform-team
service: django-web
---
# Django static files return 404

STATIC_ROOT must be served by the web server.

1. [read] Where static files are collected to: `python manage.py diffsettings`
2. [write] Collect them again: `python manage.py collectstatic --noinput`
3. [write] Reload the web server: `systemctl reload nginx`
