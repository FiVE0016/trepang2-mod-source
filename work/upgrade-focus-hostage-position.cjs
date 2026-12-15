'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { concat, f32, field, i32, importIndex, instance, letFloat, one, op, patchSlices, readScript, sequence, token } =
  require('./upgrade-reload.cjs');
const { addDeps, getExport, getProperty, loadAsset, replaceExport, rewrite, write } =
  require('./upgrade-cheat-persistence.cjs');

const npcPath = 'CPPFPS/Content/Blueprint/AI/BaseNPC';
const npcClass = 'BaseNPC_C';
const playerPath = 'CPPFPS/Content/Blueprint/Player/PlayerBP';
const playerClass = 'PlayerBP_C';
const poseClock = 'ModHostagePoseTime';
const lastWorldTime = 'ModHostagePoseWorldTime';
const graphName = 'ExecuteUbergraph_BaseNPC';
const helper = 'GetModHostagePositionDelta';
const template = 'Get Time Since Last Damaged by APawn';
const grabMontages = [
  'amt_player_hostage_grab_back_enemy',
  'amt_player_hostage_grab_front_enemy',
  'a_player_hostage_grab_back_shield_enemy_Montage',
  'a_player_hostage_grab_front_shield_enemy_Montage',
];
const executionBlends = ['01', '02', '03', '04'].flatMap((variant, index) =>
  ['', '_enemy'].map(suffix => ['amt_player_hostage_execute_' + variant + suffix, index < 2 ? 0.2 : 0.1, 0]));
const swordExecutionBlends = [
  ['01', 0.05, 0.35],
  ['02', 0.01, 0.05],
  ['03', 0.05, 0.35],
  ['04', 0.05, 0.35],
  ['front_01', 0.05, 0.325],
].flatMap(([variant, blendIn, blendOut]) => [
  ['a_sword_hostage_execution_' + variant + '_Montage', blendIn, blendOut],
  ['a_sword_hostage_execution_' + variant + '_enemy_Montage', 0.05, 0],
]);
const hostageBlendTimings = [
  ...[
    ...grabMontages.map(name => [name, 0.1, 0.25]),
    ['amt_player_hostage_grab_back', 0.05, 0],
    ['amt_player_hostage_grab_front', 0.05, 0],
    ['a_player_hostage_release_pistol_Montage', 0.1, 0],
    ['a_player_hostage_release_revolver_Montage', 0.1, 0],
    ['a_player_hostage_release_rifle_Montage', 0.1, 0],
    ['a_player_hostage_release_sword_Montage', 0.075, 0.1],
    ...executionBlends,
  ].map(([name, blendIn, blendOut]) => ['CPPFPS/Content/Character/Player/Animation/' + name, blendIn, blendOut]),
  ...[
    ...swordExecutionBlends,
    ['a_sword_hostage_throw_Montage', 0.1, 0.1],
  ].map(([name, blendIn, blendOut]) => ['CPPFPS/Content/Weapon/Sword/' + name, blendIn, blendOut]),
  ['CPPFPS/Content/Weapon/Pistol/Montages/amt_pistol_mk23_equip_hostage', 0, 0.125],
  ['CPPFPS/Content/Weapon/Shotgun/Animations/amt_shotgun_spas_equip_hostage', 0, 0.2],
];
const self = token(0x17);
const voidValue = token(0x0b);
const call = (kind, index, ...args) => sequence(token(kind), op(i32(index), 8), ...args, token(0x16));
const context = (target, member) => {
  const read = instance(member);
  return sequence(token(0x19), target, op(i32(read.size)), member, read);
};

function addClassMethod(asset, classIndex, functionName, functionIndex) {
  const klass = getExport(asset, npcClass);
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  const count = classIndex - 1;
  const children = i32(count, ...Array.from({ length: count }, (_, i) => count - i));
  const functions = concat(i32(count), ...asset.layout.exports.slice(0, count)
    .map(({ record }, i) => concat(record.subarray(16, 24), i32(i + 1))));
  const childrenAt = data.indexOf(children);
  const functionsAt = data.indexOf(functions);
  assert(childrenAt >= 0 && functionsAt > childrenAt);
  data.writeInt32LE(count + 1, childrenAt);
  data.writeInt32LE(count + 1, functionsAt);
  const appendAt = (start, previous, bytes) => ({ start: start + previous.length, end: start + previous.length, bytes });
  return replaceExport(asset, npcClass, patchSlices(data, [
    appendAt(childrenAt, children, i32(functionIndex)),
    appendAt(functionsAt, functions, i32(functionName, 0, functionIndex)),
  ]));
}

function patchHostageClock(asset) {
  const { meta, layout, body } = asset;
  assert(!meta.Names.includes(helper));
  const names = [...new Set([...meta.Names, helper, 'CustomTimeDilation'])];
  const find = name => {
    const index = names.indexOf(name);
    assert(index >= 0, name);
    return index;
  };
  const imp = name => importIndex(meta, name);
  const math = (name, ...args) => call(0x68, imp(name), ...args);
  const klass = getExport(asset, npcClass);
  const classIndex = layout.exports.indexOf(klass) + 1;
  const functionIndex = meta.ExportCount + 1;
  const resultMember = field(find('ReturnValue'), functionIndex);
  const result = sequence(token(0x48), resultMember);
  const taker = instance(field(find('HostageTakerPlayer'), classIndex));
  const localPlayer = math('GetPlayerPawn', self, token(0x25));
  const valid = math('BooleanAND', math('IsValid', taker), math('EqualEqual_ObjectObject', taker, localPlayer));
  const dilation = context(taker, field(find('CustomTimeDilation'), imp('Actor')));
  const worldDelta = math('GetWorldDeltaSeconds', self);
  const readWorld = letFloat(resultMember, result, worldDelta);
  const correct = letFloat(resultMember, result, math('Multiply_FloatFloat', result, dilation));
  const fallback = readWorld.size + 5 + valid.size + correct.size;
  const code = sequence(readWorld, token(0x07), op(i32(fallback)), valid, correct,
    token(0x04), result, token(0x53));

  const method = getExport(asset, template);
  const old = readScript(asset.file, template);
  const header = Buffer.from(body.subarray(method.offset, method.offset + 24));
  assert.equal(header.readInt32LE(12), 0);
  assert.equal(header.readInt32LE(20), 3);
  header.writeInt32LE(1, 20);
  const returnType = getProperty(asset, template, 'FloatProperty', 'ReturnValue', 47);
  const flags = Buffer.from(body.subarray(old.start + old.size, method.offset + method.size));
  assert.equal(flags.length, 12);
  const record = Buffer.from(method.record);
  assert.equal(record.readInt32LE(4), 0);
  assert.equal(record.readInt32LE(12), classIndex);
  record.writeInt32LE(find(helper), 16);
  record.writeInt32LE(0, 20);
  const refs = ['Actor', 'GetPlayerPawn', 'IsValid', 'EqualEqual_ObjectObject', 'BooleanAND', 'GetWorldDeltaSeconds',
    'Multiply_FloatFloat'].map(imp);
  for (const [offset, value] of [[88, 0], [92, refs.length], [96, 0], [100, 1]]) {
    record.writeInt32LE(value, offset);
  }
  const appended = { record, dependencies: [...refs, classIndex],
    body: concat(header, returnType, i32(code.size, code.bytes.length), code.bytes, flags) };

  const graph = readScript(asset.file, graphName);
  const { statements } = graph;
  const multiply = one(statements, s => s.desc.startsWith('Let(Property=[CallFunc_Multiply_FloatFloat_ReturnValue_4@') &&
    s.desc.includes('CallFunc_GetWorldDeltaSeconds_ReturnValue@') && s.desc.endsWith('FloatConst(Value=3)]))'));
  const delta = statements[statements.indexOf(multiply) - 1];
  assert(delta.desc.startsWith('Let(Property=[CallFunc_GetWorldDeltaSeconds_ReturnValue@'));
  assert(delta.bytes.subarray(-worldDelta.bytes.length).equals(worldDelta.bytes));
  const from = delta.offset + delta.bytes.length - worldDelta.bytes.length;
  // Keep the event graph's absolute jump and latent resume addresses intact.
  const replacement = sequence(call(0x46, functionIndex), voidValue);
  assert.equal(replacement.size, worldDelta.size);
  assert.equal(replacement.bytes.length, worldDelta.bytes.length);

  const depInserts = [];
  for (const entry of [klass, getExport(asset, graphName)]) {
    addDeps(asset, entry.record, [functionIndex], depInserts);
  }
  return rewrite(asset, { names, depInserts, appended, edits: [
    addClassMethod(asset, classIndex, find(helper), functionIndex),
    { start: from, end: from + replacement.bytes.length, bytes: replacement.bytes },
  ] });
}

function applyHostageClock(stock, entries, scratch) {
  const asset = loadAsset(npcPath, stock, { entries, get: name => entries.get(name) });
  const [header, body] = patchHostageClock(asset);
  for (const [extension, bytes] of [['.uasset', header], ['.uexp', body]]) {
    entries.set(npcPath + extension, bytes);
    write(scratch, npcPath + extension, bytes);
  }
  const file = path.join(scratch, npcPath);
  const { statements } = readScript(file, helper);
  assert.match(statements[0].desc, /^Let.*GetWorldDeltaSeconds/);
  assert.match(statements[1].desc, /^JumpIfNot.*IsValid.*HostageTakerPlayer.*EqualEqual_ObjectObject.*GetPlayerPawn/);
  assert.match(statements[2].desc, /^Let.*Multiply_FloatFloat.*HostageTakerPlayer.*CustomTimeDilation@Actor/);
  assert.equal(statements[1].bytes.readInt32LE(1), statements[3].address);
  assert.match(statements[3].desc, /^Return.*ReturnValue/);
  const graph = readScript(file, graphName);
  const actual = one(graph.statements, s => s.desc.startsWith('Let(Property=[CallFunc_GetWorldDeltaSeconds_ReturnValue@') &&
    s.desc.includes('LocalFinalFunction(StackNode=' + helper));
  const stockGraph = readScript(asset.file, graphName);
  assert.equal(stockGraph.memory, graph.memory);
  assert.equal(stockGraph.size, graph.size);
  const at = graph.statements.indexOf(actual);
  const padding = graph.statements[at + 1];
  assert.equal(padding.desc, 'Nothing');
  assert.deepEqual(graph.statements.filter(s => s !== actual && s !== padding).map(s => s.bytes),
    stockGraph.statements.filter(s => s.address !== actual.address).map(s => s.bytes));
}

function patchHostagePoseClock(asset) {
  const names = [...asset.meta.Names];
  const klass = getExport(asset, playerClass);
  const owner = asset.layout.exports.indexOf(klass) + 1;
  const classData = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  const children = i32(owner - 1, ...Array.from({ length: owner - 1 }, (_, index) => owner - 1 - index));
  const start = classData.indexOf(children);
  assert(start >= 0 && start === classData.lastIndexOf(children), playerClass);
  const count = start + children.length;
  const records = [poseClock, lastWorldTime].map(name => {
    const prop = getProperty(asset, playerClass, 'FloatProperty', 'InvisLerpedWeight', 47);
    assert(!names.includes(name), name);
    prop.writeInt32LE(names.length, 8);
    prop.writeBigUInt64LE(0x2000n, 28);
    names.push(name);
    return prop;
  });
  classData.writeInt32LE(classData.readInt32LE(count) + records.length, count);
  const properties = replaceExport(asset, playerClass,
    concat(classData.subarray(0, count + 4), ...records, classData.subarray(count + 4)));

  const imp = name => importIndex(asset.meta, name);
  const math = (name, ...args) => call(0x68, imp(name), ...args);
  const native = name => call(0x1c, imp(name));
  const member = name => field(names.indexOf(name), owner);
  const [time, previous] = [poseClock, lastWorldTime].map(member);
  const set = (variable, expression) => letFloat(variable, instance(variable), expression);
  const now = math('GetTimeSeconds', self);
  const tick = getExport(asset, 'ReceiveTick');
  const tickOwner = asset.layout.exports.indexOf(tick) + 1;
  const graphName = 'ExecuteUbergraph_PlayerBP';
  const elapsed = sequence(token(0), field(names.indexOf('DeltaSeconds'), tickOwner));
  const worldElapsed = math('Subtract_FloatFloat', now, instance(previous));
  const delta = math('SelectFloat', elapsed, worldElapsed, native('GetIsSlowMoActive'));
  const continuous = math('BooleanAND', native('GetHasAHostage'),
    math('Greater_FloatFloat', instance(previous), f32(0)));
  // Both animation blueprints explicitly sample the same phase. Continue that
  // phase across Focus changes, then resume the stock world phase after release.
  const update = sequence(set(time, math('SelectFloat', math('Add_FloatFloat', instance(time), delta), now, continuous)),
    set(previous, now));
  const script = readScript(asset.file, 'ReceiveTick');
  assert.match(script.statements[0].desc, /^LetValueOnPersistentFrame/);
  assert.match(script.statements[1].desc, /^LocalFinalFunction\(StackNode=ExecuteUbergraph_PlayerBP/);
  assert(!script.statements.some(s => /ComputedJump|SwitchValue|SkipOffsetConst/.test(s.desc)));
  const insertAt = script.statements[1].address;
  const parts = script.statements.flatMap((statement, index) => {
    const bytes = Buffer.from(statement.bytes);
    if ([0x06, 0x07, 0x4c].includes(bytes[0])) {
      const destination = bytes.readInt32LE(1);
      assert(script.statements.some(s => s.address === destination));
      if (destination >= insertAt) bytes.writeInt32LE(destination + update.size, 1);
    }
    const size = (script.statements[index + 1]?.address ?? script.memory) - statement.address;
    const part = op(bytes, size);
    return index === 1 ? [update, part] : [part];
  });
  const tickCode = sequence(...parts);
  const tickEdit = { start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(tickCode.size, tickCode.bytes.length), tickCode.bytes) };

  const graph = readScript(asset.file, graphName).statements;
  const phase = one(graph, statement => statement.desc.startsWith('Let(Property=[Hostage_IdlePhase@PlayerBP_C'));
  const wrap = graph[graph.indexOf(phase) - 1];
  assert.match(wrap.desc, /Percent_FloatFloat.*GetTimeSeconds_ReturnValue_1.*FloatConst\(Value=2.83\)/);
  const graphOwner = asset.layout.exports.indexOf(getExport(asset, graphName)) + 1;
  const stockTime = sequence(token(0), field(names.indexOf('CallFunc_GetTimeSeconds_ReturnValue'), graphOwner, 2)).bytes;
  const at = wrap.bytes.indexOf(stockTime);
  assert(at >= 0 && at === wrap.bytes.lastIndexOf(stockTime));
  const phaseEdit = { start: wrap.offset + at, end: wrap.offset + at + stockTime.length, bytes: instance(time).bytes };
  const deps = ['BasePlayer', 'GetTimeSeconds', 'Subtract_FloatFloat', 'SelectFloat', 'GetIsSlowMoActive', 'BooleanAND',
    'GetHasAHostage', 'Greater_FloatFloat', 'Add_FloatFloat'].map(imp);
  const depInserts = [];
  addDeps(asset, tick.record, deps, depInserts);
  return rewrite(asset, { names, depInserts, edits: [properties, tickEdit, phaseEdit] });
}

function applyHostagePoseClock(stock, entries, scratch) {
  const asset = loadAsset(playerPath, stock, { entries, get: name => entries.get(name) });
  const pair = patchHostagePoseClock(asset);
  for (const [index, ext] of ['.uasset', '.uexp'].entries()) {
    entries.set(playerPath + ext, pair[index]);
    write(scratch, playerPath + ext, pair[index]);
  }
  const file = path.join(scratch, playerPath);
  const tick = readScript(file, 'ReceiveTick').statements;
  assert.match(tick[1].desc, /ModHostagePoseTime.*DeltaSeconds@ReceiveTick.*GetIsSlowMoActive.*GetHasAHostage/);
  assert.match(tick[2].desc, /ModHostagePoseWorldTime.*GetTimeSeconds/);
  for (const branch of tick.filter(s => [0x06, 0x07, 0x4c].includes(s.bytes[0]))) {
    assert(tick.some(s => s.address === branch.bytes.readInt32LE(1)), 'ReceiveTick');
  }
  const graph = readScript(file, 'ExecuteUbergraph_PlayerBP').statements;
  assert.match(one(graph, s => s.desc.includes('Percent_FloatFloat') && s.desc.includes(poseClock)).desc,
    /ModHostagePoseTime@PlayerBP_C.*FloatConst\(Value=2.83\)/);
  assert.equal(graph.filter(s => s.desc.startsWith('Let(Property=[Hostage_IdlePhase@')).length, 3);
}

module.exports = { applyHostageClock, applyHostagePoseClock, hostageBlendTimings };
