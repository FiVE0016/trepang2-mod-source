'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { oldWork, stockPath, inspect, digest, i32, concat, one, op, sequence, token, field,
  instance, letFloat, importIndex, readScript, readLayout, nameBytes, patchSlices } = require('./upgrade-reload.cjs');
const { Pak, packV3 } = require(path.join(oldWork, 'pak.js'));

const stage = path.join(__dirname, 'cheat-persistence-stage');
const outputs = path.join(__dirname, '../outputs');
const baselineName = 'CheatsAndRageCompletion_Reload_FastPump_ShotgunWall72_P.pak';
const baselineHash = 'bee6886b5d3e5ecf17d0342fd779ed3cfcd1aabb8646d9f63042b1fbbe8dcae1';
const outputName = 'CheatsAndRageCompletion_ShotgunWall72_CheatSave_P.pak';
const game = 'CPPFPS/Content/Blueprint/Game/GameInstanceBP';
const widget = 'CPPFPS/Content/UI/UI_CheatWidget';
const slider = 'CPPFPS/Content/UI/SubMenu/Cheats/UI_CheatSliderPopup';
const nullSave = 'CPPFPS/Content/Maps/HordeMode/Export/NullSaveObj';
const cheatBase = 'CPPFPS/Content/UI/SubMenu/Cheats/BaseCheatObject';
const saveType = 'CPPFPS/Content/Blueprint/Game/Settings/GameSettingsSave';
const slot = 'Trepang2ModCheatSettings';
const carrier = `CPPFPS/Content/Maps/HordeMode/Export/${slot}`;
const carrierClass = slot + '_C';
const carrierPackage = '/Game/Maps/HordeMode/Export/' + slot;
const saveFunction = 'SaveModCheatSettings';
const floatGetter = 'GetConsoleVariableFloatValue';
const localName = 'ModCheatSettingsObject';
const sliderApply = 'BndEvt__YesButton_K2Node_ComponentBoundEvent_0_OnButtonClicked__DelegateSignature';
const local = f => sequence(token(0), f);
const pointer = i => op(i32(i), 8);
const noValue = op(i32(0, 0), 8);
const returnScript = sequence(token(0x04), token(0x0b), token(0x53));
const number = n => sequence(token(0x1d), op(i32(n)));
const object = i => sequence(token(0x20), pointer(i));
const str = s => op(Buffer.from('\x1f' + s + '\0', 'ascii'));
const call = (i, ...args) => sequence(token(0x68), pointer(i), ...args, token(0x16));
const virtual = name => sequence(token(0x1b), op(i32(name, 0), 12), token(0x16));
const context = (obj, expr, value = noValue) => sequence(token(0x19), obj, op(i32(expr.size)), value, expr);
const ifFalse = (address, condition) => sequence(token(0x07), op(i32(address)), condition);
const letObj = (where, expression) => sequence(token(0x5f), where, expression);
const encoded = code => concat(i32(code.size, code.bytes.length), code.bytes);

function write(root, entry, bytes) {
  const file = path.join(root, entry);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}

function loadAsset(asset, stock, baseline) {
  const [head, body] = ['.uasset', '.uexp'].map(ext => {
    const entry = asset + ext;
    const data = (baseline.entries.has(entry) ? baseline : stock).get(entry);
    write(path.join(stage, 'stock'), entry, data);
    return data;
  });
  const file = path.join(stage, 'stock', asset);
  const meta = JSON.parse(inspect(file, '^Default__', '--meta'));
  return { head, body, file, meta, layout: readLayout(head, body, meta) };
}

function getExport(asset, name) {
  const { layout, meta } = asset;
  return one(layout.exports, ({ record }) => {
    const base = meta.Names[record.readInt32LE(16)];
    const number = record.readInt32LE(20);
    return (number ? `${base}_${number - 1}` : base) === name;
  });
}

function ensureFunctionImport(asset, names, imports, name, template) {
  if (asset.meta.Imports.includes(name)) return importIndex(asset.meta, name);
  assert(!names.includes(name), name);
  names.push(name);
  const start = asset.layout.importStart + (-importIndex(asset.meta, template) - 1) * 28;
  const record = Buffer.from(asset.head.subarray(start, start + 28));
  assert.equal(asset.meta.Names[record.readInt32LE(8)], 'Function');
  record.writeInt32LE(names.indexOf(name), 20);
  imports.push(record);
  return -asset.meta.Imports.length - imports.length;
}

function exportIndex(asset, name) {
  return asset.layout.exports.indexOf(getExport(asset, name)) + 1;
}

function exportBytes(asset, name) {
  const { offset, size } = getExport(asset, name);
  return asset.body.subarray(offset, offset + size);
}

function getProperty(asset, owner, type, name, size) {
  const { Names } = asset.meta;
  assert(Names.includes(type) && Names.includes(name));
  const data = exportBytes(asset, owner);
  const key = i32(Names.indexOf(type), 0, Names.indexOf(name), 0);
  const at = data.indexOf(key);
  assert(at >= 0 && data.indexOf(key, at + 1) < 0, name);
  const result = Buffer.from(data.subarray(at, at + size));
  assert.equal(Names[result.readInt32LE(38)], 'None');
  return result;
}

function addDeps(asset, record, dependencies, inserts) {
  const start = record.readInt32LE(84);
  assert(start >= 0);
  const create = record.readInt32LE(88);
  const count = record.readInt32LE(92);
  const at = 4 * (start + create + count);
  const existing = Array.from({ length: count }, (_, i) => asset.head.readInt32LE(asset.layout.preloadStart + 4 * (start + create + i)));
  const extra = dependencies.filter(index => !existing.includes(index));
  if (extra.length) inserts.push({ start: at, end: at, bytes: i32(...extra) });
  record.writeInt32LE(count + extra.length, 92);
}

function rewrite(asset, { names, edits, imports = [], depInserts = [], appended = null }) {
  const { head, body, layout, meta } = asset;
  let cursor = layout.nameStart;
  const nameRecords = meta.Names.map((name, i) => {
    const n = head.readInt32LE(cursor);
    const end = cursor + 8 + Math.abs(n) * (n < 0 ? 2 : 1);
    const record = names[i] === name ? head.subarray(cursor, end) : nameBytes(names[i]);
    cursor = end;
    return record;
  });
  assert.equal(cursor, layout.importStart);
  const nameBlock = concat(...nameRecords, ...names.slice(meta.Names.length).map(nameBytes));
  const importBlock = concat(head.subarray(layout.importStart, layout.exportStart), ...imports);
  const exportCount = meta.ExportCount + Number(appended !== null);
  const newImportStart = layout.nameStart + nameBlock.length;
  const newExportStart = newImportStart + importBlock.length;
  const newDependsStart = newExportStart + exportCount * 104;
  const newRegistryStart = newDependsStart + exportCount * 4;
  const newPreloadStart = newRegistryStart + 4;
  const preload = patchSlices(head.subarray(layout.preloadStart), depInserts);
  const depBlock = appended ? concat(preload, i32(...appended.dependencies)) : preload;
  const headerSize = newPreloadStart + depBlock.length;
  const edited = patchSlices(body.subarray(0, -4), edits);
  const patchedBody = concat(edited, ...(appended ? [appended.body] : []), body.subarray(-4));
  const growthOf = edit => edit.bytes.length - (edit.end - edit.start);
  for (const { record, offset, size } of layout.exports) {
    const oldDep = record.readInt32LE(84);
    if (oldDep >= 0) {
      const shift = depInserts.filter(e => e.start <= oldDep * 4).reduce((sum, e) => sum + e.bytes.length / 4, 0);
      record.writeInt32LE(oldDep + shift, 84);
    }
    const shift = edits.filter(e => e.end <= offset).reduce((sum, e) => sum + growthOf(e), 0);
    const changes = edits.filter(e => e.start >= offset && e.end <= offset + size);
    const growth = changes.reduce((sum, e) => sum + growthOf(e), 0);
    record.writeBigInt64LE(BigInt(size + growth), 28);
    record.writeBigInt64LE(BigInt(headerSize + offset + shift), 36);
    if (!changes.length) assert(body.subarray(offset, offset + size).equals(edited.subarray(offset + shift, offset + shift + size)));
  }
  if (appended) {
    appended.record.writeInt32LE(preload.length / 4, 84);
    appended.record.writeBigInt64LE(BigInt(appended.body.length), 28);
    appended.record.writeBigInt64LE(BigInt(headerSize + edited.length), 36);
  }
  const summary = Buffer.from(head.subarray(0, layout.nameStart));
  for (const [at, value] of [[24, headerSize], [41, names.length], [57, exportCount], [61, newExportStart],
    [65, meta.Imports.length + imports.length], [69, newImportStart], [73, newDependsStart], [113, exportCount],
    [117, names.length], [165, newRegistryStart], [185, depBlock.length / 4], [189, newPreloadStart]]) {
    summary.writeInt32LE(value, at);
  }
  summary.writeBigInt64LE(BigInt(headerSize + patchedBody.length - 4), 169);
  const patchedHead = concat(summary, nameBlock, importBlock, ...layout.exports.map(e => e.record),
    ...(appended ? [appended.record] : []), Buffer.alloc(exportCount * 4),
    head.subarray(layout.registryStart, layout.preloadStart), depBlock);
  assert.equal(patchedHead.length, headerSize);
  return [patchedHead, patchedBody];
}

function replaceExport(asset, name, bytes) {
  const { offset, size } = getExport(asset, name);
  return { start: offset, end: offset + size, bytes };
}

function stockScript(source) {
  return op(concat(...source.statements.map(s => s.bytes)), source.memory);
}

function insertBeforeReturn(asset, name, makePrefix) {
  const script = readScript(asset.file, name);
  const ret = one(script.statements, s => s.desc === 'Return(ReturnExpression=Nothing)');
  assert.equal(ret.address + 3, script.memory);
  const insertion = makePrefix(ret.address, script);
  const first = op(asset.body.subarray(script.start, ret.offset), ret.address);
  return { start: script.start - 8, end: script.start + script.size,
    bytes: encoded(sequence(first, insertion, returnScript)) };
}

function collectCheats(gameAsset, stock, baseline) {
  const candidates = new Map([...stock.entries.keys()]
    .filter(name => name.includes('/SubMenu/Cheats/') && name.endsWith('.uasset'))
    .map(name => [path.posix.basename(name, '.uasset') + '_C', name.slice(0, -7)]));
  const all = gameAsset.meta.Defaults[0].CheatImports.map(name => {
    const asset = loadAsset(candidates.get(name), stock, baseline);
    const report = inspect(asset.file, '^Default__', '--properties');
    const command = report.match(/^  ConsoleCommand: ([A-Za-z][\w.]+) \(StrProperty\)$/m)[1];
    return { name: 'Saved' + name.slice('Cheat_'.length, -2), command };
  });
  assert.equal(all.length, 41);
  assert.equal(new Set(all.map(cheat => cheat.command.toLowerCase())).size, all.length);
  // The stock UI refresh deletes the current campaign slot when No Checkpoints is active.
  return all.filter(cheat => cheat.command.toLowerCase() !== 'cheat.nocheckpoints');
}

function makeCarrier(empty, template, settings, cheats) {
  const names = empty.meta.Names.map(name => name.replaceAll('NullSaveObj', slot));
  names.push('FloatProperty', ...cheats.map(cheat => cheat.name));
  const base = getProperty(template, 'BaseCheatObject_C', 'FloatProperty', 'SliderDefaultValue', 47);
  const saveFlags = getProperty(settings, 'GameSettingsSave_C', 'IntProperty', 'SaveVersion', 47).readBigUInt64LE(28);
  assert.equal(saveFlags, 0x01010005n);
  base.writeInt32LE(names.indexOf('FloatProperty'), 0);
  base.writeBigUInt64LE(saveFlags, 28);
  base.writeInt32LE(names.indexOf('None'), 38);
  const extra = cheats.map(cheat => {
    const bytes = Buffer.from(base);
    bytes.writeInt32LE(names.indexOf(cheat.name), 8);
    return bytes;
  });
  const originalClass = Buffer.from(exportBytes(empty, 'NullSaveObj_C'));
  const offset = 53;
  assert.equal(originalClass.readInt32LE(offset), 1);
  assert.equal(empty.meta.Names[originalClass.readInt32LE(offset + 12)], 'UberGraphFrame');
  originalClass.writeInt32LE(1 + extra.length, offset);
  const newClass = concat(originalClass.subarray(0, offset + 4), ...extra, originalClass.subarray(offset + 4));
  return rewrite(empty, { names, edits: [replaceExport(empty, 'NullSaveObj_C', newClass)] });
}

function patchGame(asset, cheats) {
  const { meta, layout, head } = asset;
  const names = [...meta.Names, carrierPackage, carrierClass, floatGetter, localName, saveFunction, ...cheats.map(cheat => cheat.name)];
  for (const { member } of cheats) if (member && !names.includes(member)) names.push(member);
  const importRecord = (old, name, outer) => {
    const index = -importIndex(meta, old) - 1;
    const bytes = Buffer.from(head.subarray(layout.importStart + index * 28, layout.importStart + (index + 1) * 28));
    bytes.writeInt32LE(names.indexOf(name), 20);
    if (outer !== undefined) bytes.writeInt32LE(outer, 16);
    return bytes;
  };
  const packageIndex = -meta.Imports.length - 1;
  const carrierIndex = packageIndex - 1;
  const getterIndex = packageIndex - 2;
  const imports = [importRecord('/Game/Maps/HordeMode/Export/NullSaveObj', carrierPackage),
    importRecord('NullSaveObj_C', carrierClass, packageIndex), importRecord('GetConsoleVariableBoolValue', floatGetter)];
  const native = (name, ...args) => call(importIndex(meta, name), ...args);
  const gameClass = exportIndex(asset, 'GameInstanceBP_C');
  const loadName = 'BPOnPostInit';
  const loadIndex = exportIndex(asset, loadName);
  const newIndex = meta.ExportCount + 1;
  const localTemplate = getProperty(asset, 'LoadSettings', 'ObjectProperty', 'CallFunc_Load_ReturnValue', 51);
  assert.equal(localTemplate.readInt32LE(47), importIndex(meta, 'SaveGame'));
  localTemplate.writeInt32LE(names.indexOf(localName), 8);
  localTemplate.writeInt32LE(carrierIndex, 47);
  const slotName = () => str(slot);
  const userIndex = () => number(0);
  const getCVar = cheat => call(getterIndex, str(cheat.command));
  const state = cheat => field(names.indexOf(cheat.member), gameClass);
  const current = cheat => cheat.member ? instance(state(cheat)) : getCVar(cheat);
  const saveMember = cheat => field(names.indexOf(cheat.name), carrierIndex);
  const saveLocal = owner => local(field(names.indexOf(localName), owner));
  const inSlot = (owner, cheat) => {
    const member = saveMember(cheat);
    return context(saveLocal(owner), instance(member), member);
  };
  const restoreValue = cheat => native('Conv_FloatToString', inSlot(loadIndex, cheat));
  const restore = [];
  let restoreLength = 0;
  for (const cheat of cheats) {
    const differs = native('NotEqual_FloatFloat', current(cheat), inSlot(loadIndex, cheat));
    const apply = cheat.member
      ? letFloat(state(cheat), current(cheat), inSlot(loadIndex, cheat))
      : native('ExecuteConsoleCommand', token(0x17),
        native('Concat_StrStr', str(cheat.command + ' '), restoreValue(cheat)), token(0x2a));
    restore.push({ differs, apply });
    restoreLength += 5 + differs.size + apply.size;
  }

  const loadStock = readScript(asset.file, loadName);
  assert.equal(loadStock.statements.length, 3);
  const runStock = op(loadStock.statements[0].bytes, loadStock.statements[1].address);
  const loadObj = letObj(saveLocal(loadIndex), sequence(token(0x2e), pointer(carrierIndex),
    native('LoadGameFromSlot', slotName(), userIndex())));
  const hasLoaded = native('IsValid', saveLocal(loadIndex));
  let next = loadObj.size + 5 + hasLoaded.size;
  const restoreOps = restore.map(({ differs, apply }) => {
    next += 5 + differs.size + apply.size;
    return sequence(ifFalse(next, differs), apply);
  });
  assert.equal(next, loadObj.size + 5 + hasLoaded.size + restoreLength);
  const loadCode = sequence(loadObj, ifFalse(next, hasLoaded), ...restoreOps, runStock, returnScript);

  const createObj = letObj(saveLocal(newIndex), native('CreateSaveGameObject', object(carrierIndex)));
  const hasObject = native('IsValid', saveLocal(newIndex));
  const snapshot = cheats.map(cheat => letFloat(saveMember(cheat), inSlot(newIndex, cheat), current(cheat)));
  const save = native('SaveGameToSlot', saveLocal(newIndex), slotName(), userIndex());
  const saveEnd = createObj.size + 5 + hasObject.size + snapshot.reduce((n, s) => n + s.size, 0) + save.size;
  const saveCode = sequence(createObj, ifFalse(saveEnd, hasObject), ...snapshot, save, returnScript);

  function functionBody(name, code) {
    const script = readScript(asset.file, name);
    const { offset } = getExport(asset, name);
    const source = exportBytes(asset, name);
    const start = script.start - offset;
    const prefix = Buffer.from(source.subarray(0, start - 8));
    assert.equal(prefix.length, 24);
    assert.equal(prefix.readInt32LE(20), 0);
    prefix.writeInt32LE(1, 20);
    return concat(prefix, localTemplate, encoded(code), source.subarray(start + script.size));
  }

  const saveTemplate = 'OLDDeleteOldSaves';
  const newRecord = Buffer.from(getExport(asset, saveTemplate).record);
  newRecord.writeInt32LE(names.indexOf(saveFunction), 16);
  const saveDeps = [carrierIndex, getterIndex, ...['CreateSaveGameObject', 'SaveGameToSlot', 'IsValid'].map(n => importIndex(meta, n)), gameClass];
  for (const [offset, value] of [[88, 0], [92, saveDeps.length - 1], [96, 0], [100, 1]]) newRecord.writeInt32LE(value, offset);
  const appended = { record: newRecord, body: functionBody(saveTemplate, saveCode), dependencies: saveDeps };
  const depInserts = [];
  addDeps(asset, getExport(asset, loadName).record, [carrierIndex, getterIndex, ...['LoadGameFromSlot', 'IsValid',
    'NotEqual_FloatFloat', 'ExecuteConsoleCommand', 'Concat_StrStr', 'Conv_FloatToString'].map(n => importIndex(meta, n))], depInserts);

  const classExport = getExport(asset, 'GameInstanceBP_C');
  const classData = Buffer.from(exportBytes(asset, 'GameInstanceBP_C'));
  const count = gameClass - 1;
  const children = i32(count, ...Array.from({ length: count }, (_, i) => count - i));
  const functionMap = concat(i32(count), ...layout.exports.slice(0, count).map((e, i) => concat(e.record.subarray(16, 24), i32(i + 1))));
  const childrenAt = classData.indexOf(children);
  const mapAt = classData.indexOf(functionMap);
  assert(childrenAt >= 0 && mapAt > childrenAt);
  classData.writeInt32LE(count + 1, childrenAt);
  classData.writeInt32LE(count + 1, mapAt);
  const upgradedClass = patchSlices(classData, [
    { start: childrenAt + children.length, end: childrenAt + children.length, bytes: i32(newIndex) },
    { start: mapAt + functionMap.length, end: mapAt + functionMap.length, bytes: i32(names.indexOf(saveFunction), 0, newIndex) },
  ]);
  addDeps(asset, classExport.record, [newIndex], depInserts);
  return rewrite(asset, { names, imports, depInserts, appended, edits: [
    replaceExport(asset, loadName, functionBody(loadName, loadCode)),
    replaceExport(asset, 'GameInstanceBP_C', upgradedClass),
  ] });
}

function patchCheatWidget(asset) {
  const { meta } = asset;
  const names = [...meta.Names, saveFunction];
  const classIndex = exportIndex(asset, 'UI_CheatWidget_C');
  const gameInstance = instance(field(names.indexOf('MyGameInst'), classIndex));
  const save = context(gameInstance, virtual(names.indexOf(saveFunction)));
  const edits = ['ActivateCheat', 'DeactivateCheat'].map(name => insertBeforeReturn(asset, name, (ret, script) => {
    const check = name === 'ActivateCheat' ? op(script.statements[0].bytes.subarray(17), 9)
      : op(one(script.statements, s => /^JumpIfNot.*\[CallStateChanged@DeactivateCheat/.test(s.desc)).bytes.subarray(5), 9);
    assert.equal(check.bytes[0], 0x00);
    assert.equal(meta.Names[check.bytes.readInt32LE(5)], 'CallStateChanged');
    for (const statement of script.statements.filter(s => s.bytes[0] === 0x07)) {
      assert.equal(statement.bytes.readUInt32LE(1), ret);
    }
    return sequence(ifFalse(ret + 5 + check.size + save.size, check), save);
  }));
  return rewrite(asset, { names, edits });
}

function patchSlider(asset) {
  const { meta } = asset;
  const names = [...meta.Names, 'MyGameInst', saveFunction];
  const widgetClass = importIndex(meta, 'UI_CheatWidget_C');
  const classIndex = exportIndex(asset, 'UI_CheatSliderPopup_C');
  const owner = instance(field(names.indexOf('OwningCheatWidget'), classIndex));
  const gameInstance = instance(field(names.indexOf('MyGameInst'), widgetClass));
  const save = context(owner, context(gameInstance, virtual(names.indexOf(saveFunction))));
  const depInserts = [];
  addDeps(asset, getExport(asset, sliderApply).record, [widgetClass], depInserts);
  const edit = insertBeforeReturn(asset, sliderApply, () => save);
  return rewrite(asset, { names, edits: [edit], depInserts });
}

function verifyScripts(tree, cheats) {
  const gameFile = path.join(tree, game);
  const saved = readScript(gameFile, saveFunction).statements;
  const restored = readScript(gameFile, 'BPOnPostInit').statements;
  assert.match(saved[0].desc, /CreateSaveGameObject/);
  assert.match(restored[0].desc, /LoadGameFromSlot/);
  for (const statements of [saved, restored]) {
    for (const statement of statements.filter(s => s.bytes[0] === 0x07)) {
      assert(statements.some(s => s.address === statement.bytes.readUInt32LE(1)));
    }
    assert.equal(statements.filter(s => s.desc.includes(floatGetter)).length, cheats.filter(c => !c.member).length);
    for (const cheat of cheats) {
      if (cheat.member) {
        const copy = one(statements, s => s.bytes[0] === 0x0f && s.desc.includes(cheat.name) && s.desc.includes(cheat.member));
        assert(copy.desc.startsWith('Let(Property=[' + (statements === saved ? cheat.name : cheat.member) + '@'));
        assert(!statements.some(s => s.desc.includes('StringConst(Value="Trepang2Mod.HoldToFire')));
        continue;
      }
      const references = statements.filter(s => s.desc.includes(`StringConst(Value="${cheat.command}")`) && s.desc.includes(cheat.name));
      assert.equal(references.length, 1, cheat.name);
    }
    assert(!statements.some(s => s.desc.includes('cheat.NoCheckpoints')));
  }
  assert.match(saved.at(-3).desc, /SaveGameToSlot.*Trepang2ModCheatSettings/);
  assert.match(restored.at(-3).desc, /ExecuteUbergraph_GameInstanceBP.*Value=6110/);
  const carrierFile = path.join(tree, carrier);
  const carrierReport = inspect(carrierFile, '^' + carrierClass + '$', '--fields');
  for (const cheat of cheats) assert.match(carrierReport, new RegExp(`PropertyFlags=.*SaveGame.*Name=${cheat.name} `));
  for (const [asset, functionNames] of [[widget, ['ActivateCheat', 'DeactivateCheat']], [slider, [sliderApply]]]) {
    for (const name of functionNames) {
      const statements = readScript(path.join(tree, asset), name).statements;
      assert.match(statements.at(-3).desc, new RegExp(`VirtualFunctionName=${saveFunction}`));
    }
  }
}

function build() {
  const source = path.join(outputs, baselineName);
  assert.equal(digest(source), baselineHash);
  const baseline = new Pak(source);
  const stock = new Pak(stockPath);
  try {
    const load = name => loadAsset(name, stock, baseline);
    const instanceAsset = load(game);
    const cheats = collectCheats(instanceAsset, stock, baseline);
    assert.equal(cheats.length, 40);
    const packages = new Map([
      [game, patchGame(instanceAsset, cheats)],
      [widget, patchCheatWidget(load(widget))],
      [slider, patchSlider(load(slider))],
      [carrier, makeCarrier(load(nullSave), load(cheatBase), load(saveType), cheats)],
    ]);
    const entries = new Map([...baseline.entries.keys()].map(name => [name, baseline.get(name)]));
    for (const [asset, [head, body]] of packages) {
      entries.set(asset + '.uasset', head);
      entries.set(asset + '.uexp', body);
    }
    const tree = path.join(stage, 'verify');
    for (const [entry, bytes] of entries) write(tree, entry, bytes);
    verifyScripts(tree, cheats);
    const candidate = path.join(stage, outputName);
    packV3(candidate, entries);
    console.log(inspect(candidate, '--verify-pak', tree, String(entries.size)).trim());
    const packed = new Pak(candidate);
    try {
      assert.equal(packed.entries.size, entries.size);
      for (const [entry, bytes] of entries) {
        assert(packed.get(entry).equals(bytes), entry);
        if (baseline.entries.has(entry) && !packages.has(entry.slice(0, -entry.split('.').at(-1).length - 1))) {
          assert(baseline.get(entry).equals(bytes), entry);
        }
      }
    } finally { packed.close(); }
    const output = path.join(outputs, outputName);
    fs.copyFileSync(candidate, output);
    console.log(`${cheats.length} saved cheats; SHA-256 ${digest(output)}`);
  } finally {
    stock.close();
    baseline.close();
  }
}

module.exports = { addDeps, ensureFunctionImport, getExport, getProperty, loadAsset, replaceExport, rewrite, write,
  collectCheats, patchGame, patchCheatWidget, patchSlider, makeCarrier, verifyScripts };

if (require.main === module) build();
