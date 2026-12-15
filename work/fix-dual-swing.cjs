'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, inspect, instance, op, readScript, sequence, token } =
  require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, getProperty, replaceExport, rewrite } =
  require('./upgrade-cheat-persistence.cjs');

const klass = 'BP_Sword_C';
const handle = 'ModDualSwingMontage';
const swings = { OnSwordMelee: '01', PlayBlockedAnimation: 'block' };
const cleanup = ['StopSwordAttacks', 'BPOnUnEquip'];
const clips = suffix => ['left', 'right'].map(side => 'a_sword_swing_' + side + '_' + suffix);
const ptr = index => op(i32(index), 8);
const obj = index => sequence(token(0x20), ptr(index));
const call = (kind, fn, ...args) => sequence(token(kind), ptr(fn), ...args, token(0x16));
const context = (target, value, result = op(i32(0, 0), 8)) =>
  sequence(token(0x19), target, op(i32(value.size)), result, value);

// Keep a reference only to our own animation. A cancellation must not stop
// the other hand's unrelated montages or affect a subsequent weapon.
function addHandle(asset, owner, index, type) {
  const entry = getExport(asset, klass);
  const data = Buffer.from(asset.body.subarray(entry.offset, entry.offset + entry.size));
  const children = i32(owner - 1, ...Array.from({ length: owner - 1 }, (_, i) => owner - 1 - i));
  const start = data.indexOf(children);
  assert(start >= 0 && data.lastIndexOf(children) === start);
  const count = start + children.length;
  const record = getProperty(asset, klass, 'ObjectProperty', 'MyGM', 51);
  assert.equal(record.readInt32LE(47), importIndex(asset.meta, 'BaseGameMode_C'));
  record.writeInt32LE(index, 8);
  record.writeBigUInt64LE(0x2000n, 28); // Transient
  record.writeInt32LE(type, 47);
  data.writeInt32LE(data.readInt32LE(count) + 1, count);
  return replaceExport(asset, klass, concat(data.subarray(0, count + 4), record, data.subarray(count + 4)));
}

// The native swing starts its right-hand montage before OnSwordMelee. Its
// three notifies play the sound and control the input window. The underlying
// sequences have no notifies. Play only their motion on the mirrored player
// arm, using the live montage's timing (including the Focus blend patch).
function patchDualSwing(asset) {
  const names = [...asset.meta.Names], imports = [], depInserts = [];
  const imp = label => importIndex(asset.meta, label);
  const name = label => {
    if (!names.includes(label)) names.push(label);
    return names.indexOf(label);
  };
  function addImport(pkg, type, outer, label) {
    const existing = asset.meta.Imports.findIndex((item, i) => {
      if (item !== label) return false;
      const at = asset.layout.importStart + i * 28;
      return asset.head.readInt32LE(at) === name(pkg) && asset.head.readInt32LE(at + 8) === name(type)
        && asset.head.readInt32LE(at + 16) === outer;
    });
    if (existing >= 0) return -1 - existing;
    imports.push(i32(name(pkg), 0, name(type), 0, outer, name(label), 0));
    return -asset.meta.Imports.length - imports.length;
  }
  const klassExport = getExport(asset, klass);
  const owner = asset.layout.exports.indexOf(klassExport) + 1;
  const engine = '/Script/Engine', core = '/Script/CoreUObject';
  const montageClass = addImport(core, 'Class', imp(engine), 'AnimMontage');
  const alphaBlend = addImport(core, 'ScriptStruct', imp(engine), 'AlphaBlend');
  assert(!names.includes(handle));
  const handleName = name(handle);
  const edits = [addHandle(asset, owner, handleName, montageClass)];
  addDeps(asset, klassExport.record, [montageClass], depInserts);
  const saved = instance(field(handleName, owner));
  const store = value => sequence(token(0x5f), saved, value);
  const animFn = label => ensureFunctionImport(asset, names, imports, label, 'Montage_Stop');
  const playing = animFn('Montage_IsPlaying');
  const speed = animFn('Montage_GetPlayRate'), position = animFn('Montage_GetPosition');
  const play = animFn('PlaySlotAnimationAsDynamicMontage');
  const blendTime = field(name('BlendTime'), alphaBlend);
  const action = sequence(token(0x21), op(i32(name('Action'), 0), 12));
  const member = (label, type) => field(name(label), imp(type));
  const player = instance(member('Player', 'BaseWeaponBP_C'));
  const valid = expr => call(0x68, imp('IsValid'), expr);
  const dual = instance(member('bDualWield', 'BaseWeapon'));
  const current = context(player, call(0x1c, imp('GetCurrentWeapon')));
  const equipped = call(0x68, imp('EqualEqual_ObjectObject'), current, token(0x17));
  const [right, left] = ['Mesh1P', 'Mesh1P2'].map(label => {
    const prop = member(label, 'BasePlayer');
    const mesh = context(player, instance(prop), prop);
    return { mesh, anim: context(mesh, call(0x1c, imp('GetAnimInstance'))) };
  });
  const common = ['BaseWeaponBP_C', 'BasePlayer', 'IsValid', 'GetAnimInstance', 'AnimInstance'].map(imp);
  const blend = (montage, direction) => {
    const prop = field(name(direction), montageClass);
    return sequence(token(0x42), blendTime, context(montage, instance(prop), prop));
  };

  function append(event, deps, generate) {
    const script = readScript(asset.file, event);
    const ret = script.statements.at(-2);
    assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');
    assert.equal(script.statements.filter(s => s.bytes[0] === 4).length, 1);
    const parts = [], labels = new Map(), refs = [];
    let cursor = ret.address;
    const add = part => { parts.push(part); cursor += part.size; };
    const label = key => labels.set(key, cursor);
    const branch = (key, condition) => {
      const code = sequence(token(condition ? 7 : 6), op(i32(0)), ...(condition ? [condition] : []));
      refs.push({ key, code });
      add(code);
    };
    generate({ add, branch, label });
    label('done');
    for (const { key, code } of refs) {
      assert(labels.has(key));
      code.bytes.writeInt32LE(labels.get(key), 1);
    }
    const tail = sequence(...parts);
    edits.push({ start: script.start - 8, end: script.start + script.size, bytes: concat(
      i32(script.memory + tail.size, script.size + tail.bytes.length),
      asset.body.subarray(script.start, ret.offset), tail.bytes, asset.body.subarray(ret.offset, script.start + script.size)) });
    addDeps(asset, getExport(asset, event).record, [...new Set([...common, ...deps])], depInserts);
  }
  for (const [event, suffix] of Object.entries(swings)) {
    const deps = [playing, speed, position, play, montageClass, alphaBlend,
      ...['BaseWeapon', 'BaseCharacter', 'GetCurrentWeapon', 'EqualEqual_ObjectObject'].map(imp)];
    append(event, deps, ({ add, branch, label }) => {
      for (const test of [dual, valid(player), equipped, valid(right.mesh), valid(left.mesh),
        valid(right.anim), valid(left.anim)]) branch('done', test);
      for (const clip of clips(suffix)) {
        const original = imp(clip + '_Montage');
        const pkg = addImport(core, 'Package', 0, '/Game/Weapon/Sword/' + clip);
        const source = addImport(engine, 'AnimSequence', pkg, clip);
        deps.push(original, source);
        const montage = obj(original);
        const query = fn => context(right.anim, call(0x1c, fn, montage));
        branch(clip, query(playing));
        const animate = call(0x1c, play, obj(source), action, blend(montage, 'BlendIn'), blend(montage, 'BlendOut'),
          query(speed), sequence(token(0x1d), op(i32(1))), f32(-1), query(position));
        add(store(context(left.anim, animate, field(handleName, owner))));
        branch('done');
        label(clip);
      }
    });
  }
  for (const event of cleanup) {
    append(event, [imp('Montage_Stop')], ({ add, branch, label }) => {
      branch('done', valid(saved));
      for (const test of [valid(player), valid(left.mesh), valid(left.anim)]) branch('clear', test);
      add(context(left.anim, call(0x1c, imp('Montage_Stop'), f32(0), saved)));
      label('clear');
      add(store(token(0x2a)));
    });
  }
  return rewrite(asset, { names, imports, edits, depInserts });
}

function verifyDualSwing(file) {
  const fields = inspect(file, '^BP_Sword_C$', '--fields');
  assert(fields.includes('PropertyFlags=Transient Name=' + handle + ' '));
  const meta = JSON.parse(inspect(file, '^Default__', '--meta'));
  const target = s => s.bytes.readInt32LE(1);
  const index = label => importIndex(meta, label);
  for (const [event, suffix] of Object.entries(swings)) {
    const { statements } = readScript(file, event);
    const code = statements.slice(-15);
    const end = code.at(-2);
    assert.match(end.desc, /^Return/);
    const tests = [/bDualWield@BaseWeapon#/, /IsValid.*Player@/, /EqualEqual_ObjectObject.*GetCurrentWeapon.*Self/,
      /IsValid.*Mesh1P@BasePlayer#/, /IsValid.*Mesh1P2@BasePlayer#/,
      /IsValid.*Mesh1P@BasePlayer#.*GetAnimInstance/, /IsValid.*Mesh1P2@BasePlayer#.*GetAnimInstance/];
    tests.forEach((pattern, i) => {
      assert.equal(code[i].bytes[0], 7);
      assert.match(code[i].desc, pattern);
      assert.equal(target(code[i]), end.address);
    });
    for (const [i, clip] of clips(suffix).entries()) {
      const [playing, animate, jump, next] = code.slice(7 + i * 3);
      const original = obj(index(clip + '_Montage')).bytes;
      assert.match(playing.desc, /^JumpIfNot.*Mesh1P@BasePlayer#.*Montage_IsPlaying/);
      assert(playing.bytes.includes(original));
      assert.equal(target(playing), next.address);
      assert.match(animate.desc, /^LetObj.*ModDualSwingMontage@.*Mesh1P2@BasePlayer#.*PlaySlotAnimationAsDynamicMontage/);
      assert(animate.bytes.includes(obj(index(clip)).bytes));
      assert.match(animate.desc, /NameConst\(Value=Action\).*BlendTime@AlphaBlend.*BlendIn@AnimMontage.*BlendTime@AlphaBlend.*BlendOut@AnimMontage/);
      assert.match(animate.desc, /Mesh1P@BasePlayer#.*Montage_GetPlayRate.*IntConst\(Value=1\).*FloatConst\(Value=-1\).*Mesh1P@BasePlayer#.*Montage_GetPosition/);
      assert.deepEqual([...animate.desc.matchAll(/ObjectConst\(Value=[^#]+#(-?\d+)\)/g)].map(m => Number(m[1])),
        [index(clip), ...Array(4).fill(index(clip + '_Montage'))]);
      assert.equal(jump.bytes[0], 6);
      assert.equal(target(jump), end.address);
    }
  }
  for (const event of cleanup) {
    const code = readScript(file, event).statements.slice(-8);
    assert.match(code[0].desc, /^JumpIfNot.*IsValid.*ModDualSwingMontage@/);
    assert.equal(target(code[0]), code[6].address);
    for (const guard of code.slice(1, 4)) assert.equal(target(guard), code[5].address);
    assert.match(code[4].desc, /^Context.*Mesh1P2@BasePlayer#.*Montage_Stop.*ModDualSwingMontage@/);
    assert.match(code[5].desc, /^LetObj.*ModDualSwingMontage@.*Assignment=NoObject/);
  }
}

module.exports = { patchDualSwing, verifyDualSwing };
