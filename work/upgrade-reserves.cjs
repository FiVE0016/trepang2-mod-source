'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { concat, field, i32, importIndex, inspect, instance, letFloat, op, playerExpressions,
  readScript, sequence, token } = require('./upgrade-reload.cjs');
const { addDeps, getExport, rewrite } = require('./upgrade-cheat-persistence.cjs');

const reserveLimit = 999;

// Build 15205727. Only classes with finite, reloadable reserves. Subclasses
// without their own MaxAmmo inherit the cap. The plasma rifle uses only its
// current clip, and the sword, tools and developer pistol use infinite ammo.
const reserves = [
  ['Blueprint/Brandon/Weapons/MP40/BP_MP40', 192],
  ['Weapon/AirSupport/BP_Proto_AirStrikeGun', 20],
  ['Weapon/AssaultRifle/BP_AssaultRifle', 90],
  ['Weapon/AutoRifle/BP_AutoRifle', 200],
  ['Weapon/Crossbow/BP_Crossbow', 18],
  ['Weapon/DMR/BP_DMR', 30],
  ['Weapon/GrenadeLauncher/BP_GrenadeLauncher', 12],
  ['Weapon/HeavySniper/BP_HeavySniper', 15],
  ['Weapon/LMG/BP_LMG', 200],
  ['Weapon/Pistol/BP_Pistol', 65],
  ['Weapon/Revolver/BP_Revolver', 30],
  ['Weapon/Shotgun/BP_Shotgun', 24],
  ['Weapon/SMG/BP_SMG', 200],
  ['Weapon/TestWeapons/RocketLauncher', 5],
].map(([name, stock]) => ({ asset: 'CPPFPS/Content/' + name, defaults: 'Default__' + path.basename(name) + '_C', stock }));

function applyReserves(entries, load) {
  for (const { asset, defaults, stock } of reserves) {
    // Read the result of all earlier patches, including the dual minigun.
    const source = load(asset);
    const { offset, size } = getExport(source, defaults);
    const data = source.body.subarray(offset, offset + size);
    const name = key => {
      const index = source.meta.Names.indexOf(key);
      assert(index >= 0, asset + ' ' + key);
      return i32(index, 0);
    };
    // One scalar IntProperty, array index 0, no property GUID. In particular,
    // do not change MaxAmmoToDrop, CurrentAmmo, InitialAmmo or AmmoPerClip.
    const tag = concat(name('MaxAmmo'), name('IntProperty'), i32(4, 0), Buffer.from([0]));
    const pos = data.indexOf(tag);
    assert(pos >= 0 && pos === data.lastIndexOf(tag), asset);
    const value = pos + tag.length;
    assert.equal(data.readInt32LE(value), stock, asset);
    const body = Buffer.from(source.body);
    body.writeInt32LE(reserveLimit, offset + value);
    entries.set(asset + '.uasset', source.head);
    entries.set(asset + '.uexp', body);
  }
}

function verifyReserves(tree) {
  for (const { asset, defaults } of reserves) {
    const report = inspect(path.join(tree, asset), '^' + defaults + '$', '--properties');
    const max = report.match(/^  MaxAmmo: (\d+) \(IntProperty\)$/m);
    assert(max && Number(max[1]) === reserveLimit, asset);
    assert.doesNotMatch(report, /^  (?:bCanBeReloaded: False|bInfiniteAmmo: True|bBottomlessClip: True) /m);
  }
}

// This build computes pickup space as MaxAmmo + AmmoPerClip -
// CurrentAmmoInClip - CurrentAmmo. Loaded rounds include both hands.
// Adjust the cap on the player's instance so pickup space always equals
// max(0, 999 - reserve). The engine can temporarily park the second
// magazine in reserve during a hostage grab. Do not discard those rounds.
const events = ['BPOnWeaponPickup', 'BPOnEquip', 'BPOnWeaponCustomizationChanged',
  'BPOnFireWeapon', 'BPOnMagazineRefilled', 'BPOnStartDualWield', 'ReceiveTick'];
const drop = 'BPOnWeaponDrop';
const int = n => sequence(token(0x1d), op(i32(n)));
const skip = (test, end) => sequence(token(7), op(i32(end)), test);

function patchReservePickup(asset) {
  const names = [...asset.meta.Names], edits = [], depInserts = [];
  const imp = name => importIndex(asset.meta, name);
  const member = name => {
    if (!names.includes(name)) names.push(name);
    return field(names.indexOf(name), imp('BaseWeapon'));
  };
  const math = (name, ...args) => sequence(token(0x68), op(i32(imp(name)), 8), ...args, token(0x16));
  const cap = member('MaxAmmo'), limit = int(reserveLimit);
  const balance = instance(member('CurrentAmmo'));
  const set = value => letFloat(cap, instance(cap), value); // EX_Let uses the destination IntProperty.
  // 420 is the largest unmodified MaxAmmo (the infinite developer pistol).
  // Even with an empty 200-round magazine our adjusted value is at least 799.
  const eligible = math('GreaterEqual_IntInt', instance(cap), int(421));
  const player = playerExpressions(imp).isPlayer;
  const full = math('GreaterEqual_IntInt', balance, limit);
  const loaded = instance(member('CurrentAmmoInClip')), size = instance(member('AmmoPerClip'));
  const adjusted = value => set(math('Add_IntInt', value, math('Subtract_IntInt', loaded, size)));
  const normal = adjusted(limit), parked = adjusted(balance);
  for (const event of [...events, drop]) {
    const script = readScript(asset.file, event);
    const ret = script.statements.at(-2);
    assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');
    assert.equal(script.statements.filter(s => s.bytes[0] === 4).length, 1);
    const deps = ['BaseWeapon', 'GreaterEqual_IntInt'];
    const start = ret.address + 5 + eligible.size;
    let code;
    if (event === drop) {
      const restore = set(limit);
      code = sequence(skip(eligible, start + restore.size), restore);
    } else {
      const fallback = start + 5 + player.size + 5 + full.size + parked.size + 5;
      const end = fallback + normal.size;
      code = sequence(skip(eligible, end), skip(player, end), skip(full, fallback),
        parked, token(6), op(i32(end)), normal);
      deps.push('GetOwner', 'BasePlayer', 'IsValid', 'Add_IntInt', 'Subtract_IntInt');
    }
    edits.push({ start: script.start - 8, end: script.start + script.size, bytes: concat(
      i32(script.memory + code.size, script.size + code.bytes.length),
      asset.body.subarray(script.start, ret.offset), code.bytes, asset.body.subarray(ret.offset, script.start + script.size)) });
    addDeps(asset, getExport(asset, event).record, deps.map(imp), depInserts);
  }
  return rewrite(asset, { names, edits, depInserts });
}

function verifyReservePickup(file) {
  for (const event of [...events, drop]) {
    const { statements } = readScript(file, event);
    const i = statements.findIndex(s => /^JumpIfNot.*GreaterEqual_IntInt.*MaxAmmo@BaseWeapon#/.test(s.desc));
    assert(i >= 0, event);
    const code = statements.slice(i);
    const target = n => code[n].bytes.readInt32LE(1);
    assert.match(code[0].desc, /IntConst\(Value=421\)/);
    assert.equal(target(0), code[event === drop ? 2 : 6].address);
    const writes = statements.filter(s => /^Let\(Property=\[MaxAmmo@BaseWeapon#/.test(s.desc));
    assert.equal(writes.length, event === drop ? 1 : 2);
    if (event === drop) {
      assert.match(code[1].desc, /Assignment=IntConst\(Value=999\)/);
      continue;
    }
    assert.match(code[1].desc, /^JumpIfNot.*IsValid.*BasePlayer.*GetOwner/);
    assert.match(code[2].desc, /^JumpIfNot.*GreaterEqual_IntInt.*CurrentAmmo@BaseWeapon#.*IntConst\(Value=999\)/);
    assert.equal(target(1), code[6].address);
    assert.equal(target(2), code[5].address);
    assert.equal(target(4), code[6].address);
    assert.match(code[3].desc, /^Let.*MaxAmmo@.*Add_IntInt.*CurrentAmmo@/);
    assert.match(code[5].desc, /^Let.*MaxAmmo@.*Add_IntInt.*IntConst\(Value=999\)/);
    for (const write of writes) assert.match(write.desc, /Subtract_IntInt.*CurrentAmmoInClip@.*AmmoPerClip@/);
  }
}

module.exports = { reserveLimit, applyReserves, verifyReserves, patchReservePickup, verifyReservePickup };
