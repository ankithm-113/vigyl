# Browser extension

On an error page or a CI log, select the error, right-click, **Send to Vigyl for
diagnosis**. The answer opens in a tab. Chrome and Firefox (Manifest V3), in
`packages/browser-extension` (private: it is not published to npm).

## What it sends, and never sends

| | |
|---|---|
| Sent | The **selected text** (up to 12,000 characters, the end kept), and the page's scheme, host and path. |
| Never sent | Cookies, the page's HTML, headers, form data, the URL's query string or fragment, credentials in the URL. |
| Where | Only `http://127.0.0.1:<port>/v1/commands/explain` (or `[::1]`), the daemon on this machine. Any other endpoint is refused in code. |

How that is held:

- The extension has **no content script and no page access**. It asks for two
  permissions, `contextMenus` and `storage`, plus host access to 127.0.0.1 and
  [::1] only. It cannot read cookies or the page; it only gets the text the
  browser hands to the context menu.
- The request is made with `credentials: 'omit'` and `referrerPolicy:
  'no-referrer'`, so the browser adds no cookies or referrer of its own.
- The daemon refuses a `source` with a query string, a fragment or credentials,
  so a stripped URL is checked twice.
- The answer is shown with `textContent`, never as HTML.

Unit tests (`packages/browser-extension/test`) cover the payload builder (no
cookies, URL stripped, control bytes removed), the loopback rule, the manifest's
permissions and the zip script.

## Set up

1. Turn on the REST API (`"api": { "enabled": true }`) and restart the daemon.
2. Make a read-only key: `vigyl api-key create browser --scope commands:read`.
   It is shown once.
3. Load the extension:
   - Chrome: `chrome://extensions`, Developer mode, **Load unpacked**, pick
     `packages/browser-extension/extension`.
   - Firefox: `about:debugging`, This Firefox, **Load Temporary Add-on**, pick
     `packages/browser-extension/extension/manifest.json`.
4. Open the extension's options, paste the key, check the port (8475), Save.
   The key is kept in the extension's local storage in this browser profile.

## Packaging

```bash
npm run package -w vigyl-browser-extension
```

writes `packages/browser-extension/dist/vigyl-browser-extension.zip` (a plain
zip of `extension/`, no dependencies), the file the Chrome Web Store and
addons.mozilla.org take.

**Publishing to the Chrome Web Store and addons.mozilla.org is done by hand**
(a developer account, the listing, review); it is not part of the build.
