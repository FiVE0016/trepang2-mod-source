'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { concat, i32, inspect, one, readLayout, readScript } = require('./upgrade-reload.cjs');
const { getExport, rewrite, write } = require('./upgrade-cheat-persistence.cjs');
const { namespace, noticeKey, noticeText } = require('./cheat-strings.cjs');
const { applyLocalization, verifyLocalization, textFields } = require('./cheat-localization.cjs');

// UI_CheatWidget uses LT_Menu_ActivateCheat for BOTH the header and the yes
// button. Only the message has a dedicated asset. Keep the original buttons,
// delegates and the layout shared by other popups. The new cheat also
// reuses this dialog on manual enable, even with other active cheats.
const notice = 'CPPFPS/Content/UI/UI_LocalizedTexts/Batch2/ConfirmPopups/LT_Menu_ActivateCheatMainText';
const widget = 'CPPFPS/Content/UI/UI_CheatWidget';
const stockKey = '8B33273343CC913187DD0C82E5995438';

function readAsset(file) {
  const head = fs.readFileSync(file + '.uasset');
  const body = fs.readFileSync(file + '.uexp');
  const meta = JSON.parse(inspect(file, '^Default__', '--meta'));
  const asset = { head, body, meta, layout: readLayout(head, body, meta) };
  const { offset, size } = getExport(asset, 'Default__LT_Menu_ActivateCheatMainText_C');
  const data = body.subarray(offset, offset + size);
  const name = key => i32(meta.Names.indexOf(key), 0);
  assert(data.subarray(0, 16).equals(concat(name('LocalizedInteractText'), name('TextProperty'))));
  assert.equal(data.readInt32LE(16), size - 33);
  assert(data.subarray(20, 30).equals(Buffer.alloc(10))); // Array index, no GUID, flags and base FText history.
  assert(data.subarray(-8).equals(name('None')));
  return { asset, offset, size, data };
}

function applyCheatNotice(stock, entries, scratch, settings) {
  for (const ext of ['.uasset', '.uexp']) {
    assert(!entries.has(notice + ext));
    write(scratch, notice + ext, stock.get(notice + ext));
  }
  const { asset, offset, size, data } = readAsset(path.join(scratch, notice));
  assert(data.includes(stockKey) && data.includes('Higher difficulty unlocks will not be saved.'));
  const fields = textFields(noticeKey, noticeText(settings));
  const edit = { start: offset + 16, end: offset + size - 8,
    bytes: concat(i32(fields.length + 5), data.subarray(20, 30), fields) };
  const [head, body] = rewrite(asset, { names: asset.meta.Names, edits: [edit] });
  entries.set(notice + '.uasset', head);
  entries.set(notice + '.uexp', body);
  applyLocalization(stock, entries, settings);
}

function verifyCheatNotice(tree, settings) {
  const { data } = readAsset(path.join(tree, notice));
  assert(!data.includes(stockKey));
  let cursor = 30;
  function readString(wide) {
    const length = data.readInt32LE(cursor);
    assert(wide ? length < 0 : length > 0);
    const start = cursor + 4;
    cursor = start + Math.abs(length) * (wide ? 2 : 1);
    const text = data.toString(wide ? 'utf16le' : 'ascii', start, cursor);
    assert.equal(text.at(-1), '\0');
    return text.slice(0, -1);
  }
  assert.equal(readString(false), namespace);
  assert.equal(readString(false), noticeKey);
  assert.equal(readString(true), noticeText(settings));
  assert.equal(cursor, data.length - 8);
  verifyLocalization(tree, settings);

  const file = path.join(tree, widget);
  const { Imports } = JSON.parse(inspect(file, '^Default__', '--meta'));
  const { statements } = readScript(file, 'ExecuteUbergraph_UI_CheatWidget');
  for (const name of ['HeaderTextLoc', 'YesButtonLocText', 'MainTextLoc']) {
    const s = one(statements, t => t.desc.includes('NameConst(Value=' + name + ')'));
    assert.match(s.desc, /StackNode=SetClassPropertyByName/);
    const ref = s.bytes.readInt32LE(s.bytes.length - 5);
    assert.equal(Imports[-ref - 1], name === 'MainTextLoc' ? 'LT_Menu_ActivateCheatMainText_C' : 'LT_Menu_ActivateCheat_C');
  }
}

module.exports = { applyCheatNotice, verifyCheatNotice };
