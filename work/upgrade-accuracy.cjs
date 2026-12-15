'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  oldWork, stockPath, baseWeaponPath, inspect, digest, i32, concat, one,
  op, sequence, token, field, instance, letFloat, f32, importIndex,
  playerExpressions, readScript, patchSlices, nameBytes, readLayout,
} = require('./upgrade-reload.cjs');
const { Pak, packV3 } = require(path.join(oldWork, 'pak.js'));

const baselinePath = path.resolve(__dirname, '../outputs/CheatsAndRageCompletion_Reload_P.pak');
const baselineHash = 'dd63b5a5448ad8798bca176b7a2b4e352e5cb658c001f57fc70804e4ff5b2ba8';
const stage = path.join(__dirname, 'accuracy-stage');
const output = path.resolve(__dirname, '../outputs/CheatsAndRageCompletion_Reload_Accuracy_P.pak');

const accuracyFloats = [
  'BulletSpreadMultiplier', // All three angular components at the native spawn site.
  'MinBulletSpread', 'MaxBulletSpread', 'SlowMoMaxBulletSpread', 'CurrentBulletSpread',
  'BulletSpreadIncreasePerBullet', 'BulletSpreadMovementAddPerSecond', 'BulletSpreadWalking',
  'FiringDecreasesBulletSpreadAmount',
];
const recoilFloats = [
  'RecoilMultiplier', 'RecoilPitchMin', 'RecoilPitchMax', 'RecoilYawMin', 'RecoilYawMax',
  'RecoilRollMin', 'RecoilRollMax',
];
const recoilObjects = ['RecoilShake', 'RecoilShake_Charged'];
const recoilVectors = [
  'Recoil_Weight_T', 'Recoil_Weight_R',
  'Recoil_Weight_ADS_T', 'Recoil_Weight_ADS_R',
  'Recoil_Weight_Tail_T', 'Recoil_Weight_Tail_R',
  'Recoil_Weight_ADS_Tail_T', 'Recoil_Weight_ADS_Tail_R',
  'Recoil_Weight_AutoInitial_T', 'Recoil_Weight_AutoInitial_R',
];
const hooks = ['BPOnEquip', 'BPOnWeaponCustomizationChanged'];

function stageAsset(root, asset, head, body) {
  const file = path.join(root, asset);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.uasset', head);
  fs.writeFileSync(file + '.uexp', body);
  return file;
}

function patchWeaponHooks(head, body, file, meta) {
  const layout = readLayout(head, body, meta);
  const imp = name => importIndex(meta, name);
  const nativeClass = imp('BaseWeapon');
  const variables = [...accuracyFloats, ...recoilFloats, ...recoilObjects];
  const addedNames = variables.filter(name => !meta.Names.includes(name));
  const names = [...meta.Names, ...addedNames];
  const nameBlock = concat(...addedNames.map(nameBytes));
  const nativeField = name => field(names.indexOf(name), nativeClass);
  const setZero = name => {
    const property = nativeField(name);
    return letFloat(property, instance(property), f32(0));
  };
  const clearObject = name => sequence(token(0x5f), instance(nativeField(name)), token(0x2a));
  const patch = sequence(...[...accuracyFloats, ...recoilFloats].map(setZero), ...recoilObjects.map(clearObject));
  const { isPlayer } = playerExpressions(imp);
  const guardSize = 5 + isPlayer.size;
  const guard = sequence(token(0x07), op(i32(guardSize + patch.size)), isPlayer);
  const prefix = sequence(guard, patch);
  const dependencies = ['BaseWeapon', 'BasePlayer', 'IsValid', 'GetOwner'].map(imp);

  const edits = [];
  const dependencyEdits = [];
  for (const hook of hooks) {
    const { record } = one(layout.exports, entry => meta.Names[entry.record.readInt32LE(16)] === hook);
    const script = readScript(file, hook);
    assert.match(script.statements[0].desc, /^LocalFinalFunction\(StackNode=ExecuteUbergraph_BaseWeaponBP/);
    assert.equal(script.statements.length, 3);
    const old = body.subarray(script.start, script.start + script.size);
    assert.deepEqual(old, concat(...script.statements.map(s => s.bytes)));
    const joined = concat(prefix.bytes, old);
    edits.push({ start: script.start - 8, end: script.start + script.size,
      bytes: concat(i32(prefix.size + script.memory, joined.length), joined) });

    const start = record.readInt32LE(84);
    const before = record.readInt32LE(88);
    const count = record.readInt32LE(92);
    const at = 4 * (start + before + count);
    const existing = Array.from({ length: count }, (_, i) => head.readInt32LE(layout.preloadStart + 4 * (start + before + i)));
    const extra = dependencies.filter(index => !existing.includes(index));
    dependencyEdits.push({ start: at, end: at, bytes: i32(...extra) });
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
  for (const offset of [61, 69, 73, 165, 189]) {
    summary.writeInt32LE(summary.readInt32LE(offset) + nameBlock.length, offset);
  }
  summary.writeBigInt64LE(BigInt(headSize + patchedBody.length - 4), 169);
  summary.writeInt32LE(preload.length / 4, 185);
  const patchedHead = concat(summary, head.subarray(layout.nameStart, layout.importStart), nameBlock,
    head.subarray(layout.importStart, layout.exportStart), ...layout.exports.map(e => e.record),
    head.subarray(layout.exportStart + meta.ExportCount * 104, layout.preloadStart), preload);
  assert.equal(patchedHead.length, headSize);
  return [patchedHead, patchedBody];
}

function patchProceduralVectors(body, meta, scale = 0) {
  assert(Number.isFinite(scale) && scale >= 0);
  const type = meta.Names.indexOf('StructProperty');
  const struct = meta.Names.indexOf('Vector');
  if (type < 0 || struct < 0) return [];
  const changed = [];
  for (const name of recoilVectors) {
    const nameIndex = meta.Names.indexOf(name);
    if (nameIndex < 0) continue;
    // UE4 tagged FVector: FName field/type, payload size/index, struct FName,
    // struct GUID and optional property GUID flag, then three floats.
    const signature = i32(nameIndex, 0, type, 0, 12, 0, struct, 0);
    for (const { Offset, Size } of meta.Defaults) {
      const end = Offset + Size;
      for (let at = body.indexOf(signature, Offset); at >= Offset && at + 61 <= end; at = body.indexOf(signature, at + 1)) {
        assert.equal(body[at + 48], 0, name);
        const payload = body.subarray(at + 49, at + 61);
        const values = [0, 4, 8].map(i => payload.readFloatLE(i));
        assert(values.every(Number.isFinite), name);
        const next = values.map(value => Math.fround(value * scale));
        if (values.every((value, index) => value === next[index])) continue;
        if (scale === 0) payload.fill(0);
        else next.forEach((value, index) => payload.writeFloatLE(value, index * 4));
        changed.push(name);
      }
    }
  }
  return changed;
}

function verifyHooks(before, after) {
  for (const name of hooks) {
    const source = readScript(before, name);
    const result = readScript(after, name);
    const first = result.statements[0];
    assert.match(first.desc, /JumpIfNot.*IsValid.*BasePlayer.*GetOwner/);
    const at = result.statements.findIndex(s => s.address === first.bytes.readInt32LE(1));
    assert(at > 0);
    assert.deepEqual(result.statements.slice(at).map(s => s.bytes), source.statements.map(s => s.bytes));
    const edits = result.statements.slice(1, at);
    const floatNames = [...accuracyFloats, ...recoilFloats];
    assert.equal(edits.length, floatNames.length + recoilObjects.length);
    for (const [index, name] of floatNames.entries()) {
      assert(edits[index].desc.startsWith('Let(Property=[' + name + '@BaseWeapon#-81]'), edits[index].desc);
      assert(edits[index].desc.endsWith('Assignment=FloatConst(Value=0))'));
    }
    for (const [index, name] of recoilObjects.entries()) {
      assert.match(edits[floatNames.length + index].desc,
        new RegExp('^LetObj.*' + name + '@BaseWeapon#-81.*Assignment=NoObject'));
    }
  }
  for (const name of ['OnTryStartReload', 'ShotgunReload_ShellInsertAnimation',
    'ShotgunReload_FinishAnimation', 'ShotgunReload_FinishEmptyAnimation']) {
    assert.deepEqual(readScript(before, name).statements.map(s => s.bytes),
      readScript(after, name).statements.map(s => s.bytes), name);
  }
}

function build() {
  assert.equal(digest(baselinePath), baselineHash);
  const stock = new Pak(stockPath);
  const baseline = new Pak(baselinePath);
  const entries = new Map([...baseline.entries.keys()].map(name => [name, baseline.get(name)]));
  const originalHead = entries.get(baseWeaponPath + '.uasset');
  const originalBody = entries.get(baseWeaponPath + '.uexp');
  try {
    const before = stageAsset(path.join(stage, 'original'), baseWeaponPath, originalHead, originalBody);
    const baseMeta = JSON.parse(inspect(before, '^Default__', '--meta'));
    const [header, exports] = patchWeaponHooks(originalHead, originalBody, before, baseMeta);
    entries.set(baseWeaponPath + '.uasset', header);
    entries.set(baseWeaponPath + '.uexp', exports);

    const vectorCandidates = [];
    for (const name of stock.entries.keys()) {
      if (!/^CPPFPS\/Content\/(?:Weapon|Blueprint)\/.+\.uasset$/.test(name)) continue;
      const header = name === baseWeaponPath + '.uasset' ? entries.get(name) : stock.get(name);
      if (!header.includes(Buffer.from('Recoil_Weight_'))) continue;
      const asset = name.slice(0, -7);
      const exportName = asset + '.uexp';
      if (!stock.entries.has(exportName)) continue;
      const body = entries.get(exportName) ?? stock.get(exportName);
      const local = stageAsset(path.join(stage, 'vectors'), asset, header, body);
      vectorCandidates.push({ name, exportName, header, body: Buffer.from(body), local });
    }
    assert(vectorCandidates.length >= 10);
    const list = path.join(stage, 'vectors.txt');
    fs.writeFileSync(list, vectorCandidates.map(entry => entry.local).join('\n'));
    const vectorMeta = inspect('--meta-batch', list).trim().split(/\r?\n/).map(JSON.parse);
    assert.equal(vectorMeta.length, vectorCandidates.length);
    const vectorChanges = [];
    for (const [i, entry] of vectorCandidates.entries()) {
      const { File, Meta } = vectorMeta[i];
      assert.equal(File, entry.local);
      const changes = patchProceduralVectors(entry.body, Meta);
      if (!changes.length) continue;
      entries.set(entry.name, entry.header);
      entries.set(entry.exportName, entry.body);
      vectorChanges.push([entry.name, changes]);
    }
    assert(vectorChanges.length >= 8);
    for (const [name, fields] of vectorChanges) console.log(name, fields.length, 'procedural weights');
    const changes = new Set([baseWeaponPath + '.uasset', baseWeaponPath + '.uexp',
      ...vectorChanges.flatMap(([name]) => [name, name.replace(/\.uasset$/, '.uexp')])]);

    const tree = path.join(stage, 'verify');
    for (const [name, bytes] of entries) {
      const filename = path.join(tree, name);
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(filename, bytes);
    }
    verifyHooks(before, path.join(tree, baseWeaponPath));
    const candidate = path.join(stage, path.basename(output));
    packV3(candidate, entries);
    console.log(inspect(candidate, '--verify-pak', tree, String(entries.size)).trim());

    const check = new Pak(candidate);
    try {
      for (const name of baseline.entries.keys()) {
        assert(check.entries.has(name), name);
        if (!changes.has(name)) assert.deepEqual(check.get(name), baseline.get(name), name);
      }
      for (const [name, bytes] of entries) assert.deepEqual(check.get(name), bytes);
    } finally {
      check.close();
    }
    fs.copyFileSync(candidate, output);
    console.log('SHA-256', digest(output));
  } finally {
    stock.close();
    baseline.close();
  }
}

module.exports = { patchProceduralVectors, patchWeaponHooks };

if (require.main === module) build();
