---
id: django-migrations-pending
title: Django migrations are not applied
triggers: ["you have unapplied migration", "relation does not exist", "no such column"]
owner: platform-team
service: django-db
---
# Django migrations are not applied

Back up the database before migrating.

1. [read] Which migrations are applied: `python manage.py showmigrations`
2. [read] What the next migration would run: `python manage.py migrate --plan`
3. [write] Back up the database: `pg_dump -Fc -f before-migrate.dump app`
4. [write] Apply the migrations: `python manage.py migrate`
