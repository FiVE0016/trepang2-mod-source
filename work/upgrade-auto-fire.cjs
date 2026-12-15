'use strict';

const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const { concat, field, f32, i32, importIndex, inspect, instance, letFloat, one, op,
  readScript, sequence, token } = require('./upgrade-reload.cjs');
const { addDeps, getExport, getProperty, replaceExport, rewrite } =
  require('./upgrade-cheat-persistence.cjs');

const { optionText } = require('./cheat-strings.cjs');
const { baseText } = require('./cheat-localization.cjs');

const weaponCheats = 'CPPFPS/Content/UI/SubMenu/Cheats/Categories/Weapons/';
const templateCheat = weaponCheats + 'Cheat_InfiniteAmmo';
const gameClass = 'GameInstanceBP_C';
const weaponOptions = ['HoldToFire', 'AllDualWield'].map(id => ({
  ...optionText(id), cheatClass: 'Cheat_' + id + '_C',
  asset: weaponCheats + 'Cheat_' + id,
  cheatPackage: '/Game/UI/SubMenu/Cheats/Categories/Weapons/Cheat_' + id,
  saveField: { name: 'Saved' + id, member: 'Mod' + id },
}));
const adsCheat = weaponCheats + 'Cheat_AllWeaponsADS';
const { display: adsName, description: adsDescription } = optionText('AllWeaponsADS');
const ret = sequence(token(0x04), token(0x0b));
const ptr = index => op(i32(index), 8);
const obj = index => sequence(token(0x20), ptr(index));
const call = (type, fn, ...args) => sequence(token(type), ptr(fn), ...args, token(0x16));
const ifFalse = (end, expression) => sequence(token(0x07), op(i32(end)), expression);
const jump = end => sequence(token(0x06), op(i32(end)));
const context = (target, value, result) => sequence(token(0x19), target, op(i32(value.size)), result, value);
const exportIndex = (asset, name) => asset.layout.exports.indexOf(getExport(asset, name)) + 1;

function nameIndex(names, label) {
  if (!names.includes(label)) names.push(label);
  return names.indexOf(label);
}

function rewriteScript(script, instructions) {
  const offsets = new Map();
  let cursor = 0;
  for (const { statement, code } of instructions) {
    if (statement) offsets.set(statement.address, cursor);
    cursor += code.size;
  }
  for (const part of instructions) {
    if (!part.statement || ![0x06, 0x07, 0x4c].includes(part.code.bytes[0])) continue;
    const target = offsets.get(part.code.bytes.readInt32LE(1));
    assert(target !== undefined, part.statement.desc);
    part.code.bytes.writeInt32LE(target, 1);
  }
  const output = sequence(...instructions.map(part => part.code));
  return { start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(output.size, output.bytes.length), output.bytes) };
}

function stockInstructions(script) {
  assert(!script.statements.some(s => /ComputedJump|SwitchValue|SkipOffsetConst/.test(s.desc)));
  return script.statements.map((statement, index) => {
    const size = (script.statements[index + 1]?.address ?? script.memory) - statement.address;
    return { statement, code: op(Buffer.from(statement.bytes), size) };
  });
}

function copyCheatImport(asset, names, { cheatClass, cheatPackage }, imports) {
  const original = 'BaseCheatObject_C';
  assert(!asset.meta.Imports.includes(cheatClass));
  const at = index => asset.layout.importStart + (-index - 1) * 28;
  const template = index => Buffer.from(asset.head.subarray(at(index), at(index) + 28));
  const klass = template(importIndex(asset.meta, original));
  const oldPackage = klass.readInt32LE(16);
  assert(oldPackage < 0);
  const pkg = template(oldPackage);
  assert.equal(asset.meta.Names[pkg.readInt32LE(8)], 'Package');
  assert.equal(asset.meta.Names[klass.readInt32LE(8)], 'BlueprintGeneratedClass');
  const index = -asset.meta.Imports.length - imports.length - 1;
  pkg.writeInt32LE(nameIndex(names, cheatPackage), 20);
  klass.writeInt32LE(index, 16);
  klass.writeInt32LE(nameIndex(names, cheatClass), 20);
  imports.push(pkg, klass);
  return index - 1;
}

function menuImports(asset, names) {
  const imp = n => importIndex(asset.meta, n);
  const imports = [];
  const classes = weaponOptions.map(option => copyCheatImport(asset, names, option, imports));
  const match = (value, i) => call(0x68, imp('EqualEqual_ClassClass'), value, obj(classes[i]));
  const any = value => classes.map((_, i) => match(value, i)).reduce(
    (a, b) => call(0x68, imp('BooleanOR'), a, b));
  return { classes, match, any, imports, refs: [...classes, imp('EqualEqual_ClassClass'), imp('BooleanOR')] };
}

function addOptions(asset, names, klass, children, template) {
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  const childAt = data.indexOf(children);
  assert(childAt >= 0 && childAt === data.lastIndexOf(children));
  const count = childAt + children.length;
  const fields = weaponOptions.map(({ saveField }) => {
    const property = Buffer.from(template);
    property.writeInt32LE(nameIndex(names, 'FloatProperty'), 0);
    property.writeInt32LE(nameIndex(names, saveField.member), 8);
    property.writeBigUInt64LE(0x2000n, 28);
    property.writeInt32LE(names.indexOf('None'), 38);
    return property;
  });
  data.writeInt32LE(data.readInt32LE(count) + fields.length, count);
  return concat(data.subarray(0, count + 4), ...fields, data.subarray(count + 4));
}

function string(value, unicode = false) {
  assert(!value.includes('\0'));
  return concat(i32((value.length + 1) * (unicode ? -1 : 1)),
    Buffer.from(value + '\0', unicode ? 'utf16le' : 'ascii'));
}

function makeWeaponCheat(asset, { cheatClass, cheatPackage, display, description, id }) {
  // Rename only this package and its exports. UR_Cheat_InfiniteAmmo is a
  // different stock package and its imported name must remain resolvable.
  const rename = new Map([
    ['/Game/UI/SubMenu/Cheats/Categories/Weapons/Cheat_InfiniteAmmo', cheatPackage],
    ['Cheat_InfiniteAmmo_C', cheatClass],
    ['Default__Cheat_InfiniteAmmo_C', 'Default__' + cheatClass],
  ]);
  for (const label of rename.keys()) assert(asset.meta.Names.includes(label));
  const names = asset.meta.Names.map(name => rename.get(name) ?? name);
  const defaults = getExport(asset, 'Default__Cheat_InfiniteAmmo_C');
  return editCheat(asset, defaults, names, id, display, description, true);
}

function renameAds(asset) {
  return editCheat(asset, getExport(asset, 'Default__Cheat_AllWeaponsADS_C'),
    asset.meta.Names, 'AllWeaponsADS', adsName, adsDescription, false);
}

function editCheat(asset, defaults, names, id, display, description, custom) {
  const data = Buffer.from(asset.body.subarray(defaults.offset, defaults.offset + defaults.size));
  const resizeTag = (label, type, value, headerSize = 25) => {
    const prefix = i32(names.indexOf(label), 0, names.indexOf(type), 0);
    const start = data.indexOf(prefix);
    assert(start >= 0 && start === data.lastIndexOf(prefix), label);
    const oldSize = data.readInt32LE(start + 16);
    const header = Buffer.from(data.subarray(start, start + headerSize));
    header.writeInt32LE(value.length, 16);
    return { start: defaults.offset + start, end: defaults.offset + start + headerSize + oldSize,
      bytes: concat(header, value) };
  };
  const edits = [
    resizeTag('DisplayName', 'TextProperty', baseText(id + '.Name', display)),
    resizeTag('Description', 'TextProperty', baseText(id + '.Description', description)),
  ];
  if (custom) edits.push(
    resizeTag('ConsoleCommand', 'StrProperty', string('Trepang2Mod.' + id)),
    resizeTag('UnlockReq', 'ObjectProperty', i32(0)),
    resizeTag('IncompatibleCheats', 'ArrayProperty', i32(0), 33),
  );
  return rewrite(asset, { names, edits });
}

function patchAutoFireGame(asset, baseCheat) {
  const names = [...asset.meta.Names];
  const cheat = menuImports(asset, names);
  const { meta } = asset;
  const klass = getExport(asset, gameClass);
  const owner = exportIndex(asset, gameClass);
  const childrenList = Array.from({ length: owner - 1 }, (_, index) => owner - 1 - index);
  if (names.includes('SaveModCheatSettings')) childrenList.push(exportIndex(asset, 'SaveModCheatSettings'));
  const children = i32(childrenList.length, ...childrenList);
  const template = getProperty(baseCheat, 'BaseCheatObject_C', 'FloatProperty', 'SliderDefaultValue', 47);
  const fields = addOptions(asset, names, klass, children, template);
  const imp = name => importIndex(meta, name);
  const getState = 'GetIsCheatActive';
  const script = readScript(asset.file, getState);
  assert.match(script.statements[0].desc, /IsValidClass.*LocalVariable\(Variable=\[Cheat@GetIsCheatActive#/);
  const param = op(script.statements[0].bytes.subarray(-18, -1), 9);
  const active = one(script.statements, statement => /LetBool\(Variable=LocalOutVariable.*Assignment=True/.test(statement.desc));
  const output = op(active.bytes.subarray(0, -1), 10);
  let cursor = 0;
  const prefix = weaponOptions.map(({ saveField }, i) => {
    const state = field(names.indexOf(saveField.member), owner);
    const selected = cheat.match(param, i);
    const enabled = call(0x68, imp('Greater_FloatFloat'), instance(state), f32(0));
    const outcome = sequence(output, enabled, ret);
    cursor += 5 + selected.size + outcome.size;
    return { code: sequence(ifFalse(cursor, selected), outcome) };
  });
  const instructions = [...prefix, ...stockInstructions(script)];

  const cdo = getExport(asset, 'Default__' + gameClass);
  const data = Buffer.from(asset.body.subarray(cdo.offset, cdo.offset + cdo.size));
  const sig = i32(names.indexOf('AllCheats'), 0, names.indexOf('ArrayProperty'), 0);
  const start = data.indexOf(sig);
  assert(start >= 0 && start === data.lastIndexOf(sig));
  assert.equal(data.readInt32LE(start + 24), names.indexOf('ObjectProperty'));
  assert.equal(data[start + 32], 0);
  const priorSize = data.readInt32LE(start + 16);
  const count = data.readInt32LE(start + 33);
  assert.equal(count, 41);
  assert.equal(priorSize, 4 + count * 4);
  data.writeInt32LE(priorSize + 4 * cheat.classes.length, start + 16);
  data.writeInt32LE(count + cheat.classes.length, start + 33);
  const end = start + 33 + priorSize;
  const defaults = concat(data.subarray(0, end), i32(...cheat.classes), data.subarray(end));

  // LastViewedUnlockedCheats is stored in the original profile. Skip the
  // transient menu entry in both its individual and bulk update paths.
  const viewed = readScript(asset.file, 'SetCheatViewed');
  const viewedCheck = one(viewed.statements, s => /IsValidClass.*LocalOutVariable.*Viewed@SetCheatViewed/.test(s.desc));
  const viewedArg = op(viewedCheck.bytes.subarray(-18, -1), 9);
  const ownView = cheat.any(viewedArg);
  const skip = sequence(ifFalse(5 + ownView.size + ret.size, ownView), ret);
  const unlocked = readScript(asset.file, 'GetCurrentlyUnlockedCheats');
  const loop = stockInstructions(unlocked);
  const before = one(loop, s => /VirtualFunctionName=GetIsUnlocked,/.test(s.statement.desc));
  const index = loop.indexOf(before);
  assert.match(loop[index - 1].statement.desc, /Array_Get#.*AllCheats@.*CallFunc_Array_Get_Item@/);
  assert.match(loop[index - 2].statement.desc, /^PushExecutionFlow/);
  const checkArg = before.statement;
  assert.equal(checkArg.bytes[9], 0x12); // EX_ClassContext followed by the retrieved class
  const item = op(checkArg.bytes.subarray(10, 27), 9);
  assert.equal(item.bytes[0], 0);
  assert.equal(names[item.bytes.readInt32LE(5)], 'CallFunc_Array_Get_Item');
  const ownItem = cheat.any(item);
  const pass = sequence(ifFalse(before.statement.address + 5 + ownItem.size + 1, ownItem), token(0x4d));
  loop.splice(index, 0, { code: pass });

  const depInserts = [];
  for (const event of ['SetCheatViewed', 'GetCurrentlyUnlockedCheats']) {
    addDeps(asset, getExport(asset, event).record, cheat.refs, depInserts);
  }
  addDeps(asset, cdo.record, cheat.classes, depInserts);
  addDeps(asset, getExport(asset, getState).record, [...cheat.refs, imp('Greater_FloatFloat')], depInserts);
  return rewrite(asset, { names, imports: cheat.imports, depInserts, edits: [
    replaceExport(asset, gameClass, fields), replaceExport(asset, 'Default__' + gameClass, defaults),
    rewriteScript(script, instructions),
    rewriteScript(viewed, [{ code: skip }, ...stockInstructions(viewed)]),
    rewriteScript(unlocked, loop),
  ] });
}

function patchAutoFireWidget(asset) {
  const names = [...asset.meta.Names];
  const cheat = menuImports(asset, names);
  const imp = name => importIndex(asset.meta, name);
  const owner = exportIndex(asset, 'UI_CheatWidget_C');
  const member = name => instance(field(names.indexOf(name), owner));
  const gi = member('MyGameInst');
  const isCustom = cheat.any(member('Cheat'));
  const dispatch = (start, stockSize, value, extra = sequence()) => {
    const cases = weaponOptions.map(({ saveField }, i) => {
      const state = field(nameIndex(names, saveField.member), imp(gameClass));
      const selected = call(0x68, imp('BooleanAND'), cheat.match(member('Cheat'), i), call(0x68, imp('IsValid'), gi));
      const store = letFloat(state, context(gi, instance(state), state), f32(value));
      return { selected, store, size: 5 + selected.size + store.size + extra.size + 5 };
    });
    const resume = start + stockSize + cases.reduce((n, item) => n + item.size, 0);
    let cursor = start;
    return { code: sequence(...cases.map(({ selected, store, size }) => {
      cursor += size;
      return sequence(ifFalse(cursor, selected), store, extra, jump(resume));
    })) };
  };
  const activate = readScript(asset.file, 'ActivateCheat');
  const graphName = 'ExecuteUbergraph_UI_CheatWidget';
  const script = readScript(asset.file, graphName);
  const graph = script.statements;
  const original = stockInstructions(activate);
  assert.match(original[0].statement.desc, /^LetValueOnPersistentFrame/);
  const runGraph = original[1];
  assert.match(runGraph.statement.desc, /^LocalFinalFunction.*ExecuteUbergraph_UI_CheatWidget.*IntConst\(Value=1823\)/);
  const console = one(graph, s => s.address === 0x8bb);
  assert.match(console.desc, /StackNode=ExecuteConsoleCommand/);
  assert.match(graph[graph.indexOf(console) + 1].desc, /PreviousActivatedState/);
  const continuation = graph[graph.indexOf(console) + 1].address;
  const custom = Buffer.from(runGraph.code.bytes);
  assert.equal(custom[5], 0x1d);
  custom.writeInt32LE(continuation, 6);
  original.splice(1, 0, dispatch(original[0].code.size, runGraph.code.size, 1, op(custom, runGraph.code.size)));

  const deactivate = readScript(asset.file, 'DeactivateCheat');
  const off = stockInstructions(deactivate);
  assert.match(deactivate.statements[2].desc, /StackNode=ExecuteConsoleCommand/);
  assert.match(deactivate.statements[3].desc, /PreviousActivatedState/);
  off.unshift(dispatch(0, off.slice(0, 3).reduce((size, part) => size + part.code.size, 0), 0));

  const flash = readScript(asset.file, 'UpdateShowFlashingIcon');
  const hide = one(flash.statements, s => /FlashingIcon@.*SetVisibility.*ByteConst\(Value=1\)/.test(s.desc));
  const flashStart = 5 + isCustom.size + 5;
  const noFlash = sequence(ifFalse(flashStart, isCustom), jump(flashStart + hide.address));
  const depInserts = [];
  // Existing cheat saves skip the stock first-cheat warning. Reuse that same
  // confirmation for a manual enable of our own option. Restoring the option
  // goes straight to ActivateCheat(false), never through this checkbox branch.
  const direct = one(graph, s => s.address === 0xa53);
  const prompt = graph[graph.indexOf(direct) + 1];
  const last = graph.at(-1);
  assert.match(graph[graph.indexOf(direct) - 1].desc, /^JumpIfNot.*K2Node_CustomEvent_IsChecked/);
  assert.match(direct.desc, /^Jump\(CodeOffset=2402,/);
  assert.match(one(graph, s => s.address === 2402).desc, /ActivateCheat.*True/);
  assert.match(prompt.desc, /CheckBox@.*IsChecked#/);
  assert.equal(last.desc, 'EndOfScript');
  assert.match(graph.at(-2).desc, /^Return/);
  const graphCode = sequence(op(asset.body.subarray(script.start, direct.offset), direct.address),
    jump(last.address), op(asset.body.subarray(prompt.offset, last.offset), last.address - prompt.address),
    ifFalse(direct.bytes.readInt32LE(1), isCustom), jump(prompt.address), token(0x53));
  const graphEdit = { start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(graphCode.size, graphCode.bytes.length), graphCode.bytes) };
  addDeps(asset, getExport(asset, graphName).record, cheat.refs, depInserts);
  addDeps(asset, getExport(asset, 'UpdateShowFlashingIcon').record,
    cheat.refs, depInserts);
  for (const event of ['ActivateCheat', 'DeactivateCheat']) {
    addDeps(asset, getExport(asset, event).record,
      [...cheat.refs, ...[gameClass, 'BooleanAND', 'IsValid'].map(imp)], depInserts);
  }
  return rewrite(asset, { names, imports: cheat.imports, depInserts,
    edits: [graphEdit, rewriteScript(activate, original), rewriteScript(deactivate, off),
      rewriteScript(flash, [{ code: noFlash }, ...stockInstructions(flash)])] });
}

function verifyAutoFire(tree, game, widget) {
  const file = id => path.join(tree, id);
  const meta = id => JSON.parse(inspect(file(id), '^Default__', '--meta'));
  const gm = meta(game), wm = meta(widget);
  const fields = inspect(file(game), '^GameInstanceBP_C$', '--fields');
  assert.equal(gm.Defaults[0].CheatImports.length, 41 + weaponOptions.length);
  assert.deepEqual(gm.Defaults[0].CheatImports.slice(41), weaponOptions.map(c => c.cheatClass));
  const textFields = (asset, id, display, description) => {
    const body = fs.readFileSync(file(asset) + '.uexp');
    for (const [key, value] of [['Name', display], ['Description', description]]) {
      assert(body.includes(baseText(id + '.' + key, value)));
    }
  };
  textFields(adsCheat, 'AllWeaponsADS', adsName, adsDescription);
  assert.match(inspect(file(adsCheat), '^Default__', '--properties'), /ConsoleCommand: cheat\.AllWeaponsADS /);
  for (const { asset, id, display, description, cheatClass, cheatPackage, saveField } of weaponOptions) {
    const listing = inspect(file(asset), '^Default__', '--properties');
    assert.match(listing, /IncompatibleCheats: ObjectProperty\[0\]/);
    assert.match(listing, /UnlockReq: 0 \(ObjectProperty\)/);
    assert(listing.includes('ConsoleCommand: Trepang2Mod.' + id + ' '));
    const cloned = meta(asset);
    assert(!cloned.Names.some(name => name.includes('UR_Cheat_' + id)));
    assert.equal(cloned.Defaults[0].Name, 'Default__' + cheatClass);
    const category = Number(listing.match(/CheatCategory: (-\d+)/)[1]);
    assert.equal(cloned.Imports[-category - 1], 'CheatCategories_Weapons_C');
    textFields(asset, id, display, description);
    for (const m of [gm, wm]) {
      assert(m.Imports.includes(cheatPackage));
      assert.equal(m.Imports.filter(name => name === cheatClass).length, 1);
    }
    assert(fields.includes('PropertyFlags=Transient Name=' + saveField.member + ' '));
  }
  const check = (a, method) => {
    const { statements } = readScript(file(a), method);
    const dest = s => one(statements, x => x.address === s.bytes.readInt32LE(1));
    for (const s of statements.filter(s => [6, 7, 0x4c].includes(s.bytes[0]))) dest(s);
    const tests = statements.filter(s => s.bytes[0] === 7 && s.desc.includes('EqualEqual_ClassClass#'));
    for (const [i, opt] of weaponOptions.entries()) {
      const index = importIndex(a === game ? gm : wm, opt.cheatClass);
      assert(tests[tests.length === 1 ? 0 : i].bytes.includes(obj(index).bytes));
    }
    return { statements, dest, tests };
  };
  const active = check(game, 'GetIsCheatActive');
  assert.equal(active.tests.length, weaponOptions.length);
  for (const [i, option] of weaponOptions.entries()) {
    const read = active.statements[3 * i + 1];
    assert(read.desc.includes(option.saveField.member + '@GameInstanceBP_C'));
    assert.match(read.desc, /LocalOutVariable.*Greater_FloatFloat/);
    assert.match(active.statements[3 * i + 2].desc, /^Return/);
    assert.equal(active.dest(active.tests[i]), active.statements[3 * (i + 1)]);
  }
  assert.match(active.dest(active.tests.at(-1)).desc, /IsValidClass/);
  const all = check(game, 'GetCurrentlyUnlockedCheats');
  assert.match(all.statements[all.statements.indexOf(all.tests[0]) + 1].desc, /^PopExecutionFlow$/);
  assert.match(all.dest(all.tests[0]).desc, /GetIsUnlocked/);
  assert.match(check(game, 'SetCheatViewed').statements[1].desc, /^Return/);
  const icon = check(widget, 'UpdateShowFlashingIcon');
  assert.match(icon.dest(icon.statements[1]).desc, /SetVisibility.*ByteConst\(Value=1\)/);
  const graph = check(widget, 'ExecuteUbergraph_UI_CheatWidget');
  const direct = one(graph.statements, s => s.address === 0xa53);
  const [selection, popup] = graph.statements.slice(-3);
  assert.equal(graph.dest(direct), selection);
  assert.match(selection.desc, /^JumpIfNot.*EqualEqual_ClassClass/);
  assert.equal(graph.dest(selection).address, 0x962);
  assert.equal(graph.dest(popup).address, 0xa58);
  for (const [event, value] of [['ActivateCheat', 1], ['DeactivateCheat', 0]]) {
    const { statements, dest, tests } = check(widget, event);
    assert.equal(tests.length, weaponOptions.length);
    const stock = dest(tests.at(-1));
    assert.match(stock.desc, value ? /ExecuteUbergraph_UI_CheatWidget.*IntConst\(Value=1823\)/ : /Concat_StrStr/);
    for (const [i, { saveField }] of weaponOptions.entries()) {
      const idx = statements.indexOf(tests[i]);
      assert.equal(dest(tests[i]), tests[i + 1] ?? stock);
      const write = statements[idx + 1];
      assert(write.desc.startsWith('Let(Property=[' + saveField.member + '@') && write.desc.includes('MyGameInst@'));
      assert.equal(write.bytes.readInt32LE(13), importIndex(wm, gameClass));
      assert(write.bytes.subarray(-5).equals(f32(value).bytes));
      if (value) {
        const next = statements[idx + 2];
        const continuation = one(graph.statements, s => s.address === next.bytes.readInt32LE(6));
        assert.match(continuation.desc, /PreviousActivatedState/);
        assert.match(graph.statements[graph.statements.indexOf(continuation) - 1].desc, /ExecuteConsoleCommand/);
        assert.equal(dest(statements[idx + 3]), statements[statements.indexOf(stock) + 1]);
      } else assert.match(dest(statements[idx + 2]).desc, /PreviousActivatedState/);
    }
  }
}

module.exports = { templateCheat, weaponOptions, adsCheat, renameAds, makeWeaponCheat, patchAutoFireGame,
  patchAutoFireWidget, verifyAutoFire };
