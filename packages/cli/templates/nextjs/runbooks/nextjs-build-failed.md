---
id: nextjs-build-failed
title: next build fails
triggers: ["next build failed", "failed to compile", "type error:"]
owner: platform-team
service: nextjs-web
---
# next build fails

Run from the app folder.

1. [read] Which Node is this: `node --version`
2. [read] Type errors on their own: `npx tsc --noEmit`
3. [read] Lint errors on their own: `npx next lint`
4. [destructive] Throw away the build cache: `rm -rf .next/cache`
5. [write] Build again: `npm run build`
