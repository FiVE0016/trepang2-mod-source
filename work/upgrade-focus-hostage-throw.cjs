'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, letFloat, one, op, readScript, sequence, token } =
  require('./upgrade-reload.cjs');
const { addDeps, getExport } = require('./upgrade-cheat-persistence.cjs');

function call(opcode, method, ...args) {
  return sequence(token(opcode), op(i32(method), 8), ...args, token(0x16));
}

function replaceContextFloat(original, contextAt, trailing, replacement) {
  const argAt = original.bytes.length - trailing.length;
  // Both contexts have a single serialized 17-byte object expression.
  const skipAt = contextAt + 18;
  assert.equal(original.bytes[contextAt], 0x19);
  assert(original.bytes.subarray(argAt).equals(trailing));
  const growth = replacement.size - f32(1).size;
  original.bytes.writeInt32LE(original.bytes.readInt32LE(skipAt) + growth, skipAt);
  return op(concat(original.bytes.subarray(0, argAt), replacement.bytes, original.bytes.subarray(argAt + 5)),
    original.size + growth);
}

function patchHostageThrowTime(asset, rates, depInserts) {
  const event = 'BPOnStartThrowHostage';
  const script = readScript(asset.file, event);
  const { statements } = script;
  const imp = name => importIndex(asset.meta, name);
  const fast = rates.compensation;
  const focus = call(0x1c, imp('GetIsSlowMoActive'));
  const select = (active, idle) => call(0x68, imp('SelectFloat'), f32(active), f32(idle), focus);
  const rate = select(fast, 1);
  const directMontages = statements.filter(s => s.desc.includes('@BPOnStartThrowHostage') &&
    s.desc.includes('FinalFunction(StackNode=Montage_Play'));
  assert.equal(directMontages.length, 2, event);
  const montageArgs = sequence(f32(1), token(0x24), token(0), f32(0), token(0x27), token(0x16)).bytes;
  const stopWeapon = one(statements, s => s.desc.includes('FinalFunction(StackNode=StopWeaponAnimationAll'));
  const stopArgs = sequence(f32(0.2), token(0x28), token(0x16)).bytes;
  const weaponRate = one(statements, s => s.desc.includes('StackNode=Divide_FloatFloat') &&
    s.desc.includes('GetPlayerSlowMoSpeedupFactor_ReturnValue'));
  const ret = statements.at(-2);
  assert.match(ret.desc, /^Return\(ReturnExpression=LocalOutVariable\(Variable=\[ReturnValue@BPOnStartThrowHostage/);
  const fn = getExport(asset, event);
  const owner = asset.layout.exports.indexOf(fn) + 1;
  const member = field(asset.meta.Names.indexOf('ReturnValue'), owner);
  const result = sequence(token(0x48), member);
  // Both native throw paths pass this result to their world-clock release timer
  // without the normal timer compensation. Their cooldown and fuse are separate.
  const duration = letFloat(member, result, call(0x68, imp('Divide_FloatFloat'), result, rate));

  const changes = statements.map((statement, index) => {
    assert(!/ComputedJump|SwitchValue|SkipOffsetConst/.test(statement.desc), event);
    const end = statements[index + 1]?.address ?? script.memory;
    const original = op(Buffer.from(statement.bytes), end - statement.address);
    if (directMontages.includes(statement)) return replaceContextFloat(original, 34, montageArgs, rate);
    if (statement === stopWeapon) return replaceContextFloat(original, 0, stopArgs, select(0.2 / fast, 0.2));
    if (statement === weaponRate) {
      // PlayWeaponAnimation already multiplies by the player speedup internally.
      const literal = f32(1).bytes;
      const offset = original.bytes.indexOf(literal);
      assert(offset >= 0 && original.bytes.lastIndexOf(literal) === offset);
      f32(fast).bytes.copy(original.bytes, offset);
    }
    return statement === ret ? sequence(duration, original) : original;
  });
  const targets = new Map();
  let address = 0;
  for (const [index, statement] of statements.entries()) {
    targets.set(statement.address, address);
    address += changes[index].size;
  }
  for (const change of changes) {
    if (![0x06, 0x07, 0x4c].includes(change.bytes[0])) continue;
    const target = targets.get(change.bytes.readInt32LE(1));
    assert(target !== undefined, event);
    change.bytes.writeInt32LE(target, 1);
  }
  addDeps(asset, fn.record, ['GetIsSlowMoActive', 'SelectFloat', 'Divide_FloatFloat'].map(imp), depInserts);
  const code = sequence(...changes);
  return { start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(code.size, code.bytes.length), code.bytes) };
}

module.exports = { patchHostageThrowTime };
