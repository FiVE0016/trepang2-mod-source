'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, instance, one, op, readScript, sequence, token } =
  require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, getProperty, replaceExport, rewrite } =
  require('./upgrade-cheat-persistence.cjs');

const start = 'BPOnWeaponReloadStart', tick = 'ReceiveTick', player = 'PlayerBP_C';
const marker = 'ModPendingGLReloadWeapon';
const timer = 'PlayWeaponAnimation_DualWielded', montageName = 'a_gl_reload_hostage_Montage';
const ptr = index => op(i32(index), 8);
const call = (opcode, fn, ...args) => sequence(token(opcode), ptr(fn), ...args, token(0x16));
const context = (object, expr, result = op(i32(0, 0), 8)) =>
  sequence(token(0x19), object, op(i32(expr.size)), result, expr);
const str = value => op(Buffer.from('\x1f' + value + '\0', 'ascii'));
const none = token(0x2a);

// A transient reference lets us reject an intervening swap, even when both
// weapons are launchers. It lives for at most one PlayerBP tick.
function addMarker(asset, names) {
  const klass = getExport(asset, player);
  const owner = asset.layout.exports.indexOf(klass) + 1;
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  const children = i32(owner - 1, ...Array.from({ length: owner - 1 }, (_, i) => owner - 1 - i));
  const at = data.indexOf(children);
  assert(at >= 0 && at === data.lastIndexOf(children));
  const count = at + children.length;
  const record = getProperty(asset, player, 'ObjectProperty', 'GetCurrentWeaponBP', 51);
  assert.equal(record.readInt32LE(47), importIndex(asset.meta, 'BaseWeaponBP_C'));
  assert(!names.includes(marker));
  record.writeInt32LE(names.length, 8);
  record.writeBigUInt64LE(0x2000n, 28);
  names.push(marker);
  data.writeInt32LE(data.readInt32LE(count) + 1, count);
  return { owner, edit: replaceExport(asset, player,
    concat(data.subarray(0, count + 4), record, data.subarray(count + 4))) };
}

function append(asset, event, build) {
  const script = readScript(asset.file, event);
  const ret = one(script.statements, s => s.bytes[0] === 4);
  assert.equal(ret, script.statements.at(-2));
  const parts = [], jumps = [], labels = new Map();
  let pc = ret.address;
  const add = code => { parts.push(code); pc += code.size; };
  const label = key => labels.set(key, pc);
  const guard = (condition, key = 'end') => {
    const part = sequence(token(7), op(i32(0)), condition);
    jumps.push([key, part]);
    add(part);
  };
  build({ add, guard, label });
  label('end');
  for (const [key, part] of jumps) {
    assert(labels.has(key));
    part.bytes.writeInt32LE(labels.get(key), 1);
  }
  const code = sequence(...parts);
  return { start: script.start - 8, end: script.start + script.size, bytes: concat(
    i32(script.memory + code.size, script.size + code.bytes.length),
    asset.body.subarray(script.start, ret.offset), code.bytes, asset.body.subarray(ret.offset, script.start + script.size)) };
}

function patchDualLauncherDelay(asset, rates) {
  assert(rates.world > 0 && rates.player > 0);
  const names = [...asset.meta.Names], imports = [], depInserts = [];
  const { owner, edit } = addMarker(asset, names);
  const edits = [edit], deps = new Set();
  const ref = (name, template) => {
    const index = template ? ensureFunctionImport(asset, names, imports, name, template) : importIndex(asset.meta, name);
    deps.add(index);
    return index;
  };
  const member = (label, type) => {
    if (!names.includes(label)) names.push(label);
    return field(names.indexOf(label), ref(type));
  };
  const math = (fn, ...args) => call(0x68, ref(fn), ...args);
  const valid = value => math('IsValid', value);
  const not = value => math('Not_PreBool', value);
  const current = call(0x1c, ref('GetCurrentWeapon'));
  const weapon = sequence(token(0x2e), ptr(ref('BaseWeaponBP_C')), current);
  const read = label => {
    const prop = member(label, 'BaseWeapon');
    return context(weapon, instance(prop), prop);
  };
  const saved = instance(field(names.indexOf(marker), owner));
  const save = value => sequence(token(0x5f), saved, value);
  const dual = read('bDualWield');

  // Build 15205727 calls BPOnWeaponReloadStart before setting bIsReloading,
  // playing the primary montage and queuing the secondary callback.
  edits.push(append(asset, start, ({ add, guard }) => {
    add(save(none));
    guard(valid(weapon));
    guard(dual);
    guard(math('EqualEqual_ByteByte', read('AmmoType'), sequence(token(0x24), token(10))));
    guard(math('EqualEqual_IntInt', read('AmmoPerClip'), sequence(token(0x1d), op(i32(4)))));
    guard(read('bUsesShotgunReload'));
    add(save(weapon));
  }));
  addDeps(asset, getExport(asset, start).record, [...deps], depInserts);

  const right = instance(member('Mesh1P', 'BasePlayer'));
  const left = instance(member('Mesh1P2', 'BasePlayer'));
  const anim = mesh => context(mesh, call(0x1c, ref('GetAnimInstance')));
  const primary = anim(right), secondary = anim(left);
  const montage = context(primary, call(0x1c, ref('GetCurrentActiveMontage', 'Montage_Play')));
  const actualName = call(0x68, ref('GetObjectName', 'GetDisplayName'), montage);
  const playing = ref('Montage_IsPlaying', 'Montage_Play');
  const position = context(primary, call(0x1c, ref('Montage_GetPosition', 'Montage_Play'), montage));
  const speed = context(primary, call(0x1c, ref('Montage_GetPlayRate', 'Montage_Play'), montage));
  const remaining = call(0x68, ref('K2_GetTimerRemainingTime', 'K2_SetTimer'), weapon, str(timer));
  const dt = math('GetWorldDeltaSeconds', token(0x17));

  // Native delays the second arm by 0.1 player seconds regardless of reload
  // speed. Target the same gap in montage seconds. PlayRate already contains
  // the live player/world factor, including any intervening Focus transition.
  // A rearmed timer is pending until the timer manager ticks. Allow for the
  // current frame, even if the old timer still reports its entire duration.
  const untilPhase = math('Divide_FloatFloat', math('Subtract_FloatFloat', f32(0.1), position), speed);
  const delay = call(0x68, ref('FMax', 'Add_FloatFloat'), f32(0.000001),
    math('Subtract_FloatFloat', untilPhase, dt));
  edits.push(append(asset, tick, ({ add, guard, label }) => {
    guard(math('NotEqual_ObjectObject', saved, none));
    const check = test => guard(test, 'clear');
    check(valid(saved));
    check(not(math('NotEqual_ObjectObject', current, saved)));
    check(dual);
    check(call(0x1c, ref('GetIsWeaponReloading')));
    check(math('Less_FloatFloat', read('ReloadDurationMultiplier'), f32(1)));
    check(math('Greater_FloatFloat', remaining, dt));
    for (const object of [right, left, primary, secondary, montage]) check(valid(object));
    check(call(0x68, ref('EqualEqual_StrStr', 'Conv_FloatToString'), actualName, str(montageName)));
    check(context(primary, call(0x1c, playing, montage)));
    check(not(context(secondary, call(0x1c, playing, montage))));
    check(math('Greater_FloatFloat', speed, f32(0)));
    check(math('Greater_FloatFloat', remaining, math('Add_FloatFloat', delay, dt)));
    add(math('K2_SetTimer', weapon, str(timer), delay, token(0x28), f32(0), f32(0)));
    label('clear');
    add(save(none));
  }));
  addDeps(asset, getExport(asset, tick).record, [...deps], depInserts);
  return rewrite(asset, { names, imports, edits, depInserts });
}

function verifyDualLauncherDelay(file, rates) {
  assert(rates.world > 0 && rates.player > 0);
  for (const event of [start, tick]) {
    const { statements } = readScript(file, event);
    const addresses = new Set(statements.map(s => s.address));
    for (const s of statements.filter(s => [6, 7, 0x4c].includes(s.bytes[0])))
      assert(addresses.has(s.bytes.readInt32LE(1)), event);
    const i = statements.findIndex(s => s.desc.includes(marker + '@'));
    assert(i >= 0);
    const part = statements.slice(i);
    const target = s => s.bytes.readInt32LE(1);
    if (event === start) {
      assert.match(part[0].desc, /^LetObj.*ModPendingGLReloadWeapon@.*NoObject/);
      [/IsValid#.*DynamicCast.*GetCurrentWeapon#/, /bDualWield@BaseWeapon#/, /AmmoType@.*ByteConst\(Value=10\)/,
        /AmmoPerClip@.*IntConst\(Value=4\)/, /bUsesShotgunReload@/].forEach((pattern, j) => {
        assert.match(part[j + 1].desc, pattern);
        assert.equal(target(part[j + 1]), part[7].address);
      });
      assert.match(part[6].desc, /^LetObj.*ModPendingGLReloadWeapon@.*DynamicCast.*GetCurrentWeapon#/);
      continue;
    }
    const set = one(part, s => /StackNode=K2_SetTimer#.*"PlayWeaponAnimation_DualWielded"/.test(s.desc));
    const at = part.indexOf(set);
    assert.match(part[0].desc, /^JumpIfNot.*NotEqual_ObjectObject#.*ModPendingGLReloadWeapon@.*NoObject/);
    assert.equal(target(part[0]), part[at + 2].address);
    assert.match(part[at + 1].desc, /^LetObj.*ModPendingGLReloadWeapon@.*NoObject/);
    for (const s of part.slice(1, at)) {
      assert.equal(s.bytes[0], 7);
      assert.equal(target(s), part[at + 1].address);
    }
    assert.match(part[2].desc, /Not_PreBool#.*NotEqual_ObjectObject#.*GetCurrentWeapon#.*ModPendingGLReloadWeapon@/);
    assert.match(part[3].desc, /bDualWield@/);
    assert.match(part[4].desc, /GetIsWeaponReloading#/);
    assert.match(part[5].desc, /Less_FloatFloat#.*ReloadDurationMultiplier@.*FloatConst\(Value=1\)/);
    assert.match(part[6].desc, /Greater_FloatFloat#.*K2_GetTimerRemainingTime#.*GetWorldDeltaSeconds#/);
    assert.match(part[at - 5].desc, /EqualEqual_StrStr#.*GetObjectName#.*GetCurrentActiveMontage#.*"a_gl_reload_hostage_Montage"/);
    assert.match(part[at - 4].desc, /Mesh1P@BasePlayer#.*Montage_IsPlaying#/);
    assert.match(part[at - 3].desc, /Not_PreBool#.*Mesh1P2@BasePlayer#.*Montage_IsPlaying#/);
    assert.match(part[at - 2].desc, /Greater_FloatFloat#.*Montage_GetPlayRate#/);
    assert.match(part[at - 1].desc, /Greater_FloatFloat#.*K2_GetTimerRemainingTime#.*Add_FloatFloat#.*FMax#.*GetWorldDeltaSeconds#/);
    assert.match(set.desc, /FMax#.*Subtract_FloatFloat#.*Divide_FloatFloat#.*Subtract_FloatFloat#.*Montage_GetPosition#.*Montage_GetPlayRate#.*GetWorldDeltaSeconds#.*False/);
    assert(set.bytes.includes(f32(0.1).bytes));
  }
}

module.exports = { patchDualLauncherDelay, verifyDualLauncherDelay };
