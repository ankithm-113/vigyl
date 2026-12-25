---
id: django-500-errors
title: Django returns 500 errors
triggers: ["server error (500)", "internal server error", "gunicorn worker timeout"]
owner: platform-team
service: django-web
---
# Django returns 500 errors

Change the unit name (gunicorn) to yours.

1. [read] Is gunicorn running: `systemctl status gunicorn --no-pager`
2. [read] Its last errors: `journalctl -u gunicorn -n 100 --no-pager`
3. [read] Django system checks: `python manage.py check --deploy`
4. [write] Restart gunicorn: `systemctl restart gunicorn`
