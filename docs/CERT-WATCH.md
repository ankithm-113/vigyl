# Certificate and domain expiry watch

Vigyl checks your TLS certificates and domain registrations once a day and
alerts at 30, 14, 7 and 1 days before they expire.

```json
{
  "cert_watch": {
    "hosts": ["example.com", "api.example.com:8443"],
    "thresholds_days": [30, 14, 7, 1],
    "check_domains": true,
    "propose_renew": false
  }
}
```

Nothing is checked until `hosts` has an entry. Each entry is a host name or
IPv4 address, with `:port` when it is not 443.

## What is checked

For each host, a TLS connection (node:tls; nothing but the handshake is sent):

- **expiry** of the certificate the server presents;
- **issuer** (organisation, or common name);
- **name**: is the certificate valid for this host (subject alternative names,
  as a browser checks them);
- **trusted**: does the chain verify against the system's trust store.

And for the host's registered domain (`www.example.com` -> `example.com`,
`shop.example.co.uk` -> `example.co.uk`), the `expiration` event from RDAP,
`https://rdap.org/domain/<name>`. Some registries publish no expiry over RDAP,
and an unusual suffix may be guessed wrong: either way the domain column is
left empty and nothing else is affected. Turn it off with
`"check_domains": false`.

## Alerts

Alerts go where health alerts go: the app's Alerts list, and the Telegram chats
that sent `/monitor on`.

- Once per threshold, per host, per certificate. The record is
  `.vigyl/cert-watch.json` (0600), so a restart does not repeat an alert.
- A host first seen with 5 days left gets the 7-day alert, not 30, 14 and 7.
- A renewed certificate has a new expiry date and starts over.
- A certificate that is not valid for its host name alerts once.
- A host that cannot be reached shows the error in `vigyl certs`; no alert.

## Renewing

Vigyl never renews on its own. With `"propose_renew": true`, a certificate
alert also asks to run `certbot renew`: an approval in Telegram and the app,
like any command. It runs only if you approve it, through the same pipeline as
any command (the blocklist applies), in the workspace, as the user the daemon
runs as. certbot usually needs root; if the daemon is not allowed to run it,
leave this off and renew by hand. `certbot renew` renews only certificates
within 30 days of expiry.

## `vigyl certs`

Checks every host now and prints the table. It sends no alert and writes
nothing.

```
HOST                  CERT EXPIRES  DAYS  ISSUER         NAME  TRUSTED  DOMAIN EXPIRES  DAYS
example.com           2027-02-10    47    Let's Encrypt  ok    yes      2027-09-01      250
api.example.com:8443  2027-01-03    9     Let's Encrypt  ok    yes      2027-09-01      250
```

Exit code 1 when a host is within the largest threshold, has a name mismatch,
or could not be checked; `--json` prints the rows.
