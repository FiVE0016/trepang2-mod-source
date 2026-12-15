'use strict';

const assert = require('node:assert/strict');
const { concat, i32, importIndex } = require('./upgrade-reload.cjs');
const { getExport } = require('./upgrade-cheat-persistence.cjs');

const autoRifle = 'CPPFPS/Content/Weapon/AutoRifle/BP_AutoRifle';
const targetDamage = 25;

function patchAutoRifleTaserDamage(asset) {
  const { offset, size } = getExport(asset, 'Default__BP_AutoRifle_C');
  const defaults = asset.body.subarray(offset, offset + size);
  const index = name => {
    const result = asset.meta.Names.indexOf(name);
    assert(result >= 0, name);
    return result;
  };
  const tag = (property, type) => concat(i32(index(property), 0, index(type), 0, 4, 0), Buffer.from([0]));
  const object = (property, className) =>
    concat(tag(property, 'ObjectProperty'), i32(importIndex(asset.meta, className)));
  const unique = (data, signature, label) => {
    const at = data.indexOf(signature);
    assert(at >= 0 && data.indexOf(signature, at + 1) < 0, label);
    return at;
  };

  const base = tag('Damage', 'FloatProperty');
  const baseDamage = defaults.readFloatLE(unique(defaults, base, 'AutoRifle base damage') + base.length);
  assert.equal(baseDamage, 16);

  // In this customization option the unlock field precedes its damage multiplier
  // and projectile override. Both object references identify the Taser option.
  const unlock = object('UnlockReq', 'WCU_MachineGun_Taser_C');
  const projectile = object('OverrideProjectileClass', 'TaserProjectile_C');
  const optionStart = unique(defaults, unlock, 'AutoRifle Taser unlock') + unlock.length;
  const optionEnd = unique(defaults, projectile, 'AutoRifle Taser projectile');
  assert(optionStart < optionEnd);
  const multiplier = tag('DamageMultiplier', 'FloatProperty');
  const at = optionStart + unique(defaults.subarray(optionStart, optionEnd), multiplier, 'AutoRifle Taser multiplier') +
    multiplier.length;
  assert.equal(defaults.readFloatLE(at), Math.fround(0.1));
  const body = Buffer.from(asset.body);
  body.writeFloatLE(targetDamage / baseDamage, offset + at);
  assert.equal(body.readFloatLE(offset + at) * baseDamage, targetDamage);
  return [asset.head, body];
}

module.exports = { autoRifle, patchAutoRifleTaserDamage };
