'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { oldWork, stockPath, baseWeaponPath, digest, inspect, i32, concat, one, op, sequence,
  token, field, instance, letFloat, f32, importIndex, readScript, readLayout, nameBytes,
  patchSlices } = require('./upgrade-reload.cjs');
const { Pak, packV3 } = require(path.join(oldWork, 'pak.js'));

const outputs = path.join(__dirname, '../outputs');
const baselinePath = path.join(outputs, 'CheatsAndRageCompletion_Reload_Accuracy_FastPump_P.pak');
const baselineHash = 'd1e5dd2c1f0e22fcead37cfff4206137a8a99f93dc984469c937eb0e6828b380';
const output = path.join(outputs, 'CheatsAndRageCompletion_Reload_FastPump_ShotgunWall72_P.pak');
const stage = path.join(__dirname, 'shotgun-wall-stage');
const headerEntry = baseWeaponPath + '.uasset';
const bodyEntry = baseWeaponPath + '.uexp';
const playerPath = 'CPPFPS/Content/Blueprint/Player/PlayerBP';
const shotgunAmmoType = 9; // EAmmoType::AMMOTYPE_Shotgun
const shotgunPath = 'CPPFPS/Content/Weapon/Shotgun/BP_Shotgun';
const equipHooks = ['BPOnEquip', 'BPOnWeaponCustomizationChanged'];
const resetHooks = ['BPOnUnEquip', 'BPOnWeaponDrop'];
const accuracyFields = ['BulletSpreadMultiplier', 'MinBulletSpread', 'MaxBulletSpread', 'SlowMoMaxBulletSpread',
  'CurrentBulletSpread', 'BulletSpreadIncreasePerBullet', 'BulletSpreadMovementAddPerSecond',
  'BulletSpreadWalking', 'FiringDecreasesBulletSpreadAmount'];
const stockSettings = { pellets: 8, spread: 1 };
const wallSettings = { pellets: 72, shotgunSpread: 2, zeroSpread: true, zeroRecoil: true };
const intConst = value => sequence(token(0x1d), op(i32(value)));
const jumpIfNot = (target, condition) => sequence(token(0x07), op(i32(target)), condition);
const invokeMath = (meta, name, ...args) => sequence(token(0x68), op(i32(importIndex(meta, name)), 8), ...args, token(0x16));

function writeEntry(root, name, bytes) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}

const callsStock = statement => statement.desc.startsWith('LocalFinalFunction(StackNode=ExecuteUbergraph_BaseWeaponBP');
const legacyShotgunGuard = statement => /^JumpIfNot.*Not_PreBool.*NotEqual_ByteByte.*WeaponID@BaseWeaponBP_C.*ByteConst\(Value=3\)/.test(statement.desc);
const shotgunGuard = statement => /^JumpIfNot.*Not_PreBool.*NotEqual_ByteByte.*AmmoType@BaseWeapon.*ByteConst\(Value=9\)/.test(statement.desc);
const isFloatWrite = (statement, name, value) => statement.desc.startsWith(`Let(Property=[${name}@BaseWeapon#-81]`) &&
  statement.desc.endsWith(`Assignment=FloatConst(Value=${value}))`);
const isPelletWrite = (statement, count) => statement.desc.startsWith('Let(Property=[BulletCount@BaseWeapon#-81]') &&
  statement.desc.endsWith(`Assignment=IntConst(Value=${count}))`);

function rewriteScripts(head, body, meta, layout, scripts, addedNames) {
  const edits = [];
  const dependencyEdits = [];
  for (const { name, source, code, references = [] } of scripts) {
    edits.push({ start: source.start - 8, end: source.start + source.size,
      bytes: concat(i32(code.size, code.bytes.length), code.bytes) });
    const { record } = one(layout.exports, entry => meta.Names[entry.record.readInt32LE(16)] === name);
    const start = record.readInt32LE(84);
    const before = record.readInt32LE(88);
    const count = record.readInt32LE(92);
    assert(start >= 0);
    const at = 4 * (start + before + count);
    const existing = Array.from({ length: count }, (_, i) => head.readInt32LE(layout.preloadStart + 4 * (start + before + i)));
    const extra = references.map(dependency => importIndex(meta, dependency)).filter(index => !existing.includes(index));
    if (extra.length) dependencyEdits.push({ start: at, end: at, bytes: i32(...extra) });
    record.writeInt32LE(count + extra.length, 92);
  }
  const patchedBody = patchSlices(body, edits);
  const preload = patchSlices(head.subarray(layout.preloadStart), dependencyEdits);
  const newNames = concat(...addedNames.map(nameBytes));
  const headerSize = layout.preloadStart + newNames.length + preload.length;
  const delta = e => e.bytes.length - (e.end - e.start);
  for (const { record, offset, size } of layout.exports) {
    const depStart = record.readInt32LE(84);
    if (depStart >= 0) {
      const shift = dependencyEdits.filter(e => e.start <= depStart * 4).reduce((n, e) => n + e.bytes.length / 4, 0);
      record.writeInt32LE(depStart + shift, 84);
    }
    const shift = edits.filter(e => e.end <= offset).reduce((sum, e) => sum + delta(e), 0);
    const growth = edits.filter(e => e.start >= offset && e.end <= offset + size).reduce((sum, e) => sum + delta(e), 0);
    record.writeBigInt64LE(BigInt(size + growth), 28);
    record.writeBigInt64LE(BigInt(headerSize + offset + shift), 36);
    if (!growth) assert(body.subarray(offset, offset + size).equals(patchedBody.subarray(offset + shift, offset + shift + size)));
  }
  const summary = Buffer.from(head.subarray(0, layout.nameStart));
  summary.writeInt32LE(headerSize, 24);
  for (const at of [41, 117]) summary.writeInt32LE(meta.Names.length + addedNames.length, at);
  for (const at of [61, 69, 73, 165, 189]) summary.writeInt32LE(summary.readInt32LE(at) + newNames.length, at);
  summary.writeBigInt64LE(BigInt(headerSize + patchedBody.length - 4), 169);
  summary.writeInt32LE(preload.length / 4, 185);
  const patchedHead = concat(summary, head.subarray(layout.nameStart, layout.importStart), newNames,
    head.subarray(layout.importStart, layout.exportStart), ...layout.exports.map(e => e.record),
    head.subarray(layout.exportStart + meta.ExportCount * 104, layout.preloadStart), preload);
  assert.equal(patchedHead.length, headerSize);
  return [patchedHead, patchedBody];
}

function accuracySections(statements) {
  const owner = statements[0];
  const resume = one(statements, callsStock);
  const shotgun = one(statements, legacyShotgunGuard);
  assert.match(owner.desc, /^JumpIfNot.*IsValid.*BasePlayer.*GetOwner/);
  assert.equal(owner.bytes.readUInt32LE(1), resume.address);
  assert.equal(shotgun.bytes.readUInt32LE(1), resume.address);
  const accuracy = statements.slice(1, 1 + accuracyFields.length);
  for (const [i, name] of accuracyFields.entries()) assert(isFloatWrite(accuracy[i], name, 0), name);
  const recoil = statements.slice(1 + accuracyFields.length, statements.indexOf(shotgun));
  assert(isFloatWrite(recoil[0], 'RecoilMultiplier', 0));
  assert(recoil.every(s => /^Let(?:Obj)?\(.*Recoil/.test(s.desc)));
  return { owner, resume, shotgun, accuracy, recoil };
}

function patchWeaponHooks(head, body, source, settings) {
  const meta = JSON.parse(inspect(source, '^Default__', '--meta'));
  const layout = readLayout(head, body, meta);
  assert(!meta.Names.includes('BulletCount'));
  const names = [...new Set([...meta.Names, 'BulletCount', 'AmmoType'])];
  const baseWeapon = importIndex(meta, 'BaseWeapon');
  const letProperty = (name, value) => {
    const member = field(names.indexOf(name), baseWeapon);
    // EX_Let copies a typed property, including the int32 pellet count.
    return letFloat(member, instance(member), value);
  };
  const notShotgun = invokeMath(meta, 'NotEqual_ByteByte', instance(field(names.indexOf('AmmoType'), baseWeapon)),
    sequence(token(0x24), token(shotgunAmmoType)));
  const isShotgun = invokeMath(meta, 'Not_PreBool', notShotgun);
  const matchingCount = invokeMath(meta, 'EqualEqual_IntInt',
    instance(field(names.indexOf('BulletCount'), baseWeapon)), intConst(settings.pellets));
  // A stock SPAS also has eight pellets. Include the actual spread assignment as a second check in that case.
  const willReset = settings.pellets !== stockSettings.pellets ? matchingCount : invokeMath(meta, 'BooleanAND',
    matchingCount, invokeMath(meta, 'EqualEqual_FloatFloat', instance(field(names.indexOf('BulletSpreadMultiplier'), baseWeapon)),
      f32(settings.shotgunSpread)));
  const retarget = (statement, target) => {
    const bytes = Buffer.from(statement.bytes);
    assert.equal(bytes[0], 0x07);
    bytes.writeUInt32LE(target, 1);
    return bytes;
  };

  const scripts = [];
  for (const hook of [...equipHooks, ...resetHooks]) {
    const original = readScript(source, hook);
    const { memory, statements } = original;
    const resume = one(statements, callsStock);
    const reset = resetHooks.includes(hook);
    const drop = hook === 'BPOnWeaponDrop';
    const shotgun = drop ? null : one(statements, legacyShotgunGuard);
    if (shotgun) {
      assert.equal(shotgun.bytes.readUInt32LE(1), resume.address);
      assert.equal(shotgun.bytes.length, jumpIfNot(resume.address, isShotgun).bytes.length);
    } else assert.equal(resume.address, 0);
    if (!reset) {
      const { owner, accuracy, recoil } = accuracySections(statements);
      const skipSpread = settings.zeroSpread ? jumpIfNot(recoil[0].address + 5 + notShotgun.size, notShotgun) : null;
      const shift = (skipSpread?.size ?? 0)
        - (settings.zeroSpread ? 0 : recoil[0].address - accuracy[0].address)
        - (settings.zeroRecoil ? 0 : shotgun.address - recoil[0].address);
      // The equipped weapon must have its configured pellet count before the first native shot.
      const writes = sequence(letProperty('BulletCount', intConst(settings.pellets)),
        letProperty('BulletSpreadMultiplier', f32(settings.shotgunSpread)));
      const shiftedResume = resume.address + shift + writes.size;
      const parts = [retarget(owner, shiftedResume)];
      if (settings.zeroSpread) parts.push(skipSpread.bytes, ...accuracy.map(s => s.bytes));
      if (settings.zeroRecoil) parts.push(...recoil.map(s => s.bytes));
      const resumeIndex = statements.indexOf(resume);
      const shotgunIndex = statements.indexOf(shotgun);
      parts.push(jumpIfNot(shiftedResume, isShotgun).bytes, ...statements.slice(shotgunIndex + 1, resumeIndex).map(s => s.bytes),
        writes.bytes, ...statements.slice(resumeIndex).map(s => s.bytes));
      scripts.push({ name: hook, source: original, code: op(concat(...parts), memory + shift + writes.size) });
      continue;
    }

    const writes = sequence(letProperty('BulletCount', intConst(stockSettings.pellets)),
      letProperty('BulletSpreadMultiplier', f32(stockSettings.spread)));
    const resetSize = 5 + willReset.size + writes.size;
    const extraGuardSize = drop ? 5 + isShotgun.size : 0;
    const shiftedResume = resume.address + resetSize + extraGuardSize;
    const condition = jumpIfNot(shiftedResume, willReset);
    const beforeResume = drop ? jumpIfNot(shiftedResume, isShotgun).bytes : concat(
      ...statements.slice(0, statements.indexOf(resume)).map(s => s === shotgun ? jumpIfNot(shiftedResume, isShotgun).bytes : s.bytes));
    const bytes = concat(beforeResume, condition.bytes, writes.bytes,
      ...statements.slice(statements.indexOf(resume)).map(s => s.bytes));
    const references = ['BaseWeapon', 'EqualEqual_IntInt'];
    if (drop) references.push('Not_PreBool', 'NotEqual_ByteByte');
    if (settings.pellets === stockSettings.pellets) references.push('BooleanAND', 'EqualEqual_FloatFloat');
    scripts.push({ name: hook, source: original, code: op(bytes, memory + resetSize + extraGuardSize), references });
  }
  return rewriteScripts(head, body, meta, layout, scripts, names.slice(meta.Names.length));
}

function verifyWeaponHooks(source, result, settings) {
  for (const hook of [...equipHooks, ...resetHooks]) {
    const before = readScript(source, hook).statements;
    const after = readScript(result, hook).statements;
    const reset = resetHooks.includes(hook);
    const drop = hook === 'BPOnWeaponDrop';
    const resume = one(after, callsStock);
    const shotgun = one(after, shotgunGuard);
    const resumeIndex = after.indexOf(resume);
    assert.equal(shotgun.bytes.readUInt32LE(1), resume.address);
    if (reset) {
      assert.equal(after.indexOf(shotgun), 0);
      const guard = after[resumeIndex - 3];
      assert.match(guard.desc, new RegExp(`^JumpIfNot.*EqualEqual_IntInt.*BulletCount@BaseWeapon.*IntConst\\(Value=${settings.pellets}\\)`));
      if (settings.pellets === stockSettings.pellets) {
        assert.match(guard.desc, /BooleanAND.*EqualEqual_FloatFloat.*BulletSpreadMultiplier@BaseWeapon/);
        assert.equal(guard.bytes.at(-7), 0x1e);
        assert.equal(guard.bytes.readFloatLE(guard.bytes.length - 6), Math.fround(settings.shotgunSpread));
      }
      assert.equal(guard.bytes.readUInt32LE(1), resume.address);
      assert(isPelletWrite(after[resumeIndex - 2], stockSettings.pellets));
      assert(isFloatWrite(after[resumeIndex - 1], 'BulletSpreadMultiplier', stockSettings.spread));
    } else {
      assert.match(after[0].desc, /^JumpIfNot.*IsValid.*BasePlayer.*GetOwner/);
      assert.equal(after[0].bytes.readUInt32LE(1), resume.address);
      assert(isPelletWrite(after[resumeIndex - 2], settings.pellets));
      const spread = after[resumeIndex - 1];
      assert.match(spread.desc, /^Let\(Property=\[BulletSpreadMultiplier@BaseWeapon.*FloatConst/);
      assert.equal(spread.bytes.readFloatLE(spread.bytes.length - 4), Math.fround(settings.shotgunSpread));
      const resultRecoil = settings.zeroRecoil ? one(after, s => isFloatWrite(s, 'RecoilMultiplier', 0)) : null;
      if (settings.zeroSpread) {
        const skip = after[1];
        assert.match(skip.desc, /^JumpIfNot\(BooleanExpression=CallMath\(StackNode=NotEqual_ByteByte.*AmmoType@BaseWeapon.*ByteConst\(Value=9\)/);
        const next = resultRecoil ?? shotgun;
        assert.equal(skip.bytes.readUInt32LE(1), next.address);
        assert.equal(after.indexOf(next) - 2, accuracyFields.length);
      }
    }
    // Apart from branch targets, stock statements and enabled options survive unchanged.
    const withoutNewStatements = after.filter((s, i) => reset ? !(drop && i === 0) &&
      (i < resumeIndex - 3 || i >= resumeIndex) :
      (i < resumeIndex - 2 || i >= resumeIndex) && (!settings.zeroSpread || i !== 1));
    const wanted = new Set(before);
    if (!reset) {
      const { accuracy, recoil } = accuracySections(before);
      if (!settings.zeroSpread) accuracy.forEach(s => wanted.delete(s));
      if (!settings.zeroRecoil) recoil.forEach(s => wanted.delete(s));
    }
    const stockStatement = s => {
      if (shotgunGuard(s) || legacyShotgunGuard(s)) return 'shotgun guard';
      return s.bytes[0] === 0x07 ? s.bytes.subarray(5) : s.bytes;
    };
    assert.deepEqual(withoutNewStatements.map(stockStatement), [...wanted].map(stockStatement));
  }
}

const playerHook = 'BPOnWeaponFired';

function patchPlayerHook(head, body, source, settings) {
  const meta = JSON.parse(inspect(source, '^Default__', '--meta'));
  const layout = readLayout(head, body, meta);
  const script = readScript(source, playerHook);
  const [eventParameter] = script.statements;
  assert.equal(script.statements.length, 4);
  assert.match(eventParameter.desc, /^LetValueOnPersistentFrame.*LocalVariable\(Variable=\[Weapon@BPOnWeaponFired#13\]/);
  const weapon = op(eventParameter.bytes.subarray(17), 9);
  assert.equal(weapon.bytes[0], 0x00);
  assert.equal(weapon.bytes.readInt32LE(1), 1);
  assert.equal(meta.Names[weapon.bytes.readInt32LE(5)], 'Weapon');
  assert.equal(weapon.bytes.readInt32LE(13), 13);

  const baseWeapon = importIndex(meta, 'BaseWeapon');
  const names = [...new Set([...meta.Names, 'BulletCount', 'BulletSpreadMultiplier', 'AmmoType'])];
  const isValid = invokeMath(meta, 'IsValid', weapon);
  const context = (object, result, expression) => sequence(token(0x19), object, op(i32(expression.size)), result, expression);
  const ammo = field(names.indexOf('AmmoType'), baseWeapon);
  const isShotgun = invokeMath(meta, 'EqualEqual_ByteByte', context(weapon, ammo, instance(ammo)),
    sequence(token(0x24), token(shotgunAmmoType)));
  const noResult = op(i32(0, 0), 8);
  const write = (name, value) => {
    const member = field(names.indexOf(name), baseWeapon);
    return context(weapon, noResult, letFloat(member, instance(member), value));
  };
  const writes = sequence(write('BulletCount', intConst(settings.pellets)),
    write('BulletSpreadMultiplier', f32(settings.shotgunSpread)));
  const resume = 5 + isValid.size + 5 + isShotgun.size + writes.size;
  const prefix = sequence(jumpIfNot(resume, isValid), jumpIfNot(resume, isShotgun), writes);
  assert.equal(prefix.size, resume);
  const original = body.subarray(script.start, script.start + script.size);
  const code = sequence(prefix, op(original, script.memory));
  return rewriteScripts(head, body, meta, layout, [{ name: playerHook, source: script, code,
    references: ['BaseWeapon', 'IsValid', 'EqualEqual_ByteByte'] }], names.slice(meta.Names.length));
}

function verifyPlayerHook(source, result, settings) {
  const original = readScript(source, playerHook).statements;
  const after = readScript(result, playerHook).statements;
  const [valid, shotgun, pellets, spread, stock] = after;
  assert.match(valid.desc, /^JumpIfNot.*IsValid.*LocalVariable\(Variable=\[Weapon@BPOnWeaponFired#13\]/);
  assert.match(shotgun.desc, /^JumpIfNot.*EqualEqual_ByteByte.*Context.*AmmoType@BaseWeapon.*ByteConst\(Value=9\)/);
  for (const guard of [valid, shotgun]) assert.equal(guard.bytes.readUInt32LE(1), stock.address);
  for (const write of [pellets, spread]) assert.match(write.desc, /^Context\(ObjectExpression=LocalVariable\(Variable=\[Weapon@BPOnWeaponFired#13\]/);
  assert.match(pellets.desc, new RegExp(`Let\\(Property=\\[BulletCount@BaseWeapon#-197\\].*IntConst\\(Value=${settings.pellets}\\)`));
  assert.match(spread.desc, /Let\(Property=\[BulletSpreadMultiplier@BaseWeapon#-197\].*FloatConst\(Value=.*\)/);
  assert.equal(spread.bytes.at(-5), 0x1e);
  assert.equal(spread.bytes.readFloatLE(spread.bytes.length - 4), Math.fround(settings.shotgunSpread));
  assert.deepEqual(after.slice(4).map(s => s.bytes), original.map(s => s.bytes));
}

function applyShotgunWall(stock, entries, stage, options = {}) {
  const settings = { ...wallSettings, ...options };
  assert(Number.isSafeInteger(settings.pellets) && settings.pellets > 0 && settings.pellets <= 128);
  assert(Number.isFinite(settings.shotgunSpread) && settings.shotgunSpread >= 0 && settings.shotgunSpread <= 8);
  assert.equal(typeof settings.zeroSpread, 'boolean');
  assert.equal(typeof settings.zeroRecoil, 'boolean');
  const before = path.join(stage, 'before');
  for (const name of [headerEntry, bodyEntry]) writeEntry(before, name, entries.get(name));
  const source = path.join(before, baseWeaponPath);
  const [head, body] = patchWeaponHooks(entries.get(headerEntry), entries.get(bodyEntry), source, settings);
  entries.set(headerEntry, head);
  entries.set(bodyEntry, body);
  const playerEntries = [playerPath + '.uasset', playerPath + '.uexp'];
  assert(playerEntries.every(name => !entries.has(name)));
  const [playerHead, playerBody] = playerEntries.map(name => {
    const bytes = stock.get(name);
    writeEntry(before, name, bytes);
    return bytes;
  });
  const playerSource = path.join(before, playerPath);
  const player = patchPlayerHook(playerHead, playerBody, playerSource, settings);
  for (const [i, name] of playerEntries.entries()) entries.set(name, player[i]);

  const tree = path.join(stage, 'verify');
  for (const name of [headerEntry, bodyEntry, ...playerEntries, shotgunPath + '.uasset', shotgunPath + '.uexp']) {
    writeEntry(tree, name, entries.get(name) ?? stock.get(name));
  }
  verifyWeaponHooks(source, path.join(tree, baseWeaponPath), settings);
  verifyPlayerHook(playerSource, path.join(tree, playerPath), settings);
  const shotgun = inspect(path.join(tree, shotgunPath), '^Default__BP_Shotgun_C$', '--properties');
  assert.match(shotgun, /^  BulletCount: 8 \(IntProperty\)$/m);
  assert.match(shotgun, /^  Damage: 35 \(FloatProperty\)$/m);
  assert.match(shotgun, /^  NPCBulletSpread: 4 \(FloatProperty\)$/m);
  return playerEntries;
}

function build() {
  assert.equal(digest(baselinePath), baselineHash);
  const baseline = new Pak(baselinePath);
  const stock = new Pak(stockPath);
  try {
    const entries = new Map([...baseline.entries.keys()].map(name => [name, baseline.get(name)]));
    const playerEntries = applyShotgunWall(stock, entries, stage);

    const tree = path.join(stage, 'verify');
    for (const [name, bytes] of entries) writeEntry(tree, name, bytes);
    const candidate = path.join(stage, path.basename(output));
    packV3(candidate, entries);
    console.log(inspect(candidate, '--verify-pak', tree, String(entries.size)).trim());
    const packed = new Pak(candidate);
    try {
      assert.equal(packed.entries.size, baseline.entries.size + playerEntries.length);
      const changed = new Set([headerEntry, bodyEntry]);
      for (const [name, bytes] of entries) {
        assert(packed.get(name).equals(bytes), name);
        if (baseline.entries.has(name)) assert.equal(!baseline.get(name).equals(bytes), changed.has(name), name);
      }
      console.log('Unchanged FastPump entries:', baseline.entries.size - changed.size);
    } finally {
      packed.close();
    }
    fs.copyFileSync(candidate, output);
    console.log('SHA-256:', digest(output));
  } finally {
    stock.close();
    baseline.close();
  }
}

module.exports = { applyShotgunWall, shotgunAmmoType };

if (require.main === module) build();
