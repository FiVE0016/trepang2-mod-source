'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, instance, letFloat, one, op, readScript, sequence, token } =
  require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, getProperty, replaceExport, rewrite } = require('./upgrade-cheat-persistence.cjs');

const event = 'BPOnTakeHostage';
const arms = 'ABP_FPP_C', soldier = 'ABP_TPP_Soldier_C';
const pointer = index => op(i32(index), 8);
const call = (kind, index, ...args) => sequence(token(kind), pointer(index), ...args, token(0x16));
const context = (target, result, code) => sequence(token(0x19), target, op(i32(code.size)), result, code);
const struct = (owner, property) => sequence(token(0x42), property, owner);
const scaled = (time, rates) => time * rates.world / rates.player;

const player = 'PlayerBP_C';
const tick = 'ReceiveTick';
const grabClips = ['front', 'back'].flatMap(side => [
  'amt_player_hostage_grab_' + side + '_enemy',
  'a_player_hostage_grab_' + side + '_shield_enemy_Montage',
]);
const clocks = ['ModGrabStartClock', 'ModGrabElapsed', 'ModGrabHandOwned', 'ModGrabMeshOriginal', 'ModGrabMeshWritten'];
const references = [['ModGrabMesh', 'SkeletalMeshComponent'], ['ModGrabClip', 'AnimMontage']];

// The references belong to a single successful grab. Keep the original mesh
// even if the player has already released it when the cancellation is seen.
function addState(asset, names, deps) {
  const klass = getExport(asset, player);
  const owner = asset.layout.exports.indexOf(klass) + 1;
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  const children = i32(owner - 1, ...Array.from({ length: owner - 1 }, (_, i) => owner - 1 - i));
  const start = data.indexOf(children);
  assert(start >= 0 && start === data.lastIndexOf(children));
  const count = start + children.length;
  const records = [...clocks.map(label => [label]), ...references].map(([label, type]) => {
    const record = type ? getProperty(asset, player, 'ObjectProperty', 'ABP_FPP', 51) :
      getProperty(asset, player, 'FloatProperty', 'InvisLerpedWeight', 47);
    assert(!names.includes(label));
    record.writeInt32LE(names.length, 8);
    names.push(label);
    record.writeBigUInt64LE(0x2000n, 28);
    if (type) record.writeInt32LE(importIndex(asset.meta, type), 47);
    return record;
  });
  data.writeInt32LE(data.readInt32LE(count) + records.length, count);
  addDeps(asset, klass.record, references.map(([, type]) => importIndex(asset.meta, type)), deps);
  return replaceExport(asset, player, concat(data.subarray(0, count + 4), ...records, data.subarray(count + 4)));
}

// Append before the sole return. Resolve jump offsets in VM bytes after all
// the guard blocks have been emitted. The old return address is the entry.
function insertCode(script, asset, emit, grab = false, beforeGraph = false) {
  const ret = script.statements.at(beforeGraph ? -3 : -2);
  assert.equal(script.statements.filter(s => s.bytes[0] === 4).length, 1);
  if (beforeGraph) assert.match(ret.desc, /^LocalFinalFunction.*ExecuteUbergraph_PlayerBP/);
  else assert.equal(ret.bytes[0], 4);
  const parts = [], targets = [], labels = new Map();
  let cursor = ret.address;
  const add = part => { parts.push(part); cursor += part.size; };
  const label = key => { assert(!labels.has(key)); labels.set(key, cursor); };
  const branch = (key, test) => {
    const code = sequence(token(test ? 7 : 6), op(i32(0)), ...(test ? [test] : []));
    targets.push({ key, code });
    add(code);
  };
  emit({ add, label, branch });
  label('done');
  for (const { key, code } of targets) {
    assert(labels.has(key), key);
    code.bytes.writeInt32LE(labels.get(key), 1);
  }
  const start = Buffer.from(asset.body.subarray(script.start, ret.offset));
  if (grab) {
    assert.equal(start[0], 0x4c);
    assert.equal(start.readInt32LE(1), ret.address);
    start.writeInt32LE(cursor, 1); // Invalid grabs must not reset a running transfer.
  }
  const code = sequence(op(start, ret.address), ...parts,
    op(asset.body.subarray(ret.offset, script.start + script.size), script.memory - ret.address));
  return { start: script.start - 8, end: script.start + script.size,
    bytes: concat(i32(code.size, code.bytes.length), code.bytes) };
}

// The animated grab overlays two independent idle poses. They must finish
// entering underneath the montage, or its last frame reveals a half-raised arm
// and an NPC still blending out of locomotion. Set each instance at the start
// of every successful grab. Leave all exit times, links and blend curves alone.
function patchHostageIdle(asset, rates) {
  if (rates.world === rates.player) return [asset.head, asset.body];
  const names = [...asset.meta.Names], imports = [], depInserts = [];
  const deps = new Set();
  const stateEdit = addState(asset, names, depInserts);
  assert(names.includes('ModFeedbackDelta'));
  const name = value => {
    if (!names.includes(value)) names.push(value);
    return names.indexOf(value);
  };
  const ref = index => { deps.add(index); return index; };
  const existing = label => ref(importIndex(asset.meta, label));
  const add = (type, owner, label) => {
    if (asset.meta.Imports.includes(label)) return existing(label);
    imports.push(i32(name('/Script/CoreUObject'), 0, name(type), 0, owner, name(label), 0));
    return ref(-asset.meta.Imports.length - imports.length);
  };
  const runtime = add('Package', 0, '/Script/AnimGraphRuntime');
  const twoWay = add('ScriptStruct', runtime, 'AnimNode_TwoWayBlend');
  const listBase = add('ScriptStruct', runtime, 'AnimNode_BlendListBase');
  const boolBlend = add('ScriptStruct', existing('/Script/Engine'), 'InputAlphaBoolBlend');
  const arraySet = ref(ensureFunctionImport(asset, names, imports, 'Array_Set', 'Array_Add'));
  const readNode = (object, type, kind, index) => {
    const member = field(name('AnimGraphNode_' + kind), type, index + 1);
    return context(object, member, instance(member));
  };
  const focus = call(0x1c, existing('GetIsSlowMoActive'));
  const duration = seconds => call(0x68, existing('SelectFloat'), f32(scaled(seconds, rates)), f32(seconds), focus);
  const isValid = object => call(0x68, existing('IsValid'), object);

  const script = readScript(asset.file, event);
  const { statements } = script;
  const owner = label => asset.layout.exports.indexOf(getExport(asset, label)) + 1;
  const firstPerson = instance(field(name('ABP_FPP'), owner('PlayerBP_C')));
  const mesh = one(statements, s => /^LetObj.*CallFunc_GetAnimInstance_ReturnValue@BPOnTakeHostage/.test(s.desc));
  assert.match(mesh.desc, /Hostage@BPOnTakeHostage.*Mesh@Character.*GetAnimInstance#/);
  const npcAnim = sequence(token(0), field(name('CallFunc_GetAnimInstance_ReturnValue'), owner(event)));
  assert(mesh.bytes.subarray(1, 18).equals(npcAnim.bytes));
  const npc = sequence(token(0x2e), pointer(existing(soldier)), npcAnim);
  // HasHostage -> TwoWayBlend_15 (A = free, B = a_player_hostage_idle).
  const handNode = readNode(firstPerson, existing(arms), 'TwoWayBlend', 15);
  const blend = struct(handNode, field(name('AlphaBoolBlend'), twoWay));
  const time = field(name('BlendInTime'), boolBlend);
  const hand = letFloat(time, struct(blend, time), duration(0.1));
  // bIsHostage -> BlendListByBool_17. True selects pose 0. UE4 Array_Set
  // writes only that element of the current soldier's existing float array.
  const bodyNode = readNode(npc, existing(soldier), 'BlendListByBool', 17);
  const array = struct(bodyNode, field(name('BlendTime'), listBase));
  const library = sequence(token(0x20), pointer(existing('Default__KismetArrayLibrary')));
  const setBody = context(library, op(i32(0, 0), 8),
    call(0x1c, arraySet, array, token(0x25), duration(0.3), token(0x28)));

  const state = ([label]) => field(name(label), owner(player));
  const [clock, elapsed, armOwned, original, written] = clocks.map(label => state([label]));
  const [meshRef, clipRef] = references.map(state);
  const heldMesh = instance(meshRef), clip = instance(clipRef);
  const obj = (id, expr) => sequence(token(0x5f), instance(id), expr);
  const set = (id, expr) => letFloat(id, instance(id), expr);
  const math = (label, ...xs) => call(0x68, existing(label), ...xs);
  const positive = id => math('Greater_FloatFloat', instance(id), f32(0));
  const above = value => math('GreaterEqual_FloatFloat', instance(elapsed), f32(value));
  const not = value => math('Not_PreBool', value);
  const equal = (a, b) => math('EqualEqual_FloatFloat', a, b);
  const desired = math('SelectFloat', f32(rates.player / rates.world), f32(1), focus);
  const pending = field(name('ModFocusClockPending'), owner(player));
  const current = math('SelectFloat', f32(1), desired, positive(pending));
  const starting = instance(clock);
  const switched = math('NotEqual_FloatFloat', current, instance(clock));
  const objMesh = obj => {
    const m = field(name('Mesh'), existing('Character'));
    return context(obj, m, instance(m));
  };
  const heldActor = call(0x1c, existing('GetMyHostage'));
  const hasHostage = call(0x1c, existing('GetHasAHostage'));
  const sameMesh = not(math('NotEqual_ObjectObject', objMesh(heldActor), heldMesh));
  const delta = field(name('ModFeedbackDelta'), owner(player));
  const voidResult = op(i32(0, 0), 8);
  const anim = context(heldMesh, voidResult, call(0x1c, existing('GetAnimInstance')));
  const rate = field(name('GlobalAnimRateScale'), existing('SkeletalMeshComponent'));
  const meshRate = context(heldMesh, rate, instance(rate));
  const setRate = value => letFloat(rate, meshRate, value);
  const fn = label => ref(ensureFunctionImport(asset, names, imports, label, 'Montage_Play'));
  const playing = fn('Montage_IsPlaying'), playRate = fn('Montage_GetPlayRate'), setPlay = fn('Montage_SetPlayRate');
  const isPlaying = (object, m) => context(object, voidResult, call(0x1c, playing, m));
  const getPlay = context(anim, voidResult, call(0x1c, playRate, clip));
  const writePlay = value => context(anim, voidResult, call(0x1c, setPlay, clip, value));
  existing('AnimInstance');
  existing('AnimMontage');

  // TwoWayBlend_15 normally has a Bool source, a linear 0.1 s fade-in and
  // immediate fade-out. UE copies the duration when the target changes.
  // Take over the existing Float input only if Focus changes during that fade.
  const mode = field(name('AlphaInputType'), twoWay), weight = field(name('Alpha'), twoWay);
  const initialized = field(name('bInitialized'), boolBlend);
  const modeValue = value => letFloat(mode, struct(handNode, mode), sequence(token(0x24), token(value)));
  const alpha = value => letFloat(weight, struct(handNode, weight), value);
  const releaseArm = ({ branch, add, label }, key) => {
    branch(key, positive(armOwned));
    add(set(armOwned, f32(0)));
    branch(key, isValid(firstPerson));
    // Re-enter Bool at its current target instead of starting a second fade.
    add(sequence(token(0x14), struct(blend, initialized), token(0x28)));
    add(alpha(f32(1)));
    add(modeValue(1));
    label(key);
  };
  const releaseBody = ({ branch, add, label }, key, restore = desired) => {
    branch(key, positive(original));
    branch(key, isValid(heldMesh));
    // Another animation system may have taken over the mesh in the meantime.
    branch(key, equal(meshRate, instance(written)));
    add(setRate(instance(original)));
    branch(key, isValid(clip));
    branch(key, isValid(anim));
    branch(key, isPlaying(anim, clip));
    branch(key, equal(getPlay, starting));
    add(writePlay(restore));
    label(key);
    add(set(original, f32(0)));
  };
  const clear = sequence(set(clock, f32(0)), obj(meshRef, token(0x2a)), obj(clipRef, token(0x2a)));
  function finish(block) {
    releaseArm(block, 'handFinished');
    releaseBody(block, 'bodyFinished');
    block.add(clear);
  }
  const end = statements.at(-2);
  assert.match(end.desc, /^Return.*ReturnValue@BPOnTakeHostage/);
  assert.match(statements.at(-3).desc, /^Let.*ReturnValue@BPOnTakeHostage.*Multiply_FloatFloat/);
  const start = insertCode(script, asset, block => {
    const { add, branch, label } = block;
    finish(block);
    add(set(clock, desired));
    add(set(elapsed, f32(0)));
    branch('body', isValid(firstPerson));
    add(hand);
    label('body');
    branch('done', isValid(npc));
    add(setBody);
    // The four variants are the only clips passed to the soldier's
    // Montage_Play here. Never capture a replacement hit or death montage.
    for (const clipName of grabClips) {
      const assetClip = sequence(token(0x20), pointer(existing(clipName)));
      branch(clipName, isPlaying(npc, assetClip));
      add(obj(clipRef, assetClip));
      add(obj(meshRef, objMesh(sequence(token(0), field(name('Hostage'), owner(event))))));
      branch('done');
      label(clipName);
    }
  }, true);
  const update = insertCode(readScript(asset.file, tick), asset, block => {
    const { add, branch, label } = block;
    branch('done', positive(clock));
    branch('finish', hasHostage);
    branch('finish', not(above(0.3)));
    add(set(elapsed, math('Add_FloatFloat', instance(elapsed), instance(delta))));
    branch('restoreHand', not(above(0.1)));
    branch('restoreHand', isValid(firstPerson));
    branch('body', math('BooleanOR', switched, positive(armOwned)));
    add(set(armOwned, f32(1)));
    add(alpha(math('FClamp', math('Multiply_FloatFloat', instance(elapsed), f32(10)), f32(0), f32(1))));
    add(modeValue(0));
    branch('body');
    label('restoreHand');
    releaseArm(block, 'body');

    // BlendListByBool_17 uses ExpOut and keeps an inaccessible array of
    // active blends. Change its effective delta only while the grab is
    // active. Keep mesh scale × montage play rate equal to the player's
    // current rate. Never restart a montage or touch the actor's clock.
    branch('restoreBody', switched);
    branch('restoreBody', isValid(heldMesh));
    branch('restoreBody', isValid(heldActor));
    branch('restoreBody', sameMesh);
    branch('restoreBody', isValid(clip));
    branch('restoreBody', isValid(anim));
    branch('restoreBody', isPlaying(anim, clip));
    branch('capture', positive(original));
    branch('finish', equal(meshRate, instance(written)));
    branch('apply');
    label('capture');
    branch('done', math('Greater_FloatFloat', meshRate, f32(0)));
    add(set(original, meshRate));
    add(set(written, math('Multiply_FloatFloat', instance(original),
      math('Divide_FloatFloat', current, starting))));
    add(setRate(instance(written)));
    label('apply');
    branch('done', not(equal(getPlay, starting)));
    add(writePlay(starting));
    branch('done');
    label('restoreBody');
    releaseBody(block, 'restored');
    branch('done');
    label('finish');
    finish(block);
  });
  const cleanup = ['ReceiveEndPlay', 'OnHostageDie', 'BPOnReleaseHostage'].map(hook => {
    const edit = insertCode(readScript(asset.file, hook), asset, block => {
      block.branch('done', positive(clock));
      finish(block);
    });
    return [hook, edit];
  });
  // Native Focus changes multiply or divide all playing montage rates after
  // these events. Undo only our paired adjustment before that multiplication.
  for (const [hook, previousRate] of [['BPActivateSlowMoFX', 1], ['BPDectivateSlowMoFX', rates.player / rates.world]]) {
    const edit = insertCode(readScript(asset.file, hook), asset, block => {
      releaseBody(block, 'restored', f32(previousRate));
    }, false, true);
    cleanup.push([hook, edit]);
  }
  for (const hook of [event, tick, ...cleanup.map(([hook]) => hook)]) {
    addDeps(asset, getExport(asset, hook).record, [...deps], depInserts);
  }
  return rewrite(asset, { names, imports, depInserts, edits: [stateEdit, start, update, ...cleanup.map(([, edit]) => edit)] });
}

function verifyHostageIdle(file, rates) {
  const { statements } = readScript(file, event);
  const tickCode = readScript(file, tick).statements;
  if (rates.world === rates.player) {
    assert(!statements.some(s => /BlendInTime@|StackNode=Array_Set#/.test(s.desc)));
    assert(!tickCode.some(s => s.desc.includes('ModGrab')));
    return;
  }
  const hand = one(statements, s => s.desc.includes('BlendInTime@'));
  const body = one(statements, s => s.desc.includes('StackNode=Array_Set#'));
  assert.match(hand.desc, /BlendInTime@.*AlphaBoolBlend@.*AnimGraphNode_TwoWayBlend_15@.*SelectFloat.*GetIsSlowMoActive/);
  assert.match(body.desc, /Array_Set#.*BlendTime@.*AnimGraphNode_BlendListByBool_17@.*IntZero.*SelectFloat.*GetIsSlowMoActive.*False/);
  for (const [s, value] of [[hand, 0.1], [body, 0.3]]) {
    assert(s.bytes.includes(concat(f32(scaled(value, rates)).bytes, f32(value).bytes)));
  }
  assert.equal(statements[0].bytes.readInt32LE(1), statements.at(-2).address);
  assert.equal(statements.filter(s => /StackNode=Montage_Play#/.test(s.desc)).length, 2);
  assert.equal(statements.filter(s => /Montage_IsPlaying#.*ObjectConst/.test(s.desc)).length, grabClips.length);
  for (const list of [statements, tickCode,
    ...['ReceiveEndPlay', 'OnHostageDie', 'BPOnReleaseHostage'].map(hook => readScript(file, hook).statements)]) {
    const addresses = new Set(list.map(s => s.address));
    for (const s of list.filter(s => [6, 7, 0x4c].includes(s.bytes[0]))) assert(addresses.has(s.bytes.readInt32LE(1)));
    for (const pattern of [/bInitialized@InputAlphaBoolBlend.*Assignment=False/,
      /GlobalAnimRateScale@.*ModGrabMesh@.*ModGrabMeshOriginal@/,
      /Montage_SetPlayRate#.*ModGrabClip@.*SelectFloat.*GetIsSlowMoActive/,
      /LetObj.*ModGrabMesh@.*NoObject/, /LetObj.*ModGrabClip@.*NoObject/]) {
      assert(list.some(s => pattern.test(s.desc)), String(pattern));
    }
  }
  for (const [hook, previous] of [['BPActivateSlowMoFX', 1], ['BPDectivateSlowMoFX', rates.player / rates.world]]) {
    const items = readScript(file, hook).statements;
    const restore = one(items, s => s.desc.includes('Montage_SetPlayRate#') && s.desc.includes('ModGrabClip@'));
    assert(restore.bytes.subarray(-6, -1).equals(f32(previous).bytes));
    assert(items.indexOf(restore) < items.findIndex(s => s.desc.startsWith('LocalFinalFunction(StackNode=ExecuteUbergraph_PlayerBP')));
  }
  for (const pattern of [/ModGrabElapsed@.*Add_FloatFloat.*ModFeedbackDelta@/,
    /AlphaInputType@.*TwoWayBlend_15@.*ByteConst\(Value=0\)/, /Alpha@.*TwoWayBlend_15@.*FClamp.*ModGrabElapsed@/,
    /NotEqual_ObjectObject.*GetMyHostage.*ModGrabMesh@/, /ModGrabMeshWritten@.*Divide_FloatFloat.*ModGrabStartClock@/,
    /Montage_SetPlayRate#.*ModGrabClip@.*ModGrabStartClock@/]) {
    assert(tickCode.some(s => pattern.test(s.desc)), String(pattern));
  }
}

module.exports = { patchHostageIdle, verifyHostageIdle };
