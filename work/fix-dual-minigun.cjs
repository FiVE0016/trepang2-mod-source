'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, inspect, instance, letFloat, op,
  readScript, sequence, token } = require('./upgrade-reload.cjs');
const { addDeps, getExport, rewrite } = require('./upgrade-cheat-persistence.cjs');

const minigunPath = 'CPPFPS/Content/Weapon/LMG/BP_LMG';
const minigunAnimPath = 'CPPFPS/Content/Weapon/LMG/ABP_LMG';
const event = 'ReceiveTick';
const update = 'BlueprintUpdateAnimation';
const ptr = id => op(i32(id), 8);
const local = property => sequence(token(0), property);
const call = (opcode, id, ...args) => sequence(token(opcode), ptr(id), ...args, token(0x16));
const context = (obj, expr, result) => sequence(token(0x19), obj, op(i32(expr.size)), result, expr);
const member = (obj, property) => context(obj, instance(property), property);
const rawName = 'CallFunc_GetAnimInstance_ReturnValue';
const leftName = 'K2Node_DynamicCast_AsABP_LMG';
const defaults = 'Default__BP_LMG_C';

// The native accumulator multiplies world delta by SlowMoWindupFactor only
// while a player is winding up in Focus. Keep the 1.5 s threshold and the
// accumulated fraction intact when entering or leaving Focus mid-spin.
function windupEdit(asset, rates) {
  const { offset, size } = getExport(asset, defaults);
  const data = asset.body.subarray(offset, offset + size);
  const names = asset.meta.Names;
  const factor = names.indexOf('SlowMoWindupFactor'), type = names.indexOf('FloatProperty');
  assert(factor >= 0 && type >= 0);
  const tag = concat(i32(factor, 0, type, 0, 4, 0), Buffer.from([0]));
  const at = data.indexOf(tag);
  assert(at >= 0 && at === data.lastIndexOf(tag), 'SlowMoWindupFactor');
  const start = offset + at + tag.length;
  assert.equal(asset.body.readFloatLE(start), 2);
  assert(Number.isFinite(rates.compensation) && rates.compensation > 0);
  return { start, end: start + 4, bytes: f32(rates.compensation).bytes.subarray(1) };
}

// Build 15205727 creates Mesh1P2 using the primary mesh's animation class,
// but TrySetupABP caches only Mesh1P or Mesh3P. Forward the two original
// animation inputs after the stock update. Each ABP_LMG integrates its own
// Spinnor, including the original windup and coast-down.
function patchMinigun(asset, rates) {
  const names = [...asset.meta.Names], depInserts = [];
  const imp = name => importIndex(asset.meta, name);
  const id = name => asset.layout.exports.indexOf(getExport(asset, name)) + 1;
  const prop = (name, owner) => {
    if (!names.includes(name)) names.push(name);
    return field(names.indexOf(name), owner);
  };
  const tick = getExport(asset, event);
  const script = readScript(asset.file, event);
  const ret = script.statements.at(-2);
  assert.equal(script.statements.length, 4);
  assert.match(script.statements[1].desc, /ExecuteUbergraph_BP_LMG.*IntConst\(Value=1885\)/);
  assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');

  // Copy the two typed, nonpersistent object locals from TrySetupABP. Never
  // retain an instance across a switch, drop or dual-wield suspension.
  const setup = getExport(asset, 'TrySetupABP').offset;
  const locals = asset.body.subarray(setup + 24, setup + 24 + 2 * 51);
  for (const [start, label, type] of [[0, rawName, 'AnimInstance'], [51, leftName, 'ABP_LMG_C']]) {
    assert.equal(names[locals.readInt32LE(start)], 'ObjectProperty');
    assert.equal(names[locals.readInt32LE(start + 8)], label);
    assert.equal(locals.readInt32LE(start + 12), 0);
    assert.equal(locals.readInt32LE(start + 47), imp(type));
  }
  const raw = prop(rawName, id(event)), left = local(prop(leftName, id(event)));
  const mesh = instance(prop('Mesh1P2', imp('BaseWeapon')));
  const main = instance(prop('ABP', id('BP_LMG_C')));
  const anim = imp('ABP_LMG_C');
  const spin = prop('Spinny', anim), slow = prop('SlowmoActive', anim);
  const valid = obj => call(0x68, imp('IsValid'), obj);
  const parts = [], guards = [];
  const requireTrue = test => {
    const jump = sequence(token(7), op(i32(0)), test);
    guards.push(jump);
    parts.push(jump);
  };
  // Native windup runs immediately after ReceiveTick. On the activation
  // frame the world delta has already been sampled, so the player's actual
  // clock is still 1. Reset the fallback before any owner or Focus guards
  // to avoid carrying an override into a drop, transfer or Focus exit.
  const factor = prop('SlowMoWindupFactor', imp('BaseWeapon'));
  const owner = instance(prop('Player', imp('BaseWeaponBP_C')));
  const isPlayer = prop('OwnerIsPlayer', imp('BaseWeaponBP_C'));
  const setFactor = value => letFloat(factor, instance(factor), value);
  parts.push(setFactor(f32(rates.compensation)));
  requireTrue(instance(isPlayer));
  const active = context(owner, call(0x1c, imp('GetIsSlowMoActive')), isPlayer);
  const syncClock = setFactor(member(owner, prop('CustomTimeDilation', imp('Actor'))));
  const ready = valid(owner);
  const dualAt = ret.address + sequence(...parts).size + 10 + ready.size + active.size + syncClock.size;
  const skipClock = test => sequence(token(7), op(i32(dualAt)), test);
  parts.push(skipClock(ready), skipClock(active), syncClock);
  requireTrue(instance(prop('bDualWield', imp('BaseWeapon'))));
  requireTrue(valid(mesh));
  // BaseWeaponBP's preceding tick writes Heat / 100 to primitive data slot
  // zero on Mesh1P and Mesh3P only. Mirror it even while the offhand anim
  // instance is being set up. Slot one remains the LMG's magazine display.
  const heat = instance(prop('Heat', imp('BaseWeaponBP_C')));
  const normalized = call(0x68, imp('Multiply_FloatFloat'), heat, f32(0.01));
  parts.push(context(mesh, call(0x1c, imp('SetCustomPrimitiveDataFloat'),
    sequence(token(0x1d), op(i32(0))), normalized), op(i32(0, 0), 8)));
  requireTrue(valid(main));
  parts.push(sequence(token(0x5f), local(raw), context(mesh, call(0x1c, imp('GetAnimInstance')), raw)),
    letFloat(op(i32(0, 0)), left, sequence(token(0x2e), ptr(anim), local(raw))));
  requireTrue(valid(left));
  parts.push(letFloat(spin, member(left, spin), member(main, spin)),
    sequence(token(0x14), member(left, slow), member(main, slow)));
  const end = ret.address + parts.reduce((sum, part) => sum + part.size, 0);
  for (const jump of guards) jump.bytes.writeInt32LE(end, 1);
  const extra = sequence(...parts);
  const count = tick.offset + 20;
  assert.equal(asset.body.readInt32LE(count), 1);
  assert.equal(script.start - 8 - count, 4 + 47);
  const edit = { start: count, end: script.start + script.size, bytes: concat(
    i32(3), asset.body.subarray(count + 4, script.start - 8), locals,
    i32(script.memory + extra.size, script.size + extra.bytes.length),
    asset.body.subarray(script.start, ret.offset), extra.bytes,
    asset.body.subarray(ret.offset, script.start + script.size)) };
  addDeps(asset, tick.record, ['BaseWeapon', 'BaseWeaponBP_C', 'SkeletalMeshComponent', 'AnimInstance',
    'ABP_LMG_C', 'GetAnimInstance', 'IsValid', 'PrimitiveComponent', 'SetCustomPrimitiveDataFloat',
    'Multiply_FloatFloat', 'Actor', 'BasePlayer', 'GetIsSlowMoActive'].map(imp), depInserts);
  return rewrite(asset, { names, edits: [edit, windupEdit(asset, rates)], depInserts });
}

function verifyMinigun(file, rates) {
  const report = inspect(file, '^' + defaults + '$', '--properties');
  assert.match(report, /^  bRequireWindup: True \(BoolProperty\)$/m);
  assert.match(report, /^  RequiredWindupDuration: 1\.5 \(FloatProperty\)$/m);
  const factor = report.match(/^  SlowMoWindupFactor: (\S+) \(FloatProperty\)$/m);
  assert(factor && Math.fround(Number(factor[1])) === Math.fround(rates.player / rates.world),
    'BP_LMG Focus windup must advance on the player clock');
  const meta = JSON.parse(inspect(file, '^Default__', '--meta'));
  const { statements } = readScript(file, event);
  assert.equal(statements.length, 18);
  const [delta, stock, reset, player, valid, active, sync, dual, mesh, heat, main, read, cast, check,
    spin, slow, ret] = statements;
  assert.match(delta.desc, /^LetValueOnPersistentFrame.*DeltaSeconds/);
  assert.match(stock.desc, /^LocalFinalFunction.*ExecuteUbergraph_BP_LMG.*IntConst\(Value=1885\)/);
  assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');
  assert.match(reset.desc, /^Let.*SlowMoWindupFactor@BaseWeapon#.*Assignment=FloatConst/);
  assert(reset.bytes.subarray(-5).equals(f32(rates.compensation).bytes));
  assert.match(valid.desc, /IsValid.*Player@/);
  assert.match(active.desc, /Player@.*GetIsSlowMoActive#/);
  for (const guard of [valid, active]) {
    assert.equal(guard.bytes[0], 7);
    assert.equal(guard.bytes.readInt32LE(1), dual.address);
  }
  assert.match(sync.desc, /^Let.*SlowMoWindupFactor@BaseWeapon#.*Assignment=Context.*Player@.*CustomTimeDilation@Actor/);
  for (const guard of [dual, player, mesh, main, check]) {
    assert.equal(guard.bytes[0], 7);
    assert.equal(guard.bytes.readInt32LE(1), ret.address);
  }
  assert.match(dual.desc, /bDualWield@BaseWeapon#/);
  assert.match(player.desc, /OwnerIsPlayer@/);
  assert.match(mesh.desc, /IsValid.*Mesh1P2@BaseWeapon#/);
  assert.match(heat.desc, /^Context.*Mesh1P2@BaseWeapon#.*SetCustomPrimitiveDataFloat#.*IntConst\(Value=0\).*Multiply_FloatFloat#.*Heat@.*FloatConst\(Value=0\.01\)/);
  assert(heat.bytes.includes(instance(field(meta.Names.indexOf('Heat'), importIndex(meta, 'BaseWeaponBP_C'))).bytes));
  assert.match(main.desc, /IsValid.*ABP@BP_LMG_C#/);
  assert.match(read.desc, /^LetObj.*CallFunc_GetAnimInstance_ReturnValue@ReceiveTick#.*Mesh1P2@BaseWeapon#.*GetAnimInstance#/);
  assert.match(cast.desc, /^Let.*K2Node_DynamicCast_AsABP_LMG@ReceiveTick#.*DynamicCast.*GetAnimInstance_ReturnValue@ReceiveTick#/);
  assert(cast.bytes.includes(sequence(token(0x2e), ptr(importIndex(meta, 'ABP_LMG_C'))).bytes));
  assert.match(check.desc, /IsValid.*K2Node_DynamicCast_AsABP_LMG@ReceiveTick#/);
  assert.match(spin.desc, /^Let\(Property=\[Spinny@.*AsABP_LMG@ReceiveTick#.*Assignment=Context.*ABP@BP_LMG_C#.*Spinny@/);
  assert.match(slow.desc, /^LetBool.*AsABP_LMG@ReceiveTick#.*SlowmoActive@.*Assignment=Context.*ABP@BP_LMG_C#.*SlowmoActive@/);
  const graph = readScript(file, 'ExecuteUbergraph_BP_LMG').statements;
  assert(graph.some(s => /^Let\(Property=\[Spinny@.*ABP@BP_LMG_C#.*GetWindupFraction_ReturnValue/.test(s.desc)));
  assert(graph.some(s => /^LetBool.*ABP@BP_LMG_C#.*SlowmoActive@.*GetIsSlowMoActive_ReturnValue/.test(s.desc)));
  assert(graph.some(s => s.address === 2600 && /LocalFinalFunction.*K2Node_Event_bUseMesh1P2@/.test(s.desc)));
}

// Both meshes use ABP_LMG. Its only consumer of the event delta is the
// Spinnor integration (delta * Spinny * 360 * 12). Read the actual player
// clock so the first frame of Focus still uses the pre-transition delta.
function patchMinigunAnim(asset, rates) {
  if (rates.compensation === 1) return [asset.head, asset.body];
  const script = readScript(asset.file, update);
  const [delta, invoke] = script.statements;
  assert.equal(script.statements.length, 4);
  assert.match(delta.desc, /^LetValueOnPersistentFrame.*K2Node_Event_DeltaTimeX.*DeltaTimeX@BlueprintUpdateAnimation/);
  assert.match(invoke.desc, /^LocalFinalFunction.*ExecuteUbergraph_ABP_LMG.*IntConst\(Value=2739\)/);
  const names = [...asset.meta.Names], depInserts = [];
  if (!names.includes('CustomTimeDilation')) names.push('CustomTimeDilation');
  const imp = name => importIndex(asset.meta, name);
  const owner = asset.layout.exports.indexOf(getExport(asset, 'ABP_LMG_C')) + 1;
  const prop = (name, id) => {
    assert(names.includes(name), name);
    return field(names.indexOf(name), id);
  };
  const weapon = instance(prop('Weapon', owner));
  const player = member(weapon, prop('Player', imp('BaseWeaponBP_C')));
  const scale = member(player, prop('CustomTimeDilation', imp('Actor')));
  const valid = obj => call(0x68, imp('IsValid'), obj);
  const checks = [instance(prop('SlowmoActive', owner)), valid(weapon),
    member(weapon, prop('OwnerIsPlayer', imp('BaseWeaponBP_C'))), valid(player)];
  const dt = call(0x68, imp('GetWorldDeltaSeconds'), token(0x17));
  const scaled = call(0x68, imp('Multiply_FloatFloat'), dt, scale);
  const destination = op(delta.bytes.subarray(0, 17), 9);
  assert.equal(destination.bytes[0], 0x64);
  const apply = sequence(destination, scaled);
  const end = invoke.address + checks.reduce((sum, test) => sum + 5 + test.size, apply.size);
  const extra = sequence(...checks.map(test => sequence(token(7), op(i32(end)), test)), apply);
  const edit = { start: script.start - 8, end: invoke.offset, bytes: concat(
    i32(script.memory + extra.size, script.size + extra.bytes.length), delta.bytes, extra.bytes) };
  addDeps(asset, getExport(asset, update).record, ['BaseWeaponBP_C', 'Actor', 'IsValid',
    'GetWorldDeltaSeconds', 'Multiply_FloatFloat'].map(imp), depInserts);
  return rewrite(asset, { names, edits: [edit], depInserts });
}

function verifyMinigunAnim(file, rates) {
  const { statements } = readScript(file, update);
  const invoke = statements.at(-3);
  assert.match(invoke.desc, /^LocalFinalFunction.*ExecuteUbergraph_ABP_LMG.*IntConst\(Value=2739\)/);
  assert.match(statements[0].desc, /^LetValueOnPersistentFrame.*DeltaTimeX@BlueprintUpdateAnimation/);
  const { statements: graph } = readScript(file, 'ExecuteUbergraph_ABP_LMG');
  const uses = graph.filter(s => s.desc.includes('K2Node_Event_DeltaTimeX@'));
  assert.equal(uses.length, 1);
  assert.equal(uses[0].address, 2739);
  assert.match(uses[0].desc, /Multiply_FloatFloat.*DeltaTimeX@.*Spinny@ABP_LMG_C/);
  assert.equal(statements.length, rates.compensation === 1 ? 4 : 9);
  if (rates.compensation === 1) return;
  const [delta, focus, weapon, owner, player, scaled] = statements;
  for (const guard of [focus, weapon, owner, player]) {
    assert.equal(guard.bytes[0], 7);
    assert.equal(guard.bytes.readInt32LE(1), invoke.address);
  }
  assert.match(focus.desc, /SlowmoActive@ABP_LMG_C/);
  assert.match(weapon.desc, /IsValid.*Weapon@ABP_LMG_C/);
  assert.match(owner.desc, /Weapon@ABP_LMG_C.*OwnerIsPlayer@/);
  assert.match(player.desc, /IsValid.*Weapon@ABP_LMG_C.*Player@/);
  assert(scaled.bytes.subarray(0, 17).equals(delta.bytes.subarray(0, 17)));
  assert.match(scaled.desc, /Multiply_FloatFloat.*GetWorldDeltaSeconds.*Weapon@ABP_LMG_C.*Player@.*CustomTimeDilation@Actor/);
}

module.exports = { minigunPath, patchMinigun, verifyMinigun, minigunAnimPath, patchMinigunAnim, verifyMinigunAnim };
