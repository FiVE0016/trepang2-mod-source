'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { baseWeaponPath, i32, concat, op, sequence, token, field, instance, letFloat,
  f32, importIndex, playerExpressions, readScript } = require('./upgrade-reload.cjs');
const { addDeps, getExport, getProperty, loadAsset, replaceExport, rewrite, write } = require('./upgrade-cheat-persistence.cjs');
const { patchMontages } = require('./pump-anim/patch-pump-montages.cjs');

const namesForMelee = new Set(['Melee', 'Melee_Impact']);
// Native re-equip locks input for EquipDuration / 1.2 minus 0.2 seconds.
const equipDurationFloor = 0.30;
// The montage-based path also subtracts 0.2 after 1.2x re-equip and 2x Focus playback.
const equipMontageFloor = 0.60;

function firstPersonAssets(stock) {
  const source = fs.readFileSync(path.join(__dirname, 'assets', 'stock-animations.txt'), 'utf8');
  const equip = new Set();
  const unequip = new Set();
  const melee = new Set(['a_player_kick_Montage', 'a_player_kick_02_Montage', 'a_player_dropkick_Montage']);
  let role;
  for (const line of source.split(/\r?\n/)) {
    if (!line.startsWith('  ')) role = line.match(/^(\w+) = StructProperty/)?.[1];
    for (const [, name] of line.matchAll(/FPP_(?:Character|Weapon)=-\d+:([^\s]+)/g)) {
      if (role === 'Equip' || role === 'Equip_Hostage') equip.add(name);
      if (role === 'Unequip') unequip.add(name);
      if (namesForMelee.has(role) || /dropkick/i.test(name)) melee.add(name);
    }
  }
  const switching = new Set([...equip, ...unequip]);
  const paths = new Map();
  for (const entry of stock.entries.keys()) {
    if (!entry.endsWith('.uasset')) continue;
    const name = path.posix.basename(entry, '.uasset');
    if (!switching.has(name) && !melee.has(name)) continue;
    if (name === 'a_mk23_melee_hit_02' && !entry.includes('/Montages/')) continue;
    assert(!paths.has(name), name);
    paths.set(name, entry.slice(0, -7));
  }
  const resolve = names => [...names].map(name => {
    assert(paths.has(name), name);
    return paths.get(name);
  });
  assert(switching.size >= 30 && melee.size >= 30);
  assert.equal(switching.size, equip.size + unequip.size);
  assert([...switching].every(name => !melee.has(name)));
  return { equip: resolve(equip), unequip: resolve(unequip), melee: resolve(melee) };
}

function patchWeapon(asset, settings) {
  const names = [...asset.meta.Names];
  const imp = name => importIndex(asset.meta, name);
  const pointer = index => op(i32(index), 8);
  const math = (name, ...args) => sequence(token(0x68), pointer(imp(name)), ...args, token(0x16));
  const { isPlayer } = playerExpressions(imp);
  const set = (member, value) => letFloat(member, instance(member), value);
  const positive = member => math('GreaterEqual_FloatFloat', instance(member), f32(0.000001));
  const guard = (address, condition, actions) => sequence(token(0x07),
    op(i32(address + 5 + condition.size + actions.size)), condition, actions);
  const edits = [];
  const depInserts = [];
  const owner = getExport(asset, 'BaseWeaponBP_C');
  const ownerIndex = asset.layout.exports.indexOf(owner) + 1;
  const variables = [];
  if (settings.weaponSwitchSpeed !== 1) variables.push(['EquipDuration', settings.weaponSwitchSpeed, equipDurationFloor]);
  if (settings.meleeSpeed !== 1) variables.push(['MeleeDelay', settings.meleeSpeed], ['MeleeCooldown', settings.meleeSpeed]);
  const nameIndex = name => {
    if (!names.includes(name)) names.push(name);
    return names.indexOf(name);
  };

  const classData = Buffer.from(asset.body.subarray(owner.offset, owner.offset + owner.size));
  const template = getProperty(asset, 'BaseWeaponBP_C', 'FloatProperty', 'SpeedUpRateModulated', 47);
  const children = i32(115, ...Array.from({ length: 114 }, (_, index) => 114 - index), asset.meta.ExportCount);
  const childrenStart = classData.indexOf(children);
  assert(childrenStart >= 0, 'BaseWeaponBP child exports');
  const fieldsStart = childrenStart + children.length;
  assert.equal(classData.readInt32LE(fieldsStart), 113);
  const fields = variables.map(([name, speed, floor]) => {
    const savedName = nameIndex('ModPrevious' + name);
    const definition = Buffer.from(template);
    definition.writeInt32LE(savedName, 8);
    definition.writeBigUInt64LE(0x2000n, 28);
    return { definition, saved: field(savedName, ownerIndex), member: field(nameIndex(name), imp('BaseWeapon')), speed, floor };
  });
  classData.writeInt32LE(113 + fields.length, fieldsStart);
  edits.push(replaceExport(asset, 'BaseWeaponBP_C', concat(classData.subarray(0, fieldsStart + 4),
    ...fields.map(f => f.definition), classData.subarray(fieldsStart + 4))));

  const editScript = (name, script, code, refs) => {
    edits.push({ start: script.start - 8, end: script.start + script.size,
      bytes: concat(i32(code.size, code.bytes.length), code.bytes) });
    addDeps(asset, getExport(asset, name).record, refs.map(imp), depInserts);
  };

  for (const name of ['BPOnEquip', 'BPOnUnEquip', 'BPOnWeaponDrop']) {
    const script = readScript(asset.file, name);
    const ret = script.statements.at(-2);
    const end = script.statements.at(-1);
    const original = script.statements.slice(0, -2);
    assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');
    for (const s of original.filter(s => [0x06, 0x07, 0x4c].includes(s.bytes[0]))) {
      assert(s.bytes.readUInt32LE(1) <= ret.address, name);
    }
    const equip = name === 'BPOnEquip';
    const bodyStart = ret.address + (equip ? 5 + isPlayer.size : 0);
    let address = bodyStart;
    const blocks = fields.map(({ member, saved, speed, floor }) => {
      // Restore before another equip so repeated equips cannot compound the multiplier.
      const restore = guard(address, positive(saved), sequence(set(member, instance(saved)), set(saved, f32(0))));
      address += restore.size;
      if (!equip) return restore;
      const scaled = math('Multiply_FloatFloat', instance(saved), f32(1 / speed));
      const duration = floor ? math('FClamp', scaled, f32(floor), f32(999999)) : scaled;
      const apply = guard(address, positive(member), sequence(set(saved, instance(member)), set(member, duration)));
      address += apply.size;
      return sequence(restore, apply);
    });
    const entry = equip ? op(concat(Buffer.from([0x07]), i32(address), isPlayer.bytes), 5 + isPlayer.size) : op(Buffer.alloc(0));
    editScript(name, script, sequence(op(concat(...original.map(s => s.bytes)), ret.address), entry, ...blocks,
      op(concat(ret.bytes, end.bytes), 3)), ['BaseWeapon', 'GreaterEqual_FloatFloat',
      ...(equip ? ['BasePlayer', 'GetOwner', 'IsValid', 'Multiply_FloatFloat'] : []),
      ...(equip && settings.weaponSwitchSpeed !== 1 ? ['FClamp'] : [])]);
  }
  return rewrite(asset, { names, edits, depInserts });
}

function applyWeaponSpeed(stock, entries, scratch, settings) {
  if (settings.weaponSwitchSpeed === 1 && settings.meleeSpeed === 1) return;
  const asset = loadAsset(baseWeaponPath, stock, { entries, get: name => entries.get(name) });
  const [head, body] = patchWeapon(asset, settings);
  const tree = path.join(scratch, 'weapon-speed');
  for (const [extension, bytes] of [['.uasset', head], ['.uexp', body]]) {
    const entry = baseWeaponPath + extension;
    entries.set(entry, bytes);
    write(tree, entry, bytes);
  }
  for (const name of ['BPOnEquip', 'BPOnUnEquip', 'BPOnWeaponDrop', 'UnequipAnimation']) {
    const { statements } = readScript(path.join(tree, baseWeaponPath), name);
    for (const s of statements.filter(s => s.bytes[0] === 0x07)) {
      assert(statements.some(target => target.address === s.bytes.readUInt32LE(1)), name);
    }
    const patched = statements.map(s => s.desc).join('\n');
    if (name === 'UnequipAnimation') assert(patched.includes('FloatConst(Value=0.1)') && !patched.includes('SelectFloat'));
    else {
      assert.equal(patched.includes('ModPreviousEquipDuration'), settings.weaponSwitchSpeed !== 1);
      assert.equal(patched.includes('ModPreviousMeleeDelay'), settings.meleeSpeed !== 1);
      assert.equal(patched.includes('ModPreviousMeleeCooldown'), settings.meleeSpeed !== 1);
      if (name === 'BPOnEquip' && settings.weaponSwitchSpeed !== 1) {
        const apply = statements.find(s => /Let\(Property=\[EquipDuration@.*Assignment=CallMath\(StackNode=FClamp#/.test(s.desc));
        assert(apply?.bytes.includes(f32(equipDurationFloor).bytes), 'Re-equip fire lock must have a positive delay');
      }
    }
  }
  const { equip, unequip, melee } = firstPersonAssets(stock);
  patchMontages(stock, entries, path.join(tree, 'equip'), equip, settings.weaponSwitchSpeed, equipMontageFloor);
  patchMontages(stock, entries, path.join(tree, 'unequip'), unequip, settings.weaponSwitchSpeed);
  patchMontages(stock, entries, path.join(tree, 'melee'), melee, settings.meleeSpeed);
}

module.exports = { applyWeaponSpeed };
