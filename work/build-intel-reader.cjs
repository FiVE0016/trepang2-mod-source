'use strict';

// Standalone, read-only access to the stock intelligence catalogue (Steam 15205727).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { oldWork, stockPath, inspect, readScript, readLayout, digest, one, field, instance,
  op, sequence, token, i32, concat } = require('./upgrade-reload.cjs');
const { getExport, addDeps, rewrite, write } = require('./upgrade-cheat-persistence.cjs');
const { Pak, packV3 } = require(path.join(oldWork, 'pak.js'));

const outputName = 'Trepang2_IntelReader_P.pak';
const menu = 'CPPFPS/Content/UI/SubMenu/Submenu_Database';
const button = 'CPPFPS/Content/UI/SubMenu/UI_IntelDatabaseButton';
const menuGraph = 'ExecuteUbergraph_Submenu_Database';
const buttonGraph = 'ExecuteUbergraph_UI_IntelDatabaseButton';
const defaults = 'Default__Submenu_Database_C';
const check = 'GetIntelUnlocked';
const suffixes = ['.uasset', '.uexp'];
const at = (script, address) => one(script.statements, s => s.address === address);

function assetFor(file) {
  const [head, body] = suffixes.map(ext => fs.readFileSync(file + ext));
  const meta = JSON.parse(inspect(file, '^Default__', '--meta'));
  return { file, head, body, meta, layout: readLayout(head, body, meta) };
}

function tag(bytes, names, property, type) {
  const prefix = i32(names.indexOf(property), 0, names.indexOf(type), 0);
  const pos = bytes.indexOf(prefix);
  assert(pos >= 0 && pos === bytes.lastIndexOf(prefix), property);
  return pos;
}

function classArray(asset, property) {
  const cdo = getExport(asset, defaults);
  const data = asset.body.subarray(cdo.offset, cdo.offset + cdo.size);
  const pos = tag(data, asset.meta.Names, property, 'ArrayProperty');
  assert.equal(asset.meta.Names[data.readInt32LE(pos + 24)], 'ObjectProperty');
  assert.equal(data[pos + 32], 0);
  const count = data.readInt32LE(pos + 33);
  assert.equal(data.readInt32LE(pos + 16), 4 + 4 * count);
  const ids = Array.from({ length: count }, (_, i) => data.readInt32LE(pos + 37 + 4 * i));
  const labels = ids.map(id => asset.meta.Imports[-id - 1]);
  assert(labels.every(Boolean));
  return { pos: pos + cdo.offset, header: data.subarray(pos, pos + 37), ids, labels, cdo };
}

// Category is a class reference. The file name alone can name the wrong mission.
function catalogue(stock, scratch, categories) {
  const docs = [...stock.entries.keys()].filter(f =>
    /^CPPFPS\/Content\/Blueprint\/Intel\/.*\/Intel_[^/]+\.uasset$/.test(f)).sort();
  const list = path.join(scratch, 'files.txt');
  fs.writeFileSync(list, docs.map(f => {
    const asset = f.slice(0, -7);
    for (const ext of suffixes) write(scratch, asset + ext, stock.get(asset + ext));
    return path.join(scratch, asset);
  }).join('\n'));
  const rows = inspect('--meta-batch', list).trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(rows.length, docs.length);
  const files = rows.map(({ File, Meta }, index) => {
    const asset = docs[index].slice(0, -7);
    assert.equal(File, path.join(scratch, asset));
    const label = path.posix.basename(asset) + '_C';
    const pkg = '/Game/' + asset.slice('CPPFPS/Content/'.length);
    assert(Meta.Names.includes(pkg) && Meta.Imports.includes('BaseIntelFile_C'));
    const cdo = one(Meta.Defaults, d => d.Name === 'Default__' + label);
    const bytes = stock.get(asset + '.uexp').subarray(cdo.Offset, cdo.Offset + cdo.Size);
    for (const name of ['Title', 'Text']) tag(bytes, Meta.Names, name, 'TextProperty');
    const cat = tag(bytes, Meta.Names, 'Category', 'ObjectProperty');
    const category = Meta.Imports[-bytes.readInt32LE(cat + 25) - 1];
    return { label, pkg, category };
  });
  const unused = files.filter(f => !categories.includes(f.category));
  assert.deepEqual(unused.map(f => f.label), ['Intel_HorizonUNUSED_C']);
  const ordered = categories.flatMap(category => files.filter(f => f.category === category));
  assert.equal(new Set(ordered.map(f => f.label)).size, 120);
  assert.equal(ordered.length, 120);
  assert.deepEqual(categories.map(k => ordered.filter(f => f.category === k).length),
    [11, 26, 24, 18, 13, 1, 4, 1, 1, 3, 8, 2, 5, 3]);
  assert.deepEqual(categories.slice(-2), ['IntelCategory_BadOil_C', 'IntelCategory_TeamSpirit_C']);
  return ordered;
}

// Keep every stock event entry, continuation and branch at its old VM address.
// The displaced instruction runs in the added block only if the condition holds.
function guardStatement(script, address, expected, prelude, condition, skip) {
  const source = at(script, address);
  assert.match(source.desc, expected);
  const next = script.statements[script.statements.indexOf(source) + 1].address;
  const width = next - source.address;
  const last = script.statements.at(-1);
  assert.equal(last.desc, 'EndOfScript');
  assert.equal(script.statements.at(-2).desc, 'Return(ReturnExpression=Nothing)');
  assert(width >= 5);
  if (skip === undefined) skip = next;
  at(script, skip);
  const jump = dest => sequence(token(6), op(i32(dest)));
  const replacement = sequence(jump(last.address), op(Buffer.alloc(width - 5, 0x0b)));
  const tail = sequence(prelude, token(7), op(i32(skip)), condition, op(source.bytes, width), jump(next));
  const size = script.size + replacement.bytes.length - source.bytes.length + tail.bytes.length;
  return [
    { start: script.start - 8, end: script.start, bytes: i32(script.memory + tail.size, size) },
    { start: source.offset, end: source.offset + source.bytes.length, bytes: replacement.bytes },
    { start: last.offset, end: last.offset, bytes: tail.bytes },
  ];
}

function patchList(asset, files) {
  const names = [...asset.meta.Names];
  const imports = [], depInserts = [];
  const name = value => {
    if (!names.includes(value)) names.push(value);
    return names.indexOf(value);
  };
  const ref = (moduleName, type, outer, label) => {
    imports.push(i32(name(moduleName), 0, name(type), 0, outer, name(label), 0));
    return -asset.meta.Imports.length - imports.length;
  };
  const ids = files.map(({ pkg, label }) => {
    const outer = ref('/Script/CoreUObject', 'Package', 0, pkg);
    return ref('/Script/Engine', 'BlueprintGeneratedClass', outer, label);
  });
  // Match the stock AllCategories class array and preload its peer classes.
  const categories = classArray(asset, 'AllCategories');
  const header = Buffer.from(categories.header);
  header.writeInt32LE(name('AllIntelUnlocked'), 0);
  header.writeInt32LE(4 + 4 * ids.length, 16);
  header.writeInt32LE(ids.length, 33);
  const insert = categories.pos + categories.header.length + categories.ids.length * 4;
  addDeps(asset, categories.cdo.record, ids, depInserts);
  const graph = readScript(asset.file, menuGraph);
  assert.match(at(graph, 0xf2c).desc, /GetAllIntelUnlocked/);
  const tv = at(graph, 0xb7f);
  assert.match(tv.desc, /^JumpIfNot.*TVScreenMode@Submenu_Database_C/);
  // The passive safehouse TV keeps the original list. The interactive database
  // uses its full default list, still filtered by the original StoryDLC branch.
  const edits = [{ start: insert, end: insert, bytes: concat(header, i32(...ids)) },
    ...guardStatement(graph, 0xf59, /^Let\(Property=\[AllIntelUnlocked@.*GetAllIntelUnlocked/,
      sequence(), op(tv.bytes.subarray(5), 9))];
  return rewrite(asset, { names, imports, depInserts, edits });
}

function patchButtons(asset) {
  const names = [...asset.meta.Names];
  assert(!names.includes(check));
  names.push(check);
  const index = label => {
    const id = names.indexOf(label);
    assert(id >= 0, label);
    return id;
  };
  const owner = label => asset.layout.exports.indexOf(getExport(asset, label)) + 1;
  const intel = instance(field(index('MyIntel'), owner('UI_IntelDatabaseButton_C')));
  const guard = (method, address, expected, skip) => {
    const script = readScript(asset.file, method);
    const previous = script.statements[script.statements.indexOf(at(script, address)) - 1];
    assert.match(previous.desc, /^JumpIfNot.*K2Node_DynamicCast_bSuccess/);
    // Both entry points just finished testing the GameInstance cast. Reuse its
    // local bool for the out parameter, without touching shared game state.
    const ok = op(previous.bytes.subarray(5), 9);
    const gi = sequence(token(0), field(index('K2Node_DynamicCast_AsGame_Instance_BP'), owner(method)));
    const query = sequence(token(0x45), op(i32(index(check), 0), 12), intel, ok, token(0x16));
    const call = sequence(token(0x19), gi, op(i32(query.size, 0, 0), 12), query);
    return guardStatement(script, address, expected, call, ok, skip);
  };
  // The selection delegate already displayed the text. Only real pickups may
  // enter SetIntelRead (which writes SaveUnlocks) or show the flashing badge.
  return rewrite(asset, { names, edits: [
    ...guard(buttonGraph, 0x1ad, /VirtualFunctionName=SetIntelRead,/, 0x244),
    ...guard('UpdateReadStatus', 0x63, /VirtualFunctionName=GetIntelRead,/, 0xa7),
  ] });
}

function verify(tree, files) {
  const list = assetFor(path.join(tree, menu));
  const array = classArray(list, 'AllIntelUnlocked');
  assert.deepEqual(array.labels, files.map(f => f.label));
  const dep = array.cdo.record;
  const start = list.layout.preloadStart + (dep.readInt32LE(84) + dep.readInt32LE(88)) * 4;
  const count = dep.readInt32LE(92);
  const ids = Array.from({ length: count }, (_, i) => list.head.readInt32LE(start + 4 * i));
  assert.deepEqual(ids, [...classArray(list, 'AllCategories').ids, ...array.ids]);
  for (const [i, id] of array.ids.entries()) {
    const off = list.layout.importStart + (-id - 1) * 28;
    assert.equal(list.meta.Names[list.head.readInt32LE(off + 8)], 'BlueprintGeneratedClass');
    assert.equal(list.meta.Imports[-list.head.readInt32LE(off + 16) - 1], files[i].pkg);
  }
  const graph = readScript(list.file, menuGraph);
  assert.match(at(graph, 0x8b9).desc, /GetDLCAvailable.*StoryDLC/);
  assert.match(at(graph, 0x8f9).desc, /PopExecutionFlowIfNot.*GetDLCAvailable/);
  assert.match(at(graph, 0x143d).desc, /IntelText.*SetText.*Text@/);
  const checkGuard = (script, site, skip, action, resume) => {
    const entry = at(script, site);
    assert.equal(entry.bytes[0], 6);
    const target = at(script, entry.bytes.readInt32LE(1));
    const i = script.statements.indexOf(target);
    const isButton = script !== graph;
    if (isButton) {
      assert.match(target.desc, /DynamicCast_AsGame_Instance_BP.*GetIntelUnlocked,.*MyIntel@.*DynamicCast_bSuccess/);
    }
    const [test, original, jump] = script.statements.slice(i + Number(isButton));
    assert.match(test.desc, isButton ? /^JumpIfNot.*DynamicCast_bSuccess/ : /^JumpIfNot.*TVScreenMode/);
    assert.equal(test.bytes.readInt32LE(1), skip);
    assert.match(original.desc, action);
    assert.equal(jump.bytes[0], 6);
    assert.equal(jump.bytes.readInt32LE(1), resume);
    for (const s of script.statements.filter(s => [6, 7, 0x4c].includes(s.bytes[0]))) at(script, s.bytes.readInt32LE(1));
  };
  checkGuard(graph, 0xf59, 0xf74, /AllIntelUnlocked@.*GetAllIntelUnlocked/, 0xf74);
  const file = path.join(tree, button);
  const click = readScript(file, buttonGraph);
  const read = readScript(file, 'UpdateReadStatus');
  checkGuard(click, 0x1ad, 0x244, /VirtualFunctionName=SetIntelRead,/, 0x1da);
  checkGuard(read, 0x63, 0xa7, /VirtualFunctionName=GetIntelRead,/, 0x99);
  assert.match(at(click, 0x107).desc, /CallMulticastDelegate.*ButtonClicked/);
  assert.match(at(click, 0x244).desc, /^Return/);
  assert.match(at(read, 0xa7).desc, /UnreadIcon.*SetVisibility.*ByteConst\(Value=1\)/);
}

function build(scratch) {
  const stock = new Pak(stockPath);
  try {
    const load = name => {
      for (const ext of suffixes) write(scratch, name + ext, stock.get(name + ext));
      return assetFor(path.join(scratch, name));
    };
    const database = load(menu);
    const files = catalogue(stock, scratch, classArray(database, 'AllCategories').labels);
    const tree = path.join(scratch, 'verify');
    const entries = new Map();
    const put = (name, pair) => suffixes.forEach((ext, i) => {
      entries.set(name + ext, pair[i]);
      write(tree, name + ext, pair[i]);
    });
    put(menu, patchList(database, files));
    put(button, patchButtons(load(button)));
    verify(tree, files);
    const out = path.join(scratch, outputName);
    packV3(out, entries);
    console.log(inspect(out, '--verify-pak', tree, String(entries.size)).trim());
    const packed = new Pak(out);
    try {
      assert.equal(packed.entries.size, entries.size);
      for (const [key, value] of entries) assert(packed.get(key).equals(value), key);
    } finally { packed.close(); }
    console.log('Verified 14 categories, 112 base documents and 8 StoryDLC documents.');
    return out;
  } finally { stock.close(); }
}

if (require.main === module) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'trepang2-intel-'));
  try {
    const candidate = build(scratch);
    const output = path.join(__dirname, '..', 'outputs', outputName);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.copyFileSync(candidate, output);
    console.log(output, digest(output));
  } finally {
    assert(path.dirname(scratch) === path.resolve(os.tmpdir()) && path.basename(scratch).startsWith('trepang2-intel-'));
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

module.exports = { build, outputName };
