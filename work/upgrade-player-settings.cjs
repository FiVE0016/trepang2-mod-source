'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { i32, concat, one, op, sequence, token, field, instance, letFloat, f32, importIndex, inspect,
  readScript } = require('./upgrade-reload.cjs');
const { addDeps, getExport, getProperty, replaceExport, rewrite, write, loadAsset } = require('./upgrade-cheat-persistence.cjs');
const { damageLatch, damageSync } = require('./upgrade-player-damage.cjs');

const player = 'CPPFPS/Content/Blueprint/Player/PlayerBP';
const controller = 'CPPFPS/Content/Blueprint/Player/PlayerControllerBP';
const actionTimer = 'ModActionCloakDuration';
const interactTimer = 'ModInteractCloakDuration';
const scopedTimer = 'ModInputCloakDuration';
const grenadeTimer = 'ModGrenadeCloakDuration';
const hostageTimer = 'ModHostageCloakDuration';
const hostageEvents = ['BPOnStartThrowHostage', 'BPOnReleaseHostage', 'BPOnThrowHostage'];
const meleeCloakCalls = new Map([
  ['BPKickMelee', new Map([[0x0a4c, 'BPStopInvis'], [0x0a64, 'SetInvisDuration0']])],
  ['SlideMelee', new Map([[0x03cd, 'SetInvisDuration0']])],
  ['ExecuteUbergraph_PlayerBP', new Map([[0x826e, 'SetInvisDuration0']])],
]);
const pointer = n => op(i32(n), 8);
const noResult = op(i32(0, 0), 8);
const stopName = 'BPStopInvis';
const call = (kind, target, ...args) => sequence(token(kind), pointer(target), ...args, token(0x16));
const ifFalse = (dest, condition) => sequence(token(0x07), op(i32(dest)), condition);
const jump = dest => sequence(token(0x06), op(i32(dest)));
const set = (member, expression) => letFloat(member, instance(member), expression);
const context = (object, expr, result = noResult) => sequence(token(0x19), object, op(i32(expr.size)), result, expr);

function classIndex(asset, name) {
  return asset.layout.exports.indexOf(getExport(asset, name)) + 1;
}

function scriptEdit(original, code) {
  return { start: original.start - 8, end: original.start + original.size,
    bytes: concat(i32(code.size, code.bytes.length), code.bytes) };
}

function aroundReturn(script, inserted) {
  const ret = script.statements.at(-2);
  assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');
  assert.equal(ret.address + 3, script.memory);
  return sequence(op(concat(...script.statements.slice(0, -2).map(s => s.bytes)), ret.address), inserted,
    op(concat(ret.bytes, script.statements.at(-1).bytes), 3));
}

function scaleKickDefaults(bytes, names, speed) {
  for (const [name, base] of [['MeleeKickDelay', 0.125], ['MeleeKickCooldown', 0.5]]) {
    const tag = concat(i32(names.indexOf(name), 0, names.indexOf('FloatProperty'), 0, 4, 0), Buffer.from([0]));
    const at = bytes.indexOf(tag);
    assert(at >= 0 && bytes.indexOf(tag, at + 1) < 0, name);
    assert.equal(bytes.readFloatLE(at + tag.length), base);
    bytes.writeFloatLE(base / speed, at + tag.length);
  }
}

function addFields(asset, names, fields) {
  const klass = getExport(asset, 'PlayerBP_C');
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  const count = classIndex(asset, 'PlayerBP_C') - 1;
  const children = i32(count, ...Array.from({ length: count }, (_, i) => count - i));
  const start = data.indexOf(children);
  assert(start >= 0);
  const at = start + children.length;
  assert.equal(data.readInt32LE(at), 266);
  const template = getProperty(asset, 'PlayerBP_C', 'FloatProperty', 'InvisLerpedWeight', 47);
  const newFields = fields.map(name => {
    const bytes = Buffer.from(template);
    bytes.writeInt32LE(names.indexOf(name), 8);
    bytes.writeBigUInt64LE(0x2000n, 28);
    return bytes;
  });
  data.writeInt32LE(266 + newFields.length, at);
  return replaceExport(asset, 'PlayerBP_C', concat(data.subarray(0, at + 4), ...newFields, data.subarray(at + 4)));
}

function patchPlayer(asset, settings) {
  const { meta } = asset;
  const imp = n => importIndex(meta, n);
  const names = [...meta.Names];
  const edits = [];
  const imports = [];
  const depInserts = [];
  const needAction = settings.cloakFire || settings.cloakHostage;
  const needScope = settings.cloakMelee || settings.cloakGrenade || settings.cloakHostage;
  const extraFields = [damageLatch, ...(needAction ? [actionTimer] : []), ...(settings.cloakInteract ? [interactTimer] : []),
    ...(needScope ? [scopedTimer] : []), ...(settings.cloakGrenade ? [grenadeTimer] : []),
    ...(settings.cloakHostage ? [hostageTimer] : [])];
  names.push(...extraFields);
  if (settings.meleeSpeed !== 1) {
    const name = 'Default__PlayerBP_C';
    const cdo = getExport(asset, name);
    const data = Buffer.from(asset.body.subarray(cdo.offset, cdo.offset + cdo.size));
    scaleKickDefaults(data, names, settings.meleeSpeed);
    edits.push(replaceExport(asset, name, data));
  }
  edits.push(addFields(asset, names, extraFields));
  const native = (name, ...args) => call(0x1c, imp(name), ...args);
  const math = (name, ...args) => call(0x68, imp(name), ...args);
  const duration = field(names.indexOf('InvisDuration'), imp('BasePlayer'));
  const owner = classIndex(asset, 'PlayerBP_C');
  const pending = needAction ? field(names.indexOf(actionTimer), owner) : null;
  const interacting = settings.cloakInteract ? field(names.indexOf(interactTimer), owner) : null;
  const scoped = needScope ? field(names.indexOf(scopedTimer), owner) : null;
  const grenadeSample = settings.cloakGrenade ? field(names.indexOf(grenadeTimer), owner) : null;
  const hostageScope = settings.cloakHostage ? field(names.indexOf(hostageTimer), owner) : null;
  const active = native('GetIsInvisActive');
  const addScript = (name, script, code, refs) => {
    edits.push(scriptEdit(script, code));
    addDeps(asset, getExport(asset, name).record, refs.map(ref => typeof ref === 'number' ? ref : imp(ref)), depInserts);
  };
  const and = (...args) => math('BooleanAND', ...args);
  const guardAt = (address, condition, ...body) => sequence(ifFalse(address + 5 + condition.size + body.reduce((n, x) => n + x.size, 0), condition), ...body);
  const damage = damageSync(asset, names, imports, field(names.indexOf(damageLatch), owner), set);
  const beginPlay = readScript(asset.file, 'ReceiveBeginPlay');
  addScript('ReceiveBeginPlay', beginPlay, aroundReturn(beginPlay, damage.code(beginPlay.memory - 3)), damage.refs);

  for (const [name, cloakCalls] of meleeCloakCalls) {
    if (!settings.cloakMelee && (name !== 'BPKickMelee' || settings.meleeSpeed === 1)) continue;
    const script = readScript(asset.file, name);
    const parts = script.statements.map((s, i) => {
      const length = (script.statements[i + 1]?.address ?? script.memory) - s.address;
      if (settings.cloakMelee && cloakCalls.has(s.address)) {
        assert(s.desc.includes(`VirtualFunctionName=${cloakCalls.get(s.address)},`), name);
        return op(Buffer.alloc(length, 0x0b));
      }
      if (name === 'BPKickMelee' && settings.meleeSpeed !== 1 && [0x48f, 0x705, 0x76b].includes(s.address)) {
        const oldTime = f32(s.address === 0x705 ? 0.2 : 0.75);
        const at = s.bytes.indexOf(oldTime.bytes);
        assert(at >= 0 && s.bytes.indexOf(oldTime.bytes, at + 1) < 0, s.desc);
        const bytes = Buffer.from(s.bytes);
        bytes.writeFloatLE(oldTime.bytes.readFloatLE(1) / settings.meleeSpeed, at + 1);
        return op(bytes, length);
      }
      return op(s.bytes, length);
    });
    edits.push(scriptEdit(script, sequence(...parts)));
  }

  if (settings.cloakFire) {
    const name = 'BPOnWeaponFired';
    const script = readScript(asset.file, name);
    const param = one(script.statements, s => s.desc.startsWith('LetValueOnPersistentFrame('));
    assert.match(param.desc, /AssignmentExpression=LocalVariable\(Variable=\[Weapon@BPOnWeaponFired#/);
    const weapon = op(param.bytes.subarray(17), 9);
    const clear = set(pending, f32(0));
    const capture = set(pending, instance(duration));
    const guard = guardAt(script.memory - 3 + clear.size, and(math('IsValid', weapon), active), capture);
    addScript(name, script, aroundReturn(script, sequence(clear, guard)), ['BasePlayer', 'GetIsInvisActive', 'BooleanAND', 'IsValid']);
  }

  {
    const name = 'ReceiveTick';
    const script = readScript(asset.file, name);
    let parts = pending ? set(pending, f32(0)) : op(Buffer.alloc(0));
    const refs = [];
    if (settings.cloakHostage) {
      assert.match(script.statements[0].desc, /AssignmentExpression=LocalVariable\(Variable=\[DeltaSeconds@ReceiveTick#/);
      const delta = op(script.statements[0].bytes.subarray(17), 9);
      const remaining = math('Subtract_FloatFloat', instance(duration), delta);
      const keep = and(active, native('GetHasAHostage'));
      parts = sequence(parts, guardAt(script.memory - 3 + parts.size, keep, set(pending, remaining)));
      refs.push('BasePlayer', 'Subtract_FloatFloat', 'BooleanAND', 'GetIsInvisActive', 'GetHasAHostage');
    }
    if (grenadeSample) {
      parts = sequence(parts, set(grenadeSample, f32(0)));
      parts = sequence(parts, guardAt(script.memory - 3 + parts.size, active, set(grenadeSample, instance(duration))));
      refs.push('BasePlayer', 'GetIsInvisActive');
    }
    parts = sequence(parts, damage.code(script.memory - 3 + parts.size));
    addScript(name, script, aroundReturn(script, parts), [...new Set([...refs, ...damage.refs])]);
  }

  if (!interacting && !scoped && !pending && !grenadeSample && !hostageScope) {
    return rewrite(asset, { names, edits, imports, depInserts });
  }

  if (hostageScope) {
    for (const name of hostageEvents) {
      const script = readScript(asset.file, name);
      const ret = script.statements.at(-2);
      assert(ret.desc.startsWith('Return('));
      const capture = guardAt(0, active, set(hostageScope, instance(duration)));
      const clear = set(hostageScope, f32(0));
      const original = script.statements.map(s => {
        if ([0x06, 0x07, 0x4c].includes(s.bytes[0])) {
          const bytes = Buffer.from(s.bytes);
          const target = bytes.readUInt32LE(1);
          assert(target <= ret.address && script.statements.some(t => t.address === target), name);
          bytes.writeUInt32LE(target + capture.size, 1);
          return bytes;
        }
        assert(!/CodeOffset=|PushingAddress=|ComputedJump|SwitchValue|SkipOffsetConst/.test(s.desc), name);
        return s === ret ? concat(clear.bytes, s.bytes) : s.bytes;
      });
      addScript(name, script, sequence(capture, op(concat(...original), script.memory + clear.size)), ['BasePlayer', 'GetIsInvisActive']);
    }
  }

  if (interacting) {
    const name = 'TogglePlayerControl';
    const script = readScript(asset.file, name);
    const trigger = one(script.statements, s => /^FinalFunction\(StackNode=DeactivateAllAbilities#/.test(s.desc));
    const capture = guardAt(trigger.address, active, set(interacting, instance(duration)));
    const cleanup = set(interacting, f32(0));
    const shift = address => address > trigger.address ? capture.size + cleanup.size : 0;
    const bytes = [];
    for (const statement of script.statements) {
      const instruction = Buffer.from(statement.bytes);
      if ([0x06, 0x07, 0x4c].includes(instruction[0])) {
        const destination = instruction.readUInt32LE(1);
        assert(script.statements.some(s => s.address === destination));
        instruction.writeUInt32LE(destination + shift(destination), 1);
      } else assert(!/CodeOffset=|PushingAddress=|ComputedJump|SwitchValue|SkipOffsetConst/.test(statement.desc));
      if (statement === trigger) bytes.push(capture.bytes);
      bytes.push(instruction);
      if (statement === trigger) bytes.push(cleanup.bytes);
    }
    addScript(name, script, op(concat(...bytes), script.memory + capture.size + cleanup.size), ['BasePlayer', 'GetIsInvisActive']);
  }
  const script = readScript(asset.file, stopName);
  const normal = script.statements;
  const finish = one(normal, s => s.desc.startsWith('LetBool(Variable=LocalOutVariable') && s.desc.endsWith('Assignment=False)'));
  const stopRefs = ['Greater_FloatFloat'];
  const guards = [];
  const clean = pending ? set(pending, f32(0)) : null;
  for (const marker of [scoped, hostageScope].filter(Boolean)) {
    guards.push({ condition: math('Greater_FloatFloat', instance(marker), f32(0)),
      writes: [set(duration, instance(marker))] });
    stopRefs.push('BasePlayer');
  }
  if (grenadeSample) {
    const timerName = 'GetTimerRemaining';
    assert(!names.includes(timerName));
    names.push(timerName);
    const offset = asset.layout.importStart + (-imp('SetTimer') - 1) * 28;
    const timerImport = Buffer.from(asset.head.subarray(offset, offset + 28));
    assert.equal(timerImport.readInt32LE(16), imp('TrepangScaledTimerComp'));
    timerImport.writeInt32LE(names.indexOf(timerName), 20);
    imports.push(timerImport);
    const timerIndex = -meta.Imports.length - imports.length;
    const timer = instance(field(names.indexOf('ScaledTimerComp'), imp('BaseCharacter')));
    const running = context(timer, call(0x1c, timerIndex, op(Buffer.from('\x1fSpawnGrenadeProjectile\0', 'ascii'))), grenadeSample);
    const condition = and(and(math('Greater_FloatFloat', instance(grenadeSample), f32(0)),
      math('EqualEqual_FloatFloat', instance(duration), f32(0))), and(math('IsValid', timer),
      math('EqualEqual_FloatFloat', running, f32(0))));
    guards.push({ condition, writes: [set(duration, instance(grenadeSample))] });
    stopRefs.push('BasePlayer', 'BaseCharacter', 'BooleanAND', 'EqualEqual_FloatFloat', 'IsValid');
    stopRefs.push(timerIndex);
  }

  if (interacting) {
    const condition = math('Greater_FloatFloat', instance(interacting), f32(0));
    // Interaction is bracketed around the native ability stop in TogglePlayerControl.
    guards.push({ condition, writes: [set(duration, instance(interacting))] });
    stopRefs.push('BasePlayer');
  }
  if (pending) {
    const condition = and(math('Greater_FloatFloat', instance(pending), f32(0)),
      math('EqualEqual_FloatFloat', instance(duration), f32(0)));
    guards.push({ condition, writes: [set(duration, instance(pending)), clean] });
    stopRefs.push('BasePlayer', 'BooleanAND', 'EqualEqual_FloatFloat');
  }
  const guardSize = ({ condition, writes }) => 5 + condition.size + 5 + writes.reduce((n, x) => n + x.size, 0);
  const originalStart = guards.reduce((n, guard) => n + guardSize(guard), 0) + (clean?.size ?? 0);
  const safeExit = originalStart + finish.address;
  let end = 0;
  const blocks = guards.map(guard => {
    end += guardSize(guard);
    return sequence(ifFalse(end, guard.condition), ...guard.writes, jump(safeExit));
  });
  const original = normal.map(statement => {
    const bytes = Buffer.from(statement.bytes);
    if ([0x06, 0x07].includes(bytes[0])) {
      const destination = bytes.readUInt32LE(1);
      assert(normal.some(s => s.address === destination));
      bytes.writeUInt32LE(originalStart + destination, 1);
    } else assert(!/CodeOffset=|PushingAddress=|ComputedJump|SwitchValue|SkipOffsetConst/.test(statement.desc));
    return bytes;
  });
  addScript(stopName, script, sequence(...blocks, ...(clean ? [clean] : []), op(concat(...original), script.memory)), [...new Set(stopRefs)]);
  return rewrite(asset, { names, edits, imports, depInserts });
}

function crossPlayer(asset, extra, ownerExpression, callback) {
  const { meta } = asset;
  const names = [...meta.Names];
  for (const name of [...extra, 'bIsInvisActive', 'InvisDuration']) if (!names.includes(name)) names.push(name);
  const imp = n => importIndex(meta, n);
  const ownerClass = imp('PlayerBP_C');
  const baseClass = imp('BasePlayer');
  const object = sequence(token(0x2e), pointer(ownerClass), ownerExpression(imp, names));
  const get = member => context(object, instance(member), member);
  const valid = call(0x68, imp('IsValid'), object);
  const active = get(field(names.indexOf('bIsInvisActive'), baseClass));
  const duration = get(field(names.indexOf('InvisDuration'), baseClass));
  const write = (name, expression) => {
    const member = field(names.indexOf(name), ownerClass);
    // Evaluate both player references from the controller frame, as a normal
    // Blueprint assignment to a property on another object does.
    return letFloat(member, get(member), expression);
  };
  const params = { object, valid, active, capture: name => write(name, duration), clear: name => write(name, f32(0)) };
  return { names, ...callback(params, imp) };
}

function controllerHooks(settings) {
  const hooks = [];
  if (settings.cloakMelee) hooks.push('Melee_K2Node_InputActionEvent_3', 'Melee_K2Node_InputActionEvent_4');
  if (settings.cloakHostage) hooks.push('Crouch_K2Node_InputActionEvent_22', 'Crouch_K2Node_InputActionEvent_23');
  if (settings.cloakGrenade) hooks.push('ThrowGrenade_K2Node_InputActionEvent_9');
  return hooks.map(n => 'InpActEvt_' + n);
}

function patchController(asset, settings) {
  const owner = classIndex(asset, 'PlayerControllerBP_C');
  const changes = crossPlayer(asset, [scopedTimer, ...(settings.cloakGrenade ? [grenadeTimer] : [])],
    (imp, names) => instance(field(names.indexOf('MyPlayer'), owner)), (ctx, imp) => {
      const { object, valid, active } = ctx;
      const edits = [];
      const depInserts = [];
      for (const name of controllerHooks(settings)) {
        const script = readScript(asset.file, name);
        const [input, action, ret, end] = script.statements;
        assert.equal(script.statements.length, 4);
        assert.match(action.desc, /^LocalFinalFunction\(StackNode=ExecuteUbergraph_PlayerControllerBP#/);
        assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');
        const refs = ['BasePlayer', 'PlayerBP_C', 'IsValid'];
        const conditions = [valid, active];
        if (name.includes('_Crouch_')) {
          conditions.push(context(object, call(0x1c, imp('GetHasAHostage'))));
          refs.push('GetHasAHostage');
        }
        const capture = ctx.capture(scopedTimer);
        const remember = name.includes('_ThrowGrenade_') ? ctx.capture(grenadeTimer) : op(Buffer.alloc(0));
        const target = action.address + conditions.reduce((sum, expr) => sum + 5 + expr.size, 0) + capture.size + remember.size;
        const clear = ctx.clear(scopedTimer);
        const code = sequence(op(input.bytes, action.address), ...conditions.map(expr => ifFalse(target, expr)),
          capture, remember, op(action.bytes, ret.address - action.address), ifFalse(target + ret.address - action.address + 5 + valid.size + clear.size, valid),
          clear, op(concat(ret.bytes, end.bytes), 3));
        edits.push(scriptEdit(script, code));
        addDeps(asset, getExport(asset, name).record, refs.map(imp), depInserts);
      }
      return { edits, depInserts };
    });
  return rewrite(asset, changes);
}

function verifyBranches(file, name) {
  const { statements } = readScript(file, name);
  for (const statement of statements.filter(s => [0x06, 0x07, 0x4c].includes(s.bytes[0]))) {
    assert(statements.some(next => next.address === statement.bytes.readUInt32LE(1)), `${name}: invalid branch`);
  }
  return statements.map(s => s.desc).join('\n');
}

function applyPlayerSettings(stock, entries, scratch, settings) {
  const current = { entries, get: entry => entries.get(entry) };
  const tree = path.join(scratch, 'player-settings');
  const apply = (asset, patch) => {
    const source = loadAsset(asset, stock, current);
    const [head, body] = patch(source, settings);
    for (const [extension, bytes] of [['.uasset', head], ['.uexp', body]]) {
      const filename = asset + extension;
      entries.set(filename, bytes);
      write(tree, filename, bytes);
    }
    return path.join(tree, asset);
  };
  const playerFile = apply(player, patchPlayer);
  const defaults = inspect(playerFile, '^Default__PlayerBP_C$', '--properties');
  assert.doesNotMatch(defaults, /^  bInvulnerable: True \(BoolProperty\)$/m);
  for (const name of ['ReceiveBeginPlay', 'ReceiveTick']) {
    const script = verifyBranches(playerFile, name);
    for (const term of ['GetConsoleVariableFloatValue', 'cheat.PlayerTakeDamageScale', 'GetInvulnerableState',
      'Parameters=[True]', 'Parameters=[False]', damageLatch]) assert(script.includes(term), `${name}: ${term}`);
  }
  for (const [name, original] of [['MeleeKickDelay', 0.125], ['MeleeKickCooldown', 0.5]]) {
    const value = defaults.match(new RegExp(`^  ${name}: (\\S+) \\(FloatProperty\\)$`, 'm'));
    assert.equal(Math.fround(Number(value[1])), Math.fround(original / settings.meleeSpeed), name);
  }
  assert.equal(verifyBranches(playerFile, 'BPOnWeaponFired').includes('ModActionCloakDuration'), settings.cloakFire);
  assert.equal(verifyBranches(playerFile, 'ReceiveTick').includes('Subtract_FloatFloat'), settings.cloakHostage);
  const stop = verifyBranches(playerFile, stopName);
  assert.equal(stop.includes(actionTimer), settings.cloakFire || settings.cloakHostage);
  assert.equal(stop.includes(interactTimer), settings.cloakInteract);
  assert.equal(stop.includes(hostageTimer), settings.cloakHostage);
  for (const name of hostageEvents) assert.equal(verifyBranches(playerFile, name).includes(hostageTimer), settings.cloakHostage);
  assert.equal(stop.includes('SpawnGrenadeProjectile') && stop.includes('GetTimerRemaining'), settings.cloakGrenade);
  assert.equal(verifyBranches(playerFile, 'TogglePlayerControl').includes(interactTimer), settings.cloakInteract);
  for (const [name, cloakCalls] of meleeCloakCalls) {
    const { statements } = readScript(playerFile, name);
    for (const [location, callee] of cloakCalls) {
      const target = statements.find(s => s.address === location);
      if (settings.cloakMelee) assert.equal(target.bytes[0], 0x0b, name);
      else assert(target.desc.includes(`VirtualFunctionName=${callee},`), name);
    }
  }
  const hooks = controllerHooks(settings);
  if (hooks.length) {
    const controllerFile = apply(controller, patchController);
    for (const name of hooks) {
      const checked = verifyBranches(controllerFile, name);
      const captures = name.includes('_ThrowGrenade_') ? [scopedTimer, grenadeTimer] : [scopedTimer];
      for (const marker of captures) {
        const assignment = checked.split('\n').find(s => s.startsWith(`Let(Property=[${marker}@`) && s.includes('InvisDuration@BasePlayer'));
        assert.match(assignment, /Variable=Context\(.*Assignment=Context\(.*InvisDuration@BasePlayer/);
      }
    }
  }
}

module.exports = { applyPlayerSettings };
