'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { baseWeaponPath, inspect, readScript, i32, concat, op, sequence, token, field, instance, letFloat, f32,
  importIndex } = require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, getProperty, loadAsset, replaceExport, rewrite } =
  require('./upgrade-cheat-persistence.cjs');

const { shotgunAmmoType } = require('./upgrade-shotgun-wall.cjs');
const { applyShotgunProjectileHeading } = require('./upgrade-shotgun-projectile-heading.cjs');

const weaponClass = 'BaseWeaponBP_C';
const pelletIndexName = 'ModDiskPelletIndex';
const projectileEvent = 'BPOnSpawnedBullet';
const fireEvent = 'BPOnFireWeapon';
const falloffProperty = 'bUseDistanceDamageFallOff';
const goldenAngle = Math.PI * (3 - Math.sqrt(5));
const shotgunProjectilePackage = '/Game/Weapon/Shared/Projectiles/ShotgunProjectile';
const shotgunProjectileClass = 'ShotgunProjectile_C';
const diskDirection = 'ModDiskDirection';
const pelletGravity = 'ProjectileGravityScale';
const projectileAssets = 'CPPFPS/Content/Weapon/Shared/Projectiles/';

function readVectorSpeeds(stock, overlay) {
  // BP_SMG (KRISS Vector) uses RifleProjectile, derived from BaseBulletProjectileBP.
  const rifle = loadAsset(projectileAssets + 'RifleProjectile', stock, overlay);
  const movement = inspect(rifle.file, '^ProjectileComp$', '--properties');
  const getFloat = (report, property) => {
    const match = report.match(new RegExp(`^  ${property}: (.*?) \\(FloatProperty\\)$`, 'm'));
    return match && Number(match[1]);
  };
  const initialSpeed = getFloat(movement, 'InitialSpeed');
  const maxSpeed = getFloat(movement, 'MaxSpeed');
  const rifleDefaults = inspect(rifle.file, '^Default__RifleProjectile_C$', '--properties');
  const focusScale = getFloat(rifleDefaults, 'PlayerSlowMoProjectileSpeedScale') ?? (() => {
    const parent = loadAsset(projectileAssets + 'BaseBulletProjectileBP', stock, overlay);
    return getFloat(inspect(parent.file, '^Default__BaseBulletProjectileBP_C$', '--properties'),
      'PlayerSlowMoProjectileSpeedScale');
  })();
  assert([initialSpeed, maxSpeed, focusScale].every(value => Number.isFinite(value) && value > 0));
  return { initialSpeed, maxSpeed, focusSpeed: maxSpeed * focusScale };
}

const pointer = index => op(i32(index), 8);
const call = (opcode, index, ...args) => sequence(token(opcode), pointer(index), ...args, token(0x16));
const context = (object, code, result = op(i32(0, 0), 8)) =>
  sequence(token(0x19), object, op(i32(code.size)), result, code);
const unless = (target, condition) => sequence(token(0x07), op(i32(target)), condition);
const guard = (address, condition, body) => sequence(unless(address + 5 + condition.size + body.size, condition), body);

function editScript(script, code) {
  return { start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(code.size, code.bytes.length), code.bytes) };
}

function addPelletIndex(asset, names) {
  const klass = getExport(asset, weaponClass);
  const classIndex = asset.layout.exports.indexOf(klass) + 1;
  const reload = asset.layout.exports.indexOf(getExport(asset, 'OnTryStartReload')) + 1;
  const children = i32(classIndex, ...Array.from({ length: classIndex - 1 }, (_, i) => classIndex - 1 - i), reload);
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  const at = data.indexOf(children);
  assert(at >= 0 && data.indexOf(children, at + 1) < 0, 'BaseWeaponBP child functions');
  const properties = at + children.length;
  const index = getProperty(asset, weaponClass, 'FloatProperty', 'SpeedUpRateModulated', 47);
  index.writeInt32LE(names.indexOf(pelletIndexName), 8);
  index.writeBigUInt64LE(0x2000n, 28); // Transient. Every weapon instance starts at pellet zero.
  data.writeInt32LE(data.readInt32LE(properties) + 1, properties);
  return replaceExport(asset, weaponClass, concat(data.subarray(0, properties + 4), index, data.subarray(properties + 4)));
}

function patchBallistics(asset, settings, vectorSpeeds) {
  const names = [...asset.meta.Names];
  const imports = [];
  const depInserts = [];
  const edits = [];
  const name = value => {
    if (!names.includes(value)) names.push(value);
    return names.indexOf(value);
  };
  const imp = value => importIndex(asset.meta, value);
  const classIndex = asset.layout.exports.indexOf(getExport(asset, weaponClass)) + 1;
  const projectileExport = getExport(asset, projectileEvent);
  const projectileIndex = asset.layout.exports.indexOf(projectileExport) + 1;
  const projectile = sequence(token(0x00), field(name('Projectile'), projectileIndex));
  const native = (index, ...args) => call(0x1c, index, ...args);
  const math = (index, ...args) => call(0x68, index, ...args);
  const dependencies = new Set();
  const uses = value => {
    const index = imp(value);
    dependencies.add(index);
    return index;
  };
  const importFunction = (value, template) => {
    const index = ensureFunctionImport(asset, names, imports, value, template);
    dependencies.add(index);
    return index;
  };

  const importFrom = (template, value, outer) => {
    if (asset.meta.Imports.includes(value)) return uses(value);
    const at = asset.layout.importStart + (-imp(template) - 1) * 28;
    const record = Buffer.from(asset.head.subarray(at, at + 28));
    record.writeInt32LE(name(value), 20);
    if (outer !== undefined) record.writeInt32LE(outer, 16);
    imports.push(record);
    const ref = -asset.meta.Imports.length - imports.length;
    dependencies.add(ref);
    return ref;
  };

  const playerOwner = sequence(token(0x2e), pointer(uses('BasePlayer')), native(uses('GetOwner')));
  const valid = uses('IsValid');
  const playerOnly = math(valid, playerOwner);
  const validProjectile = math(valid, projectile);
  const body = [];

  if (settings.playerNoDistanceFalloff) {
    const falloff = field(name(falloffProperty), uses('BaseProjectile'));
    // The native spawn path has already copied the originating weapon's settings.
    // Override this bullet's flag without modifying the weapon, projectile class, or damage values.
    body.push(sequence(token(0x14), context(projectile, instance(falloff), falloff), token(0x28)));
  }

  const baseWeapon = uses('BaseWeapon');
  const isShotgun = math(uses('Not_PreBool'), math(uses('NotEqual_ByteByte'),
    instance(field(name('AmmoType'), baseWeapon)), sequence(token(0x24), token(shotgunAmmoType))));
  const packageRef = importFrom('/Game/Weapon/ThrowingKnife/Cheat_ThrowingKnifeProjectile', shotgunProjectilePackage);
  const classRef = importFrom('Cheat_ThrowingKnifeProjectile_C', shotgunProjectileClass, packageRef);
  const shotgunPellet = sequence(token(0x2e), pointer(classRef), projectile);
  const movementClass = importFrom('Actor', 'ProjectileMovementComponent', uses('/Script/Engine'));
  const mover = field(name('ProjectileMovement'), uses('BaseProjectile'));
  const movement = context(shotgunPellet, instance(mover), mover);
  const gravity = field(name(pelletGravity), movementClass);
  // The same movement component is already configured by native SpawnBullets.
  // Only change this player-fired standard or incendiary pellet instance.
  const pelletEdits = [letFloat(gravity, context(movement, instance(gravity), gravity), f32(0))];
  const firedInFocus = sequence(token(0x00), field(name('bSlowMoActive'), projectileIndex));
  const selectSpeed = normal => math(uses('SelectFloat'), f32(vectorSpeeds.focusSpeed), f32(normal), firedInFocus);
  // The native Focus branch multiplies MaxSpeed and assigns it to both fields.
  // Do the same here with the Vector's values, independent of time dilation.
  for (const [property, normal] of [['InitialSpeed', vectorSpeeds.initialSpeed], ['MaxSpeed', vectorSpeeds.maxSpeed]]) {
    const member = field(name(property), movementClass);
    pelletEdits.push(letFloat(member, context(movement, instance(member), member), selectSpeed(normal)));
  }

  if (settings.shotgunDisk) {
    const modIndex = field(name(pelletIndexName), classIndex);
    edits.push(addPelletIndex(asset, names));
    const mathImport = value => importFunction(value, 'MakeVector');
    const mul = uses('Multiply_FloatFloat');
    const add = uses('Add_FloatFloat');
    const sqrt = mathImport('Sqrt');
    const cos = mathImport('Cos');
    const sin = mathImport('Sin');
    const rotate = mathImport('GreaterGreater_VectorRotator');
    const differentRotation = mathImport('NotEqual_RotatorRotator');
    const shootAngles = importFunction('GetShootAngles', 'GetShootLocation');

    const index = instance(modIndex);
    const phase = math(mul, index, f32(goldenAngle));
    const radius = math(mul, math(sqrt, math(mul, index, f32(1 / Math.max(1, settings.pellets - 1)))),
      f32(settings.shotgunDiskDiameter / 50));
    const localDirection = math(uses('MakeVector'), f32(1),
      math(mul, radius, math(cos, phase)), math(mul, radius, math(sin, phase)));

    // Use the same firing axis as native SpawnBullets, including scripted rotation overrides.
    // Rotating (1, x, y) places the ray on a plane perpendicular to that axis, even when aiming up or down.
    const override = instance(field(name('OverrideProjectileSpawnRot'), baseWeapon));
    const zeroRotation = sequence(token(0x22), op(i32(0, 0, 0)));
    const hasOverride = math(differentRotation, override, zeroRotation, f32(0.0001));
    const aim = math(uses('SelectRotator'), override, native(shootAngles), hasOverride);
    const direction = math(rotate, localDirection, aim);
    const diskMember = field(name(diskDirection), classRef);
    // Deferred spawning reapplies the stored spawn transform. Pass the direction to BeginPlay instead.
    const setDirection = letFloat(diskMember, context(shotgunPellet, instance(diskMember), diskMember), direction);

    const nextIndex = math(add, index, f32(1));
    const atEnd = math(uses('GreaterEqual_FloatFloat'), nextIndex, f32(settings.pellets));
    const increment = letFloat(modIndex, index, math(uses('SelectFloat'), f32(0), nextIndex, atEnd));
    pelletEdits.push(setDirection, increment);

    // Native BPOnFireWeapon runs after SpawnBullets. Reset even if an individual spawn failed.
    const fired = readScript(asset.file, fireEvent);
    const ret = fired.statements.at(-2);
    assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');
    const reset = guard(ret.address, isShotgun, letFloat(modIndex, index, f32(0)));
    edits.push(editScript(fired, sequence(
      op(asset.body.subarray(fired.start, ret.offset), ret.address), reset,
      op(asset.body.subarray(ret.offset, fired.start + fired.size), fired.memory - ret.address))));
    addDeps(asset, getExport(asset, fireEvent).record,
      [baseWeapon, imp('Not_PreBool'), imp('NotEqual_ByteByte')], depInserts);
  }

  const shotgunStart = 5 + playerOnly.size + 5 + validProjectile.size + sequence(...body).size;
  body.push(guard(shotgunStart, isShotgun,
    guard(shotgunStart + 5 + isShotgun.size, math(valid, shotgunPellet), sequence(...pelletEdits))));

  const original = readScript(asset.file, projectileEvent);
  assert.deepEqual(original.statements.map(statement => statement.bytes[0]), [0x64, 0x64, 0x64, 0x64, 0x46, 0x04, 0x53]);
  const writes = sequence(...body);
  const target = 5 + playerOnly.size + 5 + validProjectile.size + writes.size;
  const prefix = sequence(unless(target, playerOnly), unless(target, validProjectile), writes);
  edits.push(editScript(original, sequence(prefix,
    op(asset.body.subarray(original.start, original.start + original.size), original.memory))));
  addDeps(asset, projectileExport.record, [...dependencies], depInserts);
  return rewrite(asset, { names, edits, imports, depInserts });
}

function applyPlayerBallistics(stock, entries, settings) {
  const overlay = { entries, get: entry => entries.get(entry) };
  const vectorSpeeds = readVectorSpeeds(stock, overlay);
  const asset = loadAsset(baseWeaponPath, stock, overlay);
  const [head, body] = patchBallistics(asset, settings, vectorSpeeds);
  entries.set(baseWeaponPath + '.uasset', head);
  entries.set(baseWeaponPath + '.uexp', body);
  if (settings.shotgunDisk) applyShotgunProjectileHeading(stock, entries);
}

function verifyBallistics(tree, settings) {
  const file = path.join(tree, baseWeaponPath);
  const { statements } = readScript(file, projectileEvent);
  const resume = statements.find(statement => statement.desc.startsWith('LetValueOnPersistentFrame'));
  const [playerGuard, validGuard] = statements;
  assert.match(playerGuard.desc, /^JumpIfNot.*IsValid.*BasePlayer.*GetOwner/);
  assert.match(validGuard.desc, /^JumpIfNot.*IsValid.*Projectile@BPOnSpawnedBullet/);
  assert.equal(playerGuard.bytes.readInt32LE(1), resume.address);
  assert.equal(validGuard.bytes.readInt32LE(1), resume.address);

  const writeFalloff = statements.find(statement => statement.desc.includes(falloffProperty));
  assert.equal(Boolean(writeFalloff), settings.playerNoDistanceFalloff);
  if (writeFalloff) assert.match(writeFalloff.desc, /^LetBool.*bUseDistanceDamageFallOff@BaseProjectile.*False/);

  const gravityWrite = statements.find(statement => statement.desc.startsWith('Let(') &&
    statement.desc.includes(pelletGravity));
  assert.match(gravityWrite.desc, /^Let.*ProjectileGravityScale@ProjectileMovementComponent.*ProjectileMovement@BaseProjectile.*FloatConst\(Value=0\)/);
  const gravityIndex = statements.indexOf(gravityWrite);
  const projectileGuard = statements[gravityIndex - 1];
  assert.match(projectileGuard.desc, /^JumpIfNot.*IsValid.*DynamicCast.*Projectile@BPOnSpawnedBullet/);
  assert.equal(projectileGuard.bytes.readInt32LE(1), resume.address);
  const shotgunGuard = statements[gravityIndex - 2];
  assert.match(shotgunGuard.desc, /^JumpIfNot.*AmmoType@BaseWeapon.*ByteConst\(Value=9\)/);
  assert.equal(shotgunGuard.bytes.readInt32LE(1), resume.address);
  assert.match(statements[gravityIndex + 1].desc,
    /^Let\(Property=\[InitialSpeed@ProjectileMovementComponent.*ProjectileMovement@BaseProjectile.*SelectFloat.*bSlowMoActive@BPOnSpawnedBullet/);
  assert.match(statements[gravityIndex + 2].desc,
    /^Let\(Property=\[MaxSpeed@ProjectileMovementComponent.*ProjectileMovement@BaseProjectile.*SelectFloat.*bSlowMoActive@BPOnSpawnedBullet/);

  const shootDisk = statements.find(statement => statement.desc.startsWith('Let(') && statement.desc.includes(diskDirection));
  assert.equal(Boolean(shootDisk), settings.shotgunDisk);
  if (shootDisk) {
    assert.match(shootDisk.desc, /^Let.*ModDiskDirection@.*Projectile@BPOnSpawnedBullet.*GreaterGreater_VectorRotator/);
    assert.equal(statements.indexOf(shootDisk), gravityIndex + 3);
    const { statements: fired } = readScript(file, fireEvent);
    assert.match(fired.at(-3).desc, /^Let.*ModDiskPelletIndex@BaseWeaponBP_C.*FloatConst\(Value=0\)/);
  }
}

module.exports = { applyPlayerBallistics, verifyBallistics };
