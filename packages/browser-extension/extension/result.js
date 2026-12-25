/* Shows the last answer as text (textContent: never parsed as HTML). */
var ext = typeof browser !== 'undefined' ? browser : chrome;

function show(value) {
  var record = value && value.vigylLastResult;
  var text = document.getElementById('text');
  var meta = document.getElementById('meta');
  if (!record) {
    text.textContent = 'No diagnosis yet. Select error text on a page, right-click, and choose "Send to Vigyl for diagnosis".';
    return;
  }
  text.textContent = record.text || '(empty answer)';
  if (!record.ok) text.className = 'bad';
  meta.textContent = (record.source ? 'From ' + record.source + ', ' : '') + (record.at || '');
}

var maybe = ext.storage.local.get(['vigylLastResult'], show);
if (maybe && typeof maybe.then === 'function') maybe.then(show);
