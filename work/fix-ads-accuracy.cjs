'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, inspect, instance, letFloat, op,
  playerExpressions, readScript, sequence, token } = require('./upgrade-reload.cjs');
const { addDeps, getExport, getProperty, replaceExport, rewrite } = require('./upgrade-cheat-persistence.cjs');

const weapon = 'BaseWeaponBP_C';
const saved = ['ModAdsHipActive', 'ModAdsSavedZoomSpread', 'ModAdsSavedZoomRecoil'];
const sync = ['BPOnEquip', 'ReceiveTick', 'BPOnZoomedOut'];
const release = ['BPOnUnEquip', 'BPOnWeaponDrop'];
const command = 'cheat.AllWeaponsADS';
const pointer = index => op(i32(index), 8);
const call = (opcode, index, ...args) => sequence(token(opcode), pointer(index), ...args, token(0x16));
const context = (obj, expr, property = op(i32(0, 0), 8)) =>
  sequence(token(0x19), obj, op(i32(expr.size)), property, expr);
const write = (property, value) => letFloat(property, instance(property), value);
const writeBool = (property, value) => sequence(token(0x14), instance(property), token(value ? 0x27 : 0x28));
const skip = (test, target) => sequence(token(7), op(i32(target)), test);
const jump = target => sequence(token(6), op(i32(target)));

function addState(asset, names, owner) {
  const klass = getExport(asset, weapon);
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  const children = i32(...Array.from({ length: owner - 1 }, (_, i) => owner - 1 - i));
  const first = data.indexOf(children);
  assert(first >= 4 && first === data.lastIndexOf(children));
  const childCount = data.readInt32LE(first - 4);
  assert(childCount >= owner - 1 && childCount < asset.meta.ExportCount);
  const count = first + childCount * 4;
  const records = saved.map(name => {
    const record = getProperty(asset, weapon, 'FloatProperty', 'SpeedUpRateModulated', 47);
    assert(!names.includes(name));
    record.writeInt32LE(names.length, 8);
    record.writeBigUInt64LE(0x2000n, 28); // Transient, local to this weapon instance.
    names.push(name);
    return record;
  });
  data.writeInt32LE(data.readInt32LE(count) + records.length, count);
  return replaceExport(asset, weapon, concat(data.subarray(0, count + 4), ...records, data.subarray(count + 4)));
}

// Build 15205727. The same CVar drives the ADS pose and GetMinSpread's
// hip-fire clamp (4x with a floor of 1.5). Keep the pose and actual player
// zoom intact. Only the weapon-side flag also selects two multipliers:
// neutralize both while routing hip fire through the unclamped branch.
// The stock OnZoomedOut event is empty and runs synchronously whenever
// the player copies its real zoom state back to the weapon.
function patchAdsAccuracy(asset, settings) {
  const names = [...asset.meta.Names], depInserts = [];
  const owner = asset.layout.exports.indexOf(getExport(asset, weapon)) + 1;
  const edits = [addState(asset, names, owner)];
  const imp = name => importIndex(asset.meta, name);
  const member = (label, type) => {
    if (!names.includes(label)) names.push(label);
    return field(names.indexOf(label), type);
  };
  const [active, savedSpread, savedRecoil] = saved.map(name => member(name, owner));
  const [zoom, spread, recoil] = ['bWeaponIsFullyZoomed', 'ZoomMinSpreadMultiplier', 'RecoilZoomScale']
    .map(name => member(name, imp('BaseWeapon')));
  const math = (name, ...args) => call(0x68, imp(name), ...args);
  const player = sequence(token(0x2e), pointer(imp('BasePlayer')), call(0x1c, imp('GetOwner')));
  const isPlayer = playerExpressions(imp).isPlayer;
  const current = context(player, call(0x1c, imp('GetCurrentWeapon')));
  const equipped = math('EqualEqual_ObjectObject', current, token(0x17));
  const realZoom = member('bIsFullyZoomed', imp('BasePlayer'));
  const hip = math('Not_PreBool', context(player, instance(realZoom), realZoom));
  const enabled = math('NotEqual_IntInt',
    math('GetConsoleVariableIntValue', op(Buffer.from('\x1f' + command + '\0', 'ascii'))), token(0x25));
  const claimed = math('GreaterEqual_FloatFloat', instance(active), f32(0.5));
  const fresh = math('Not_PreBool', claimed);
  const claim = sequence(write(savedSpread, instance(spread)), write(savedRecoil, instance(recoil)),
    write(spread, f32(1)), write(recoil, f32(1)), write(active, f32(1)));
  const restore = sequence(write(spread, instance(savedSpread)), write(recoil, instance(savedRecoil)),
    write(active, f32(0)));
  const cleanup = at => {
    const undo = sequence(writeBool(zoom, false), restore);
    return sequence(skip(claimed, at + 5 + claimed.size + undo.size), undo);
  };
  const update = at => {
    const tests = [isPlayer, equipped, hip, enabled, fresh];
    const mark = writeBool(zoom, true);
    const markAt = at + tests.reduce((sum, test) => sum + 5 + test.size, 0) + claim.size;
    const aimed = markAt + mark.size + 5;
    const inactive = aimed + 5 + claimed.size + mark.size + restore.size + 5;
    const undo = cleanup(inactive);
    const done = inactive + undo.size;
    return sequence(skip(isPlayer, inactive), skip(equipped, inactive), skip(hip, aimed),
      skip(enabled, inactive), skip(fresh, markAt), claim, mark, jump(done),
      skip(claimed, done), mark, restore, jump(done), undo);
  };
  const common = ['BaseWeapon', 'GreaterEqual_FloatFloat'];
  const checks = [...common, 'BasePlayer', 'BaseCharacter', 'GetOwner', 'IsValid', 'GetCurrentWeapon',
    'EqualEqual_ObjectObject', 'Not_PreBool', 'NotEqual_IntInt', 'GetConsoleVariableIntValue'];
  for (const event of [...sync, ...release]) {
    const script = readScript(asset.file, event);
    const ret = script.statements.at(-2);
    assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');
    assert.equal(ret.address + 3, script.memory);
    assert.equal(script.statements.filter(s => s.desc.startsWith('Return(')).length, 1);
    const updating = sync.includes(event);
    const code = (updating ? update : cleanup)(ret.address);
    edits.push({ start: script.start - 8, end: script.start + script.size, bytes: concat(
      i32(script.memory + code.size, script.size + code.bytes.length),
      asset.body.subarray(script.start, ret.offset), code.bytes, asset.body.subarray(ret.offset, script.start + script.size)) });
    addDeps(asset, getExport(asset, event).record, (updating ? checks : common).map(imp), depInserts);
  }
  return rewrite(asset, { names, edits, depInserts });
}

function verifyAdsAccuracy(file, settings) {
  const meta = JSON.parse(inspect(file, '^Default__', '--meta'));
  for (const label of saved) assert(meta.Names.includes(label));
  for (const event of [...sync, ...release]) {
    const { statements } = readScript(file, event);
    const labels = new Set(statements.map(s => s.address));
    for (const s of statements.filter(s => [6, 7, 0x4c].includes(s.bytes[0]))) {
      assert(labels.has(s.bytes.readInt32LE(1)), event + ' ' + s.desc);
    }
    const [guard, off, spread, recoil, clear, ret] = statements.slice(-7);
    const target = s => s.bytes.readInt32LE(1);
    assert.match(guard.desc, /^JumpIfNot.*GreaterEqual_FloatFloat.*ModAdsHipActive@/);
    assert.equal(target(guard), ret.address);
    assert.match(off.desc, /^LetBool.*bWeaponIsFullyZoomed@BaseWeapon#.*Assignment=False/);
    assert.match(spread.desc, /^Let\(Property=\[ZoomMinSpreadMultiplier@BaseWeapon#.*ModAdsSavedZoomSpread@/);
    assert.match(recoil.desc, /^Let\(Property=\[RecoilZoomScale@BaseWeapon#.*ModAdsSavedZoomRecoil@/);
    assert.match(clear.desc, /^Let\(Property=\[ModAdsHipActive@.*FloatConst\(Value=0\)/);
    if (!sync.includes(event)) continue;
    const [player, current, hip, toggle, fresh, saveSpread, saveRecoil, neutralSpread, neutralRecoil,
      claim, mark, jumpHip, aimed, on, restoreSpread, restoreRecoil, reset, jumpAds] = statements.slice(-25, -7);
    assert.match(player.desc, /^JumpIfNot.*IsValid.*BasePlayer.*GetOwner/);
    assert.match(current.desc, /^JumpIfNot.*EqualEqual_ObjectObject.*GetCurrentWeapon.*Self/);
    assert.match(hip.desc, /^JumpIfNot.*Not_PreBool.*bIsFullyZoomed@BasePlayer#/);
    assert.match(toggle.desc, /^JumpIfNot.*NotEqual_IntInt.*GetConsoleVariableIntValue.*cheat\.AllWeaponsADS.*IntZero/);
    for (const s of [player, current, toggle]) assert.equal(target(s), guard.address);
    assert.equal(target(hip), aimed.address);
    assert.match(fresh.desc, /^JumpIfNot.*Not_PreBool.*GreaterEqual_FloatFloat.*ModAdsHipActive@/);
    assert.equal(target(fresh), mark.address);
    assert.match(saveSpread.desc, /^Let\(Property=\[ModAdsSavedZoomSpread@.*ZoomMinSpreadMultiplier@BaseWeapon#/);
    assert.match(saveRecoil.desc, /^Let\(Property=\[ModAdsSavedZoomRecoil@.*RecoilZoomScale@BaseWeapon#/);
    assert.match(neutralSpread.desc, /^Let\(Property=\[ZoomMinSpreadMultiplier@BaseWeapon#/);
    assert.match(neutralRecoil.desc, /^Let\(Property=\[RecoilZoomScale@BaseWeapon#/);
    assert.match(claim.desc, /^Let\(Property=\[ModAdsHipActive@/);
    for (const s of [neutralSpread, neutralRecoil, claim]) assert(s.bytes.subarray(-5).equals(f32(1).bytes));
    assert.match(mark.desc, /^LetBool.*bWeaponIsFullyZoomed@BaseWeapon#.*Assignment=True/);
    assert.deepEqual(aimed.bytes, guard.bytes);
    assert.deepEqual(on.bytes, mark.bytes);
    assert.deepEqual(restoreSpread.bytes, spread.bytes);
    assert.deepEqual(restoreRecoil.bytes, recoil.bytes);
    assert.deepEqual(reset.bytes, clear.bytes);
    for (const s of [jumpHip, jumpAds]) assert.equal(target(s), ret.address);
  }
}

module.exports = { patchAdsAccuracy, verifyAdsAccuracy };
