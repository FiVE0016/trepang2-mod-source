'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, instance, letFloat, op, readScript,
  sequence, token } = require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, rewrite } = require('./upgrade-cheat-persistence.cjs');
const { addPrivateFloats } = require('./upgrade-focus-animation.cjs');

const focusHooks = [['BPActivateSlowMoFX', true], ['BPDectivateSlowMoFX', false]];
const start = 'BPOnWeaponReloadStart', tick = 'ReceiveTick';
const offhand = 'ModPendingOffhandReloadRate';
const dualTimer = 'PlayWeaponAnimation_DualWielded';
const timers = ['ReloadWeapon', 'TransferAmmoIntoMagazine', 'StopReload', 'PlayShotgunInsertShellAnimation'];
const ptr = index => op(i32(index), 8);
const call = (op, fn, ...args) => sequence(token(op), ptr(fn), ...args, token(0x16));
const context = (object, value, result = op(i32(0, 0), 8)) =>
  sequence(token(0x19), object, op(i32(value.size)), result, value);
const str = text => op(Buffer.from('\x1f' + text + '\0', 'ascii'));
const no = token(0x28);

// The player edges run BEFORE native retiming. Native already applies
// player/world to the active montage instances, and the inverse to remaining
// times in TrepangScaledTimerComp. Only the independent reload setting is
// missing. Use the same float constants as the original OnTryStartReload hook.
function scales(rates) {
  const normal = Math.fround(1 / rates.normalReloadSpeed);
  const focus = Math.fround(rates.player / rates.reloadSpeed);
  assert(normal > 0 && focus > 0 && Number.isFinite(normal + focus));
  return { normal, focus };
}

function insert(asset, event, generate) {
  const script = readScript(asset.file, event);
  const beforeGraph = focusHooks.some(([name]) => event === name);
  const at = script.statements.at(beforeGraph ? -3 : -2);
  assert.match(at.desc, beforeGraph ? /^LocalFinalFunction\(StackNode=ExecuteUbergraph_PlayerBP/ : /^Return\(/);
  const parts = [], jumps = [], marks = new Map();
  let pc = at.address;
  function add(code) { parts.push(code); pc += code.size; }
  function mark(label) { assert(!marks.has(label)); marks.set(label, pc); }
  function jump(label, test) {
    const branch = sequence(token(test ? 7 : 6), op(i32(0)), ...(test ? [test] : []));
    add(branch);
    jumps.push([branch, label]);
  }
  generate({ add, mark, jump });
  mark('end');
  for (const [branch, label] of jumps) {
    assert(marks.has(label));
    branch.bytes.writeInt32LE(marks.get(label), 1);
  }
  const code = sequence(...parts);
  return { start: script.start - 8, end: script.start + script.size, bytes: concat(
    i32(script.memory + code.size, script.size + code.bytes.length),
    asset.body.subarray(script.start, at.offset), code.bytes,
    asset.body.subarray(at.offset, script.start + script.size)) };
}

function patchLiveReload(asset, rates) {
  const { normal, focus } = scales(rates);
  if (normal === focus) return [asset.head, asset.body];

  const names = [...asset.meta.Names], imports = [], depInserts = [];
  const { owner, edit } = addPrivateFloats(asset, names, 'PlayerBP_C', 'InvisLerpedWeight', [offhand]);
  const edits = [edit], deps = new Set();
  const pending = field(names.indexOf(offhand), owner);
  const setPending = value => letFloat(pending, instance(pending), value);
  const references = new Map();
  const ref = (label, template) => {
    if (!references.has(label)) references.set(label, template ?
      ensureFunctionImport(asset, names, imports, label, template) : importIndex(asset.meta, label));
    const index = references.get(label);
    deps.add(index);
    return index;
  };
  const prop = (label, type) => {
    if (!names.includes(label)) names.push(label);
    return field(names.indexOf(label), ref(type));
  };
  const math = (label, ...args) => call(0x68, ref(label), ...args);
  const valid = value => math('IsValid', value);
  const positive = value => math('Greater_FloatFloat', value, f32(0));
  const mul = (a, b) => math('Multiply_FloatFloat', a, b);
  const eq = (a, b) => math('EqualEqual_FloatFloat', a, b);
  const current = call(0x1c, ref('GetCurrentWeapon'));
  const weapon = sequence(token(0x2e), ptr(ref('BaseWeaponBP_C')), current);
  const read = member => context(weapon, instance(member), member);
  const write = (member, value) => letFloat(member, read(member), value);
  const duration = prop('ReloadDurationMultiplier', 'BaseWeapon');
  const previous = prop('ModPreviousReloadDuration', 'BaseWeaponBP_C');
  const applied = prop('ModAppliedReloadDuration', 'BaseWeaponBP_C');
  const dual = read(prop('bDualWield', 'BaseWeapon'));
  const remaining = timer => call(0x68, ref('K2_GetTimerRemainingTime', 'K2_SetTimer'), weapon, str(timer));
  const reloading = call(0x1c, ref('GetIsWeaponReloading'));
  const waiting = positive(instance(pending));
  const clear = setPending(f32(0));
  const guardReload = (jump, exit) => {
    jump(exit, valid(weapon));
    jump(exit, reloading);
    jump(exit, positive(read(applied)));
    jump(exit, eq(read(applied), read(duration)));
  };

  // Only touch active reload montages. Other slots (including camera,
  // locomotion and impacts) retain their original rate and playback state.
  const mesh = (label, type) => {
    const field = prop(label, type);
    const component = type === 'BaseWeapon' ? read(field) : instance(field);
    const anim = context(component, call(0x1c, ref('GetAnimInstance')));
    const montage = context(anim, call(0x1c, ref('GetCurrentActiveMontage', 'Montage_Play')));
    const name = call(0x68, ref('GetObjectName', 'GetDisplayName'), montage);
    const isReload = call(0x68, ref('Contains', 'Conv_FloatToString'), name, str('reload'), no, no);
    const speed = context(anim, call(0x1c, ref('Montage_GetPlayRate', 'Montage_Play'), montage));
    return {
      guards: [valid(component), valid(anim), valid(montage), isReload],
      change: factor => context(anim, call(0x1c, ref('Montage_SetPlayRate', 'Montage_Play'),
        montage, mul(speed, factor))),
    };
  };
  const primary = mesh('Mesh1P', 'BasePlayer');
  const main = [primary, mesh('Mesh1P', 'BaseWeapon'), mesh('Mesh', 'Character'), mesh('Mesh3P', 'BaseWeapon')];
  const other = [mesh('Mesh1P2', 'BasePlayer'), mesh('Mesh1P2', 'BaseWeapon')];
  const adjust = ({ add, jump, mark }, group, factor) => {
    for (const item of group) {
      for (const guard of item.guards) jump(item, guard);
      add(item.change(factor));
      mark(item);
    }
  };

  for (const [event, entering] of focusHooks) {
    const from = entering ? normal : focus, to = entering ? focus : normal;
    const factor = f32(from / to);
    edits.push(insert(asset, event, block => {
      const { add, mark, jump } = block;
      guardReload(jump, 'end');
      // Both ownership checks must match. Repeated calls to the same edge
      // and unrelated weapon changes cannot compound a correction.
      jump('end', eq(read(applied), mul(read(previous), f32(from))));
      const retime = timer => math('K2_SetTimer', weapon, str(timer),
        mul(remaining(timer), f32(to / from)), no, f32(0), f32(0));
      for (const timer of timers) {
        jump(timer, positive(remaining(timer)));
        add(retime(timer));
        mark(timer);
      }
      // ShotgunReload_* uses previous/applied for later shell and exit
      // sections. Recompute from the saved original to avoid cumulative drift.
      add(write(duration, mul(read(previous), f32(to))));
      add(write(applied, read(duration)));
      adjust(block, main, factor);
      jump('reset', dual);
      // Native defers the second arm by 0.1 player seconds, caching its
      // original rate outside reflected fields. Once the callback fires,
      // correct the running offhand exactly once. A second edge cancels it.
      jump('live', positive(remaining(dualTimer)));
      for (const test of primary.guards) jump('reset', test);
      add(retime(dualTimer));
      add(setPending(math('SelectFloat', f32(0), factor, waiting)));
      jump('end');
      mark('live');
      jump('reset', math('Not_PreBool', waiting));
      adjust(block, other, factor);
      mark('reset');
      add(clear);
    }));
  }
  edits.push(insert(asset, tick, block => {
    const { add, mark, jump } = block;
    jump('end', waiting);
    guardReload(jump, 'reset');
    jump('reset', dual);
    jump('end', math('Not_PreBool', positive(remaining(dualTimer))));
    adjust(block, other, instance(pending));
    mark('reset');
    add(clear);
  }));
  edits.push(insert(asset, start, ({ add }) => add(clear)));
  for (const event of [tick, ...focusHooks.map(([name]) => name)]) {
    addDeps(asset, getExport(asset, event).record, [...deps], depInserts);
  }
  return rewrite(asset, { names, edits, imports, depInserts });
}

function verifyLiveReload(file, rates) {
  const { normal, focus } = scales(rates);
  const enabled = normal !== focus;
  for (const [event, entering] of [...focusHooks, [tick], [start]]) {
    const { statements } = readScript(file, event);
    const addresses = new Set(statements.map(s => s.address));
    for (const s of statements.filter(s => [6, 7, 0x4c].includes(s.bytes[0]))) {
      assert(addresses.has(s.bytes.readInt32LE(1)), event);
    }
    assert.equal(statements.some(s => s.desc.includes(offhand + '@')), enabled, event);
    if (!enabled || event === start) continue;
    const from = entering ? normal : focus, to = entering ? focus : normal;
    const end = statements.findLastIndex(s => s.desc.startsWith('Let(Property=[' + offhand + '@'));
    const begin = statements.slice(0, end).findLastIndex(s => s.desc.startsWith('Let(Property=[ModAppliedReloadDuration@'));
    const local = statements.slice(event === tick ? statements.findIndex(s => s.desc.includes(offhand + '@')) :
      statements.slice(0, begin).findLastIndex(s => s.desc.includes('GetIsWeaponReloading#')), end + 1);
    const correction = local.filter(s => s.desc.includes('StackNode=Montage_SetPlayRate#') &&
      s.desc.includes('StackNode=GetCurrentActiveMontage#') && s.desc.includes('StackNode=Montage_GetPlayRate#'));
    assert.equal(correction.length, event === tick ? 2 : 6, event);
    for (const s of correction) {
      const preceding = statements[statements.indexOf(s) - 1];
      assert.match(preceding.desc, /Contains#.*GetObjectName#.*GetCurrentActiveMontage#.*"reload"/);
      if (event === tick) assert(s.desc.includes(offhand + '@'));
      else assert(s.bytes.includes(f32(from / to).bytes));
    }
    if (event === tick) continue;
    const owned = local.find(s => s.desc.startsWith('Let(Property=[ModAppliedReloadDuration@'));
    assert.match(owned.desc, /ReloadDurationMultiplier@BaseWeapon#/);
    assert(statements[statements.indexOf(owned) - 1].bytes.includes(f32(to).bytes));
    for (const name of [...timers, dualTimer]) {
      const matches = local.filter(s => s.desc.includes('StackNode=K2_SetTimer#') &&
        s.desc.includes('StringConst(Value="' + name + '")'));
      assert.equal(matches.length, 1, name);
      assert.match(matches[0].desc, /Multiply_FloatFloat#.*K2_GetTimerRemainingTime#/);
      assert(matches[0].bytes.includes(f32(to / from).bytes));
      assert.match(statements[statements.indexOf(matches[0]) - 1].desc,
        name === dualTimer ? /Contains#.*"reload"/ : /Greater_FloatFloat#.*K2_GetTimerRemainingTime#/);
    }
  }
}

module.exports = { patchLiveReload, verifyLiveReload };
