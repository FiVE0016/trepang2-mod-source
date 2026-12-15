'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, instance, op, playerExpressions,
  readScript, sequence, token } = require('./upgrade-reload.cjs');
const { addDeps, getExport, rewrite } = require('./upgrade-cheat-persistence.cjs');

const start = 'OnTryStartReload', tick = 'ReceiveTick';
const cleanup = ['BPOnUnEquip', 'BPOnWeaponDrop'];
const launcher = 10; // EAmmoType::AMMOTYPE_GrenadeLauncher, Build 15205727
const ownership = 'ModHoldToFireChangedMode';
const set = (prop, value) => sequence(token(0x14), instance(prop), value);

function patchLauncherReload(asset) {
  const names = [...asset.meta.Names], edits = [], depInserts = [];
  assert(names.includes(ownership), 'Apply the hold-to-fire patch first');
  const imp = name => importIndex(asset.meta, name);
  const native = name => {
    if (!names.includes(name)) names.push(name);
    return field(names.indexOf(name), imp('BaseWeapon'));
  };
  const owner = asset.layout.exports.indexOf(getExport(asset, 'BaseWeaponBP_C')) + 1;
  const math = (fn, ...args) => sequence(token(0x68), op(i32(imp(fn)), 8), ...args, token(0x16));
  const not = arg => math('Not_PreBool', arg);
  const and = (a, b) => math('BooleanAND', a, b);
  const guards = [
    not(math('NotEqual_ByteByte', instance(native('AmmoType')), sequence(token(0x24), token(launcher)))),
    math('EqualEqual_IntInt', instance(native('AmmoPerClip')), sequence(token(0x1d), op(i32(4)))),
    instance(native('bUsesShotgunReload')),
  ];
  const busy = instance(native('bIsReloading'));
  const second = native('bShouldReloadMesh1P2');
  const interrupt = native('bCanFireToInterruptReload');
  const converted = math('GreaterEqual_FloatFloat', instance(field(names.indexOf(ownership), owner)), f32(0.5));
  const held = and(converted, not(instance(native('bHasReleasedTrigger'))));
  for (const event of [start, tick, ...cleanup]) {
    const script = readScript(asset.file, event);
    const ret = script.statements.at(-2);
    assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');
    assert.equal(script.statements.filter(s => s.bytes[0] === 4).length, 1);
    assert(!script.statements.some(s => s.desc.includes('bCanFireToInterruptReload@')));
    const deps = ['BaseWeapon', 'Not_PreBool', 'NotEqual_ByteByte', 'EqualEqual_IntInt'];
    const parts = [], jumps = [];
    const guard = expr => {
      const jump = sequence(token(7), op(i32(0)), expr);
      jumps.push(jump);
      parts.push(jump);
    };
    if (!cleanup.includes(event)) {
      guard(playerExpressions(imp).isPlayer);
      deps.push('IsValid', 'GetOwner', 'BasePlayer', 'GreaterEqual_FloatFloat', 'BooleanAND');
    }
    guards.forEach(guard);
    // Both stock launcher stances allow a fresh press to cancel a reload.
    parts.push(set(interrupt, token(0x27)));
    if (event === start) {
      // OnTryStartReload also runs before CanReload on a repeated request.
      // Dual cyclic reload already animates both hands and never schedules the
      // ordinary ReloadWeapon timer. Otherwise CanReload treats that missing
      // timer as permission to restart the offhand during the current loop.
      // Leave the initial request and both native shell notifications alone.
      const clear = set(second, token(0x28));
      const reentry = and(busy, instance(second));
      const after = parts.reduce((pc, part) => pc + part.size, ret.address + 5 + reentry.size + clear.size);
      parts.push(sequence(token(7), op(i32(after)), reentry), clear);
    }
    if (!cleanup.includes(event)) {
      // Native TryFire clears the release latch *before* checking interruption.
      // Sample it at reload entry and on tick instead. Only a single converted
      // by this mod needs the held-input guard. A release re-arms the next tap.
      guard(event === start ? held : and(busy, held));
      parts.push(set(interrupt, token(0x28)));
    }
    const end = parts.reduce((pc, part) => pc + part.size, ret.address);
    for (const jump of jumps) jump.bytes.writeInt32LE(end, 1);
    const code = sequence(...parts);
    edits.push({ start: script.start - 8, end: script.start + script.size, bytes: concat(
      i32(script.memory + code.size, script.size + code.bytes.length),
      asset.body.subarray(script.start, ret.offset), code.bytes, asset.body.subarray(ret.offset, script.start + script.size)) });
    addDeps(asset, getExport(asset, event).record, deps.map(imp), depInserts);
  }
  return rewrite(asset, { names, edits, depInserts });
}

function verifyLauncherReload(file) {
  for (const event of [start, tick, ...cleanup]) {
    const { statements } = readScript(file, event);
    const active = !cleanup.includes(event);
    const writes = statements.filter(s => /^LetBool.*bCanFireToInterruptReload@BaseWeapon#/.test(s.desc));
    assert.equal(writes.length, active ? 2 : 1, event);
    const i = statements.indexOf(writes[0]);
    assert.match(statements[i - 3].desc, /^JumpIfNot.*Not_PreBool.*NotEqual_ByteByte.*AmmoType@BaseWeapon#.*ByteConst\(Value=10\)/);
    assert.match(statements[i - 2].desc, /^JumpIfNot.*EqualEqual_IntInt.*AmmoPerClip@BaseWeapon#.*IntConst\(Value=4\)/);
    assert.match(statements[i - 1].desc, /^JumpIfNot.*bUsesShotgunReload@BaseWeapon#/);
    assert.match(writes[0].desc, /Assignment=True/);
    const end = i + (event === start ? 5 : active ? 3 : 1);
    if (active) {
      assert.match(statements[i - 4].desc, /^JumpIfNot.*IsValid.*BasePlayer.*GetOwner/);
      const held = statements[end - 2];
      assert.match(held.desc, /^JumpIfNot.*BooleanAND.*GreaterEqual_FloatFloat.*ModHoldToFireChangedMode@BaseWeaponBP_C#.*FloatConst\(Value=0\.5\).*Not_PreBool.*bHasReleasedTrigger@BaseWeapon#/);
      assert.equal(held.desc.includes('bIsReloading@BaseWeapon#'), event === tick);
      assert.equal(held.bytes.readInt32LE(1), statements[end].address);
      assert.equal(statements[end - 1], writes[1]);
      assert.match(writes[1].desc, /Assignment=False/);
    }
    if (event === start) {
      assert.match(statements[i + 1].desc, /^JumpIfNot.*BooleanAND.*bIsReloading@BaseWeapon#.*bShouldReloadMesh1P2@BaseWeapon#/);
      assert.equal(statements[i + 1].bytes.readInt32LE(1), statements[i + 3].address);
      assert.match(statements[i + 2].desc, /^LetBool.*bShouldReloadMesh1P2@BaseWeapon#.*Assignment=False/);
    }
    for (const s of statements.slice(i - (active ? 4 : 3), i))
      assert.equal(s.bytes.readInt32LE(1), statements[end].address);
  }
}

// CyclicReloadInsertAmmo changes the next section of *both* first-person
// montages. If the last round was inserted on the right, a trailing left
// notification must not set Exit -> Exit on a hand already winding down.
// Always keep the notification that actually supplies the final round.
const insert = 'AnimNotify_ShotgunInsertShell';
function patchLauncherNotify(asset) {
  const script = readScript(asset.file, insert);
  const { statements } = script;
  assert.match(statements[0].desc, /^LocalFinalFunction.*ExecuteUbergraph_ABP_FPP/);
  const ret = statements.at(-2);
  assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');
  const names = [...asset.meta.Names], depInserts = [];
  const deps = new Set();
  const ref = label => {
    const i = importIndex(asset.meta, label);
    deps.add(i);
    return i;
  };
  const call = (kind, name, ...args) => sequence(token(kind), op(i32(ref(name)), 8), ...args, token(0x16));
  const ctx = (obj, value, prop = op(i32(0, 0), 8)) => sequence(token(0x19), obj, op(i32(value.size)), prop, value);
  const parent = asset.layout.exports.indexOf(getExport(asset, 'ABP_FPP_C')) + 1;
  const player = instance(field(names.indexOf('MyPlayerBP'), parent));
  const weapon = ctx(player, call(0x1c, 'GetCurrentWeapon'));
  const read = name => {
    if (!names.includes(name)) names.push(name);
    const prop = field(names.indexOf(name), ref('BaseWeapon'));
    return ctx(weapon, instance(prop), prop);
  };
  const gates = [
    call(0x68, 'IsValid', player),
    call(0x68, 'IsValid', weapon),
    read('bDualWield'),
    call(0x68, 'EqualEqual_ByteByte', read('AmmoType'), sequence(token(0x24), token(launcher))),
    call(0x68, 'EqualEqual_IntInt', read('AmmoPerClip'), sequence(token(0x1d), op(i32(4)))),
    read('bUsesShotgunReload'),
  ];
  // Share the exact native completion predicate used by the focus exit
  // patch, including the reserve check and the unlimited ammo exception.
  const at = statements.findIndex(s => /EndCurrentReload#.*NameConst\(Value=Exit\)/.test(s.desc));
  const test = statements[at - 1];
  assert.match(test.desc, /^JumpIfNot.*GetCurrentAmmoInClip#.*GetClipSize#.*GetCurrentAmmo#.*cheat.InfAmmo/);
  const complete = op(test.bytes.subarray(5), statements[at].address - test.address - 5);
  const active = read('bIsReloading');
  const size = gates.reduce((n, x) => n + 5 + x.size, 15 + active.size + complete.size);
  const whenFalse = (dest, expr) => sequence(token(7), op(i32(dest)), expr);
  const end = size + ret.address;
  const prefix = sequence(...gates.map(expr => whenFalse(size, expr)),
    whenFalse(end, active), whenFalse(size, complete), token(6), op(i32(end)));
  assert.equal(prefix.size, size);
  const rest = statements.map(s => {
    const bytes = Buffer.from(s.bytes);
    if (bytes[0] === 7 || bytes[0] === 6) bytes.writeInt32LE(bytes.readInt32LE(1) + size, 1);
    else assert(![0x4c, 0x4e, 0x4f].includes(bytes[0]), s.desc);
    return bytes;
  });
  assert.equal(concat(...rest).length, script.size);
  addDeps(asset, getExport(asset, insert).record, [...deps], depInserts);
  return rewrite(asset, { names, depInserts, edits: [{
    start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(script.memory + size, script.size + prefix.bytes.length), prefix.bytes, ...rest),
  }] });
}

function verifyLauncherNotify(file) {
  const { statements: s } = readScript(file, insert);
  const ret = s.at(-2).address;
  assert.match(s[9].desc, /^LocalFinalFunction.*ExecuteUbergraph_ABP_FPP/);
  assert.equal(s.filter(x => x.desc.startsWith('LocalFinalFunction(')).length, 1);
  const patterns = [/IsValid#.*MyPlayerBP@/, /IsValid#.*GetCurrentWeapon#/, /bDualWield@BaseWeapon#/,
    /EqualEqual_ByteByte#.*AmmoType@BaseWeapon#.*ByteConst\(Value=10\)/,
    /EqualEqual_IntInt#.*AmmoPerClip@BaseWeapon#.*IntConst\(Value=4\)/, /bUsesShotgunReload@BaseWeapon#/,
    /bIsReloading@BaseWeapon#/, /BooleanOR#.*GetCurrentAmmoInClip#.*GetClipSize#.*GetCurrentAmmo#.*cheat.InfAmmo/];
  for (const [i, pattern] of patterns.entries()) {
    assert.match(s[i].desc, pattern);
    assert.equal(s[i].bytes[0], 7);
    assert.equal(s[i].bytes.readInt32LE(1), i === 6 ? ret : s[9].address);
  }
  assert.equal(s[8].bytes[0], 6);
  assert.equal(s[8].bytes.readInt32LE(1), ret);
  const end = s.findIndex(x => /EndCurrentReload#.*NameConst\(Value=Exit\)/.test(x.desc));
  assert.deepEqual(s[7].bytes.subarray(5), s[end - 1].bytes.subarray(5));
  assert(s.slice(10, end).every(x => x.bytes[0] === 7 && x.bytes.readInt32LE(1) === s[end + 1].address));
}

module.exports = { patchLauncherReload, verifyLauncherReload, patchLauncherNotify, verifyLauncherNotify };
