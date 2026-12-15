'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const oldWork = path.resolve(__dirname, '../tools');
const { resolvePaks, message } = require('./game-paths.cjs');
const pakDirectory = resolvePaks();
const baselinePath = path.resolve(__dirname, '../outputs/CheatsAndRageCompletion_UnlockTest_P.pak');
const stockPath = path.join(pakDirectory, 'CPPFPS-WindowsNoEditor.pak');
const packaged = path.join(oldWork, 'inspect/Inspect.dll');
const inspector = path.resolve(process.env.TREPANG2_INSPECT_DLL ||
  (fs.existsSync(packaged) ? packaged : path.join(oldWork, 'inspect/bin/Debug/net10.0/Inspect.dll')));
const { Pak, packV3 } = require(path.join(oldWork, 'pak.js'));

const baseWeaponPath = 'CPPFPS/Content/Weapon/BaseWeaponBP';
const staged = path.join(__dirname, 'reload-stage');
const output = path.join(__dirname, '../outputs/CheatsAndRageCompletion_Reload_P.pak');
const baselineHash = '7afe6d11db1226245f15d39794ec295b12a820ef1fdae1b2540c8e82b3177b8b';
const reloadScale = { normal: 0.25, focus: 0.70 };

const addedNames = [
  'OnTryStartReload',
  'ReloadDurationMultiplier',
  'ModPreviousReloadDuration',
  'ModAppliedReloadDuration',
  'GetIsReloading',
];

function inspect(...args) {
  if (!fs.existsSync(inspector)) throw new Error(message(
    '找不到资源检查器。请完整解压编辑器，或在源码目录执行 dotnet build tools/inspect/Inspect.csproj。',
    'Inspector missing. Extract the complete editor or run dotnet build tools/inspect/Inspect.csproj in the source directory.'));
  try {
    return execFileSync('dotnet', [inspector, ...args], {
      encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(message('请安装 .NET 10 运行时。', 'Install the .NET 10 runtime.'));
    throw error;
  }
}
const digest = filename => createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
const byte = value => Buffer.from([value]);
const i32 = (...values) => {
  const data = Buffer.alloc(4 * values.length);
  values.forEach((value, index) => data.writeInt32LE(value, index * 4));
  return data;
};
const concat = (...pieces) => Buffer.concat(pieces);
const one = (values, predicate) => {
  const matches = values.filter(predicate);
  assert.equal(matches.length, 1);
  return matches[0];
};

// Kismet bytecode stores names and references in package format, but branch
// offsets address the in-memory script. Pointers use 8 bytes and FNames use 12.
const op = (bytes, size = bytes.length) => ({ bytes, size });
const sequence = (...ops) => op(concat(...ops.map(x => x.bytes)), ops.reduce((sum, x) => sum + x.size, 0));
const token = n => op(byte(n));
const pointer = index => op(i32(index), 8);
const field = (name, owner, number = 0) => op(i32(1, name, number, owner), 8);
const instance = f => sequence(token(0x01), f);
const local = f => sequence(token(0x00), f);
const endArgs = token(0x16);
const endFunction = sequence(token(0x04), token(0x0b), token(0x53));
const fn = (opcode, index, ...args) => sequence(token(opcode), pointer(index), ...args, endArgs);
const math = (index, ...args) => fn(0x68, index, ...args);
const letFloat = (dest, variable, value) => sequence(token(0x0f), dest, variable, value);
const f32 = value => {
  const bytes = Buffer.alloc(5);
  bytes[0] = 0x1e;
  bytes.writeFloatLE(value, 1);
  return op(bytes);
};
const importIndex = (meta, name) => {
  const index = meta.Imports.indexOf(name);
  assert(index >= 0, name);
  return -index - 1;
};

function playerExpressions(imp) {
  const owner = () => sequence(token(0x2e), pointer(imp('BasePlayer')), fn(0x1c, imp('GetOwner')));
  const getFocus = fn(0x1c, imp('GetIsSlowMoActive'));
  return {
    isPlayer: math(imp('IsValid'), owner()),
    focusActive: sequence(token(0x19), owner(), op(i32(getFocus.size, 0, 0), 12), getFocus),
  };
}

function classFunctionBytecode(meta, original, applied, duration, getIsReloading) {
  const imp = name => importIndex(meta, name);
  const { isPlayer, focusActive } = playerExpressions(imp);
  const get = f => instance(f);
  const set = (f, expr) => letFloat(f, instance(f), expr);
  const equals = (a, b) => math(imp('EqualEqual_FloatFloat'), a, b);
  const apply = value => set(duration, math(imp('Multiply_FloatFloat'), get(original), f32(value)));
  const conditional = (dest, condition) => sequence(token(0x07), op(i32(dest)), condition);
  const jump = dest => op(concat(byte(0x06), i32(dest)));

  const ifPrevious = equals(get(applied), get(duration));
  const restore = set(duration, get(original));
  const clear = set(applied, f32(0));
  const ifPositive = math(imp('GreaterEqual_FloatFloat'), get(duration), f32(0.000001));
  const save = set(original, get(duration));
  const focus = apply(reloadScale.focus);
  const normal = apply(reloadScale.normal);
  const remember = set(applied, get(duration));
  const busy = fn(0x1c, getIsReloading);
  const jumpIfBusy = dest => conditional(dest, math(imp('Not_PreBool'), busy));
  const resetAt = jumpIfBusy(0).size + 5 + ifPrevious.size + restore.size;
  const guardedAt = resetAt + clear.size + 5 + isPlayer.size + 5 + ifPositive.size;
  const normalAt = guardedAt + save.size + 5 + focusActive.size + focus.size + 5;
  const rememberAt = normalAt + normal.size;
  const returnAt = rememberAt + remember.size;

  return sequence(
    jumpIfBusy(returnAt), conditional(resetAt, ifPrevious), restore, clear,
    conditional(returnAt, isPlayer), conditional(returnAt, ifPositive), save,
    conditional(normalAt, focusActive), focus, jump(rememberAt),
    normal, remember, endFunction,
  );
}

function readScript(file, name) {
  const report = inspect(file, '^' + name + '$', '--raw');
  const match = report.match(/^  Script body=([\dA-F]+) storage=([\dA-F]+) memory=([\dA-F]+) flags=/m);
  assert(match, report);
  const [start, size, memory] = match.slice(1).map(x => parseInt(x, 16));
  const statements = [...report.matchAll(/^  ([\dA-F]+) file=([\dA-F]+) len=([\dA-F]+) (.+?) ([\dA-F]+)$/gm)]
    .map(([, address, offset, length, desc, hex]) => {
      const bytes = Buffer.from(hex, 'hex');
      assert.equal(bytes.length, parseInt(length, 16));
      return { address: parseInt(address, 16), offset: parseInt(offset, 16), desc, bytes };
    });
  assert.equal(statements[0].offset, start);
  assert.equal(statements.at(-1).offset + 1, start + size);
  assert.equal(statements.at(-1).address + 1, memory);
  return { start, size, memory, statements };
}

const fallbackFunctions = [
  'ShotgunReload_ShellInsertAnimation', 'ShotgunReload_FinishAnimation',
  'ShotgunReload_FinishEmptyAnimation',
];

function patchShellFallback(file, name, meta, original, applied) {
  const script = readScript(file, name);
  const play = one(script.statements, s => s.desc.startsWith('LocalVirtualFunction(VirtualFunctionName=PlayAnimation,'));
  const before = one(script.statements, s => s.address === 0);
  const after = script.statements[script.statements.indexOf(play) + 1];
  assert.match(before.desc, new RegExp('Let\\(Property=\\[CallFunc_' + name + '_ReturnValue@'));
  const localField = op(before.bytes.subarray(1, 17), 8);
  assert.deepEqual(before.bytes.subarray(17, 34), local(localField).bytes);
  const classIndex = 115;
  const rate = field(meta.Names.indexOf('SpeedUpRateModulated'), classIndex);
  const imp = name => importIndex(meta, name);
  const { isPlayer, focusActive } = playerExpressions(imp);
  const focusRate = math(imp('SelectFloat'),
    fn(0x1c, imp('GetPlayerSlowMoSpeedupFactor')), f32(1), focusActive);
  const saveRate = letFloat(localField, local(localField), instance(rate));
  const applyRate = letFloat(rate, instance(rate), math(imp('Multiply_FloatFloat'),
    local(localField), math(imp('Multiply_FloatFloat'), focusRate,
      math(imp('Divide_FloatFloat'), instance(original), instance(applied)))));
  const playOp = op(play.bytes, after.address - play.address);
  const restoreRate = letFloat(rate, instance(rate), local(localField));
  const modifiedPlay = sequence(saveRate, applyRate, playOp, restoreRate);
  const condition = math(imp('BooleanAND'), isPlayer,
    math(imp('GreaterEqual_FloatFloat'), instance(applied), f32(0.000001)));
  const useStock = play.address + 5 + condition.size + modifiedPlay.size + 5;
  const resume = useStock + playOp.size;
  const patched = sequence(
    op(concat(...script.statements.slice(0, script.statements.indexOf(play)).map(s => s.bytes)), play.address),
    sequence(token(0x07), op(i32(useStock)), condition),
    modifiedPlay, op(concat(byte(0x06), i32(resume))), playOp,
    op(concat(...script.statements.slice(script.statements.indexOf(after)).map(s => s.bytes)), script.memory - after.address),
  );
  return { start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(patched.size, patched.bytes.length), patched.bytes) };
}

function patchSlices(data, edits) {
  let end = 0;
  const parts = [];
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    assert(edit.start >= end && edit.end >= edit.start && edit.end <= data.length);
    parts.push(data.subarray(end, edit.start), edit.bytes);
    end = edit.end;
  }
  return concat(...parts, data.subarray(end));
}

function nameBytes(value) {
  assert(/^[\x20-\x7e]+$/.test(value));
  let insensitive = 0;
  for (const character of value.toUpperCase()) {
    let entry = ((insensitive ^ character.charCodeAt(0)) & 255) << 24;
    for (let i = 0; i < 8; ++i) entry = (entry << 1) ^ (entry < 0 ? 0x04c11db7 : 0);
    insensitive = (insensitive >>> 8) ^ entry;
  }
  let sensitive = -1;
  for (const character of value) {
    sensitive ^= character.charCodeAt(0);
    for (let i = 0; i < 32; ++i) sensitive = (sensitive >>> 1) ^ (sensitive & 1 ? 0xedb88320 : 0);
  }
  const hashes = Buffer.alloc(4);
  hashes.writeUInt16LE(insensitive & 0xffff);
  hashes.writeUInt16LE(~sensitive & 0xffff, 2);
  return concat(i32(value.length + 1), Buffer.from(value + '\0', 'ascii'), hashes);
}

function readLayout(head, body, meta) {
  assert.equal(head.readInt32LE(24), head.length);
  assert.equal(head.readInt32LE(41), meta.Names.length);
  assert.equal(head.readInt32LE(57), meta.ExportCount);
  assert.equal(head.readInt32LE(65), meta.Imports.length);
  assert.equal(head.readInt32LE(61), meta.ExportTable);
  assert.equal(head.readBigInt64LE(169), BigInt(head.length + body.length - 4));
  const nameStart = head.readInt32LE(45);
  const importStart = head.readInt32LE(69);
  const exportStart = meta.ExportTable;
  const dependsStart = head.readInt32LE(73);
  const registryStart = head.readInt32LE(165);
  const preloadStart = head.readInt32LE(189);
  assert.equal(exportStart, importStart + 28 * meta.Imports.length);
  assert.equal(dependsStart, exportStart + 104 * meta.ExportCount);
  assert.equal(registryStart, dependsStart + 4 * meta.ExportCount);
  assert.deepEqual(head.subarray(dependsStart, registryStart), Buffer.alloc(4 * meta.ExportCount));
  assert.equal(preloadStart, registryStart + 4);
  assert.equal(head.length, preloadStart + 4 * head.readInt32LE(185));

  let nameCursor = nameStart;
  for (const name of meta.Names) {
    const len = head.readInt32LE(nameCursor);
    const stored = head.subarray(nameCursor, nameCursor + 4 + Math.abs(len) * (len < 0 ? 2 : 1) + 4);
    if (/^[\x20-\x7e]+$/.test(name) && len > 0) assert.deepEqual(stored, nameBytes(name), name);
    nameCursor += stored.length;
  }
  assert.equal(nameCursor, importStart);

  const exports = Array.from({ length: meta.ExportCount }, (_, i) => {
    const at = exportStart + 104 * i;
    const record = Buffer.from(head.subarray(at, at + 104));
    const size = Number(record.readBigInt64LE(28));
    const offset = Number(record.readBigInt64LE(36)) - head.length;
    return { record, offset, size };
  });
  assert.equal(exports.at(-1).offset + exports.at(-1).size, body.length - 4);
  return { nameStart, importStart, exportStart, registryStart, preloadStart, exports };
}

function patchBaseWeapon(head, body, source, meta) {
  const layout = readLayout(head, body, meta);
  const newExport = meta.ExportCount + 1;
  const classIndex = 115;
  const nativeClass = -81;
  const superFunction = -meta.Imports.length - 1;
  const getIsReloading = superFunction - 1;
  const nameIndex = name => {
    const index = addedNames.indexOf(name);
    assert(index >= 0);
    return meta.Names.length + index;
  };
  const hookName = nameIndex('OnTryStartReload');
  const duration = field(nameIndex('ReloadDurationMultiplier'), nativeClass);
  const original = field(nameIndex('ModPreviousReloadDuration'), classIndex);
  const applied = field(nameIndex('ModAppliedReloadDuration'), classIndex);
  const hookScript = classFunctionBytecode(meta, original, applied, duration, getIsReloading);

  const templateExport = one(layout.exports, e => meta.Names[e.record.readInt32LE(16)] === 'BPOnFinishReload');
  const template = readScript(source, 'BPOnFinishReload');
  assert.equal(templateExport.record.readInt32LE(4), -174);
  const templateBody = body.subarray(templateExport.offset, templateExport.offset + templateExport.size);
  assert.equal(templateBody.readInt32LE(12), -174);
  const prefix = Buffer.from(templateBody.subarray(0, template.start - templateExport.offset - 8));
  prefix.writeInt32LE(superFunction, 12);
  const hook = concat(prefix, i32(hookScript.size, hookScript.bytes.length), hookScript.bytes,
    templateBody.subarray(template.start - templateExport.offset + template.size));

  const owner = layout.exports[classIndex - 1];
  assert.equal(meta.Names[owner.record.readInt32LE(16)], 'BaseWeaponBP_C');
  const classData = Buffer.from(body.subarray(owner.offset, owner.offset + owner.size));
  const childrenAt = 0x21bf7 - owner.offset;
  const children = classData.readInt32LE(childrenAt);
  assert.equal(children, 114);
  const childrenEnd = childrenAt + 4 + 4 * children;
  const fieldsAt = childrenEnd;
  const fields = classData.readInt32LE(fieldsAt);
  assert.equal(fields, 111);
  const fieldAt = 0x22aaf - owner.offset;
  const floatTemplate = classData.subarray(fieldAt, fieldAt + 47);
  assert.equal(meta.Names[floatTemplate.readInt32LE(0)], 'FloatProperty');
  assert.equal(meta.Names[floatTemplate.readInt32LE(8)], 'SpeedUpRateModulated');
  const newFields = ['ModPreviousReloadDuration', 'ModAppliedReloadDuration'].map(name => {
    const property = Buffer.from(floatTemplate);
    property.writeInt32LE(nameIndex(name), 8);
    return property;
  });
  const functionMapAt = 0x23483 - owner.offset;
  assert.equal(classData.readInt32LE(functionMapAt), children);
  const functionMapEnd = functionMapAt + 4 + 12 * children;
  for (let i = 0; i < children; ++i) {
    const record = layout.exports[i].record;
    assert.equal(classData.readInt32LE(childrenAt + 4 + i * 4), children - i);
    assert.deepEqual(classData.subarray(functionMapAt + 4 + i * 12, functionMapAt + 16 + i * 12),
      concat(record.subarray(16, 24), i32(i + 1)));
  }
  classData.writeInt32LE(children + 1, childrenAt);
  classData.writeInt32LE(fields + newFields.length, fieldsAt);
  classData.writeInt32LE(children + 1, functionMapAt);
  const newClassData = patchSlices(classData, [
    { start: childrenEnd, end: childrenEnd, bytes: i32(newExport) },
    { start: fieldsAt + 4, end: fieldsAt + 4, bytes: concat(...newFields) },
    { start: functionMapEnd, end: functionMapEnd, bytes: i32(hookName, 0, newExport) },
  ]);

  const fieldImports = ['BaseWeapon', 'BasePlayer', 'GetOwner', 'GetIsSlowMoActive', 'IsValid', 'Not_PreBool',
    'EqualEqual_FloatFloat', 'GreaterEqual_FloatFloat', 'Multiply_FloatFloat'];
  const imp = name => importIndex(meta, name);
  const preload = head.subarray(layout.preloadStart);
  const ownerDepStart = owner.record.readInt32LE(84);
  const ownerSerializeDep = owner.record.readInt32LE(92);
  const ownerDepAddAt = 4 * (ownerDepStart + owner.record.readInt32LE(88) + ownerSerializeDep);
  owner.record.writeInt32LE(ownerSerializeDep + 1, 92);
  const hookDeps = [...fieldImports.map(imp), getIsReloading];
  const depsForNew = i32(superFunction, ...hookDeps, classIndex, superFunction);
  const fallbackExtra = ['BasePlayer', 'GetOwner', 'GetIsSlowMoActive', 'IsValid', 'SelectFloat',
    'GetPlayerSlowMoSpeedupFactor', 'BooleanAND', 'GreaterEqual_FloatFloat',
    'Multiply_FloatFloat', 'Divide_FloatFloat'].map(imp);
  const dependencyInserts = [{ at: ownerDepAddAt, values: i32(newExport) }];
  const edits = [{ start: owner.offset, end: owner.offset + owner.size, bytes: newClassData }];
  for (const name of fallbackFunctions) {
    const fallbackExport = one(layout.exports, e => meta.Names[e.record.readInt32LE(16)] === name);
    const record = fallbackExport.record;
    const depStart = record.readInt32LE(84);
    const oldCount = record.readInt32LE(92);
    const depAt = 4 * (depStart + record.readInt32LE(88) + oldCount);
    dependencyInserts.push({ at: depAt, values: i32(...fallbackExtra) });
    record.writeInt32LE(oldCount + fallbackExtra.length, 92);
    edits.push(patchShellFallback(source, name, meta, original, applied));
  }
  for (const { record } of layout.exports) {
    const oldStart = record.readInt32LE(84);
    if (oldStart < 0) continue;
    const shift = dependencyInserts.filter(e => e.at <= oldStart * 4)
      .reduce((sum, e) => sum + e.values.length / 4, 0);
    record.writeInt32LE(oldStart + shift, 84);
  }

  const newDeps = patchSlices(preload, dependencyInserts.map(e => ({ start: e.at, end: e.at, bytes: e.values })));
  const hookRecord = Buffer.from(templateExport.record);
  hookRecord.writeInt32LE(superFunction, 4);
  hookRecord.writeInt32LE(hookName, 16);
  hookRecord.writeInt32LE(newDeps.length / 4, 84);
  hookRecord.writeInt32LE(1, 88);
  hookRecord.writeInt32LE(hookDeps.length, 92);
  hookRecord.writeInt32LE(0, 96);
  hookRecord.writeInt32LE(2, 100);

  const importTemplate = Buffer.from(head.subarray(layout.importStart + 28 * 173, layout.importStart + 28 * 174));
  assert.equal(importTemplate.readInt32LE(16), nativeClass);
  assert.equal(meta.Names[importTemplate.readInt32LE(20)], 'BPOnFinishReload');
  const newImports = concat(...['OnTryStartReload', 'GetIsReloading'].map(name => {
    const record = Buffer.from(importTemplate);
    record.writeInt32LE(nameIndex(name), 20);
    return record;
  }));
  const names = concat(...addedNames.map(nameBytes));
  const summary = Buffer.from(head.subarray(0, layout.nameStart));
  const headSize = head.length + names.length + newImports.length + hookRecord.length + 4
    + newDeps.length - preload.length + depsForNew.length;
  const tail = body.subarray(body.length - 4);
  const editedBody = patchSlices(body.subarray(0, -4), edits);
  const patchedBody = concat(editedBody, hook, tail);

  for (const { record, offset, size } of layout.exports) {
    const shift = edits.filter(e => e.end <= offset).reduce((n, e) => n + e.bytes.length - (e.end - e.start), 0);
    const growth = edits.filter(e => e.start >= offset && e.end <= offset + size)
      .reduce((n, e) => n + e.bytes.length - (e.end - e.start), 0);
    record.writeBigInt64LE(BigInt(headSize + offset + shift), 36);
    record.writeBigInt64LE(BigInt(size + growth), 28);
    if (!growth) assert(body.subarray(offset, offset + size).equals(editedBody.subarray(offset + shift, offset + shift + size)));
  }
  hookRecord.writeBigInt64LE(BigInt(headSize + editedBody.length), 36);
  hookRecord.writeBigInt64LE(BigInt(hook.length), 28);

  const newImportStart = layout.importStart + names.length;
  const newImportCount = meta.Imports.length + 2;
  const newExportStart = newImportStart + newImportCount * 28;
  const newDependsStart = newExportStart + newExport * 104;
  const newRegistryStart = newDependsStart + newExport * 4;
  const newPreloadStart = newRegistryStart + 4;
  for (const [at, value] of [
    [24, headSize], [41, meta.Names.length + addedNames.length], [57, newExport], [61, newExportStart],
    [65, newImportCount], [69, newImportStart], [73, newDependsStart],
    [113, newExport], [117, meta.Names.length + addedNames.length], [165, newRegistryStart],
    [185, (newDeps.length + depsForNew.length) / 4], [189, newPreloadStart],
  ]) summary.writeInt32LE(value, at);
  summary.writeBigInt64LE(BigInt(headSize + patchedBody.length - 4), 169);
  const patchedHead = concat(summary, head.subarray(layout.nameStart, layout.importStart), names,
    head.subarray(layout.importStart, layout.exportStart), newImports,
    ...layout.exports.map(e => e.record), hookRecord, Buffer.alloc(newExport * 4),
    head.subarray(layout.registryStart, layout.preloadStart), newDeps, depsForNew);
  assert.equal(patchedHead.length, headSize);
  return [patchedHead, patchedBody];
}

function verifyScripts(file) {
  for (const name of [addedNames[0], ...fallbackFunctions]) {
    const script = readScript(file, name);
    for (const statement of script.statements.filter(s => [0x06, 0x07].includes(s.bytes[0]))) {
      assert(script.statements.some(s => s.address === statement.bytes.readUInt32LE(1)), name);
    }
    const desc = script.statements.map(s => s.desc).join('\n');
    if (name === addedNames[0]) {
      assert.match(desc, /GetIsSlowMoActive/);
      assert.match(desc, /GetIsReloading/);
      assert.match(desc, /ReloadDurationMultiplier@BaseWeapon#-81/);
      assert.match(desc, /FloatConst\(Value=0.25\)/);
      assert.match(desc, /FloatConst\(Value=0.7\)/);
    } else {
      assert.match(desc, /Multiply_FloatFloat.*Divide_FloatFloat.*ModPreviousReloadDuration.*ModAppliedReloadDuration/);
      assert.match(desc, /SelectFloat.*GetPlayerSlowMoSpeedupFactor.*GetIsSlowMoActive/);
      assert.equal(script.statements.filter(s => s.desc.startsWith('LocalVirtualFunction(VirtualFunctionName=PlayAnimation,')).length, 2);
    }
  }
  const classReport = inspect(file, '^BaseWeaponBP_C$', '--fields');
  for (const name of addedNames.slice(2, 4)) assert(classReport.includes('Name=' + name + ' '), classReport);
}

function build() {
  assert.equal(digest(baselinePath), baselineHash);
  const stock = new Pak(stockPath);
  const attached = new Pak(baselinePath);
  try {
    const source = path.join(staged, 'stock/BaseWeaponBP');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    const head = stock.get(baseWeaponPath + '.uasset');
    const body = stock.get(baseWeaponPath + '.uexp');
    fs.writeFileSync(source + '.uasset', head);
    fs.writeFileSync(source + '.uexp', body);
    const meta = JSON.parse(inspect(source, '^Default__', '--meta'));
    const [header, exports] = patchBaseWeapon(head, body, source, meta);
    const entries = new Map([...attached.entries.keys()].map(name => [name, attached.get(name)]));
    for (const [suffix, data] of [['.uasset', header], ['.uexp', exports]]) {
      assert(!entries.has(baseWeaponPath + suffix));
      entries.set(baseWeaponPath + suffix, data);
    }
    const tree = path.join(staged, 'verify');
    for (const [name, data] of entries) {
      const file = path.join(tree, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    }
    verifyScripts(path.join(tree, baseWeaponPath));
    const candidate = path.join(staged, path.basename(output));
    packV3(candidate, entries);
    console.log(inspect(candidate, '--verify-pak', tree, String(entries.size)).trim());

    const packed = new Pak(candidate);
    try {
      assert.equal(packed.entries.size, attached.entries.size + 2);
      for (const name of attached.entries.keys()) assert(packed.get(name).equals(attached.get(name)), name);
      for (const suffix of ['.uasset', '.uexp']) {
        assert(packed.get(baseWeaponPath + suffix).equals(entries.get(baseWeaponPath + suffix)));
      }
    } finally {
      packed.close();
    }
    fs.copyFileSync(candidate, output);
    console.log('Verified inherited baseline files:', attached.entries.size);
    console.log('Output SHA-256:', digest(output));
  } finally {
    attached.close();
    stock.close();
  }
}

module.exports = {
  oldWork, stockPath, baseWeaponPath, inspect, digest, i32, concat, one, patchBaseWeapon,
  op, sequence, token, field, instance, letFloat, f32, importIndex,
  playerExpressions, readScript, patchSlices, nameBytes, readLayout,
};

if (require.main === module) build();
