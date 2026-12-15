'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { baseWeaponPath, readScript, inspect, i32, concat, one, op, sequence, token, field, instance, letFloat,
  f32, importIndex } = require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, getProperty, loadAsset, replaceExport, rewrite, write } =
  require('./upgrade-cheat-persistence.cjs');
const { applyFocusAnimation, applyMontagePlayerClock, patchDynamicBlends } = require('./upgrade-focus-animation.cjs');
const { applyHostageClock, applyHostagePoseClock, hostageBlendTimings } = require('./upgrade-focus-hostage-position.cjs');
const { patchHostageThrowTime } = require('./upgrade-focus-hostage-throw.cjs');
const { applySwordChargeClock, patchSwordHoningTime } = require('./upgrade-focus-sword.cjs');
const { reactionBlendTimings } = require('./fix-focus-transitions.cjs');
const { applyVaultClock, vaultBlendTimings } = require('./upgrade-focus-vault.cjs');

const playerPath = 'CPPFPS/Content/Blueprint/Player/PlayerBP';
const modePath = 'CPPFPS/Content/Blueprint/Game/BaseGameMode';
const activate = 'BPActivateSlowMoFX';
const deactivate = 'BPDectivateSlowMoFX';
const clockPending = 'ModFocusClockPending';
const clockRequestedAt = 'ModFocusClockRequestedAt';
const slideCooldownStamp = 'ModLastSlideCooldownTime';
const meshes = [['Mesh1P', 'BasePlayer'], ['Mesh1P2', 'BasePlayer'], ['Mesh', 'Character'],
  ['MeshLegs', 'BasePlayer']];
const lockFields = [
  ['ModDualExitFire', 'bPlayerDisableFiring', 'PlayerEnableFiring'],
  ['ModDualExitMelee', 'bPlayerDisableMelee', 'PlayerEnableMelee'],
];
const fireRate = 'SlowMoFireRateMultiplier';
const burstRate = 'SlowMoBurstDelayMultiplier';
const stockFocusWorld = 0.35;
const animateMuzzleLight = 'AnimateMuzzleFlashLight';
const pointer = index => op(i32(index), 8);
const call = (opcode, index, ...args) => sequence(token(opcode), pointer(index), ...args, token(0x16));
const context = (object, code, result = op(i32(0, 0), 8)) =>
  sequence(token(0x19), object, op(i32(code.size)), result, code);
const guard = (address, condition, body) =>
  sequence(token(0x07), op(i32(address + 5 + condition.size + body.size)), condition, body);

function focusRates(settings) {
  const world = settings.focusWorldPercent / 100;
  const player = settings.focusPlayerPercent / 100;
  return { world, player, compensation: player / world, reloadSpeed: settings.focusReloadSpeed,
    normalReloadSpeed: settings.normalReloadSpeed };
}

function verifyMeshClocks(statements, rate) {
  for (const [mesh, owner] of meshes) {
    const name = new RegExp('\\b' + mesh + '@' + owner + '#');
    const writeRate = one(statements, statement => statement.desc.includes('GlobalAnimRateScale@SkeletalMeshComponent') &&
      name.test(statement.desc));
    const guard = statements[statements.indexOf(writeRate) - 1];
    const following = statements[statements.indexOf(writeRate) + 1];
    assert.match(guard.desc, /^JumpIfNot.*IsValid/);
    assert.match(guard.desc, name);
    assert.equal(guard.bytes.readInt32LE(1), following.address);
    assert(writeRate.bytes.subarray(-5).equals(f32(rate).bytes));
  }
}

function focusFireDelay(rates, property, stockMultiplier = 1) {
  // The native shot deadline and burst timer use world time. Preserve the player's
  // existing pacing when it is slower than the stock Focus interval.
  const stockDelay = stockMultiplier / stockFocusWorld;
  const playerDelay = (property === burstRate ? stockMultiplier : 1) / rates.player;
  return rates.world * Math.max(stockDelay, playerDelay);
}

function patchMuzzleParticles(asset, rates, names, imports, depInserts, ownerValid, focused) {
  const imp = name => importIndex(asset.meta, name);
  for (const name of ['CustomTimeDilation', 'SpawnedMuzzleParticle', 'Template']) {
    if (!names.includes(name)) names.push(name);
  }
  const particleClass = imp('ParticleSystemComponent');
  const muzzle = instance(field(names.indexOf('SpawnedMuzzleParticle'), imp('BaseWeapon')));
  const scale = field(names.indexOf('CustomTimeDilation'), particleClass);
  const template = field(names.indexOf('Template'), particleClass);
  const secondMesh = instance(field(names.indexOf('Mesh1P2'), imp('BaseWeapon')));
  const sceneFunction = name => ensureFunctionImport(asset, names, imports, name, 'SetVisibility');
  const countChildren = sceneFunction('GetNumChildrenComponents');
  const getChild = sceneFunction('GetChildComponent');
  const getSocket = sceneFunction('GetAttachSocketName');
  const math = (name, ...args) => call(0x68, imp(name), ...args);
  const int = value => sequence(token(0x1d), op(i32(value)));
  const lastIndex = math('Subtract_IntInt', context(secondMesh, call(0x1c, countChildren)), int(1));
  // In the native dual-spawn path the first muzzle particle is attached to Mesh1P2
  // before SpawnedMuzzleParticle is overwritten by the second spawn.
  const other = sequence(token(0x2e), pointer(particleClass), context(secondMesh, call(0x1c, getChild, lastIndex)));
  const valid = target => math('IsValid', target);
  const socket = target => context(target, call(0x1c, getSocket));
  const sameFlash = math('BooleanAND',
    math('EqualEqual_ObjectObject', context(other, instance(template), template),
      context(muzzle, instance(template), template)),
    math('EqualEqual_NameName', socket(other), socket(muzzle)));
  const rate = math('SelectFloat', f32(1 / rates.world), f32(1), focused);
  const setRate = target => letFloat(scale, context(target, instance(scale), scale), rate);
  const update = address => {
    const firing = math('BooleanAND', ownerValid, valid(muzzle));
    const primary = setRate(muzzle);
    const otherStart = address + 5 + firing.size + primary.size;
    const otherValid = valid(other);
    return guard(address, firing, sequence(primary, guard(otherStart, otherValid,
      guard(otherStart + 5 + otherValid.size, sameFlash, setRate(other)))));
  };
  const references = ['BaseWeapon', 'ParticleSystemComponent', 'SceneComponent', 'PlayerBP_C', 'GetOwner',
    'GetIsSlowMoActive', 'IsValid', 'BooleanAND', 'EqualEqual_ObjectObject', 'EqualEqual_NameName',
    'Subtract_IntInt', 'SelectFloat'].map(imp);
  return ['BPOnFireWeapon', 'ReceiveTick'].map(event => {
    addDeps(asset, getExport(asset, event).record, [...references, countChildren, getChild, getSocket], depInserts);
    return beforeReturn(asset, event, update);
  });
}

function patchDefaults(asset, names, target, properties) {
  const data = getExport(asset, target);
  let bytes = Buffer.from(asset.body.subarray(data.offset, data.offset + data.size));
  const endTag = i32(names.indexOf('None'), 0);
  assert(endTag.readInt32LE(0) >= 0);
  for (const [property, value, expected] of properties) {
    if (!names.includes(property)) names.push(property);
    const tag = concat(i32(names.indexOf(property), 0, names.indexOf('FloatProperty'), 0, 4, 0), Buffer.from([0]));
    const at = bytes.indexOf(tag);
    if (expected !== undefined) {
      assert(at >= 0 && bytes.indexOf(tag, at + 1) < 0, property);
      assert.equal(bytes.readFloatLE(at + tag.length), Math.fround(expected), property);
      bytes.writeFloatLE(value, at + tag.length);
    } else {
      assert.equal(at, -1, property);
      // A class default begins with its tagged properties. An inherited native float can be added there.
      bytes = concat(tag, f32(value).bytes.subarray(1), bytes);
    }
  }
  return replaceExport(asset, target, bytes);
}

function editScript(script, code) {
  return { start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(code.size, code.bytes.length), code.bytes) };
}

function beforeReturn(asset, name, suffix) {
  const script = readScript(asset.file, name);
  const ret = script.statements.at(-2);
  assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)', name);
  return editScript(script, sequence(op(asset.body.subarray(script.start, ret.offset), ret.address),
    suffix(ret.address, script), op(concat(ret.bytes, script.statements.at(-1).bytes), 3)));
}

function extendPlayerClass(asset, names, klass, fields) {
  const owner = 'PlayerBP_C';
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  const count = asset.layout.exports.indexOf(klass);
  const children = i32(count, ...Array.from({ length: count }, (_, index) => count - index));
  const start = data.indexOf(children);
  assert(start >= 0);
  const at = start + children.length;
  const template = getProperty(asset, owner, 'FloatProperty', 'InvisLerpedWeight', 47);
  const records = fields.map(name => {
    const definition = Buffer.from(template);
    definition.writeInt32LE(names.indexOf(name), 8);
    definition.writeBigUInt64LE(0x2000n, 28);
    return definition;
  });
  data.writeInt32LE(data.readInt32LE(at) + records.length, at);
  return replaceExport(asset, owner, concat(data.subarray(0, at + 4), ...records, data.subarray(at + 4)));
}

function useMovementDeltaForSlide(asset) {
  const name = 'SlideUpdate';
  const { statements } = readScript(asset.file, name);
  const owner = asset.layout.exports.indexOf(getExport(asset, name)) + 1;
  const local = label => {
    const index = asset.meta.Names.indexOf(label);
    assert(index >= 0, label);
    return sequence(token(0), field(index, owner)).bytes;
  };
  const movementDelta = local('LocalDeltaSeconds');
  const worldDelta = local('CallFunc_GetWorldDeltaSeconds_ReturnValue');
  const cache = one(statements, s => s.desc.startsWith('Let(Property=[LocalDeltaSeconds@SlideUpdate'));
  assert(cache.bytes.subarray(-movementDelta.length).equals(local('Delta')));
  const add = one(statements, s => s.desc.includes('StackNode=Add_FloatFloat') &&
    s.desc.includes('CurrentSlideDuration@PlayerBP_C'));
  // Change just the final operand. All exit branches, including the original focused duration, stay intact.
  const start = add.offset + add.bytes.length - worldDelta.length - 1;
  assert.equal(add.bytes.at(-1), 0x16);
  assert(asset.body.subarray(start, start + worldDelta.length).equals(worldDelta));
  return { start, end: start + worldDelta.length, bytes: movementDelta };
}

function patchSlideCooldown(asset, names, imports, depInserts, playerClass) {
  const start = 'StartSliding';
  // Audio time advances during Focus and freezes while the game is paused.
  const getCooldownTime = ensureFunctionImport(asset, names, imports, 'GetAudioTimeSeconds', 'GetWorldDeltaSeconds');
  const worldTime = call(0x68, importIndex(asset.meta, 'GetTimeSeconds'), token(0x17));
  const cooldownTime = call(0x68, getCooldownTime, token(0x17));
  const oldStamp = instance(field(names.indexOf('SlidingLastTime'), playerClass));
  const newStamp = field(names.indexOf(slideCooldownStamp), playerClass);
  const writeStamp = letFloat(newStamp, instance(newStamp), cooldownTime);
  const { statements } = readScript(asset.file, start);
  const readTime = one(statements, s => s.desc.includes('StackNode=GetTimeSeconds'));
  const cooldown = one(statements, s => /StackNode=Add_FloatFloat.*SlidingLastTime.*SlidingMaxFreq/.test(s.desc));
  const clockAt = readTime.offset + readTime.bytes.length - worldTime.bytes.length;
  const stampAt = cooldown.offset + cooldown.bytes.indexOf(oldStamp.bytes);
  assert(asset.body.subarray(clockAt, clockAt + worldTime.bytes.length).equals(worldTime.bytes));
  assert(stampAt >= cooldown.offset && cooldown.bytes.lastIndexOf(oldStamp.bytes) === stampAt - cooldown.offset);
  const edits = [
    { start: clockAt, end: clockAt + worldTime.bytes.length, bytes: cooldownTime.bytes },
    { start: stampAt, end: stampAt + oldStamp.bytes.length, bytes: instance(newStamp).bytes },
  ];
  for (const name of ['SlideOperation', 'StopSliding']) {
    const script = readScript(asset.file, name);
    const stamp = one(script.statements, s => s.desc.startsWith('Let(Property=[SlidingLastTime@'));
    const after = script.statements.indexOf(stamp) + 1;
    const insertion = script.statements[after].address;
    const result = script.statements.flatMap((statement, index) => {
      assert(!/ComputedJump|SwitchValue|SkipOffsetConst/.test(statement.desc), name);
      const bytes = Buffer.from(statement.bytes);
      if ([0x06, 0x07, 0x4c].includes(bytes[0])) {
        const target = bytes.readInt32LE(1);
        assert(script.statements.some(s => s.address === target), name);
        if (target >= insertion) bytes.writeInt32LE(target + writeStamp.size, 1);
      }
      const following = script.statements[index + 1]?.address ?? script.memory;
      const item = op(bytes, following - statement.address);
      return index === after ? [writeStamp, item] : [item];
    });
    edits.push(editScript(script, sequence(...result)));
  }
  for (const name of [start, 'SlideOperation', 'StopSliding']) {
    addDeps(asset, getExport(asset, name).record, [getCooldownTime], depInserts);
  }
  return edits;
}

function useHostageMontageDuration(asset) {
  const { statements } = readScript(asset.file, 'BPOnTakeHostage');
  const play = one(statements, s => s.desc.startsWith('Let(Property=[CallFunc_Montage_Play_ReturnValue@'));
  assert.match(play.desc, /StackNode=Montage_Play.*Anim_HostageGrab_Back.*Anim_HostageGrab_Front.*GetSlowmoPlayrate_Result/);
  const trailingArgs = sequence(token(0x24), token(0), f32(0), token(0x27), token(0x16)).bytes;
  assert(play.bytes.subarray(-trailingArgs.length).equals(trailingArgs));
  // The native grab timer uses world time. Request Duration so the returned value
  // includes both the montage playback rate and the animation asset's RateScale.
  const returnType = play.offset + play.bytes.length - trailingArgs.length + 1;
  return { start: returnType, end: returnType + 1, bytes: Buffer.from([1]) };
}

function matchHostageThrowMontages(statements) {
  return statements.filter(s => s.desc.includes('@BPOnStartThrowHostage') &&
    s.desc.includes('FinalFunction(StackNode=Montage_Play'));
}

function patchPlayer(asset, rates) {
  const stockGraph = readScript(asset.file, 'ExecuteUbergraph_PlayerBP').statements;
  for (const [mesh, owner] of meshes) {
    assert(stockGraph.some(statement => statement.desc.includes(mesh + '@' + owner + '#')), mesh);
  }
  const names = [...asset.meta.Names];
  const edits = [patchDefaults(asset, names, 'Default__PlayerBP_C', [
    ['SlowMoFactor', rates.world, stockFocusWorld],
    ['SlowMoWalkSpeedMultiplier', 1, 1.7],
  ])];
  const depInserts = [];
  const imports = [];
  if (rates.compensation !== 1) {
    edits.push(patchHostageThrowTime(asset, rates, depInserts), patchSwordHoningTime(asset, rates, depInserts));
  }
  const extraFields = [clockPending, clockRequestedAt, slideCooldownStamp, ...lockFields.map(([pending]) => pending)];
  for (const name of ['CustomTimeDilation', 'GlobalAnimRateScale', 'SlowMoDuration', ...extraFields]) {
    if (!names.includes(name)) names.push(name);
  }
  const imp = name => importIndex(asset.meta, name);
  const actorDilation = field(names.indexOf('CustomTimeDilation'), imp('Actor'));
  const animRate = field(names.indexOf('GlobalAnimRateScale'), imp('SkeletalMeshComponent'));
  const klass = getExport(asset, 'PlayerBP_C');
  const playerClass = asset.layout.exports.indexOf(klass) + 1;
  edits.push(extendPlayerClass(asset, names, klass, extraFields), useMovementDeltaForSlide(asset),
    ...patchSlideCooldown(asset, names, imports, depInserts, playerClass), useHostageMontageDuration(asset));
  const pendingClock = field(names.indexOf(clockPending), playerClass);
  const requestTime = field(names.indexOf(clockRequestedAt), playerClass);
  const getRealTime = ensureFunctionImport(asset, names, imports, 'GetRealTimeSeconds', 'GetWorldDeltaSeconds');
  const currentFrameTime = call(0x68, getRealTime, token(0x17));
  const setPendingClock = value => letFloat(pendingClock, instance(pendingClock), f32(value));
  const meshObject = (name, owner) => {
    assert(names.includes(name), name);
    return instance(field(names.indexOf(name), imp(owner)));
  };
  const setClock = (address, scale) => {
    const actor = letFloat(actorDilation, instance(actorDilation), f32(scale));
    let cursor = address + actor.size;
    const animations = meshes.map(([name, owner]) => {
      const mesh = meshObject(name, owner);
      const writeRate = letFloat(animRate, context(mesh, instance(animRate), animRate), f32(1 / scale));
      const guarded = guard(cursor, call(0x68, imp('IsValid'), mesh), writeRate);
      cursor += guarded.size;
      return guarded;
    });
    return sequence(actor, ...animations);
  };
  const clockDependencies = ['Actor', 'SkeletalMeshComponent', 'BasePlayer', 'Character', 'IsValid'].map(imp);
  for (const event of [activate, deactivate]) {
    const entering = event === activate;
    const script = readScript(asset.file, event);
    const [original, ret, end] = script.statements;
    assert.equal(script.statements.length, 3, event);
    assert.match(original.desc, /^LocalFinalFunction\(StackNode=ExecuteUbergraph_PlayerBP/);
    assert.equal(ret.desc, 'Return(ReturnExpression=Nothing)');
    // UWorld has already sampled this frame's delta when Focus is activated from input.
    const request = entering
      ? sequence(letFloat(requestTime, instance(requestTime), currentFrameTime), setPendingClock(1))
      : setPendingClock(0);
    const prefix = sequence(setClock(0, 1), request);
    const code = sequence(prefix, op(original.bytes, ret.address),
      op(concat(ret.bytes, end.bytes), 3));
    edits.push(editScript(script, code));
    addDeps(asset, getExport(asset, event).record,
      [...clockDependencies, ...(entering ? [getRealTime] : [])], depInserts);
  }
  const math = (name, ...args) => call(0x68, imp(name), ...args);
  const releases = lockFields.map(([, , name]) => ensureFunctionImport(asset, names, imports, name, 'GetHasAHostage'));
  const tick = getExport(asset, 'ReceiveTick');
  const duration = field(names.indexOf('SlowMoDuration'), imp('BasePlayer'));
  const delta = sequence(token(0), field(names.indexOf('DeltaSeconds'), asset.layout.exports.indexOf(tick) + 1));
  edits.push(beforeReturn(asset, 'ReceiveTick', address => {
    const active = call(0x1c, imp('GetIsSlowMoActive'));
    const waiting = math('Greater_FloatFloat', instance(pendingClock), f32(0));
    const frameAdvanced = math('Greater_FloatFloat', currentFrameTime, instance(requestTime));
    const compensate = letFloat(duration, instance(duration), math('FClamp',
      math('Add_FloatFloat', instance(duration), math('Multiply_FloatFloat', delta, f32(1 - stockFocusWorld / rates.player))),
      f32(0), call(0x1c, imp('GetSlowMoDurationMax'))));
    const meter = guard(address, math('BooleanAND', active, math('Not_PreBool', waiting)), compensate);
    // The Tick delta has already been calculated, so the meter uses the new rate from the next Tick.
    const clockReady = math('BooleanAND', active, math('BooleanAND', waiting, frameAdvanced));
    const clockAt = address + meter.size;
    const applyClock = guard(clockAt, clockReady,
      sequence(setClock(clockAt + 5 + clockReady.size, rates.compensation), setPendingClock(0)));
    let cursor = address + meter.size + applyClock.size;
    const noHostage = math('Not_PreBool', call(0x1c, imp('GetHasAHostage')));
    const finish = lockFields.map(([name], index) => {
      const pending = field(names.indexOf(name), playerClass);
      const clear = letFloat(pending, instance(pending), f32(0));
      const armed = math('Greater_FloatFloat', instance(pending), f32(0));
      const unlock = guard(cursor + 5 + armed.size + clear.size, noHostage, call(0x1c, releases[index]));
      const block = guard(cursor, armed, sequence(clear, unlock));
      cursor += block.size;
      return block;
    });
    return sequence(meter, applyClock, ...finish);
  }));
  const deps = ['BasePlayer', 'FClamp', 'Add_FloatFloat', 'Multiply_FloatFloat', 'GetSlowMoDurationMax',
    'GetIsSlowMoActive', 'Not_PreBool', 'GetHasAHostage', 'Greater_FloatFloat', 'BooleanAND'];
  addDeps(asset, tick.record, [...new Set([...deps.map(imp), ...clockDependencies, getRealTime, ...releases])], depInserts);
  return rewrite(asset, { names, edits, imports, depInserts });
}

function patchBaseWeapon(asset, rates) {
  const names = [...asset.meta.Names];
  const imp = name => importIndex(asset.meta, name);
  const imports = [];
  const edits = [patchDefaults(asset, names, 'Default__BaseWeaponBP_C', [
    [fireRate, focusFireDelay(rates, fireRate)], [burstRate, focusFireDelay(rates, burstRate)],
  ])];
  for (const [, locked] of lockFields) if (!names.includes(locked)) names.push(locked);
  for (const [pending] of lockFields) names.push(pending);
  const owner = () => sequence(token(0x2e), pointer(imp('PlayerBP_C')), call(0x1c, imp('GetOwner')));
  const ownerValid = call(0x68, imp('IsValid'), owner());
  const focused = context(owner(), call(0x1c, imp('GetIsSlowMoActive')));
  const depInserts = [];
  if (rates.world !== rates.player) edits.push(patchDynamicBlends(asset, rates.world / rates.player, depInserts));
  const weaponClass = asset.layout.exports.indexOf(getExport(asset, 'BaseWeaponBP_C')) + 1;
  const lightTimeline = field(names.indexOf('MuzzleFlashLightTimeline'), weaponClass);
  const ignoreDilation = ensureFunctionImport(asset, names, imports, 'SetIgnoreTimeDilation', 'SetPlayRate');
  edits.push(beforeReturn(asset, animateMuzzleLight, () =>
    context(instance(lightTimeline), call(0x1c, ignoreDilation, ownerValid))));
  addDeps(asset, getExport(asset, animateMuzzleLight).record,
    [imp('TimelineComponent'), imp('PlayerBP_C'), imp('GetOwner'), imp('IsValid'), ignoreDilation], depInserts);
  edits.push(...patchMuzzleParticles(asset, rates, names, imports, depInserts, ownerValid, focused));
  const event = 'BPOnStopDualWield';
  edits.push(beforeReturn(asset, event, address => {
    const start = address + 5 + ownerValid.size + 5 + focused.size;
    let cursor = start;
    const queue = lockFields.map(([pending, locked]) => {
      const flag = field(names.indexOf(locked), imp('BaseCharacter'));
      const state = context(owner(), instance(flag), flag);
      const allowed = call(0x68, imp('Not_PreBool'), state);
      const mark = field(names.indexOf(pending), imp('PlayerBP_C'));
      const action = letFloat(mark, context(owner(), instance(mark), mark), f32(1));
      const block = guard(cursor, allowed, action);
      cursor += block.size;
      return block;
    });
    const enqueue = guard(address + 5 + ownerValid.size, focused, sequence(...queue));
    // This event runs before native code applies the two extra locks. Release on the next player tick,
    // and leave any lock which was already active at the time of the transition to its original owner.
    return guard(address, ownerValid, enqueue);
  }));
  addDeps(asset, getExport(asset, event).record,
    ['BaseCharacter', 'PlayerBP_C', 'GetOwner', 'GetIsSlowMoActive', 'IsValid', 'Not_PreBool'].map(imp), depInserts);
  return rewrite(asset, { names, edits, imports, depInserts });
}

function patchMode(asset, rates) {
  const names = [...asset.meta.Names];
  const edits = [patchDefaults(asset, names, 'Default__BaseGameMode_C', [
    ['PlayerSlowMoSpeedupFactor', rates.compensation],
  ])];
  return rewrite(asset, { names, edits });
}

function patchWeaponCadence(stock, entries, scratch, rates, load, publish) {
  for (const header of stock.entries.keys()) {
    if (!/^CPPFPS\/Content\/Weapon\/(?!.*\/(?:Animations|Textures|Materials|Effects|Meshes)\/).*\/[^/]+\.uasset$/.test(header)) continue;
    const rawHeader = stock.get(header);
    if (![fireRate, burstRate].some(name => rawHeader.includes(Buffer.from(name + '\0')))) continue;
    const name = header.slice(0, -7);
    const asset = load(name);
    const owner = 'Default__' + path.posix.basename(name) + '_C';
    const report = inspect(asset.file, '^' + owner + '$', '--properties');
    const properties = [fireRate, burstRate].flatMap(prop => {
      const tagged = report.match(new RegExp(`^  ${prop}: (\\S+) \\(FloatProperty\\)$`, 'm'));
      if (!tagged) return [];
      const original = Number(tagged[1]);
      const value = focusFireDelay(rates, prop, original);
      return [[prop, value, original]];
    });
    if (!properties.length) continue;
    const names = [...asset.meta.Names];
    publish(name, rewrite(asset, { names, edits: [patchDefaults(asset, names, owner, properties)] }));
    const final = inspect(path.join(scratch, name), '^' + owner + '$', '--properties');
    for (const [prop, value] of properties) verifyFloat(final, prop, value);
  }
}

function verifyFloat(report, label, value) {
  const match = report.match(new RegExp(`^  ${label}: (\\S+) \\(FloatProperty\\)$`, 'm'));
  assert(match && Math.fround(Number(match[1])) === Math.fround(value), label);
}

function applyFocus(stock, entries, scratch, settings) {
  const rates = focusRates(settings);
  const changed = { entries, get: name => entries.get(name) };
  const load = name => loadAsset(name, stock, changed);
  const publish = (name, [head, body]) => {
    for (const [ext, bytes] of [['.uasset', head], ['.uexp', body]]) {
      entries.set(name + ext, bytes);
      write(scratch, name + ext, bytes);
    }
  };
  for (const [name, patch] of [[playerPath, patchPlayer], [modePath, patchMode], [baseWeaponPath, patchBaseWeapon]]) {
    publish(name, patch(load(name), rates));
  }
  applyFocusAnimation(stock, entries, scratch, rates);
  applyHostageClock(stock, entries, scratch);
  applySwordChargeClock(stock, entries, scratch, rates);
  patchWeaponCadence(stock, entries, scratch, rates, load, publish);
  const playerFile = path.join(scratch, playerPath);
  const player = inspect(playerFile, '^Default__PlayerBP_C$', '--properties');
  verifyFloat(player, 'SlowMoFactor', rates.world);
  verifyFloat(player, 'SlowMoWalkSpeedMultiplier', 1);
  const grab = readScript(playerFile, 'BPOnTakeHostage').statements;
  const grabMontage = one(grab, s => s.desc.startsWith('Let(Property=[CallFunc_Montage_Play_ReturnValue@'));
  assert.match(grabMontage.desc, /GetSlowmoPlayrate_Result.*ByteConst\(Value=1\), FloatConst\(Value=0\), True/);
  if (rates.compensation !== 1) {
    const { statements } = readScript(playerFile, 'BPOnStartThrowHostage');
    for (const montage of matchHostageThrowMontages(statements)) {
      assert.match(montage.desc, /Montage_Play.*SelectFloat.*GetIsSlowMoActive/);
    }
    assert.match(statements.at(-3).desc, /^Let.*ReturnValue@BPOnStartThrowHostage.*Divide_FloatFloat.*SelectFloat.*GetIsSlowMoActive/);
    assert.match(one(statements, statement => statement.desc.includes('StackNode=StopWeaponAnimationAll')).desc,
      /StackNode=SelectFloat.*GetIsSlowMoActive/);
    const hone = readScript(playerFile, 'InitiateSwordHoningAttackMovement').statements;
    assert.match(one(hone, statement => statement.desc.startsWith('Let(Property=[SwordHoning_TravelSpeed@')).desc,
      /Multiply_FloatFloat.*MapRangeClamped.*SelectFloat.*GetIsSlowMoActive/);
    for (const branch of hone.filter(s => [0x06, 0x07, 0x4c].includes(s.bytes[0]))) {
      assert(hone.some(s => s.address === branch.bytes.readInt32LE(1)), 'InitiateSwordHoningAttackMovement');
    }
    for (const branch of statements.filter(s => [0x06, 0x07, 0x4c].includes(s.bytes[0]))) {
      assert(statements.some(s => s.address === branch.bytes.readInt32LE(1)));
    }
  }
  const slide = readScript(playerFile, 'SlideUpdate').statements;
  assert(slide.some(s => /StackNode=Add_FloatFloat.*CurrentSlideDuration@PlayerBP_C.*LocalDeltaSeconds@SlideUpdate/.test(s.desc)));
  const reopen = readScript(playerFile, 'StartSliding').statements;
  assert(reopen.some(s => /StackNode=Add_FloatFloat.*ModLastSlideCooldownTime@.*SlidingMaxFreq@/.test(s.desc)));
  assert(reopen.some(s => s.desc.includes('StackNode=GetAudioTimeSeconds')));
  for (const name of ['SlideOperation', 'StopSliding']) {
    const statements = readScript(playerFile, name).statements;
    const stamp = one(statements, s => s.desc.startsWith('Let(Property=[SlidingLastTime@'));
    assert.match(statements[statements.indexOf(stamp) + 1].desc, /ModLastSlideCooldownTime@.*GetAudioTimeSeconds/);
    for (const statement of statements.filter(s => [0x06, 0x07, 0x4c].includes(s.bytes[0]))) {
      assert(statements.some(s => s.address === statement.bytes.readInt32LE(1)), name);
    }
  }
  verifyFloat(inspect(path.join(scratch, modePath), '^Default__BaseGameMode_C$', '--properties'),
    'PlayerSlowMoSpeedupFactor', rates.compensation);
  for (const [event, pendingValue] of [[activate, 1], [deactivate, 0]]) {
    const statements = readScript(playerFile, event).statements;
    assert.match(statements[0].desc, /CustomTimeDilation@Actor/);
    assert(statements[0].bytes.subarray(-5).equals(f32(1).bytes));
    verifyMeshClocks(statements, 1);
    const pending = one(statements, s => s.desc.startsWith('Let(Property=[ModFocusClockPending@PlayerBP_C'));
    assert(pending.bytes.subarray(-5).equals(f32(pendingValue).bytes));
    if (event === activate) assert(statements.some(s => /ModFocusClockRequestedAt.*GetRealTimeSeconds/.test(s.desc)));
    assert(statements.at(-3).desc.startsWith('LocalFinalFunction(StackNode=ExecuteUbergraph_PlayerBP'));
  }
  const tick = readScript(playerFile, 'ReceiveTick').statements;
  const apply = tick.findIndex(s => s.desc.startsWith('Let(Property=[CustomTimeDilation@Actor'));
  assert(apply > 0);
  assert.match(tick[apply - 1].desc, /^JumpIfNot.*GetIsSlowMoActive.*ModFocusClockPending.*GetRealTimeSeconds.*ModFocusClockRequestedAt/);
  assert(tick[apply].bytes.subarray(-5).equals(f32(rates.compensation).bytes));
  verifyMeshClocks(tick, 1 / rates.compensation);
  const baseFile = path.join(scratch, baseWeaponPath);
  const weapon = inspect(baseFile, '^Default__BaseWeaponBP_C$', '--properties');
  verifyFloat(weapon, fireRate, focusFireDelay(rates, fireRate));
  verifyFloat(weapon, burstRate, focusFireDelay(rates, burstRate));
  const muzzleLight = readScript(baseFile, animateMuzzleLight).statements;
  assert.match(muzzleLight.at(-3).desc, /MuzzleFlashLightTimeline.*SetIgnoreTimeDilation.*IsValid.*GetOwner/);
  if (rates.world !== rates.player) {
    const play = readScript(baseFile, 'PlayAnimSequence').statements;
    const dynamic = play.filter(s => s.desc.includes('FinalFunction(StackNode=PlaySlotAnimationAsDynamicMontage'));
    assert.equal(dynamic.length, 2);
    assert.match(dynamic[0].desc, /Multiply_FloatFloat.*BlendIn_6_.*Multiply_FloatFloat.*BlendOut_8_/);
    const multiplier = f32(rates.world / rates.player).bytes;
    assert(dynamic[0].bytes.indexOf(multiplier) >= 0);
    assert.notEqual(dynamic[0].bytes.indexOf(multiplier), dynamic[0].bytes.lastIndexOf(multiplier));
    for (const branch of play.filter(s => [0x06, 0x07, 0x4c].includes(s.bytes[0]))) {
      assert(play.some(s => s.address === branch.bytes.readInt32LE(1)), 'PlayAnimSequence');
    }
  }
  for (const [file, name, checks] of [
    [playerFile, 'ReceiveTick', ['SlowMoDuration@BasePlayer', ...lockFields.map(([, , release]) => release)]],
    [baseFile, 'BPOnStopDualWield', lockFields.flatMap(([pending, locked]) => [pending, locked])],
    ...['BPOnFireWeapon', 'ReceiveTick'].map(event => [baseFile, event,
      ['CustomTimeDilation@ParticleSystemComponent', 'SpawnedMuzzleParticle@BaseWeapon',
        'GetChildComponent', 'EqualEqual_NameName', 'EqualEqual_ObjectObject']]),
  ]) {
    const { statements } = readScript(file, name);
    for (const check of checks) assert(statements.some(statement => statement.desc.includes(check)), check);
    for (const statement of statements.filter(s => [0x06, 0x07].includes(s.bytes[0]))) {
      assert(statements.some(target => target.address === statement.bytes.readInt32LE(1)), name);
    }
  }
  // The action montage rates already follow the player. Their
  // blend durations are still evaluated in world time.
  applyMontagePlayerClock(stock, entries, path.join(scratch, 'action-blends'), rates,
    [...hostageBlendTimings, ...vaultBlendTimings, ...reactionBlendTimings]);
  applyVaultClock(stock, entries, path.join(scratch, 'vault'), rates);
  applyHostagePoseClock(stock, entries, path.join(scratch, 'hostage-pose'));
  console.log(`Focus clocks: world ${settings.focusWorldPercent}%, player ${settings.focusPlayerPercent}%`);
}

module.exports = { applyFocus, focusRates };
