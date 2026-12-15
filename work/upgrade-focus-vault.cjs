'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { readScript, importIndex, i32, concat, op, sequence, token, f32, field, instance, letFloat, one } =
  require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, getProperty, loadAsset, replaceExport, rewrite, write } =
  require('./upgrade-cheat-persistence.cjs');

const playerPath = 'CPPFPS/Content/Blueprint/Player/PlayerBP';
const playerClass = 'PlayerBP_C';
const vaultBlendTimings = [
  ['AssaultRifle/Animations/amt_rifle_vhs_vault', 0.1, 0],
  ['MachineGun/Animations/a_mg_vault_Montage', 0.1, 0.05],
  ['Pistol/Montages/amt_pistol_mk23_vault', 0.1, 0],
  ['Revolver/Animations/a_revolver_vault_Montage', 0.1, 0],
  ['Shotgun/Animations/amt_shotgun_spas_vault', 0.1, 0.25],
  ['Sword/a_sword_vault_Montage', 0.1, 0.05],
].map(([name, blendIn, blendOut]) => ['CPPFPS/Content/Weapon/' + name, blendIn, blendOut]);
const clockFields = ['ModVaultClockOffset', 'ModVaultLastWorldTime', 'ModVaultLastAudioTime'];
const jumpOpcodes = [0x06, 0x07, 0x4c];
const call = (opcode, fn, ...args) => sequence(token(opcode), op(i32(fn), 8), ...args, token(0x16));
const self = token(0x17);
const set = (member, value) => letFloat(member, instance(member), value);

function scriptEdit(script, code) {
  return { start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(code.size, code.bytes.length), code.bytes) };
}

function addClockFields(asset, names, klass, owner) {
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  const children = i32(owner - 1, ...Array.from({ length: owner - 1 }, (_, index) => owner - 1 - index));
  const start = data.indexOf(children);
  assert(start >= 0 && data.indexOf(children, start + 1) < 0, playerClass);
  const countAt = start + children.length;
  const template = getProperty(asset, playerClass, 'FloatProperty', 'InvisLerpedWeight', 47);
  const records = clockFields.map(name => {
    assert(!names.includes(name), name);
    const record = Buffer.from(template);
    record.writeInt32LE(names.length, 8);
    record.writeBigUInt64LE(0x2000n, 28);
    names.push(name);
    return record;
  });
  data.writeInt32LE(data.readInt32LE(countAt) + records.length, countAt);
  return replaceExport(asset, playerClass, concat(data.subarray(0, countAt + 4), ...records, data.subarray(countAt + 4)));
}

function patchStart(asset, initialize) {
  const name = 'StartVaulting';
  const script = readScript(asset.file, name);
  const { statements } = script;
  const alreadyVaulting = statements[1];
  const returning = statements.at(-2);
  const end = statements.at(-1);
  assert.match(statements[0].desc, /Not_PreBool.*bIsVaulting@BaseCharacter/);
  assert.equal(alreadyVaulting.bytes[0], 0x07);
  assert.equal(alreadyVaulting.bytes.readInt32LE(1), returning.address);
  assert.equal(returning.desc, 'Return(ReturnExpression=Nothing)');
  const leapExit = one(statements, statement => statement.bytes[0] === 0x06);
  assert.equal(leapExit.bytes.readInt32LE(1), returning.address);
  const branch = Buffer.from(alreadyVaulting.bytes);
  branch.writeInt32LE(returning.address + initialize.size, 1);
  // The leap and ordinary paths meet at the old return. An ignored request
  // while the player is already vaulting must bypass the clock initialization.
  return scriptEdit(script, sequence(
    op(statements[0].bytes, alreadyVaulting.address),
    op(branch, statements[2].address - alreadyVaulting.address),
    op(asset.body.subarray(statements[2].offset, returning.offset), returning.address - statements[2].address),
    initialize, op(concat(returning.bytes, end.bytes), 3)));
}

function patchUpdate(asset, clock, offset, add) {
  const name = 'VaultUpdate';
  const script = readScript(asset.file, name);
  const { statements } = script;
  assert(!statements.some(statement => /SwitchValue\(|SkipOffsetConst\(/.test(statement.desc)), name);
  const clockReads = statements.filter(statement => /Assignment=CallMath\(StackNode=GetTimeSeconds/.test(statement.desc));
  const elapsedReads = statements.filter(statement => /StackNode=Subtract_FloatFloat.*Vault_StartTime@PlayerBP_C/.test(statement.desc));
  assert.equal(clockReads.length, 3);
  assert.equal(elapsedReads.length, 3);
  const offsets = new Map();
  let address = 0;
  const code = statements.map((statement, index) => {
    offsets.set(statement.address, address);
    const size = (statements[index + 1]?.address ?? script.memory) - statement.address;
    let expression = op(Buffer.from(statement.bytes), size);
    if (statement === clockReads[0]) expression = sequence(clock, expression);
    if (elapsedReads.includes(statement)) {
      // The assignment comprises EX_Let and two fixed-size field references.
      const headerLength = 1 + 16 + 17;
      const headerSize = 1 + 8 + 9;
      assert.equal(statement.bytes[0], 0x0f);
      assert.equal(statement.bytes[headerLength], 0x68);
      const nativeElapsed = op(statement.bytes.subarray(headerLength), size - headerSize);
      expression = sequence(op(statement.bytes.subarray(0, headerLength), headerSize), add(nativeElapsed, instance(offset)));
    }
    address += expression.size;
    return expression;
  });
  for (const [index, statement] of statements.entries()) {
    if (!jumpOpcodes.includes(statement.bytes[0])) continue;
    const destination = offsets.get(statement.bytes.readInt32LE(1));
    assert(destination !== undefined, name);
    code[index].bytes.writeInt32LE(destination, 1);
  }
  return scriptEdit(script, sequence(...code));
}

function patchWatchdog(asset, remaining, retry, eligible) {
  const script = readScript(asset.file, 'CancelVaulting');
  const [finish, returning, end] = script.statements;
  assert.equal(script.statements.length, 3);
  assert.match(finish.desc, /^LocalVirtualFunction\(VirtualFunctionName=FinishVaulting/);
  assert.equal(returning.desc, 'Return(ReturnExpression=Nothing)');
  const ret = op(returning.bytes, end.address - returning.address);
  const retryLater = sequence(retry(remaining), ret);
  const check = sequence(token(0x07), op(i32(5 + eligible.size + retryLater.size)), eligible);
  return scriptEdit(script, sequence(check, retryLater, op(finish.bytes, returning.address), ret, op(end.bytes, 1)));
}

function patchVaultClock(asset, rates) {
  const names = [...asset.meta.Names];
  const imports = [];
  const depInserts = [];
  const imp = name => importIndex(asset.meta, name);
  const klass = getExport(asset, playerClass);
  const owner = asset.layout.exports.indexOf(klass) + 1;
  const fieldsEdit = addClockFields(asset, names, klass, owner);
  const member = name => field(names.indexOf(name), owner);
  const [offset, previousWorld, previousAudio] = clockFields.map(member);
  const start = instance(member('Vault_StartTime'));
  const audioTime = ensureFunctionImport(asset, names, imports, 'GetAudioTimeSeconds', 'GetTimeSeconds');
  const math = (name, ...args) => call(0x68, imp(name), ...args);
  const add = (left, right) => math('Add_FloatFloat', left, right);
  const subtract = (left, right) => math('Subtract_FloatFloat', left, right);
  const multiply = (left, right) => math('Multiply_FloatFloat', left, right);
  const select = (on, off, condition) => math('SelectFloat', on, off, condition);
  const worldNow = math('GetTimeSeconds', self);
  const audioNow = call(0x68, audioTime, self);
  const focus = call(0x1c, imp('GetIsSlowMoActive'));
  const initialize = sequence(set(offset, f32(0)), set(previousWorld, start), set(previousAudio, audioNow));
  const playerDelta = multiply(subtract(audioNow, instance(previousAudio)), f32(rates.player));
  const worldDelta = subtract(worldNow, instance(previousWorld));
  // Keep the stock absolute world clock and add only the player's elapsed
  // time difference during Focus. The offset persists through Focus exit.
  const adjustment = select(subtract(playerDelta, worldDelta), f32(0), focus);
  const clock = sequence(set(offset, add(instance(offset), adjustment)), set(previousWorld, worldNow),
    set(previousAudio, audioNow));
  const edits = [fieldsEdit, patchStart(asset, initialize), patchUpdate(asset, clock, offset, add)];
  addDeps(asset, getExport(asset, 'StartVaulting').record, [audioTime], depInserts);
  addDeps(asset, getExport(asset, 'VaultUpdate').record,
    [...['BasePlayer', 'GetIsSlowMoActive', 'Add_FloatFloat', 'Multiply_FloatFloat', 'SelectFloat'].map(imp), audioTime],
    depInserts);

  if (rates.player < rates.world) {
    const isVaulting = instance(field(names.indexOf('bIsVaulting'), imp('BaseCharacter')));
    const remaining = subtract(instance(member('VaultForceCancelDuration')), add(subtract(worldNow, start), instance(offset)));
    const eligible = math('BooleanAND', isVaulting, math('BooleanAND',
      math('Less_FloatFloat', instance(offset), f32(0)), math('Greater_FloatFloat', remaining, f32(0))));
    const timerName = op(Buffer.from('\x1fCancelVaulting\0', 'ascii'));
    const retry = duration => math('K2_SetTimer', self, timerName,
      multiply(duration, select(f32(rates.world / rates.player), f32(1), focus)), token(0x28), f32(0), f32(0));
    // The stock world timer can arrive before the player's timeout when the
    // player is slower than the world, including after Focus ends mid-vault.
    edits.push(patchWatchdog(asset, remaining, retry, eligible));
    addDeps(asset, getExport(asset, 'CancelVaulting').record,
      ['BasePlayer', 'BaseCharacter', 'GetTimeSeconds', 'GetIsSlowMoActive', 'Add_FloatFloat', 'Subtract_FloatFloat',
        'Multiply_FloatFloat', 'SelectFloat', 'BooleanAND', 'Less_FloatFloat', 'Greater_FloatFloat', 'K2_SetTimer'].map(imp),
      depInserts);
  }
  return rewrite(asset, { names, imports, depInserts, edits });
}

function verify(scratch, rates) {
  const file = path.join(scratch, playerPath);
  const start = readScript(file, 'StartVaulting').statements;
  const update = readScript(file, 'VaultUpdate').statements;
  const cancel = readScript(file, 'CancelVaulting').statements;
  for (const statements of [start, update, cancel]) {
    for (const branch of statements.filter(statement => jumpOpcodes.includes(statement.bytes[0]))) {
      assert(statements.some(target => target.address === branch.bytes.readInt32LE(1)), branch.desc);
    }
  }
  assert.match(start.at(-5).desc, /ModVaultClockOffset@PlayerBP_C.*FloatConst\(Value=0\)/);
  assert.match(start.at(-4).desc, /ModVaultLastWorldTime@PlayerBP_C.*Vault_StartTime/);
  assert.match(start.at(-3).desc, /ModVaultLastAudioTime@PlayerBP_C.*GetAudioTimeSeconds/);
  assert.equal(start[1].bytes.readInt32LE(1), start.at(-2).address);
  const clock = one(update, statement => statement.desc.startsWith('Let(Property=[ModVaultClockOffset@PlayerBP_C'));
  assert.match(clock.desc, /GetAudioTimeSeconds.*GetTimeSeconds.*ModVaultLastWorldTime.*GetIsSlowMoActive/);
  const audioReference = start.at(-3).bytes.subarray(17, 34);
  assert(clock.bytes.includes(audioReference));
  assert(clock.bytes.includes(f32(rates.player).bytes));
  assert.equal(update.filter(statement => /StackNode=Add_FloatFloat.*Vault_StartTime.*ModVaultClockOffset/.test(statement.desc)).length, 3);
  assert.equal(cancel.some(statement => /StackNode=K2_SetTimer.*CancelVaulting/.test(statement.desc)),
    rates.player < rates.world);
}

function applyVaultClock(stock, entries, scratch, rates) {
  if (rates.world === rates.player) return;
  const current = { entries, get: name => entries.get(name) };
  const pair = patchVaultClock(loadAsset(playerPath, stock, current), rates);
  for (const [extension, bytes] of [['.uasset', pair[0]], ['.uexp', pair[1]]]) {
    entries.set(playerPath + extension, bytes);
    write(scratch, playerPath + extension, bytes);
  }
  verify(scratch, rates);
}

module.exports = { applyVaultClock, vaultBlendTimings };
