/*
 * Vigyl browser extension: what is sent, and where (part 2, feature 107).
 *
 * The only thing that leaves the browser is the text the person selected,
 * plus the page's scheme, host and path (never its query string, fragment or
 * any credentials in the URL). Never cookies, never page HTML, never headers
 * from the page. It goes only to the Vigyl daemon on this machine
 * (http://127.0.0.1 or http://[::1]), with credentials: 'omit', so the
 * browser attaches no cookies of its own either.
 *
 * Plain script, no build: loaded by the service worker (importScripts), the
 * Firefox background page, the options page, and by Node for the tests.
 */
(function (root) {
  'use strict';

  var MAX_TEXT_CHARS = 12000;
  var MAX_SOURCE_CHARS = 300;
  var EXPLAIN_PATH = '/v1/commands/explain';

  /** scheme://host/path of an http(s) URL; undefined for anything else. */
  function stripUrl(raw) {
    if (typeof raw !== 'string' || raw === '') return undefined;
    var url;
    try {
      url = new URL(raw);
    } catch (e) {
      return undefined;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    var out = url.protocol + '//' + url.host + url.pathname;
    return out.length > MAX_SOURCE_CHARS ? out.slice(0, MAX_SOURCE_CHARS) : out;
  }

  /** Drop control bytes other than newline and tab. */
  function cleanText(text) {
    var out = '';
    for (var i = 0; i < text.length; i += 1) {
      var code = text.charCodeAt(i);
      if ((code < 32 && code !== 10 && code !== 9) || code === 127) continue;
      out += text[i];
    }
    return out;
  }

  /**
   * The request body: { text, source?, client }. Built from the selection and
   * the page URL only; nothing else is read, so nothing else can be sent.
   */
  function buildPayload(selectionText, pageUrl) {
    var text = cleanText(typeof selectionText === 'string' ? selectionText : '').trim();
    if (text === '') return undefined;
    if (text.length > MAX_TEXT_CHARS) text = text.slice(text.length - MAX_TEXT_CHARS);
    var payload = { text: text, client: 'browser' };
    var source = stripUrl(pageUrl);
    if (source !== undefined) payload.source = source;
    return payload;
  }

  /** Only the daemon on this machine: http, 127.0.0.1 or [::1], no credentials in the URL. */
  function isLoopbackEndpoint(raw) {
    var url;
    try {
      url = new URL(raw);
    } catch (e) {
      return false;
    }
    if (url.protocol !== 'http:') return false;
    if (url.username !== '' || url.password !== '') return false;
    return url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  }

  /** The explain endpoint for a port (default 8475). */
  function endpointFor(port) {
    var n = Number(port);
    if (!(n >= 1 && n <= 65535 && Math.floor(n) === n)) n = 8475;
    return 'http://127.0.0.1:' + n + EXPLAIN_PATH;
  }

  /** The fetch options: no cookies, no referrer, no cache. */
  function requestInit(apiKey, payload) {
    return {
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify(payload),
    };
  }

  /** Send for diagnosis. Refuses any endpoint that is not loopback. Resolves { ok, text }. */
  function sendForDiagnosis(fetchImpl, settings, payload) {
    var endpoint = endpointFor(settings && settings.port);
    if (!isLoopbackEndpoint(endpoint)) return Promise.resolve({ ok: false, text: 'Vigyl only sends to the daemon on this machine.' });
    var key = settings && typeof settings.apiKey === 'string' ? settings.apiKey.trim() : '';
    if (key === '') return Promise.resolve({ ok: false, text: 'Set the API key in the extension options first (vigyl api-key create browser --scope commands:read).' });
    if (payload === undefined) return Promise.resolve({ ok: false, text: 'Select the error text first.' });
    return fetchImpl(endpoint, requestInit(key, payload)).then(
      function (response) {
        return response.json().then(
          function (body) {
            if (!response.ok) return { ok: false, text: (body && body.message) || 'HTTP ' + response.status };
            return { ok: true, text: typeof body.explanation === 'string' ? body.explanation : '' };
          },
          function () {
            return { ok: false, text: 'HTTP ' + response.status };
          },
        );
      },
      function () {
        return { ok: false, text: 'Could not reach the Vigyl daemon on this machine. Is it running with api.enabled on?' };
      },
    );
  }

  var api = {
    MAX_TEXT_CHARS: MAX_TEXT_CHARS,
    EXPLAIN_PATH: EXPLAIN_PATH,
    stripUrl: stripUrl,
    buildPayload: buildPayload,
    isLoopbackEndpoint: isLoopbackEndpoint,
    endpointFor: endpointFor,
    requestInit: requestInit,
    sendForDiagnosis: sendForDiagnosis,
  };
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.VigylPayload = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
