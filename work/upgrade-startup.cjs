'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { concat, i32, op, token, sequence, field, instance, importIndex, inspect, readScript } = require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, replaceExport, rewrite } = require('./upgrade-cheat-persistence.cjs');

const loadingWidget = 'CPPFPS/Content/UI/UI_LoadingWidget';
const gameInstance = 'CPPFPS/Content/Blueprint/Game/GameInstanceBP';
const menuMap = 'FrontEndMenuMap';
const pointer = index => op(i32(index), 8);
const string = value => op(Buffer.from('\x1f' + value + '\0', 'ascii'));
const native = (kind, index, ...args) => sequence(token(kind), pointer(index), ...args, token(0x16));
const branch = (address, condition) => sequence(token(0x07), op(i32(address)), condition);

function patchBootMovies(asset) {
  const names = asset.meta.Names;
  const cdo = 'Default__GameInstanceBP_C';
  const { offset, size } = getExport(asset, cdo);
  const original = asset.body.subarray(offset, offset + size);
  const tag = i32(names.indexOf('BootFlowMoviePaths'), 0, names.indexOf('ArrayProperty'), 0);
  const at = original.indexOf(tag);
  assert(at >= 0 && original.indexOf(tag, at + 1) < 0, 'BootFlowMoviePaths');
  assert.equal(original.readInt32LE(at + 20), 0);
  assert.deepEqual(original.subarray(at + 24, at + 33), concat(i32(names.indexOf('StrProperty'), 0), Buffer.from([0])));
  const data = original.subarray(at + 33, at + 33 + original.readInt32LE(at + 16));
  const stockMovies = ['MovieNullBlack_2s', 'TrepangStudios_Logo', 'T17_Logo', 'TrepangGameLogo'];
  const encodedStock = concat(i32(stockMovies.length), ...stockMovies.map(name => concat(i32(name.length + 1), Buffer.from(name + '\0', 'ascii'))));
  assert.deepEqual(data, encodedStock);
  const header = Buffer.from(original.subarray(0, at + 33));
  header.writeInt32LE(4, at + 16);
  const body = concat(header, i32(0), original.subarray(at + 33 + data.length));
  return rewrite(asset, { names, edits: [replaceExport(asset, cdo, body)] });
}

function patchLoadingWidget(asset) {
  const name = 'SetMapLoadFinished';
  const script = readScript(asset.file, name);
  const graph = readScript(asset.file, 'ExecuteUbergraph_UI_LoadingWidget');
  const names = [...asset.meta.Names];
  const imports = [];
  const depInserts = [];
  const imp = name => importIndex(asset.meta, name);
  const levelName = ensureFunctionImport(asset, names, imports, 'GetCurrentLevelName', 'GetPlayerController');
  const equal = ensureFunctionImport(asset, names, imports, 'EqualEqual_StrStr', 'Concat_StrStr');
  const klass = asset.layout.exports.indexOf(getExport(asset, 'UI_LoadingWidget_C')) + 1;
  const member = name => instance(field(names.indexOf(name), klass));
  const valid = native(0x68, imp('IsValid'), member('GameInst'));
  const waiting = native(0x68, imp('Not_PreBool'), member('HasExited'));
  const bootFunction = native(0x1c, imp('GetInBootFlow'));
  const boot = sequence(token(0x19), member('GameInst'), op(i32(bootFunction.size)), op(i32(0, 0), 8), bootFunction);
  const level = native(0x68, equal, native(0x68, levelName, token(0x17), token(0x27)), string(menuMap));
  const stock = (address, expected) => {
    const i = graph.statements.findIndex(s => s.address === address);
    assert(i >= 0 && graph.statements[i].desc.includes(expected), expected);
    return op(graph.statements[i].bytes, graph.statements[i + 1].address - address);
  };
  const exit = sequence(stock(0x759, 'MapLoadFinished'), stock(0x243, 'HasExited'),
    stock(0x24e, 'SetFocusBackToPlayer'), stock(0x25c, 'ExitLoadScreen'), token(0x04), token(0x0b));
  const conditions = [valid, waiting, boot, level];
  const fallback = conditions.reduce((size, condition) => size + 5 + condition.size, exit.size);
  const prefix = sequence(...conditions.map(test => branch(fallback, test)), exit);
  assert.equal(prefix.size, fallback);
  const code = sequence(prefix, op(concat(...script.statements.map(s => s.bytes)), script.memory));
  const edits = [{ start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(code.size, code.bytes.length), code.bytes) }];
  addDeps(asset, getExport(asset, name).record, [imp('IsValid'), imp('Not_PreBool'), imp('GetInBootFlow'), levelName, equal], depInserts);
  return rewrite(asset, { names, edits, imports, depInserts });
}

function verifyStartup(tree) {
  const defaults = inspect(path.join(tree, gameInstance), '^Default__GameInstanceBP_C$', '--properties');
  assert.match(defaults, /^  BootFlowMoviePaths: StrProperty\[0\] \(ArrayProperty\)$/m);
  assert.match(defaults, /^  MoviePaths: StrProperty\[1\] \(ArrayProperty\)$/m);
  const file = path.join(tree, loadingWidget);
  const { statements } = readScript(file, 'SetMapLoadFinished');
  for (const [index, name] of ['IsValid', 'HasExited', 'GetInBootFlow', 'GetCurrentLevelName'].entries()) {
    assert(statements[index].desc.includes(name), name);
    assert.equal(statements[index].bytes.readUInt32LE(1), statements.at(-3).address);
  }
  assert(statements[3].desc.includes(`StringConst(Value="${menuMap}")`));
  for (const [index, name] of ['MapLoadFinished', 'HasExited', 'SetFocusBackToPlayer', 'ExitLoadScreen'].entries()) {
    assert(statements[index + 4].desc.includes(name), name);
  }
  assert.match(statements.at(-3).desc, /ExecuteUbergraph_UI_LoadingWidget.*Value=3670/);
}

module.exports = { loadingWidget, patchBootMovies, patchLoadingWidget, verifyStartup };
