'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, inspect, instance, letFloat, op,
  playerExpressions, readScript, sequence, token } = require('./upgrade-reload.cjs');
const { addDeps, getExport, getProperty, replaceExport, rewrite } = require('./upgrade-cheat-persistence.cjs');

const weapon = 'BaseWeaponBP_C';
const game = 'GameInstanceBP_C';
const toggle = 'ModHoldToFire';
const owned = 'ModHoldToFireChangedMode';
const alternating = ['ModHoldDualMode', 'ModHoldDualTimers', 'ModHoldMultipleFires'];
const sync = ['ReceiveTick', 'BPOnEquip', 'BPOnStartDualWield', 'BPOnStopDualWield'];
const release = ['BPOnUnEquip', 'BPOnWeaponDrop'];
const customize = 'BPOnWeaponCustomizationChanged';

// Build 15205727 stores EFireMode in one byte. Never touch Burst (1) or
// FireMode_Charged. The game's own input, cooldown and reload paths still run.
const single = 0, auto = 2;
const pistol = 0, spawnTool = 12, crossbow = 13, rail = 15; // EAmmoType
const riflePose = 2; // EMesh1PAnimType::ANIMTYPE1P_BurstRifle
const constant = n => sequence(token(0x24), token(n));
const ptr = index => op(i32(index), 8);
const call = (kind, fn, ...args) => sequence(token(kind), ptr(fn), ...args, token(0x16));
const context = (object, value, result = op(i32(0, 0), 8)) =>
  sequence(token(0x19), object, op(i32(value.size)), result, value);
const jump = address => sequence(token(6), op(i32(address)));
const skip = (test, address) => sequence(token(7), op(i32(address)), test);
const write = (property, value) => letFloat(property, instance(property), value);
const writeBool = (property, value) => sequence(token(0x14), instance(property), value);

function addOwnership(asset, names, owner) {
  const klass = getExport(asset, weapon);
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  // The reload patch appends its hook after the original functions.
  const children = i32(owner, ...Array.from({ length: owner - 1 }, (_, i) => owner - 1 - i), asset.meta.ExportCount);
  const start = data.indexOf(children);
  assert(start >= 0 && start === data.lastIndexOf(children));
  const count = start + children.length;
  const records = [owned, ...alternating].map(label => {
    const record = getProperty(asset, weapon, 'FloatProperty', 'SpeedUpRateModulated', 47);
    assert(!names.includes(label));
    record.writeInt32LE(names.length, 8);
    record.writeBigUInt64LE(0x2000n, 28); // Transient. Ownership belongs to this instance only.
    names.push(label);
    return record;
  });
  data.writeInt32LE(data.readInt32LE(count) + records.length, count);
  return replaceExport(asset, weapon, concat(data.subarray(0, count + 4), ...records, data.subarray(count + 4)));
}

function patchAutoFireWeapon(asset) {
  const names = [...asset.meta.Names], depInserts = [];
  const owner = asset.layout.exports.indexOf(getExport(asset, weapon)) + 1;
  const edits = [addOwnership(asset, names, owner)];
  const imp = name => importIndex(asset.meta, name);
  const member = (label, type = owner) => {
    if (!names.includes(label)) names.push(label);
    return field(names.indexOf(label), type);
  };
  const native = label => member(label, imp('BaseWeapon'));
  const mode = native('FireMode'), flag = member(owned), ammo = native('AmmoType');
  const math = (fn, ...args) => call(0x68, imp(fn), ...args);
  const not = test => math('Not_PreBool', test);
  const differs = (property, value) => math('NotEqual_ByteByte', instance(property), constant(value));
  const is = (property, value) => not(differs(property, value));
  const enabled = value => math('GreaterEqual_FloatFloat', value, f32(0.5));
  const state = member(toggle, imp(game));
  const gi = sequence(token(0x2e), ptr(imp(game)), math('GetGameInstance', token(0x17)));
  const read = context(gi, instance(state), state);
  const player = sequence(token(0x2e), ptr(imp('BasePlayer')), call(0x1c, imp('GetOwner')));
  const current = context(player, call(0x1c, imp('GetCurrentWeapon')));
  // Revolver uses the same input to charge its burst. Only treat it as an
  // ordinary single when the game's current stance disables that action.
  const stanceBlocksCharge = math('BooleanOR',
    math('BooleanAND', instance(native('bDisallowWindupIfDualWielding')), call(0x1c, imp('GetIsDualWielding'))),
    math('BooleanAND', instance(native('bDisallowWindupIfHoldingHostage')), context(player, call(0x1c, imp('GetHasAHostage')))));
  const clear = write(flag, f32(0));
  const reset = write(mode, constant(single));
  const checks = [
    instance(member('IsEquipped')), playerExpressions(imp).isPlayer,
    // BPOnUnEquip can leave IsEquipped true on a stowed inventory item.
    math('EqualEqual_ObjectObject', current, token(0x17)),
    not(instance(native('bReleaseTriggerToFire'))),
    math('BooleanOR', not(instance(native('bCanWindupChargedShot'))), stanceBlocksCharge),
    not(instance(native('bRequireWindup'))),
    // Keep the sandbox spawn tool and prototype air-strike marker untouched.
    // The latter shares its ammo enum with the normal heavy sniper.
    differs(ammo, spawnTool), math('BooleanOR', differs(ammo, rail), is(native('Mesh1PAnimType'), riflePose)),
    math('IsValid', gi), enabled(read),
  ];
  const cleanup = at => {
    const claimed = enabled(instance(flag)), stillAuto = is(mode, auto);
    const clearAt = at + 5 + claimed.size + 5 + stillAuto.size + reset.size;
    return sequence(skip(claimed, clearAt + clear.size), skip(stillAuto, clearAt), reset, clear);
  };
  const update = at => {
    const start = at + checks.reduce((size, test) => size + 5 + test.size, 0);
    const eligible = is(mode, single);
    const change = sequence(write(mode, constant(auto)), write(flag, f32(1)));
    const done = start + 5 + eligible.size + change.size;
    const restore = cleanup(done + 5);
    return sequence(...checks.map(test => skip(test, done + 5)),
      skip(eligible, done), change, jump(done + 5 + restore.size), restore);
  };
  const onCustomization = at => {
    // These two categories reapply an explicit stock mode for every option
    // before this event. A newly selected native Auto must never be rolled back.
    const authoritative = math('BooleanOR', is(ammo, pistol), is(ammo, crossbow));
    return sequence(skip(authoritative, at + 5 + authoritative.size + clear.size), clear);
  };

  // Build 15205727 alternates the firing mesh after each non-burst shot in
  // Separate mode and supplies half the normal interval. Two independent
  // deadlines can let the second hand bypass the first hand's cooldown, and
  // frame catch-up can emit a pair at once. Use one native deadline without
  // catch-up only while our converted single is actually dual wielded.
  const [priorMode, priorTimers, priorMulti] = alternating.map(label => member(label));
  const dualMode = native('DualWieldMode'), split = native('bDualWieldFireSeparateTimers');
  const multi = native('bAllowMultipleFires');
  const separate = 0, both = 1;
  const saved = enabled(instance(priorMode)); // 0 = untouched, 1 = Separate, 2 = Both
  const snapshot = (prop, test, yes = 1, no = 0) =>
    write(prop, math('SelectFloat', f32(yes), f32(no), test));
  const claim = sequence(snapshot(priorMode, is(dualMode, both), 2, 1),
    snapshot(priorTimers, instance(split)), snapshot(priorMulti, instance(multi)),
    write(dualMode, constant(separate)), writeBool(split, token(0x28)), writeBool(multi, token(0x28)));
  const restorePair = at => {
    const wasBoth = math('GreaterEqual_FloatFloat', instance(priorMode), f32(1.5));
    const setBoth = write(dualMode, constant(both));
    const restore = sequence(skip(wasBoth, at + 5 + saved.size + 5 + wasBoth.size + setBoth.size), setBoth,
      writeBool(split, enabled(instance(priorTimers))), writeBool(multi, enabled(instance(priorMulti))),
      write(priorTimers, f32(0)), write(priorMulti, f32(0)), write(priorMode, f32(0)));
    return sequence(skip(saved, at + 5 + saved.size + restore.size), restore);
  };
  const alternate = at => {
    const active = math('BooleanAND', enabled(instance(flag)),
      math('BooleanAND', is(mode, auto), call(0x1c, imp('GetIsDualWielding'))));
    const fresh = not(saved);
    const undoAt = at + 5 + active.size + 5 + fresh.size + claim.size + 5;
    const undo = restorePair(undoAt);
    const done = undoAt + undo.size;
    return sequence(skip(active, undoAt), skip(fresh, done), claim, jump(done), undo);
  };

  // The launcher changes hands after a burst, then its native input path
  // still requires a trigger release. Re-arm only after the native burst
  // timer has finished. A held input is still required to start the next
  // group. Never send an input, schedule a shot or change the burst mode.
  const released = native('bHasReleasedTrigger');
  const boltBurst = at => {
    const zero = sequence(token(0x1d), op(i32(0)));
    const ready = [is(ammo, crossbow), is(mode, 1), call(0x1c, imp('GetIsDualWielding')),
      not(instance(released)), instance(native('bCanFireNextBurst')),
      math('EqualEqual_IntInt', instance(native('CurrentRoundInBurst')), zero),
      math('Less_IntInt', zero, instance(native('CurrentAmmoInClip'))),
      instance(member('IsEquipped')), playerExpressions(imp).isPlayer,
      math('EqualEqual_ObjectObject', current, token(0x17))];
    const arm = writeBool(released, token(0x27));
    const end = ready.reduce((addr, test) => addr + 5 + test.size, at + arm.size);
    return sequence(...ready.map(test => skip(test, end)), arm);
  };

  // All incoming branches to the original return now visit the added code.
  // This leaves the reload, movement, timing and effect hooks byte-for-byte intact.
  const append = (event, generate, deps) => {
    const script = readScript(asset.file, event);
    const ret = script.statements.at(-2);
    assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');
    assert.equal(ret.address + 3, script.memory);
    assert.equal(script.statements.filter(s => s.desc.startsWith('Return(')).length, 1);
    const first = generate(ret.address);
    const pair = release.includes(event) ? restorePair : alternate;
    const hold = sequence(first, pair(ret.address + first.size));
    const code = event === 'ReceiveTick' ? sequence(hold, boltBurst(ret.address + hold.size)) : hold;
    if (event === 'ReceiveTick') deps.push('EqualEqual_IntInt', 'Less_IntInt');
    edits.push({ start: script.start - 8, end: script.start + script.size, bytes: concat(
      i32(script.memory + code.size, script.size + code.bytes.length),
      asset.body.subarray(script.start, ret.offset), code.bytes, asset.body.subarray(ret.offset, script.start + script.size)) });
    addDeps(asset, getExport(asset, event).record, deps.map(imp), depInserts);
  };
  const common = ['BaseWeapon', 'Not_PreBool', 'NotEqual_ByteByte', 'GreaterEqual_FloatFloat'];
  const pair = [...common, 'BooleanAND', 'GetIsDualWielding', 'SelectFloat'];
  for (const event of sync) append(event, update, [...pair,
    'BasePlayer', 'GetOwner', 'BaseCharacter', 'GetCurrentWeapon', 'EqualEqual_ObjectObject',
    'IsValid', 'BooleanOR', 'GetHasAHostage', game, 'GetGameInstance']);
  for (const event of release) append(event, cleanup, common);
  append(customize, onCustomization, [...pair, 'BooleanOR']);
  return rewrite(asset, { names, edits, depInserts });
}

function verifyAlternation(code, canStart) {
  const [restore, wasBoth, setBoth, timers, multi, clearTimers, clearMulti, unlock, after] =
    code.slice(canStart ? 9 : 0);
  assert.match(restore.desc, /^JumpIfNot.*GreaterEqual_FloatFloat.*ModHoldDualMode@/);
  assert.equal(restore.bytes.readInt32LE(1), after.address);
  assert.match(wasBoth.desc, /ModHoldDualMode@.*Value=1\.5\)/);
  assert.equal(wasBoth.bytes.readInt32LE(1), timers.address);
  assert.match(setBoth.desc, /^Let\(Property=\[DualWieldMode@BaseWeapon#.*ByteConst\(Value=1\)/);
  assert.match(timers.desc, /^LetBool.*bDualWieldFireSeparateTimers@BaseWeapon#.*ModHoldDualTimers@/);
  assert.match(multi.desc, /^LetBool.*bAllowMultipleFires@BaseWeapon#.*ModHoldMultipleFires@/);
  for (const [s, label] of [[clearTimers, alternating[1]], [clearMulti, alternating[2]], [unlock, alternating[0]]]) {
    assert(s.desc.startsWith('Let(Property=[' + label + '@'));
    assert(s.bytes.subarray(-5).equals(f32(0).bytes));
  }
  if (!canStart) return;
  const [active, fresh, saveMode, saveTimers, saveMulti, mode, share, limit, skipUndo] = code;
  assert.match(active.desc, /^JumpIfNot.*ModHoldToFireChangedMode@.*FireMode@.*Value=2.*GetIsDualWielding/);
  assert.equal(active.bytes.readInt32LE(1), restore.address);
  assert.match(fresh.desc, /Not_PreBool.*ModHoldDualMode@/);
  assert.equal(fresh.bytes.readInt32LE(1), after.address);
  assert.match(saveMode.desc, /ModHoldDualMode@.*SelectFloat.*Value=2.*Value=1.*DualWieldMode@/);
  assert.match(saveTimers.desc, /ModHoldDualTimers@.*SelectFloat.*bDualWieldFireSeparateTimers@/);
  assert.match(saveMulti.desc, /ModHoldMultipleFires@.*SelectFloat.*bAllowMultipleFires@/);
  assert.match(mode.desc, /^Let\(Property=\[DualWieldMode@BaseWeapon#.*ByteConst\(Value=0\)/);
  assert.match(share.desc, /^LetBool.*bDualWieldFireSeparateTimers@BaseWeapon#.*Assignment=False/);
  assert.match(limit.desc, /^LetBool.*bAllowMultipleFires@BaseWeapon#.*Assignment=False/);
  assert.equal(skipUndo.bytes.readInt32LE(1), after.address);
}

function verifyAutoFireWeapon(file) {
  const meta = JSON.parse(inspect(file, '^Default__', '--meta'));
  const gameImport = importIndex(meta, game);
  for (const event of [...sync, ...release, customize]) {
    const { statements } = readScript(file, event);
    const labels = new Set(statements.map(s => s.address));
    for (const s of statements.filter(s => [6, 7, 0x4c].includes(s.bytes[0]))) {
      assert(labels.has(s.bytes.readInt32LE(1)), event + ' ' + s.desc);
    }
    const arms = statements.filter(s => /^LetBool.*bHasReleasedTrigger@BaseWeapon#/.test(s.desc));
    assert.equal(arms.length, Number(event === 'ReceiveTick'));
    if (arms.length) {
      const arm = statements.indexOf(arms[0]);
      assert.match(arms[0].desc, /Assignment=True/);
      // Reserve pickup appends its owner check at this return in the full build.
      assert.match(statements[arm + 1].desc, /^(?:Return\(|JumpIfNot.*IsValid.*BasePlayer.*GetOwner)/);
      const guards = [/AmmoType@.*ByteConst\(Value=13\)/, /FireMode@.*ByteConst\(Value=1\)/,
        /GetIsDualWielding/, /Not_PreBool.*bHasReleasedTrigger@/, /bCanFireNextBurst@/,
        /EqualEqual_IntInt.*CurrentRoundInBurst@.*IntConst\(Value=0\)/,
        /Less_IntInt.*IntConst\(Value=0\).*CurrentAmmoInClip@/, /IsEquipped@/,
        /IsValid.*BasePlayer.*GetOwner/, /EqualEqual_ObjectObject.*GetOwner.*GetCurrentWeapon.*Self/];
      guards.forEach((pattern, i) => {
        const guard = statements[arm - guards.length + i];
        assert.equal(guard.bytes[0], 7);
        assert.equal(guard.bytes.readInt32LE(1), statements[arm + 1].address);
        assert.match(guard.desc, pattern);
      });
    }
    const writes = statements.filter(s => s.desc.startsWith('Let(Property=[FireMode@BaseWeapon#'));
    const values = writes.map(s => s.bytes.at(-1));
    assert.deepEqual(values, sync.includes(event) ? [auto, single] : release.includes(event) ? [single] : []);
    const clear = statements.findIndex(s => /^Let\(Property=\[ModHoldToFireChangedMode@.*FloatConst\(Value=0\)/.test(s.desc));
    assert(clear > 0);
    const tail = statements.slice(0, clear + 2);
    verifyAlternation(statements.slice(clear + 1), !release.includes(event));
    if (event === customize) {
      assert.match(tail.at(-3).desc, /BooleanOR.*AmmoType@.*ByteConst\(Value=0\).*AmmoType@.*ByteConst\(Value=13\)/);
      continue;
    }
    assert.match(tail.at(-5).desc, /GreaterEqual_FloatFloat.*ModHoldToFireChangedMode@/);
    assert.match(tail.at(-4).desc, /NotEqual_ByteByte.*FireMode@.*ByteConst\(Value=2\)/);
    assert.equal(tail.at(-5).bytes.readInt32LE(1), tail.at(-1).address);
    assert.equal(tail.at(-4).bytes.readInt32LE(1), tail.at(-2).address);
    if (!sync.includes(event)) continue;
    const first = statements.indexOf(writes[0]);
    const checks = statements.slice(first - 11, first - 1);
    const patterns = [/IsEquipped@/, /IsValid.*BasePlayer.*GetOwner/,
      /EqualEqual_ObjectObject.*BasePlayer.*GetOwner.*GetCurrentWeapon.*Self/, /Not_PreBool.*bReleaseTriggerToFire@/,
      /Not_PreBool.*bCanWindupChargedShot@.*bDisallowWindupIfDualWielding@.*GetIsDualWielding.*bDisallowWindupIfHoldingHostage@.*GetHasAHostage/,
      /Not_PreBool.*bRequireWindup@/, /AmmoType@.*ByteConst\(Value=12\)/,
      /BooleanOR.*AmmoType@.*Mesh1PAnimType@/, /IsValid.*GetGameInstance/, /GreaterEqual_FloatFloat.*ModHoldToFire@/];
    checks.forEach((s, i) => {
      assert.match(s.desc, patterns[i]);
      assert.equal(s.bytes.readInt32LE(1), tail.at(-5).address);
    });
    assert(checks.at(-1).bytes.includes(field(meta.Names.indexOf(toggle), gameImport).bytes));
    assert.match(statements[first - 1].desc, /NotEqual_ByteByte.*FireMode@.*ByteConst\(Value=0\)/);
    assert.match(statements[first + 1].desc, /ModHoldToFireChangedMode@.*FloatConst\(Value=1\)/);
    assert.equal(statements[first - 1].bytes.readInt32LE(1), statements[first + 2].address);
    assert.equal(statements[first + 2].bytes.readInt32LE(1), tail.at(-1).address);
  }
}

module.exports = { patchAutoFireWeapon, verifyAutoFireWeapon };
