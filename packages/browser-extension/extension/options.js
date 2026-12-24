/* Options: the API key and port, kept in extension storage (local to this browser). */
var ext = typeof browser !== 'undefined' ? browser : chrome;

function byId(id) {
  return document.getElementById(id);
}

function load() {
  var done = function (value) {
    value = value || {};
    if (typeof value.port === 'number') byId('port').value = String(value.port);
    if (typeof value.apiKey === 'string' && value.apiKey !== '') byId('status').textContent = 'A key is saved.';
  };
  var maybe = ext.storage.local.get(['apiKey', 'port'], done);
  if (maybe && typeof maybe.then === 'function') maybe.then(done);
}

byId('save').addEventListener('click', function () {
  var key = byId('key').value.trim();
  var port = Number(byId('port').value);
  if (!(port >= 1 && port <= 65535)) {
    byId('status').textContent = 'The port is 1 to 65535.';
    return;
  }
  var value = { port: port };
  if (key !== '') value.apiKey = key;
  var done = function () {
    byId('key').value = '';
    byId('status').textContent = 'Saved.';
  };
  var maybe = ext.storage.local.set(value, done);
  if (maybe && typeof maybe.then === 'function') maybe.then(done);
});

load();
