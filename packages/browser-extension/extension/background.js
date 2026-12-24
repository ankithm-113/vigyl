/*
 * Vigyl browser extension background (Chrome service worker / Firefox
 * background script). One context-menu item on selected text: "Send to Vigyl
 * for diagnosis". It reads info.selectionText and the page URL from the click
 * and nothing else: no content script, no page access, no cookies permission.
 */
/* global importScripts, VigylPayload */
if (typeof VigylPayload === 'undefined' && typeof importScripts === 'function') importScripts('payload.js');

var ext = typeof browser !== 'undefined' ? browser : chrome;
var MENU_ID = 'vigyl-diagnose';

function storageGet(area, keys) {
  return new Promise(function (resolve) {
    try {
      var maybe = area.get(keys, function (value) { resolve(value || {}); });
      if (maybe && typeof maybe.then === 'function') maybe.then(resolve, function () { resolve({}); });
    } catch (e) {
      resolve({});
    }
  });
}

function storageSet(area, value) {
  return new Promise(function (resolve) {
    try {
      var maybe = area.set(value, function () { resolve(); });
      if (maybe && typeof maybe.then === 'function') maybe.then(resolve, resolve);
    } catch (e) {
      resolve();
    }
  });
}

ext.runtime.onInstalled.addListener(function () {
  ext.contextMenus.create({ id: MENU_ID, title: 'Send to Vigyl for diagnosis', contexts: ['selection'] });
});

ext.contextMenus.onClicked.addListener(function (info, tab) {
  if (info.menuItemId !== MENU_ID) return;
  var payload = VigylPayload.buildPayload(info.selectionText, info.pageUrl || (tab && tab.url));
  storageGet(ext.storage.local, ['apiKey', 'port']).then(function (settings) {
    return VigylPayload.sendForDiagnosis(fetch.bind(globalThis), settings, payload);
  }).then(function (result) {
    var record = { ok: result.ok, text: result.text, at: new Date().toISOString(), source: payload && payload.source };
    return storageSet(ext.storage.local, { vigylLastResult: record });
  }).then(function () {
    ext.tabs.create({ url: ext.runtime.getURL('result.html') });
  });
});
