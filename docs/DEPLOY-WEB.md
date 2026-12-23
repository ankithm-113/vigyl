# Deploying the website (packages/web) to Netlify

The site is a static export: `npm run build` writes everything to `packages/web/out/`, and you upload that folder.
The homepage film (`public/media/orbit-word.mp4`, 20 MB) is kept out of git, so deploy from a machine that has it,
by uploading the built folder. A Git-connected Netlify build would not have the film.

## 1. Build

```bash
cd packages/web
ls public/media/orbit-word.mp4      # must exist; copy it in if not
npm run build                      # writes out/
ls out/_headers out/__forms.html   # security headers and the form definitions
```

## 2. Upload to your existing site

Either way replaces what the site serves now; Netlify keeps every earlier deploy, so you can roll back.

**Drag and drop (simplest):** in Netlify open the site, go to **Deploys**, and drag the `packages/web/out` folder
onto the box that says *Drag and drop your site output folder here*.

**Or the Netlify CLI, from your own terminal:**

```bash
npx netlify-cli login                       # opens the browser once
npx netlify-cli link                        # pick your existing site
npx netlify-cli deploy --dir packages/web/out            # a draft URL to check first
npx netlify-cli deploy --dir packages/web/out --prod     # then make it live
```

## 3. Turn on the waitlist form (once)

In Netlify: **Forms**, then **Enable form detection**, then deploy again. Netlify reads the forms from
`out/__forms.html`. Submissions appear under **Forms** in the Netlify dashboard. Without this step the waitlist
form shows an error and nothing is stored.

## 4. Check it

- The homepage plays the film, and `/pricing`, `/docs`, `/checkout` and `/activate` load.
- Join the waitlist with your own email; it appears under **Forms**.
- Security headers are served: `curl -sI https://<your-site>/ | grep -i content-security-policy` prints the policy.

## Notes

- `/checkout` and `/activate` talk to the billing server at `https://billing.vigyl.dev`. Until it is live they show
  "Could not reach the billing server"; nothing is charged.
- For the licence check to work, the billing server needs `WEB_ORIGINS` set to the site's exact https address.
- The headers live in three places that must stay equal: `lib/csp.ts`, `netlify.toml` and `public/_headers`.
  `lib/csp.test.ts` fails if they drift.
