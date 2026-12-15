'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { readScript, i32, concat, op, sequence, token, field, instance, letFloat, f32 } =
  require('./upgrade-reload.cjs');
const { addDeps, getExport, getProperty, loadAsset, replaceExport, rewrite } =
  require('./upgrade-cheat-persistence.cjs');

const entry = 'CPPFPS/Content/Weapon/Shared/Projectiles/ShotgunProjectile';
const projectileClass = 'ShotgunProjectile_C';
const headingName = 'ModDiskDirection';
const event = 'ReceiveBeginPlay';
const pointer = index => op(i32(index), 8);
const call = (opcode, index, ...args) => sequence(token(opcode), pointer(index), ...args, token(0x16));
const context = (object, expression, result = op(i32(0, 0), 8)) =>
  sequence(token(0x19), object, op(i32(expression.size)), result, expression);

function applyShotgunProjectileHeading(stock, entries) {
  const asset = loadAsset(entry, stock, { entries, get: name => entries.get(name) });
  const { body, head, layout, meta } = asset;
  const names = [...meta.Names];
  const imports = [];
  const depInserts = [];
  const dependencies = new Set();
  const index = name => {
    if (!names.includes(name)) names.push(name);
    return names.indexOf(name);
  };
  const records = meta.Imports.map((_, ordinal) =>
    head.subarray(layout.importStart + 28 * ordinal, layout.importStart + 28 * (ordinal + 1)));
  const importObject = (className, outer, name) => {
    const record = i32(index('/Script/CoreUObject'), 0, index(className), 0, outer, index(name), 0);
    let ordinal = records.findIndex(existing => existing.equals(record));
    if (ordinal === -1) {
      ordinal = records.length;
      records.push(record);
      imports.push(record);
    }
    const reference = -ordinal - 1;
    dependencies.add(reference);
    return reference;
  };
  const packageIndex = name => importObject('Package', 0, name);
  const nativeClass = (name, packageName = '/Script/Engine') => importObject('Class', packageIndex(packageName), name);
  const method = (owner, name) => importObject('Function', nativeClass(owner), name);
  const math = (name, ...args) => call(0x68, method('KismetMathLibrary', name), ...args);

  const klass = getExport(asset, projectileClass);
  const klassIndex = layout.exports.indexOf(klass) + 1;
  const codeExport = getExport(asset, event);
  const functionIndex = layout.exports.indexOf(codeExport) + 1;
  const classData = Buffer.from(body.subarray(klass.offset, klass.offset + klass.size));
  const properties = i32(index('StructProperty'), 0, index('UberGraphFrame'), 0);
  const frameAt = classData.indexOf(properties);
  assert(frameAt > 4 && classData.indexOf(properties, frameAt + 1) === -1);
  assert.equal(classData.readInt32LE(frameAt - 4), 1, 'Shotgun projectile property count');
  classData.writeInt32LE(2, frameAt - 4);
  const vectorStruct = importObject('ScriptStruct', packageIndex('/Script/CoreUObject'), 'Vector');
  const vectorProperty = (name, flags) => {
    const property = getProperty(asset, projectileClass, 'StructProperty', 'UberGraphFrame', 51);
    property.writeInt32LE(index(name), 8);
    property.writeInt32LE(12, 24);
    property.writeBigUInt64LE(flags, 28);
    property.writeInt32LE(vectorStruct, 47);
    return property;
  };
  const classEdit = replaceExport(asset, projectileClass, concat(classData.subarray(0, frameAt),
    vectorProperty(headingName, 0x2000n), classData.subarray(frameAt)));
  addDeps(asset, klass.record, [vectorStruct], depInserts);

  const direction = instance(field(index(headingName), klassIndex));
  const localName = 'ModDiskLocalVelocity';
  const localField = field(index(localName), functionIndex);
  const localVelocity = sequence(token(0x00), localField);
  const movement = instance(field(index('ProjectileMovement'), nativeClass('BaseProjectile', '/Script/CPPFPS')));
  const velocityField = field(index('Velocity'), nativeClass('MovementComponent'));
  const speed = math('VSize', context(movement, instance(velocityField), velocityField));
  const forwardVelocity = math('MakeVector', speed, f32(0), f32(0));
  const turn = call(0x1c, method('Actor', 'K2_SetActorRotation'), math('MakeRotFromX', direction), token(0x27));
  const move = context(movement,
    call(0x1c, method('ProjectileMovementComponent', 'SetVelocityInLocalSpace'), localVelocity));
  const apply = sequence(letFloat(localField, localVelocity, forwardVelocity), turn, move);
  const tagged = math('Greater_FloatFloat', math('VSize', direction), f32(0.5));
  const resume = 5 + tagged.size + apply.size;
  const original = readScript(asset.file, event);
  assert(original.statements[0].desc.includes('ExecuteUbergraph_ShotgunProjectile'));
  assert.deepEqual(original.statements.map(statement => statement.bytes[0]), [0x46, 0x04, 0x53]);
  const fieldsAt = original.start - 12;
  assert.equal(body.readInt32LE(fieldsAt), 0, 'Shotgun BeginPlay local count');

  // Deferred actors have no constructed root. Apply the tagged heading now so
  // inherited BeginPlay effects, traces, and physical flight use the same ray.
  const code = sequence(token(0x07), op(i32(resume)), tagged, apply,
    op(body.subarray(original.start, original.start + original.size), original.memory));
  const scriptEdit = { start: fieldsAt, end: original.start + original.size, bytes: concat(
    i32(1), vectorProperty(localName, 0n), i32(code.size, code.bytes.length), code.bytes) };
  addDeps(asset, codeExport.record, [...dependencies], depInserts);
  const [outHead, outBody] = rewrite(asset, { names, imports, depInserts, edits: [classEdit, scriptEdit] });
  fs.writeFileSync(asset.file + '.uasset', outHead);
  fs.writeFileSync(asset.file + '.uexp', outBody);

  const { statements } = readScript(asset.file, event);
  assert.match(statements[0].desc, /^JumpIfNot.*ModDiskDirection@ShotgunProjectile_C/);
  assert.match(statements[1].desc, /^Let.*ModDiskLocalVelocity.*ProjectileMovement@BaseProjectile.*Velocity@MovementComponent/);
  assert.match(statements[2].desc, /^FinalFunction.*K2_SetActorRotation.*ModDiskDirection/);
  assert.match(statements[3].desc, /^Context.*SetVelocityInLocalSpace.*ModDiskLocalVelocity/);
  assert.equal(statements[0].bytes.readInt32LE(1), statements[4].address);
  assert.deepEqual(statements.slice(4).map(statement => statement.bytes),
    original.statements.map(statement => statement.bytes));
  entries.set(entry + '.uasset', outHead);
  entries.set(entry + '.uexp', outBody);
}

module.exports = { applyShotgunProjectileHeading };
