'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, inspect, instance, letFloat, op, readScript,
  sequence, token } = require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, getProperty, replaceExport, rewrite } =
  require('./upgrade-cheat-persistence.cjs');
const { addPrivateFloats } = require('./upgrade-focus-animation.cjs');

const weapon = 'BaseWeaponBP_C', player = 'PlayerBP_C', game = 'GameInstanceBP_C';
const toggle = 'ModAllDualWield', changed = 'ModDualWieldRestrictionRemoved', last = 'ModDualWieldLastSetting';
const unlock = 'GetIsDualWieldUnlocked';
const events = ['ReceiveBeginPlay', 'BPOnWeaponPickup', 'BPOnWeaponDrop', 'BPOnEquip'];
const self = token(0x17), yes = token(0x27), no = token(0x28);
const ptr = index => op(i32(index), 8);
const call = (kind, fn, ...args) => sequence(token(kind), ptr(fn), ...args, token(0x16));
const context = (obj, expr, result = op(i32(0, 0), 8)) =>
  sequence(token(0x19), obj, op(i32(expr.size)), result, expr);
const local = f => sequence(token(0), f);
const int = n => sequence(token(0x1d), op(i32(n)));
const exportId = (asset, name) => asset.layout.exports.indexOf(getExport(asset, name)) + 1;

// Keep the original return address as the entry to each hook, including
// branches taken by the other mods. Resolve offsets in VM units, not bytes.
function append(asset, event, emit, locals) {
  const script = readScript(asset.file, event);
  const ret = script.statements.at(-2);
  assert(ret.desc.startsWith('Return('));
  assert.equal(script.statements.filter(s => s.desc.startsWith('Return(')).length, 1);
  const parts = [], labels = new Map(), refs = [];
  let pc = ret.address;
  const add = op => { parts.push(op); pc += op.size; };
  const label = name => { assert(!labels.has(name)); labels.set(name, pc); };
  const branch = (name, test) => {
    const part = sequence(token(test ? 7 : 6), op(i32(0)), ...(test ? [test] : []));
    refs.push({ name, part });
    add(part);
  };
  emit({ add, label, branch, ret });
  label('return');
  for (const { name, part } of refs) {
    assert(labels.has(name), name);
    part.bytes.writeInt32LE(labels.get(name), 1);
  }
  const code = sequence(...parts);
  let start = script.start - 8, extra = Buffer.alloc(0);
  if (locals) {
    const countAt = getExport(asset, event).offset + 20;
    assert.equal(asset.body.readInt32LE(countAt), 1);
    assert.equal(start - countAt, 4 + 47); // DeltaSeconds
    extra = concat(i32(1 + locals.length), asset.body.subarray(countAt + 4, start), ...locals);
    start = countAt;
  }
  return { start, end: script.start + script.size, bytes: concat(extra,
    i32(script.memory + code.size, script.size + code.bytes.length),
    asset.body.subarray(script.start, ret.offset), code.bytes, asset.body.subarray(ret.offset, script.start + script.size)) };
}

function bindings(asset, names) {
  const imp = label => importIndex(asset.meta, label);
  const member = (label, type) => {
    if (!names.includes(label)) names.push(label);
    return field(names.indexOf(label), type);
  };
  const math = (fn, ...args) => call(0x68, imp(fn), ...args);
  const enabled = value => math('GreaterEqual_FloatFloat', value, f32(0.5));
  const state = member(toggle, imp(game));
  const setting = gi => context(gi, instance(state), state);
  const restricted = member('bDisallowDualWield', imp('BaseWeapon'));
  const flag = member(changed, asset.meta.Imports.includes(weapon) ? imp(weapon) : exportId(asset, weapon));
  const target = obj => {
    const read = field => obj ? context(obj, instance(field), field) : instance(field);
    const setBool = (field, value) => sequence(token(0x14), read(field), value);
    const mark = value => letFloat(flag, read(flag), f32(value));
    // Extend only the minigun and bolt launcher. Leave sword and PhysGun single.
    const ammo = read(member('AmmoType', imp('BaseWeapon')));
    const differs = type => math('NotEqual_ByteByte', ammo, sequence(token(0x24), token(type)));
    const supported = math('Not_PreBool', math('BooleanAND', differs(8), differs(13)));
    return { read, setBool, supported, blocked: read(restricted), owned: enabled(read(flag)),
      allow: sequence(mark(1), setBool(restricted, no)), restore: sequence(setBool(restricted, yes), mark(0)) };
  };
  return { imp, member, math, enabled, setting, target };
}

// Never edit a class default or assume all instances were restricted. The
// latch belongs to the weapon and survives a drop or inventory transfer.
function patchDualWeapon(asset) {
  const names = [...asset.meta.Names], depInserts = [];
  const owner = exportId(asset, weapon), klass = getExport(asset, weapon);
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  const children = i32(owner, ...Array.from({ length: owner - 1 }, (_, i) => owner - 1 - i), asset.meta.ExportCount);
  const at = data.indexOf(children);
  assert(at >= 0 && at === data.lastIndexOf(children));
  const count = at + children.length;
  const record = getProperty(asset, weapon, 'FloatProperty', 'SpeedUpRateModulated', 47);
  assert(!names.includes(changed));
  record.writeInt32LE(names.length, 8);
  record.writeBigUInt64LE(0x2000n, 28);
  names.push(changed);
  data.writeInt32LE(data.readInt32LE(count) + 1, count);
  const edits = [replaceExport(asset, weapon, concat(data.subarray(0, count + 4), record, data.subarray(count + 4)))];
  const { imp, math, enabled, setting, target } = bindings(asset, names);
  const gi = sequence(token(0x2e), ptr(imp(game)), math('GetGameInstance', self));
  const w = target();
  for (const event of events) {
    edits.push(append(asset, event, ({ add, label, branch }) => {
      branch('return', math('IsValid', gi));
      branch('disabled', enabled(setting(gi)));
      branch('return', w.blocked);
      branch('return', w.supported);
      add(w.allow);
      branch('return');
      label('disabled');
      branch('return', w.owned);
      add(w.restore);
    }));
    addDeps(asset, getExport(asset, event).record,
      [game, 'GetGameInstance', 'IsValid', 'GreaterEqual_FloatFloat', 'BaseWeapon',
        'Not_PreBool', 'BooleanAND', 'NotEqual_ByteByte'].map(imp), depInserts);
  }
  return rewrite(asset, { names, edits, depInserts });
}

// Reuse the game's compiled foreach property shapes. These are function
// locals, not persistent references to the level. The original function and
// its intel class remain untouched.
function loopVars(asset, type) {
  const source = getExport(asset, 'OLDHackHideIntel');
  const data = asset.body.subarray(source.offset, source.offset + source.size);
  assert.equal(data.readInt32LE(20), 7);
  const copy = (i, size, name) => {
    const prop = Buffer.from(data.subarray(i, i + size));
    assert.equal(asset.meta.Names[prop.readInt32LE(8)], name);
    return prop;
  };
  const index = copy(24, 47, 'Temp_int_Array_Index_Variable');
  const array = copy(71, 98, 'CallFunc_GetAllActorsOfClass_OutActors');
  const item = copy(169, 51, 'CallFunc_Array_Get_Item');
  for (const prop of [array, item]) {
    assert.equal(prop.readInt32LE(prop.length - 4), importIndex(asset.meta, 'BP_BaseIntelPickup_C'));
    prop.writeInt32LE(type, prop.length - 4);
  }
  return [index, array, item];
}

function patchDualPlayer(asset) {
  const names = [...asset.meta.Names], imports = [], depInserts = [];
  const { owner, edit } = addPrivateFloats(asset, names, player, 'InvisLerpedWeight', [last]);
  const { imp, member, math, enabled, setting, target } = bindings(asset, names);
  const edits = [edit], gi = instance(member('MyGameInstance', owner)), value = setting(gi);
  const valid = math('IsValid', gi), on = enabled(value);
  // Temporary eligibility without writing unlocks, achievements or ForceUnlockAll.
  const result = sequence(token(0x48), member('ReturnValue', exportId(asset, unlock)));
  edits.push(append(asset, unlock, ({ branch, ret, add }) => {
    assert(ret.bytes.equals(sequence(token(4), result).bytes));
    branch('return', valid);
    branch('return', on);
    add(sequence(token(0x14), result, yes));
  }));
  const common = [game, 'IsValid', 'GreaterEqual_FloatFloat'].map(imp);
  addDeps(asset, getExport(asset, unlock).record, common, depInserts);

  const outer = index => asset.head.readInt32LE(asset.layout.importStart + (-index - 1) * 28 + 16);
  assert.equal(outer(imp('GetCurrentWeapon')), imp('BaseCharacter'));
  assert.equal(outer(imp('GetOwner')), imp('Actor'));
  const stop = ensureFunctionImport(asset, names, imports, 'StopDualWield', 'GetCurrentWeapon');
  const tick = 'ReceiveTick', tickId = exportId(asset, tick);
  const locals = loopVars(asset, imp(weapon));
  const [index, array, item] = locals.map(prop => field(prop.readInt32LE(8), tickId));
  const obj = local(item), w = target(obj);
  const lastSetting = member(last, owner);
  const arrayLib = sequence(token(0x20), ptr(imp('Default__KismetArrayLibrary')));
  const length = context(arrayLib, call(0x1c, imp('Array_Length'), local(array)), index);
  const active = member('bDualWield', imp('BaseWeapon'));
  const resume = member('bResumeDualWieldWhenPossible', imp('BaseWeapon'));
  const not = test => math('Not_PreBool', test);
  // Build 15205727 tests both the held weapon AND the pickup. Dropped
  // actors can have ticking disabled. Visit the world only on switch edges.
  edits.push(append(asset, tick, ({ add, branch, label }) => {
    branch('return', valid);
    branch('return', math('NotEqual_FloatFloat', instance(lastSetting), value));
    add(letFloat(lastSetting, instance(lastSetting), value));
    add(sequence(token(0x31), local(array), token(0x32)));
    add(math('GetAllActorsOfClass', self, sequence(token(0x20), ptr(imp(weapon))), local(array)));
    add(letFloat(index, local(index), int(0)));
    label('loop');
    branch('return', math('Less_IntInt', local(index), length));
    add(context(arrayLib, call(0x1c, imp('Array_Get'), local(array), local(index), local(item))));
    branch('next', math('IsValid', obj));
    branch('disabled', enabled(instance(lastSetting)));
    branch('next', w.blocked);
    branch('next', w.supported);
    add(w.allow);
    branch('next');
    label('disabled');
    branch('check', w.owned);
    add(w.restore);
    label('check');
    branch('next', math('BooleanOR', w.read(active), w.read(resume)));
    branch('next', not(math('NotEqual_ObjectObject', context(obj, call(0x1c, imp('GetOwner'))), self)));
    branch('next', math('BooleanOR', w.blocked, not(call(0x46, exportId(asset, unlock)))));
    // Prevent a suspended pair reappearing after a hostage or weapon swap.
    // The native stop event releases a live off-hand back into the level.
    add(w.setBool(resume, no));
    branch('next', w.read(active));
    add(call(0x1c, stop, obj, no, yes));
    label('next');
    add(letFloat(index, local(index), math('Add_IntInt', local(index), int(1))));
    branch('loop');
  }, locals));
  addDeps(asset, getExport(asset, tick).record, [...common, stop,
    ...[weapon, 'BaseWeapon', 'BaseCharacter', 'Actor', 'NotEqual_FloatFloat', 'GetAllActorsOfClass',
      'Less_IntInt', 'Default__KismetArrayLibrary', 'Array_Length', 'Array_Get', 'BooleanOR',
      'GetOwner', 'NotEqual_ObjectObject', 'Not_PreBool', 'Add_IntInt', 'BooleanAND', 'NotEqual_ByteByte'].map(imp)], depInserts);
  return rewrite(asset, { names, imports, edits, depInserts });
}

function verifyDual(playerFile, weaponFile) {
  const meta = JSON.parse(inspect(playerFile, '^Default__', '--meta'));
  const read = (file, event) => {
    const list = readScript(file, event).statements;
    const valid = new Set(list.map(s => s.address));
    for (const s of list.filter(s => [6, 7, 0x4c].includes(s.bytes[0]))) {
      assert(valid.has(s.bytes.readInt32LE(1)), event + ' ' + s.desc);
    }
    return list;
  };
  const links = (statements, pairs) => {
    for (const [from, to] of pairs) {
      assert.equal(statements[from].bytes.readInt32LE(1), statements[to].address, statements[from].desc);
    }
  };
  const checkChange = list => {
    const [blocked, whitelist, flag, allow, jump, owned, restore, clear] = list;
    assert.match(blocked.desc, /^JumpIfNot.*bDisallowDualWield@BaseWeapon#/);
    assert.match(whitelist.desc, /^JumpIfNot.*Not_PreBool.*NotEqual_ByteByte.*AmmoType@BaseWeapon#/);
    const types = [...whitelist.desc.matchAll(/ByteConst\(Value=(\d+)\)/g)].map(m => Number(m[1]));
    assert.deepEqual(types, [8, 13]);
    assert.match(flag.desc, /^Let.*ModDualWieldRestrictionRemoved@.*FloatConst\(Value=1\)/);
    assert.match(allow.desc, /^LetBool.*bDisallowDualWield@.*Assignment=False/);
    assert.equal(jump.bytes[0], 6);
    assert.match(owned.desc, /^JumpIfNot.*ModDualWieldRestrictionRemoved@/);
    assert.match(restore.desc, /^LetBool.*bDisallowDualWield@.*Assignment=True/);
    assert.match(clear.desc, /^Let.*ModDualWieldRestrictionRemoved@.*FloatConst\(Value=0\)/);
  };
  const gate = read(playerFile, unlock).slice(-5);
  assert.match(gate[0].desc, /^JumpIfNot.*IsValid.*MyGameInstance/);
  assert.match(gate[1].desc, /GreaterEqual_FloatFloat.*ModAllDualWield@/);
  assert.match(gate[2].desc, /^LetBool.*LocalOutVariable.*ReturnValue.*Assignment=True/);
  links(gate, [[0, 3], [1, 3]]);
  const t = read(playerFile, 'ReceiveTick').slice(-28);
  assert.match(t[1].desc, /^JumpIfNot.*NotEqual_FloatFloat.*ModDualWieldLastSetting@.*ModAllDualWield@/);
  assert.match(t[4].desc, /^CallMath.*GetAllActorsOfClass.*CallFunc_GetAllActorsOfClass_OutActors@ReceiveTick/);
  assert(t[4].bytes.includes(sequence(token(0x20), ptr(importIndex(meta, weapon))).bytes));
  assert.match(t[6].desc, /Less_IntInt.*Array_Length/);
  assert.match(t[7].desc, /Array_Get.*CallFunc_Array_Get_Item@ReceiveTick/);
  assert.match(t[8].desc, /IsValid.*CallFunc_Array_Get_Item@ReceiveTick/);
  checkChange(t.slice(10));
  assert.match(t[18].desc, /BooleanOR.*bDualWield@.*bResumeDualWieldWhenPossible@/);
  assert.match(t[19].desc, /Not_PreBool.*NotEqual_ObjectObject.*GetOwner.*Self/);
  assert.match(t[20].desc, /BooleanOR.*bDisallowDualWield@.*Not_PreBool.*GetIsDualWieldUnlocked/);
  assert.match(t[21].desc, /^LetBool.*bResumeDualWieldWhenPossible@.*Assignment=False/);
  assert.match(t[22].desc, /^JumpIfNot.*bDualWield@BaseWeapon#/);
  assert.match(t[23].desc, /^FinalFunction.*StopDualWield#.*CallFunc_Array_Get_Item@ReceiveTick.*False, True/);
  assert.match(t[24].desc, /Add_IntInt.*IntConst\(Value=1\)/);
  links(t, [[0, 26], [1, 26], [6, 26], [8, 24], [9, 15], [10, 24], [11, 24], [14, 24],
    [15, 18], [18, 24], [19, 24], [20, 24], [22, 24], [25, 6]]);
  for (const event of events) {
    const all = read(weaponFile, event);
    const i = all.findIndex(s => s.desc.includes('ModAllDualWield@'));
    assert(i >= 1);
    const code = all.slice(i - 1);
    assert.match(code[0].desc, /IsValid.*GetGameInstance/);
    assert.match(code[1].desc, /GreaterEqual_FloatFloat.*GetGameInstance/);
    checkChange(code.slice(2));
    links(code, [[0, 10], [1, 7], [2, 10], [3, 10], [6, 10], [7, 10]]);
  }
}

module.exports = { patchDualWeapon, patchDualPlayer, verifyDual };
