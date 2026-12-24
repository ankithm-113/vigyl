# SAML sign-in for the dashboard

With an **Enterprise** licence, each person on your team can sign in to the
Vigyl dashboard (history, output and the terminal) with your company identity
provider: Okta, Google Workspace or Microsoft Entra ID (Azure AD). Each person
then has their **own** history, commands and approvals: Alice cannot see Bob's
requests or approve the deploy he asked for.

It is off until you turn it on, and it only answers while the licence on the
server is Enterprise. Without it, the dashboard works exactly as before: the
machine owner runs `vigyl dashboard` and gets a one-time login link.

## What you need

- A Vigyl version with `vigyl saml` on the server, with the dashboard on (`dashboard.enabled`,
  the default) and, if people should run commands, `dashboard.terminal: true`.
- An Enterprise licence: `vigyl license status` shows `Plan: ENTERPRISE`.
- Admin access to your IdP, to add a SAML application.
- Every team member reaches the dashboard at `http://127.0.0.1:8473` on their
  own computer. The dashboard never listens on the network, so from another
  machine that is an SSH tunnel **to the same port number**:

  ```bash
  ssh -L 8473:127.0.0.1:8473 you@your-server
  ```

  then open `http://127.0.0.1:8473` in the browser. (Use your
  `dashboard.port` if you changed it; the tunnel's local port must be the same
  number, because the IdP sends people back to exactly that address.)

## The values to give your IdP

`vigyl saml status` prints them. With the default port they are:

| IdP field | Value |
|---|---|
| SP entity id / Audience URI / Identifier | `http://127.0.0.1:8473/saml/metadata` |
| ACS URL / Single sign-on URL / Reply URL | `http://127.0.0.1:8473/saml/acs` |
| SP metadata (only while SAML is on) | `http://127.0.0.1:8473/saml/metadata` |
| NameID format | `EmailAddress` |
| NameID value | the user's email |
| Signing | **sign the assertion** (signing the response as well is fine) |
| Encryption | none |

Vigyl has no SP certificate: its sign-in requests are unsigned and it does not
accept encrypted assertions. Leave "signed requests" and "assertion encryption"
off in the IdP.

If your IdP sends the email as an attribute instead of the NameID, name it
`email` (Okta, Google) or use Entra's default
`http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress` claim.

## Okta

1. Admin Console > **Applications** > **Applications** > **Create App
   Integration** > **SAML 2.0** > Next. Name it "Vigyl".
2. **Single sign-on URL**: `http://127.0.0.1:8473/saml/acs`. Leave "Use this
   for Recipient URL and Destination URL" ticked.
3. **Audience URI (SP Entity ID)**: `http://127.0.0.1:8473/saml/metadata`.
4. **Name ID format**: `EmailAddress`. **Application username**: `Email`.
5. Under **Show Advanced Settings**: **Assertion Signature**: `Signed`
   (the default). Response may be Signed or Unsigned. Assertion Encryption:
   `Unencrypted`.
6. Finish. On the app's **Sign On** tab, copy the **Metadata URL** and save
   the XML it shows to a file on the server, for example
   `/etc/vigyl/okta-metadata.xml`.
7. **Assignments** tab: assign the people (or a group) who may sign in.
8. On the server:

   ```bash
   vigyl saml configure --metadata-file /etc/vigyl/okta-metadata.xml --domain yourcompany.com
   vigyl stop && vigyl start
   ```

### Test it for free with an Okta developer account

1. Sign up at developer.okta.com (free; it gives you an org such as
   `dev-1234567.okta.com`).
2. Create the app as above and assign yourself. Your own sign-in email decides
   the domain to allow: `--domain` with the part after the `@`.
3. On the server, with an Enterprise licence active, run `vigyl saml
   configure` and restart. Open `http://127.0.0.1:8473`, choose **Sign in with
   your company account**, sign in at Okta, and you land on the dashboard
   with "Signed in as you@...".

## Google Workspace

1. Admin console > **Apps** > **Web and mobile apps** > **Add app** > **Add
   custom SAML app**. Name it "Vigyl".
2. On **Google Identity Provider details**, click **Download metadata** and
   copy the file to the server.
3. **Service provider details**: **ACS URL**
   `http://127.0.0.1:8473/saml/acs`, **Entity ID**
   `http://127.0.0.1:8473/saml/metadata`. Leave **Signed response** unticked
   (Google always signs the assertion). **Name ID format**: `EMAIL`, **Name
   ID**: `Basic Information > Primary email`.
4. Attribute mapping is not needed (the email is the NameID).
5. Turn the app **ON** for the organisational units that may sign in.
6. On the server:

   ```bash
   vigyl saml configure --metadata-file /path/to/GoogleIDPMetadata.xml --domain yourcompany.com
   vigyl stop && vigyl start
   ```

## Microsoft Entra ID (Azure AD)

1. Entra admin center > **Enterprise applications** > **New application** >
   **Create your own application** > "Integrate any other application you
   don't find in the gallery (Non-gallery)". Name it "Vigyl".
2. **Single sign-on** > **SAML**. In **Basic SAML Configuration**:
   **Identifier (Entity ID)** `http://127.0.0.1:8473/saml/metadata`,
   **Reply URL (ACS URL)** `http://127.0.0.1:8473/saml/acs`.
3. **Attributes & Claims**: set the **Unique User Identifier (Name ID)** to
   `user.mail` with the **Email address** format. (The default
   `user.userprincipalname` also works when UPNs are email addresses on your
   domain.) The `emailaddress` claim is used if the NameID is not an email.
4. **SAML Certificates**: download **Federation Metadata XML** and copy it to
   the server. Signing option: "Sign SAML assertion" (the default) or "Sign SAML
   response and assertion".
5. **Users and groups**: assign who may sign in.
6. On the server:

   ```bash
   vigyl saml configure --metadata-file /path/to/Vigyl.xml --domain yourcompany.com
   vigyl stop && vigyl start
   ```

## Without a metadata file

```bash
vigyl saml configure \
  --entry-point https://idp.example.com/sso/saml \
  --issuer http://www.example.com/exk123 \
  --cert-file /etc/vigyl/idp-signing.pem \
  --domain yourcompany.com
```

`--domain` can be repeated. `--required` makes SSO the default way in (see
below), `--session-hours 4` shortens sessions (1-24, default 8). The command
checks that the files parse and that the settings are valid before it writes
anything, and it never asks for a licence key (that is `vigyl license
activate`).

## What people see

- `http://127.0.0.1:8473` without a session: a page with **Sign in with your
  company account**. With `required: true` the visit goes straight to the IdP.
- After the IdP: "Signed in", then the dashboard. Every page shows **Signed in
  as you@yourcompany.com** and a **Sign out** button.
- History shows only their own requests; output pages open only for their own
  commands; the terminal runs and approves as them. An approval can be
  approved or denied only by the person who asked for it, exactly as on
  Telegram and Slack.
- The machine owner's `vigyl dashboard` link still works, as the owner
  `dashboard:local`, and still sees everyone's history.

### Team usage, for admins

On Enterprise, the dashboard has a **Team usage** page at
`http://127.0.0.1:8473/team`: for the last 30 days, each sender (this
machine, each SSO user, team device, Telegram chat, Slack user and webhook)
with how many requests it sent and how many ran a command, when it was last
active (server local time), who is on call now and the seats in use. It is
counted from the daemon's own history on this server, so it shows counts only,
never a command or its output, and it calls nothing outside the machine.
Approvals and denials are not in the history, so the page says "not recorded"
for them rather than guessing. The machine owner's `vigyl dashboard` login
always sees it; an SSO user sees it only when listed in `saml.admin_emails`
(`vigyl saml configure ... --admin you@yourcompany.com`, repeatable). Anyone
else gets the same 404 as a page that does not exist.

### What `required` does, precisely

`required: false` (default): the sign-in page offers SSO; nothing else
changes. `required: true`: a visit to `/` without a session is redirected to
the IdP. In both cases the token login keeps working: it is not reachable by
anyone who cannot already read the owner-only `.vigyl/dashboard.json` on the
server, so it stays the machine owner's way in (and the way back in if the IdP
is down).

## How it is checked

Every sign-in is validated with `@node-saml/node-saml` (xml-crypto underneath):

- The assertion must be signed by the configured IdP certificate; an unsigned
  assertion, one signed by another key, or a response with a second
  assertion is refused.
- The audience must be the entity id above, the issuer the configured one,
  and the NotBefore/NotOnOrAfter windows hold with at most 60 seconds of
  clock skew.
- Only sign-ins started here are accepted. Each request id lives five
  minutes, is used once, and is tied to a random RelayState and to a cookie in
  the browser that started it. IdP-initiated sign-in (from the IdP's app
  tile) is refused: start from the dashboard.
- An assertion is accepted once; the same one again is refused until it
  expires.
- The email domain must be in `allowed_email_domains`.
- Nothing personal or secret is ever put in a URL, and the pages run no
  inline script.

A refused sign-in shows only "Sign-in failed". The reason is in the daemon
log (`vigyl logs`), for example `SAML sign-in refused ... audience mismatch` or
`email domain other.com is not in saml.allowed_email_domains`. The assertion
itself is never logged.

## The desktop app

When the workspace's config has `saml.enabled`, the desktop window may also
open the IdP's sign-in page (exactly the https origin of its SSO URL), so you
can sign in inside the app. An IdP that sends you on to another site (a
federated login, a separate MFA domain) does not work in the window; use a
browser for those.

## Troubleshooting

| Symptom | Check |
|---|---|
| `/saml/login` is "Not found" | `vigyl saml status`: SAML enabled? Licence ENTERPRISE? Restarted after configure? |
| "Sign-in failed" right after the IdP | the log line's reason; most often the ACS URL or entity id in the IdP does not match `vigyl saml status` exactly |
| "Sign-in failed ... no pre-login cookie" | the browser blocked cookies for 127.0.0.1, or you started on another address; start again at `http://127.0.0.1:<port>` |
| "... request expired" | more than five minutes at the IdP; start again |
| "... certificate" at daemon start | the IdP rotated its signing certificate: download the metadata again and re-run `vigyl saml configure` |

Turn it off with `vigyl saml disable` and restart.
