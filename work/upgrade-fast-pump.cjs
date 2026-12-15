'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { oldWork, stockPath, baseWeaponPath, inspect, digest, i32, readScript, readLayout,
  concat, one, op, sequence, token, nameBytes, field, instance, letFloat, f32, importIndex, patchSlices,
} = require('./upgrade-reload.cjs');
const { patchPumpMontages } = require('./pump-anim/patch-pump-montages.cjs');
const { Pak, packV3 } = require(path.join(oldWork, 'pak.js'));

const outputDir = path.join(__dirname, '../outputs');
const baselinePath = path.join(outputDir, 'CheatsAndRageCompletion_Reload_Accuracy_P.pak');
const baselineHash = 'c6331f7110ced546319e12b03d70d10476406020528ca91d1430bc5285fe3536';
const output = path.join(outputDir, 'CheatsAndRageCompletion_Reload_Accuracy_FastPump_P.pak');
const scratch = path.join(__dirname, 'fast-pump-stage');
const shotgun = 'CPPFPS/Content/Weapon/Shotgun/BP_Shotgun';
const weaponEnum = 'CPPFPS/Content/Blueprint/Brandon/WeaponsEnum';
const reloadHook = 'OnTryStartReload';
const reloadFields = ['ShotgunReload_ShellInsertAnimation', 'ShotgunReload_FinishAnimation',
  'ShotgunReload_FinishEmptyAnimation'];
const oldNormalDuration = 0.25;
const oldFocusDuration = 0.70;
const pumpDelays = new Map([
  ['FireRate', 0.65], ['HostageFireRate', 1.5],
  ['CasingSpawnDelay', 0.2], ['CasingSpawnDelayHostage', 0.75],
]);

function stageEntry(root, name, bytes) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}

function stageOriginal(stock, entries, asset, scratch) {
  const root = path.join(scratch, 'before');
  for (const extension of ['.uasset', '.uexp']) {
    const name = asset + extension;
    stageEntry(root, name, entries.get(name) ?? stock.get(name));
  }
  return path.join(root, asset);
}

function patchReloadRates(entries, source, normalReloadSpeed, focusReloadSpeed, focusAnimationRate) {
  const script = readScript(source, reloadHook);
  const statements = script.statements;
  const focus = statements.filter(s => s.desc.includes('ReloadDurationMultiplier@BaseWeapon') &&
    s.desc.includes('ModPreviousReloadDuration@BaseWeaponBP_C') &&
    s.desc.includes(`FloatConst(Value=${oldFocusDuration})`));
  assert.equal(focus.length, 1);
  const statement = focus[0];
  const index = statements.indexOf(statement);
  const previous = statements[index - 1];
  assert.match(previous.desc, /^JumpIfNot.*GetIsSlowMoActive/);
  const normal = statements.find(s => s.address === previous.bytes.readUInt32LE(1));
  assert.match(normal.desc, /FloatConst\(Value=0\.25\)/);

  const entry = baseWeaponPath + '.uexp';
  const body = Buffer.from(entries.get(entry));
  const edits = new Map();
  for (const [setting, oldDuration, newDuration] of [
    [normal, oldNormalDuration, 1 / normalReloadSpeed],
    [statement, oldFocusDuration, focusAnimationRate / focusReloadSpeed],
  ]) {
    const floatOpcodeAt = setting.bytes.length - 6;
    assert.equal(setting.bytes[floatOpcodeAt], 0x1e);
    assert.equal(setting.bytes.readFloatLE(floatOpcodeAt + 1), Math.fround(oldDuration));
    assert.equal(setting.bytes.at(-1), 0x16);
    assert.deepEqual(body.subarray(setting.offset, setting.offset + setting.bytes.length), setting.bytes);
    const valueOffset = floatOpcodeAt + 1;
    body.writeFloatLE(newDuration, setting.offset + valueOffset);
    edits.set(statements.indexOf(setting), { valueOffset, newDuration });
  }
  entries.set(entry, body);
  return { edits, previousStatements: statements };
}

function verifyReloadRates(source, result, change) {
  const after = readScript(result, reloadHook).statements;
  assert.equal(after.length, change.previousStatements.length);
  for (const [i, previous] of change.previousStatements.entries()) {
    const next = after[i];
    assert.equal(next.address, previous.address);
    assert.equal(next.offset - after[0].offset, previous.offset - change.previousStatements[0].offset);
    const expected = Buffer.from(previous.bytes);
    const edit = change.edits.get(i);
    if (edit) {
      assert.match(next.desc, /ReloadDurationMultiplier@BaseWeapon/);
      expected.writeFloatLE(edit.newDuration, edit.valueOffset);
    }
    assert.deepEqual(next.bytes, expected);
  }
  for (const name of reloadFields) {
    const before = readScript(source, name).statements;
    assert(before.some(s => /Divide_FloatFloat.*ModPreviousReloadDuration.*ModAppliedReloadDuration/.test(s.desc)), name);
    const comparable = statements => statements.map(({ address, desc, bytes }) => ({ address, desc, bytes }));
    assert.deepEqual(comparable(readScript(result, name).statements), comparable(before), name);
  }
  console.log('Reload duration factors:', ...[...change.edits.values()].map(edit => edit.newDuration), '(normal, Focus)');
}

function shotgunId(stock, source, scratch) {
  const properties = inspect(source, '^Default__BP_Shotgun_C$', '--properties');
  for (const [name, value] of pumpDelays) assert(properties.includes(`  ${name}: ${value} (FloatProperty)`), name);
  const name = properties.match(/^  WeaponID: (WeaponsEnum::NewEnumerator\d+) \(ByteProperty\)$/m)[1];
  const root = path.join(scratch, 'enum');
  for (const suffix of ['.uasset', '.uexp']) stageEntry(root, weaponEnum + suffix, stock.get(weaponEnum + suffix));
  const enumFile = path.join(root, weaponEnum);
  const { Names, ExportCount } = JSON.parse(inspect(enumFile, '^WeaponsEnum$', '--meta'));
  const body = fs.readFileSync(enumFile + '.uexp');
  assert.equal(ExportCount, 1);
  const lastName = concat(i32(Names.indexOf('WeaponsEnum::WeaponsEnum_MAX'), 0));
  const last = body.length - 4 - 1 - 16;
  assert.deepEqual(body.subarray(last, last + lastName.length), lastName);
  const count = Number(body.readBigInt64LE(last + 8)) + 1;
  const start = last - (count - 1) * 16;
  assert.equal(body.readInt32LE(start - 4), count);
  for (let i = 0; i < count; i++) {
    const at = start + i * 16;
    assert.equal(body.readInt32LE(at + 4), 0);
    assert.equal(Number(body.readBigInt64LE(at + 8)), i);
    if (Names[body.readInt32LE(at)] === name) return i;
  }
  throw new Error('Cannot resolve shotgun WeaponID');
}

const pumpHooks = ['BPOnEquip', 'BPOnWeaponCustomizationChanged', 'BPOnUnEquip'];

function patchPlayerPump(entries, source, id, pumpMultiplier) {
  const headPath = baseWeaponPath + '.uasset';
  const bodyPath = baseWeaponPath + '.uexp';
  const head = entries.get(headPath);
  const body = entries.get(bodyPath);
  const meta = JSON.parse(inspect(source, '^Default__', '--meta'));
  const layout = readLayout(head, body, meta);
  const imp = name => importIndex(meta, name);
  const classIndex = 115;
  assert.equal(meta.Names[layout.exports[classIndex - 1].record.readInt32LE(16)], 'BaseWeaponBP_C');
  const newNames = [...pumpDelays.keys()].filter(name => !meta.Names.includes(name));
  const nameBlock = concat(...newNames.map(nameBytes));
  const names = [...meta.Names, ...newNames];
  const getField = (name, owner) => {
    assert(names.includes(name), name);
    return field(names.indexOf(name), owner);
  };
  const math = (name, ...args) => sequence(token(0x68), op(i32(imp(name)), 8), ...args, token(0x16));
  const isShotgun = math('Not_PreBool', math('NotEqual_ByteByte', instance(getField('WeaponID', classIndex)),
    sequence(token(0x24), token(id))));
  const jumpIfNot = (dest, expr) => sequence(token(0x07), op(i32(dest)), expr);
  const writeDelays = scale => sequence(...[...pumpDelays].map(([name, value]) => {
    const owner = name.startsWith('Casing') ? classIndex : imp('BaseWeapon');
    const f = getField(name, owner);
    return letFloat(f, instance(f), f32(value * scale));
  }));

  const edits = [];
  const dependencyEdits = [];
  for (const hook of pumpHooks) {
    const { record } = one(layout.exports, entry => meta.Names[entry.record.readInt32LE(16)] === hook);
    const script = readScript(source, hook);
    const stockCall = one(script.statements, s => s.desc.startsWith('LocalFinalFunction(StackNode=ExecuteUbergraph_BaseWeaponBP'));
    const point = script.statements.indexOf(stockCall);
    const originalPrefix = script.statements.slice(0, point).map(s => Buffer.from(s.bytes));
    const unEquip = hook === 'BPOnUnEquip';
    const writes = writeDelays(unEquip ? 1 : 1 / pumpMultiplier);
    const resume = stockCall.address + jumpIfNot(0, isShotgun).size + writes.size;
    if (unEquip) {
      assert.equal(point, 0);
    } else {
      assert.match(script.statements[0].desc, /^JumpIfNot.*IsValid.*BasePlayer.*GetOwner/);
      assert.equal(originalPrefix[0].readInt32LE(1), stockCall.address);
      originalPrefix[0].writeInt32LE(resume, 1);
    }
    const branch = jumpIfNot(resume, isShotgun);
    const bytes = concat(...originalPrefix, branch.bytes, writes.bytes, ...script.statements.slice(point).map(s => s.bytes));
    edits.push({ start: script.start - 8, end: script.start + script.size,
      bytes: concat(i32(script.memory + branch.size + writes.size, bytes.length), bytes) });

    const start = record.readInt32LE(84);
    const before = record.readInt32LE(88);
    const count = record.readInt32LE(92);
    assert(start >= 0);
    const at = 4 * (start + before + count);
    const existing = Array.from({ length: count }, (_, i) => head.readInt32LE(layout.preloadStart + 4 * (start + before + i)));
    const extra = ['BaseWeapon', 'Not_PreBool', 'NotEqual_ByteByte'].map(imp).filter(index => !existing.includes(index));
    if (extra.length) dependencyEdits.push({ start: at, end: at, bytes: i32(...extra) });
    record.writeInt32LE(count + extra.length, 92);
  }

  const patchedBody = patchSlices(body, edits);
  const preload = patchSlices(head.subarray(layout.preloadStart), dependencyEdits);
  const headSize = layout.preloadStart + nameBlock.length + preload.length;
  for (const { record, offset, size } of layout.exports) {
    const oldDep = record.readInt32LE(84);
    if (oldDep >= 0) {
      const shift = dependencyEdits.filter(e => e.start <= oldDep * 4).reduce((sum, e) => sum + e.bytes.length / 4, 0);
      record.writeInt32LE(oldDep + shift, 84);
    }
    const shift = edits.filter(e => e.end <= offset).reduce((sum, e) => sum + e.bytes.length - e.end + e.start, 0);
    const growth = edits.filter(e => e.start >= offset && e.end <= offset + size)
      .reduce((sum, e) => sum + e.bytes.length - e.end + e.start, 0);
    record.writeBigInt64LE(BigInt(size + growth), 28);
    record.writeBigInt64LE(BigInt(headSize + offset + shift), 36);
    if (!growth) assert.deepEqual(patchedBody.subarray(offset + shift, offset + shift + size), body.subarray(offset, offset + size));
  }

  const summary = Buffer.from(head.subarray(0, layout.nameStart));
  summary.writeInt32LE(headSize, 24);
  summary.writeInt32LE(names.length, 41);
  summary.writeInt32LE(names.length, 117);
  for (const offset of [61, 69, 73, 165, 189]) summary.writeInt32LE(summary.readInt32LE(offset) + nameBlock.length, offset);
  summary.writeBigInt64LE(BigInt(headSize + patchedBody.length - 4), 169);
  summary.writeInt32LE(preload.length / 4, 185);
  const patchedHead = concat(summary, head.subarray(layout.nameStart, layout.importStart), nameBlock,
    head.subarray(layout.importStart, layout.exportStart), ...layout.exports.map(e => e.record),
    head.subarray(layout.exportStart + meta.ExportCount * 104, layout.preloadStart), preload);
  assert.equal(patchedHead.length, headSize);
  entries.set(headPath, patchedHead);
  entries.set(bodyPath, patchedBody);
}

function verifyPlayerPump(source, result, id, pumpMultiplier) {
  for (const hook of pumpHooks) {
    const original = readScript(source, hook).statements;
    const actual = readScript(result, hook).statements;
    const start = actual.findIndex(s => s.desc.includes('NotEqual_ByteByte') && s.desc.includes('WeaponID@BaseWeaponBP_C'));
    const resume = actual.findIndex(s => s.desc.startsWith('LocalFinalFunction(StackNode=ExecuteUbergraph_BaseWeaponBP'));
    assert(start >= 0 && resume > start);
    assert.match(actual[start].desc, new RegExp(`^JumpIfNot.*ByteConst\\(Value=${id}\\)`));
    assert.equal(actual[start].bytes.readInt32LE(1), actual[resume].address);
    const reset = hook === 'BPOnUnEquip';
    if (reset) assert.equal(start, 0);
    else {
      assert.match(actual[0].desc, /^JumpIfNot.*IsValid.*BasePlayer.*GetOwner/);
      assert.equal(actual[0].bytes.readInt32LE(1), actual[resume].address);
      assert.deepEqual(actual.slice(1, start).map(s => s.bytes), original.slice(1, start).map(s => s.bytes));
    }
    const writes = actual.slice(start + 1, resume);
    assert.equal(writes.length, pumpDelays.size);
    for (const [i, [name, oldValue]] of [...pumpDelays].entries()) {
      const owner = name.startsWith('Casing') ? 'BaseWeaponBP_C' : 'BaseWeapon';
      assert(writes[i].desc.startsWith(`Let(Property=[${name}@${owner}#`));
      assert.match(writes[i].desc, /Assignment=FloatConst\(Value=.*\)\)$/);
      assert.equal(writes[i].bytes.at(-5), 0x1e);
      assert.equal(writes[i].bytes.readFloatLE(writes[i].bytes.length - 4), Math.fround(oldValue / (reset ? 1 : pumpMultiplier)));
    }
    assert.deepEqual(actual.slice(resume).map(s => s.bytes), original.slice(start).map(s => s.bytes));
  }
  for (const [name, oldValue] of pumpDelays) console.log(name, oldValue, '->', oldValue / pumpMultiplier, '(player)');
}

function applyPumpAndReload(stock, entries, scratch, {
  pumpSpeed, normalReloadSpeed, focusReloadSpeed, focusAnimationRate = oldFocusDuration,
}) {
  assert(Number.isFinite(pumpSpeed) && pumpSpeed >= 1);
  assert(Number.isFinite(normalReloadSpeed) && normalReloadSpeed > 0);
  assert(Number.isFinite(focusReloadSpeed) && focusReloadSpeed > 0);
  const baseSource = stageOriginal(stock, entries, baseWeaponPath, scratch);
  const shotgunSource = stageOriginal(stock, entries, shotgun, scratch);
  const reload = patchReloadRates(entries, baseSource, normalReloadSpeed, focusReloadSpeed, focusAnimationRate);
  const id = shotgunId(stock, shotgunSource, scratch);
  const pumpBase = path.join(scratch, 'reload-only');
  for (const suffix of ['.uasset', '.uexp']) stageEntry(pumpBase, baseWeaponPath + suffix, entries.get(baseWeaponPath + suffix));
  patchPlayerPump(entries, path.join(pumpBase, baseWeaponPath), id, pumpSpeed);
  const newNames = patchPumpMontages(stock, entries, scratch, pumpSpeed);
  const tree = path.join(scratch, 'verify');
  for (const suffix of ['.uasset', '.uexp']) stageEntry(tree, baseWeaponPath + suffix, entries.get(baseWeaponPath + suffix));
  verifyReloadRates(baseSource, path.join(tree, baseWeaponPath), reload);
  verifyPlayerPump(baseSource, path.join(tree, baseWeaponPath), id, pumpSpeed);
  return newNames;
}

function build() {
  assert.equal(digest(baselinePath), baselineHash);
  const stock = new Pak(stockPath);
  const baseline = new Pak(baselinePath);
  try {
    const entries = new Map([...baseline.entries.keys()].map(name => [name, baseline.get(name)]));
    const newNames = applyPumpAndReload(stock, entries, scratch, { pumpSpeed: 2, normalReloadSpeed: 4, focusReloadSpeed: 2 });
    assert.equal(newNames.length, 12);
    assert(newNames.every(name => !baseline.entries.has(name)), 'Unexpected overlap with the original mod');
    assert.equal(entries.size, baseline.entries.size + newNames.length);

    const tree = path.join(scratch, 'verify');
    for (const [name, bytes] of entries) stageEntry(tree, name, bytes);
    const candidate = path.join(scratch, path.basename(output));
    packV3(candidate, entries);
    console.log(inspect(candidate, '--verify-pak', tree, String(entries.size)).trim());
    const packed = new Pak(candidate);
    try {
      assert.equal(packed.entries.size, entries.size);
      for (const [name, bytes] of entries) assert.deepEqual(packed.get(name), bytes, name);
      const changed = new Set([baseWeaponPath + '.uasset', baseWeaponPath + '.uexp']);
      for (const name of baseline.entries.keys()) {
        const before = baseline.get(name);
        const after = packed.get(name);
        assert.equal(!after.equals(before), changed.has(name), name);
      }
      console.log('Unchanged baseline entries:', baseline.entries.size - changed.size);
    } finally {
      packed.close();
    }
    fs.copyFileSync(candidate, output);
    console.log('SHA-256:', digest(output));
  } finally {
    baseline.close();
    stock.close();
  }
}

module.exports = { applyPumpAndReload };

if (require.main === module) build();
