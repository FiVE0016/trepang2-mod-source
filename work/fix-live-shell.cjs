'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, instance, letFloat, one, op, readScript, sequence, token } =
  require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, getProperty, replaceExport, rewrite } =
  require('./upgrade-cheat-persistence.cjs');

const arms = 'ABP_FPP_C', notify = 'AnimNotify_ShotgunInsertShell', update = 'BlueprintUpdateAnimation';
const finished = 'OnFinishedReload';
const reset = [finished, 'OnStartedReload', 'OnEquipped', 'OnDropped', 'OnAnimReset', 'BlueprintInitializeAnimation'];
const delay = 'ModShellExitDelay', remaining = 'ModShellExitRemaining', weapon = 'ModShellExitWeapon';
const self = token(0x17);
const ptr = index => op(i32(index), 8);
const call = (kind, index, ...args) => sequence(token(kind), ptr(index), ...args, token(0x16));
const context = (obj, code, result = op(i32(0, 0), 8)) =>
  sequence(token(0x19), obj, op(i32(code.size)), result, code);
const put = (where, value) => sequence(token(0x5f), where, value);
const normal = 0.25;
function focusedDelay(rates) {
  const value = Math.fround(normal * rates.world / rates.reloadSpeed);
  assert(value > 0 && Number.isFinite(value));
  return value;
}

// Build 15205727 has a parameterless empty OnFinishedReload on the arm
// instance. It is safe as the expiry callback of a *tracking* timer only.
// The actual completion still belongs exclusively to BaseCharacter.
function checkCallback(file) {
  const first = readScript(file, finished).statements[0];
  assert.match(first.desc, /^LocalFinalFunction\(StackNode=ExecuteUbergraph_ABP_FPP#/);
  const entry = first.bytes.readInt32LE(6);
  const graph = readScript(file, 'ExecuteUbergraph_ABP_FPP').statements;
  assert.equal(one(graph, s => s.address === entry).desc, 'PopExecutionFlow');
  assert(!graph.some(s => s.desc.includes('"' + finished + '"')));
}

function addState(asset, names) {
  const klass = getExport(asset, arms);
  const owner = asset.layout.exports.indexOf(klass) + 1;
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  const children = i32(owner - 1, ...Array.from({ length: owner - 1 }, (_, i) => owner - 1 - i));
  const start = data.indexOf(children);
  assert(start >= 0 && start === data.lastIndexOf(children));
  const count = start + children.length;
  const records = [delay, remaining, weapon].map(label => {
    const record = label === weapon ? getProperty(asset, arms, 'ObjectProperty', 'Weapon', 51) :
      getProperty(asset, arms, 'FloatProperty', 'DT', 47);
    assert(!names.includes(label));
    record.writeInt32LE(names.length, 8);
    record.writeBigUInt64LE(0x2000n, 28);
    names.push(label);
    return record;
  });
  data.writeInt32LE(data.readInt32LE(count) + records.length, count);
  return { owner, edit: replaceExport(asset, arms,
    concat(data.subarray(0, count + 4), ...records, data.subarray(count + 4))) };
}

function append(asset, event, build) {
  const script = readScript(asset.file, event);
  const ret = one(script.statements, s => s.bytes[0] === 4);
  assert.equal(ret.address + 3, script.memory);
  let pc = ret.address;
  const parts = [], targets = [], marks = new Map();
  const add = code => { parts.push(code); pc += code.size; };
  const mark = key => { assert(!marks.has(key)); marks.set(key, pc); };
  const jump = (key, test) => {
    const code = sequence(token(test ? 7 : 6), op(i32(0)), ...(test ? [test] : []));
    targets.push([key, code]);
    add(code);
  };
  build({ add, mark, jump });
  mark('end');
  for (const [key, code] of targets) {
    assert(marks.has(key));
    code.bytes.writeInt32LE(marks.get(key), 1);
  }
  const code = sequence(...parts);
  return { start: script.start - 8, end: script.start + script.size, bytes: concat(
    i32(script.memory + code.size, script.size + code.bytes.length),
    asset.body.subarray(script.start, ret.offset), code.bytes,
    asset.body.subarray(ret.offset, script.start + script.size)) };
}

function patchLiveShell(asset, rates) {
  const focus = focusedDelay(rates);
  if (focus === normal) return [asset.head, asset.body];
  checkCallback(asset.file);
  const names = [...asset.meta.Names], imports = [], depInserts = [];
  const { owner, edit } = addState(asset, names);
  const deps = new Set(), refs = new Map();
  const ref = (label, template) => {
    if (!refs.has(label)) refs.set(label, template ?
      ensureFunctionImport(asset, names, imports, label, template) : importIndex(asset.meta, label));
    const index = refs.get(label);
    deps.add(index);
    return index;
  };
  const key = (label, type = owner) => {
    if (!names.includes(label)) names.push(label);
    return field(names.indexOf(label), type);
  };
  const math = (name, ...args) => call(0x68, ref(name), ...args);
  const valid = obj => math('IsValid', obj);
  const positive = expr => math('Greater_FloatFloat', expr, f32(0));
  const equal = (a, b) => call(0x68, ref('EqualEqual_ObjectObject', 'EqualEqual_FloatFloat'), a, b);
  const player = instance(key('MyPlayerBP'));
  const playerField = key('ABP_FPP', ref('PlayerBP_C'));
  const primary = context(player, instance(playerField), playerField);
  const current = context(player, call(0x1c, ref('GetCurrentWeapon')));
  const shotgun = sequence(token(0x2e), ptr(ref('BP_Shotgun_C')), current);
  const active = context(player, call(0x1c, ref('GetIsWeaponReloading', 'GetIsSlowMoActive')));
  const focused = context(player, call(0x1c, ref('GetIsSlowMoActive')));
  const desired = math('SelectFloat', f32(focus), f32(normal), focused);
  const total = key(delay), left = key(remaining), saved = key(weapon);
  const onPrimary = member => context(primary, instance(member), member);
  const clear = sequence(letFloat(total, instance(total), f32(0)), put(instance(saved), token(0x2a)));
  const timer = op(Buffer.from('\x1f' + finished + '\0', 'ascii'));
  const track = (target, seconds) => call(0x68, ref('K2_SetTimer', 'IsValid'),
    target, timer, seconds, token(0x28), f32(0), f32(0));
  const timeLeft = call(0x68, ref('K2_GetTimerRemainingTime', 'IsValid'), self, timer);
  const none = sequence(token(0x21), op(i32(names.indexOf('None'), 0), 12));
  const shell = readScript(asset.file, notify).statements;
  const exit = one(shell, s => /EndCurrentReload#.*NameConst\(Value=Exit\)/.test(s.desc));
  assert(exit.bytes.includes(f32(focus).bytes));
  const last = shell[shell.indexOf(exit) - 1];
  assert.match(last.desc, /^JumpIfNot.*GetCurrentAmmoInClip#.*GetClipSize#.*GetCurrentAmmo#.*cheat.InfAmmo/);
  const finalShell = op(last.bytes.subarray(5), exit.address - last.address - 5);

  // The notify has already run CyclicReloadInsertAmmo, then the original
  // focus-only Exit override. Keep both intact. Both arms share one native
  // handle, so the most recent notify always owns one primary-arm tracker.
  const edits = [edit, append(asset, notify, ({ add, jump }) => {
    for (const test of [valid(player), valid(primary), valid(shotgun), equal(instance(key('Weapon')), current),
      active, finalShell]) jump('end', test);
    add(put(onPrimary(saved), shotgun));
    add(letFloat(total, onPrimary(total), desired));
    add(track(primary, desired));
  })];

  edits.push(append(asset, update, ({ add, mark, jump }) => {
    jump('end', positive(instance(total)));
    for (const test of [valid(player), equal(primary, self), valid(instance(saved)),
      equal(current, instance(saved)), active]) jump('clear', test);
    jump('end', math('Not_PreBool', math('EqualEqual_FloatFloat', desired, instance(total))));
    add(letFloat(left, instance(left), timeLeft));
    jump('clear', positive(instance(left)));
    // The private handle and our timer share the same world timer manager.
    // Read it only on edges, preserving the unplayed fraction even at 0.01%.
    const ratio = math('Divide_FloatFloat', desired, instance(total));
    add(letFloat(left, instance(left), math('Multiply_FloatFloat', instance(left), ratio)));
    jump('clear', positive(instance(left)));
    // 141190F20 replaces the private StopReload handle. 142AA1040 seeks
    // only an exact section match. None is absent from the stock body and
    // weapon reload montages, so this never seeks back to the Exit section.
    add(context(player, call(0x1c, ref('EndCurrentReload'), instance(left), token(0x27), none)));
    add(track(self, instance(left)));
    add(letFloat(total, instance(total), desired));
    jump('end');
    mark('clear');
    add(clear);
  }));
  for (const name of reset) edits.push(append(asset, name, ({ add }) => add(clear)));
  for (const label of ['BasePlayer', 'BaseCharacter', 'BaseWeaponBP_C']) ref(label);
  for (const name of [notify, update]) addDeps(asset, getExport(asset, name).record, [...deps], depInserts);
  return rewrite(asset, { names, imports, edits, depInserts });
}

function verifyLiveShell(file, rates) {
  const focus = focusedDelay(rates);
  const enabled = focus !== normal;
  for (const name of [notify, update, ...reset]) {
    const { statements } = readScript(file, name);
    const addresses = new Set(statements.map(s => s.address));
    for (const branch of statements.filter(s => [6, 7, 0x4c].includes(s.bytes[0])))
      assert(addresses.has(branch.bytes.readInt32LE(1)), name);
    assert.equal(statements.some(s => s.desc.includes(delay + '@')), enabled, name);
    if (!enabled) continue;
    const local = statements.map(s => s.desc);
    if (name !== notify) {
      assert(local.some(s => /^LetObj.*ModShellExitWeapon@.*NoObject/.test(s)), name);
      assert(local.some(s => /^Let\(Property=\[ModShellExitDelay@.*FloatConst\(Value=0\)/.test(s)), name);
    }
    if (reset.includes(name)) continue;
    const tracker = one(statements, s => /K2_SetTimer#.*"OnFinishedReload"/.test(s.desc));
    assert.match(tracker.desc, /False, FloatConst\(Value=0\), FloatConst\(Value=0\)/);
    const save = one(statements, s => /^Let\(Property=\[ModShellExitDelay@.*SelectFloat#/.test(s.desc));
    assert(save.bytes.includes(f32(focus).bytes) && save.bytes.includes(f32(normal).bytes));
    const exit = one(statements, s => s.desc.includes('EndCurrentReload#'));
    assert(exit.address < tracker.address);
    if (name === notify) {
      assert.match(exit.desc, /True, NameConst\(Value=Exit\)/);
      assert(exit.bytes.includes(f32(focus).bytes));
      assert.match(tracker.desc, /ABP_FPP@.*SelectFloat#.*GetIsSlowMoActive#/);
      assert.match(local[statements.indexOf(save) - 1], /^LetObj.*ModShellExitWeapon@.*DynamicCast.*GetCurrentWeapon#/);
      const guards = local.slice(statements.indexOf(exit) + 1, statements.indexOf(save) - 1);
      assert.match(guards.join(' '), /IsValid.*MyPlayerBP@.*IsValid.*ABP_FPP@.*IsValid.*DynamicCast.*EqualEqual_ObjectObject.*Weapon@.*GetCurrentWeapon#.*GetIsWeaponReloading#.*GetCurrentAmmoInClip#.*cheat.InfAmmo/);
    } else {
      assert.match(exit.desc, /ModShellExitRemaining@.*True, NameConst\(Value=None\)/);
      assert.match(tracker.desc, /Self.*ModShellExitRemaining@/);
      const start = local.findIndex(s => /^JumpIfNot.*ModShellExitDelay@/.test(s));
      assert(start >= 0);
      const guards = local.slice(start, statements.indexOf(exit));
      assert.match(guards.join(' '), /Greater_FloatFloat#.*MyPlayerBP@.*ABP_FPP@.*Self.*IsValid.*ModShellExitWeapon@.*EqualEqual_ObjectObject.*GetCurrentWeapon#.*ModShellExitWeapon@.*GetIsWeaponReloading#.*Not_PreBool.*EqualEqual_FloatFloat.*ModShellExitDelay@/);
      assert.match(guards.at(-4), /K2_GetTimerRemainingTime#.*Self.*"OnFinishedReload"/);
      assert.match(guards.at(-3), /Greater_FloatFloat#.*ModShellExitRemaining@/);
      assert.match(guards.at(-2), /Multiply_FloatFloat#.*ModShellExitRemaining@.*Divide_FloatFloat#.*SelectFloat#.*ModShellExitDelay@/);
      assert.match(guards.at(-1), /Greater_FloatFloat#.*ModShellExitRemaining@/);
    }
  }
  if (enabled) checkCallback(file);
}

module.exports = { patchLiveShell, verifyLiveShell };
