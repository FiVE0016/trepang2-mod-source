'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const montageBlends = require('./focus-montage-blends.json');
const { readScript, inspect, importIndex, i32, concat, op, sequence, token, f32, field, instance, letFloat, one } =
  require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, getProperty, loadAsset, replaceExport, rewrite, write } =
  require('./upgrade-cheat-persistence.cjs');

const armsPath = 'CPPFPS/Content/Character/NPC/Human/Animation/Core/ABP_FPP';
const playerPath = 'CPPFPS/Content/Blueprint/Player/PlayerBP';
const frameUpdate = 'BlueprintUpdateAnimation';
const recoilTime = 'Weapon_LastShotTime';
const recoilFields = ['ModRecoilNativeShotTime', 'ModRecoilWrittenShotTime', 'ModRecoilCurveAge', 'ModRecoilFocusPhase'];
const walkClockFields = ['ModWalkDelta', 'ModWalkPreviousFrame', 'ModWalkPreviousWeight',
  'ModWalkPreviousRight', 'ModWalkPreviousMoving', 'ModWalkPreviousFocus'];
const sprintClockFields = ['ModSprintPreviousAlpha', 'ModSprintPoseActive', 'ModSprintPreviousSlide'];
const lastRetract = 'ModPreviousRetractDistance';

const pointer = index => op(i32(index), 8);
const call = (kind, fn, ...args) => sequence(token(kind), pointer(fn), ...args, token(0x16));
const context = (object, expression, result = op(i32(0, 0), 8)) =>
  sequence(token(0x19), object, op(i32(expression.size)), result, expression);
const guard = (at, condition, body) =>
  sequence(token(0x07), op(i32(at + 5 + condition.size + body.size)), condition, body);
const ret = sequence(token(0x04), token(0x0b));
const end = sequence(ret, token(0x53));
const self = token(0x17);
const set = (member, expression) => letFloat(member, instance(member), expression);

function makeMontageBlends(asset, names, imports, timings) {
  const { meta } = asset;
  const name = label => {
    if (!names.includes(label)) names.push(label);
    return names.indexOf(label);
  };
  const addImport = (packageName, type, owner, objectName) => {
    const packageIndex = name(packageName);
    const typeIndex = name(type);
    const objectIndex = name(objectName);
    const existing = meta.Imports.findIndex((value, i) => {
      if (value !== objectName) return false;
      const at = asset.layout.importStart + i * 28;
      return asset.head.readInt32LE(at) === packageIndex &&
        asset.head.readInt32LE(at + 8) === typeIndex &&
        asset.head.readInt32LE(at + 16) === owner;
    });
    if (existing >= 0) return -existing - 1;
    imports.push(i32(packageIndex, 0, typeIndex, 0, owner, objectIndex, 0));
    return -meta.Imports.length - imports.length;
  };
  const engine = importIndex(meta, '/Script/Engine');
  const montageClass = importIndex(meta, 'AnimMontage');
  const alphaBlend = addImport('/Script/CoreUObject', 'ScriptStruct', engine, 'AlphaBlend');
  const blendTime = field(name('BlendTime'), alphaBlend);
  const data = timings.map(([assetPath, inTime, outTime, scale]) => {
    assert(assetPath.startsWith('CPPFPS/Content/'), assetPath);
    const longName = '/Game/' + assetPath.slice('CPPFPS/Content/'.length);
    const owner = addImport('/Script/CoreUObject', 'Package', 0, longName);
    const montage = addImport('/Script/Engine', 'AnimMontage', owner, path.posix.basename(assetPath));
    return { montage, scale, values: [['BlendIn', inTime], ['BlendOut', outTime]].filter(([, value]) => value > 0) };
  });
  const isValid = importIndex(meta, 'IsValid');
  const writes = (focused, address) => sequence(...data.map(({ montage, scale, values }) => {
    const object = sequence(token(0x20), pointer(montage));
    const body = sequence(...values.map(([property, value]) => {
      const member = field(name(property), montageClass);
      // StructMemberContext evaluates its operand from the calling frame. Resolve the
      // montage on that operand, then take the BlendTime address inside its struct.
      const structure = context(object, instance(member), member);
      const subfield = sequence(token(0x42), blendTime, structure);
      return letFloat(blendTime, subfield, f32(value * (focused ? scale : 1)));
    }));
    const command = guard(address, call(0x68, isValid, object), body);
    address += command.size;
    return command;
  }));
  return { writes, count: data.reduce((total, item) => total + item.values.length, 0),
    dependencies: [montageClass, alphaBlend, isValid, ...data.map(item => item.montage)] };
}

function applyMontagePlayerClock(stock, entries, scratch, rates, actionBlends) {
  // Play rate advances montage position, but the fade uses the mesh's
  // world delta. Reload has its own target speed (see OnTryStartReload).
  // Build a single list so each shared asset is updated and restored once.
  const all = [...montageBlends, ...actionBlends];
  assert.equal(new Set(all.map(([file]) => file)).size, all.length);
  const timings = all.map(([file, start, end]) => {
    const reload = /(?:^|_)reload(?:_|$)/i.test(path.posix.basename(file));
    const speed = reload ? rates.reloadSpeed : rates.player;
    return [file, start, end, rates.world / speed];
  }).filter(([, , , scale]) => scale !== 1);
  if (!timings.length) return;
  const asset = loadAsset(playerPath, stock, { entries, get: name => entries.get(name) });
  const names = [...asset.meta.Names];
  const imports = [];
  const depInserts = [];
  const blends = makeMontageBlends(asset, names, imports, timings);
  const scripts = [
    ['BPActivateSlowMoFX', true, 3],
    ['BPDectivateSlowMoFX', false, 3],
    ['ReceiveBeginPlay', false, 2],
    ['ReceiveEndPlay', false, 2],
  ].map(([event, focused, trailing]) => {
    const script = readScript(asset.file, event);
    const at = script.statements.at(-trailing);
    assert.match(at.desc, trailing === 3 ? /^LocalFinalFunction\(StackNode=ExecuteUbergraph_PlayerBP/ : /^Return\(/);
    addDeps(asset, getExport(asset, event).record, blends.dependencies, depInserts);
    const code = sequence(op(asset.body.subarray(script.start, at.offset), at.address),
      blends.writes(focused, at.address),
      op(asset.body.subarray(at.offset, script.start + script.size), script.memory - at.address));
    return { event, focused, trailing, script, edit: scriptEdit(script, code) };
  });
  const pair = rewrite(asset, { names, imports, depInserts, edits: scripts.map(({ edit }) => edit) });
  for (const [index, suffix] of ['.uasset', '.uexp'].entries()) {
    entries.set(playerPath + suffix, pair[index]);
    write(scratch, playerPath + suffix, pair[index]);
  }

  const file = path.join(scratch, playerPath);
  const meta = JSON.parse(inspect(file, '^$', '--meta'));
  const count = timings.length + blends.count;
  for (const { event, focused, trailing, script } of scripts) {
    const { statements } = readScript(file, event);
    const start = script.statements.length - trailing;
    assert.deepEqual([...statements.slice(0, start), ...statements.slice(start + count)].map(s => s.bytes),
      script.statements.map(s => s.bytes), event);
    let cursor = start;
    for (const [assetPath, blendIn, blendOut, scale] of timings) {
      const montage = path.posix.basename(assetPath);
      const reference = new RegExp(`ObjectConst\\(Value=[^)]*#${importIndex(meta, montage)}\\)`);
      const guard = statements[cursor++];
      assert.match(guard.desc, /^JumpIfNot.*IsValid/);
      for (const [property, seconds] of [['BlendIn', blendIn], ['BlendOut', blendOut]]) {
        if (seconds === 0) continue;
        const statement = statements[cursor++];
        assert.match(statement.desc, reference);
        assert(statement.desc.includes(property + '@AnimMontage'), event);
        assert(statement.bytes.subarray(-5).equals(f32(seconds * (focused ? scale : 1)).bytes), event);
      }
      assert.equal(guard.bytes.readInt32LE(1), statements[cursor].address, event);
    }
    assert.equal(cursor, start + count, event);
  }
}

function patchDynamicBlends(asset, scale, depInserts) {
  const name = 'PlayAnimSequence';
  const script = readScript(asset.file, name);
  const imp = label => importIndex(asset.meta, label);
  const { statements } = script;
  assert(!statements.some(s => s.desc.includes('SwitchValue(')), name);
  const dynamic = one(statements, s => s.desc.includes('FinalFunction(StackNode=PlaySlotAnimationAsDynamicMontage'));
  const at = statements.indexOf(dynamic);
  const next = statements[at + 1].address;
  const prefix = Buffer.from(dynamic.bytes);
  assert.equal(prefix[18], 0x19);
  assert.equal(prefix.readInt32LE(36), 123);
  const ranges = ['BlendIn_6_', 'BlendOut_8_'].map(label => {
    const index = asset.meta.Names.findIndex(value => value.startsWith(label));
    assert(index >= 0, label);
    const start = prefix.indexOf(i32(1, index, 0)) - 1;
    assert(start >= 0);
    assert.equal(prefix[start], 0x42);
    assert.equal(prefix[start + 17], 0x48);
    const input = op(prefix.subarray(start, start + 34), 18);
    return { start, end: start + 34, output: call(0x68, imp('Multiply_FloatFloat'), input, f32(scale)) };
  });
  const added = ranges.reduce((size, range) => size + range.output.size - 18, 0);
  prefix.writeInt32LE(123 + added, 36);
  const scaled = op(concat(prefix.subarray(0, ranges[0].start), ranges[0].output.bytes,
    prefix.subarray(ranges[0].end, ranges[1].start), ranges[1].output.bytes, prefix.subarray(ranges[1].end)),
  next - dynamic.address + added);
  const owner = asset.layout.exports.indexOf(getExport(asset, 'BaseWeaponBP_C')) + 1;
  const player = instance(field(asset.meta.Names.indexOf('Player'), owner));
  const valid = call(0x68, imp('IsValid'), player);
  const focus = context(player, call(0x1c, imp('GetIsSlowMoActive')));
  const focusAt = dynamic.address + 5 + valid.size;
  const original = op(dynamic.bytes, next - dynamic.address);
  const stockAt = focusAt + 5 + focus.size + scaled.size + 5;
  const following = stockAt + original.size;
  const alternate = guard(dynamic.address, valid, guard(focusAt, focus,
    sequence(scaled, token(0x06), op(i32(following)))));
  const growth = alternate.size;
  const output = statements.map((stmt, index) => {
    if (stmt === dynamic) return sequence(alternate, original);
    const bytes = Buffer.from(stmt.bytes);
    if ([0x06, 0x07, 0x4c].includes(bytes[0])) {
      const jump = bytes.readInt32LE(1);
      assert(statements.some(target => target.address === jump), name);
      if (jump >= next) bytes.writeInt32LE(jump + growth, 1);
    }
    return op(bytes, (statements[index + 1]?.address ?? script.memory) - stmt.address);
  });
  addDeps(asset, getExport(asset, name).record,
    ['BasePlayer', 'IsValid', 'GetIsSlowMoActive', 'Multiply_FloatFloat'].map(imp), depInserts);
  return scriptEdit(script, sequence(...output));
}

function scriptEdit(script, code) {
  return {
    start: script.start - 8,
    end: script.start + script.size,
    bytes: concat(i32(code.size, code.bytes.length), code.bytes),
  };
}

function splitEvent(asset, name) {
  const script = readScript(asset.file, name);
  const [head, event, tail] = script.statements;
  assert.equal(script.statements.length, 4, name);
  assert.match(head.desc, /^LetValueOnPersistentFrame/);
  assert.match(event.desc, /^LocalFinalFunction\(StackNode=ExecuteUbergraph_/);
  assert.equal(tail.desc, 'Return(ReturnExpression=Nothing)');
  return [script, op(head.bytes, event.address), op(event.bytes, tail.address - event.address)];
}

function addPrivateFloats(asset, names, className, templateName, fields) {
  const klass = getExport(asset, className);
  const owner = asset.layout.exports.indexOf(klass) + 1;
  const data = Buffer.from(asset.body.subarray(klass.offset, klass.offset + klass.size));
  const children = i32(owner - 1, ...Array.from({ length: owner - 1 }, (_, index) => owner - 1 - index));
  const start = data.indexOf(children);
  assert(start >= 0 && data.indexOf(children, start + 1) === -1, className);
  const countAt = start + children.length;
  const template = getProperty(asset, className, 'FloatProperty', templateName, 47);
  const added = fields.map(name => {
    assert(!names.includes(name), name);
    const record = Buffer.from(template);
    record.writeInt32LE(names.length, 8);
    record.writeBigUInt64LE(0x2000n, 28);
    names.push(name);
    return record;
  });
  data.writeInt32LE(data.readInt32LE(countAt) + added.length, countAt);
  const edit = replaceExport(asset, className, concat(data.subarray(0, countAt + 4), ...added, data.subarray(countAt + 4)));
  return { owner, edit };
}

function patchShotgunExitDelay(asset, names, imports, depInserts, player, rates) {
  const hook = 'AnimNotify_ShotgunInsertShell';
  const imp = name => importIndex(asset.meta, name);
  const include = (name, template) => ensureFunctionImport(asset, names, imports, name, template);
  const endReload = include('EndCurrentReload', 'GetCurrentWeapon');
  const count = include('GetCurrentAmmoInClip', 'GetRemainingReloadDuration');
  const capacity = include('GetClipSize', 'GetRemainingReloadDuration');
  const reserve = include('GetCurrentAmmo', 'GetRemainingReloadDuration');
  const equals = include('EqualEqual_IntInt', 'Greater_FloatFloat');
  const either = include('BooleanOR', 'BooleanAND');
  const cheatValue = include('GetConsoleVariableIntValue', 'IsValid');
  const integer = value => sequence(token(0x1d), op(i32(value)));
  const valid = value => call(0x68, imp('IsValid'), value);
  const weapon = context(player, call(0x1c, imp('GetCurrentWeapon')));
  const focused = context(player, call(0x1c, imp('GetIsSlowMoActive')));
  const query = method => context(weapon, call(0x1c, method));
  const full = call(0x68, equals, query(count), query(capacity));
  const outOfAmmo = call(0x68, equals, query(reserve), integer(0));
  const cheat = call(0x68, cheatValue, op(Buffer.from('\x1fcheat.InfAmmo\0', 'ascii')));
  const limited = call(0x68, equals, cheat, integer(0));
  const finished = call(0x68, either, full, call(0x68, imp('BooleanAND'), outOfAmmo, limited));

  if (!names.includes('Exit')) names.push('Exit');
  const exit = sequence(token(0x21), op(i32(names.indexOf('Exit'), 0), 12));
  // The native notify has just queued the exit by handle. EndCurrentReload
  // replaces that same timer and keeps the original montage transition.
  const shorten = context(player, call(0x1c, endReload, f32(0.25 * rates.world / rates.reloadSpeed), token(0x27), exit));
  const script = readScript(asset.file, hook);
  const [original, returning, endOfScript] = script.statements;
  assert.equal(script.statements.length, 3, hook);
  assert.match(original.desc, /^LocalFinalFunction.*ExecuteUbergraph_ABP_FPP/);
  assert.equal(returning.desc, 'Return(ReturnExpression=Nothing)');
  const conditions = [valid(player), focused, valid(weapon), finished];
  const endAt = returning.address + conditions.reduce((size, condition) => size + 5 + condition.size, 0) + shorten.size;
  const checks = conditions.map(condition => sequence(token(0x07), op(i32(endAt)), condition));
  const references = ['BaseCharacter', 'BaseWeapon', 'BasePlayer', 'IsValid', 'GetCurrentWeapon',
    'GetIsSlowMoActive', 'BooleanAND'].map(imp);
  addDeps(asset, getExport(asset, hook).record, [...references, endReload, count, capacity, reserve, equals, either, cheatValue],
    depInserts);
  return scriptEdit(script, sequence(op(original.bytes, returning.address), ...checks, shorten,
    op(concat(returning.bytes, endOfScript.bytes), 3)));
}

function findSpringUpdate(graph, name) {
  return one(graph, s => s.desc.includes(name + '@') && s.desc.includes('VirtualFunctionName=UpdateSpring'));
}

function patchDeltaRead(update, names, owner, adjustedDelta) {
  const original = instance(field(names.indexOf('DT'), owner)).bytes;
  const index = update.bytes.indexOf(original);
  assert(index >= 0 && index === update.bytes.lastIndexOf(original));
  return { start: update.offset + index, end: update.offset + index + original.length, bytes: instance(adjustedDelta).bytes };
}

function movementSpringInput(graph) {
  const update = findSpringUpdate(graph, 'MoveSpring');
  const start = graph.indexOf(one(graph, s => s.desc.includes('Char_VelocityDelta_FP@')));
  const end = graph.indexOf(update);
  assert(start < end);
  assert.match(graph[end - 1].desc, /MoveSpring@.*VirtualFunctionName=AddImpulse/);
  const impulse = one(graph.slice(start, end), s => /StackNode=Multiply_VectorFloat#.*\[(?:DT|ModWalkDelta)@ABP_FPP_C/.test(s.desc));
  assert.match(graph[graph.indexOf(impulse) + 1].desc, /Vector_ClampSizeMax/);
  return impulse;
}

function makeSprintClock(asset, names, imports, owner, dependencies, { member, use, math, nativeMath },
  frameDelta, delta, sprinting, sliding) {
  const structImport = name => {
    if (asset.meta.Imports.includes(name)) return use(name);
    if (!names.includes(name)) names.push(name);
    const start = asset.layout.importStart + (-importIndex(asset.meta, 'ProceduralAnimParam') - 1) * 28;
    const record = Buffer.from(asset.head.subarray(start, start + 28));
    assert.equal(asset.meta.Names[record.readInt32LE(8)], 'ScriptStruct');
    record.writeInt32LE(names.indexOf(name), 20);
    imports.push(record);
    const index = -asset.meta.Imports.length - imports.length;
    dependencies.add(index);
    return index;
  };
  const poseType = structImport('ProceduralAnimPose');
  const stateType = structImport('ProceduralAnimFrameState');
  const arms = use('TrepangAnimInstance_FPP');
  const pose = instance(member('AnimPose_Sprint', arms));
  const property = name => member(name, poseType);
  const subfield = (field, structure = pose) => sequence(token(0x42), field, structure);
  const state = subfield(property('State'));
  // FrameState encodes active / inactive / just entered / just exited (0..3).
  // The adjacent Instance field is the owning object, not a pose flag.
  const phase = subfield(member('FrameState', stateType), state);
  const inPhase = value => math('EqualEqual_ByteByte', phase, sequence(token(0x24), token(value)));
  const lowered = math('BooleanOR', inPhase(0), inPhase(2));
  const alpha = property('Alpha');
  const direction = property('TransitionDirectionWeight');
  const enter = property('TransitionDuration_Enter');
  const exit = property('TransitionDuration_Exit');
  const [lastAlpha, wasSprinting, wasSliding] = sprintClockFields.map(name => member(name, owner));
  const math2 = {
    add: (a, b) => nativeMath('Add_FloatFloat', a, b),
    sub: (a, b) => math('Subtract_FloatFloat', a, b),
    mul: (a, b) => math('Multiply_FloatFloat', a, b),
    div: (a, b) => math('Divide_FloatFloat', a, b),
    pow: (a, b) => nativeMath('MultiplyMultiply_FloatFloat', a, b),
  };
  const { add, sub, mul, div, pow } = math2;
  const not = value => math('Not_PreBool', value);
  const positive = value => math('Greater_FloatFloat', value, f32(0));
  const clamp = value => math('FClamp', value, f32(0), f32(1));
  const boolFloat = value => math('Conv_BoolToFloat', value);
  const select = (a, b, test) => math('SelectFloat', a, b, test);
  const lowerFlag = instance(member('IsWeaponLowered', arms));
  const dropkicking = instance(member('IsDropkicking', arms));
  const otherMove = math('BooleanOR', sliding, math('BooleanOR', positive(instance(wasSliding)), dropkicking));
  const carrying = math('BooleanAND', positive(instance(wasSprinting)),
    math('Greater_FloatFloat', subfield(alpha), f32(0.001)));
  const sprintPose = math('BooleanOR', sprinting, carrying);
  const setPose = (field, value) => letFloat(field, subfield(field), value);

  // Recover the native step after removing its ADS multiplier from the baseline.
  // Scaling that step retains the native target, which includes Procedural_Fade.
  const damping = div(f32(0.001953125), select(f32(2), select(f32(0.25), f32(1.25), lowerFlag), sprinting));
  const blend = time => sub(f32(1), pow(damping, time));
  const denominator = math('FClamp', blend(frameDelta), f32(0.0000001), f32(1));
  const adsBase = mul(instance(lastAlpha), sub(f32(1), instance(member('ADS_Weight', arms))));
  const correctedAlpha = clamp(add(adsBase, mul(sub(subfield(alpha), adsBase), div(blend(instance(delta)), denominator))));

  // The procedural curve clocks use the world's frame delta, independently of
  // the montage/animation frame delta above. Advance only the native active leg.
  const extra = sub(instance(delta), math('GetWorldDeltaSeconds', self));
  const goal = boolFloat(lowered);
  const correction = add(goal, mul(sub(subfield(direction), goal), pow(f32(0.0000152587890625), extra)));
  const toPlayerClock = at => {
    const enabled = math('BooleanAND', sprintPose, not(otherMove));
    const alphaStep = setPose(alpha, correctedAlpha);
    const directionStep = setPose(direction, clamp(correction));
    const phaseAt = at + 5 + enabled.size + alphaStep.size + directionStep.size;
    const advance = field => setPose(field, nativeMath('FMax', f32(0), add(subfield(field), extra)));
    const enterStep = guard(phaseAt, lowered, advance(enter));
    const exitStep = guard(phaseAt + enterStep.size, not(lowered), advance(exit));
    return guard(at, enabled, sequence(alphaStep, directionStep, enterStep, exitStep));
  };
  const remember = sequence(set(lastAlpha, subfield(alpha)), set(wasSprinting, boolFloat(sprintPose)),
    set(wasSliding, boolFloat(sliding)));
  return { toPlayerClock, remember };
}

function makeWalkClock(asset, names, imports, owner, player, focused, frameDelta, now, playerRate, address) {
  const dependencies = new Set();
  const mathImports = new Map();
  const use = name => {
    const index = importIndex(asset.meta, name);
    dependencies.add(index);
    return index;
  };
  const member = (name, klass) => {
    if (!names.includes(name)) names.push(name);
    return field(names.indexOf(name), klass);
  };
  const [delta, previousFrame, previousWeight, previousRight, previousMoving, previousFocus] =
    walkClockFields.map(name => member(name, owner));
  const animClass = use('TrepangAnimInstance');
  const armsClass = use('TrepangAnimInstance_FPP');
  const weight = member('Char_WalkingWeight', animClass);
  const right = member('WalkCycle_Right', armsClass);
  const left = member('WalkCycle_Left', armsClass);
  const moving = instance(member('Char_IsMoving', animClass));
  const onGround = instance(member('Char_IsGrounded', animClass));
  const sliding = instance(member('Char_IsSliding', animClass));
  const nativeFocus = instance(member('IsSlowmoActive', armsClass));
  const math = (name, ...args) => call(0x68, use(name), ...args);
  const nativeMath = (name, ...args) => {
    if (!mathImports.has(name)) {
      const index = ensureFunctionImport(asset, names, imports, name, 'Multiply_FloatFloat');
      dependencies.add(index);
      mathImports.set(name, index);
    }
    return call(0x68, mathImports.get(name), ...args);
  };
  const multiply = (a, b) => math('Multiply_FloatFloat', a, b);
  const add = (a, b) => nativeMath('Add_FloatFloat', a, b);
  const subtract = (a, b) => math('Subtract_FloatFloat', a, b);
  const positive = value => math('Greater_FloatFloat', value, f32(0));
  const and = (a, b) => math('BooleanAND', a, b);
  const select = (a, b, condition) => math('SelectFloat', f32(a), f32(b), condition);
  const clamp = (value, max) => math('FClamp', value, f32(0), f32(max));
  const wrap = value => nativeMath('Percent_FloatFloat', value, f32(1));
  const valid = value => math('IsValid', value);
  const elapsed = clamp(subtract(now, instance(previousFrame)), 0.1);
  const frameReady = and(positive(frameDelta), and(positive(instance(previousFrame)), positive(elapsed)));
  // Focus can begin after the world has already sampled a full-speed delta.
  const ready = and(valid(player), and(frameReady, positive(instance(previousFocus))));
  const defaultDelta = set(delta, frameDelta);
  const start = address + defaultDelta.size;
  const applyAt = start + 5 + ready.size + 5 + focused.size;
  const changeDelta = set(delta, multiply(elapsed, f32(playerRate)));

  // Restore the native interpolation at player speed. Native uses the previous
  // frame's Focus flag in its damping constant.
  const target = math('Conv_BoolToFloat', and(onGround, moving));
  const remaining = nativeMath('MultiplyMultiply_FloatFloat', f32(0.001953125 / 12), instance(delta));
  const changeWeight = set(weight, clamp(add(target, multiply(subtract(instance(previousWeight), target), remaining)), 1));

  const sprinting = instance(member('Char_IsSprinting', animClass));
  const gait = math('SelectFloat', f32(1.8099549),
    select(1.055807, 1.5082957, instance(member('Char_IsCrouching', animClass))),
    sprinting);
  const velocity = nativeMath('VSize', instance(member('Char_NormalizedVelocity', animClass)));
  const advance = multiply(multiply(multiply(velocity, instance(weight)), gait), instance(delta));
  const updateRight = set(right, wrap(add(instance(previousRight), advance)));
  const meshMember = member('Mesh1P', use('BasePlayer'));
  const mesh = context(player, instance(meshMember), meshMember);
  const anim = context(mesh, call(0x1c, use('GetAnimInstance')));
  const primary = sequence(token(0x2e), pointer(armsClass), anim);
  const updateLeft = set(left, wrap(add(context(primary, instance(right), right), f32(0.45))));
  // The native start/stop transitions reset or hold the cycle. Reuse the
  // primary mesh's phase on both instances, as the native left-hand cycle does.
  const stride = and(positive(instance(previousMoving)), and(moving, math('Not_PreBool', sliding)));
  const strideAt = applyAt + changeDelta.size + changeWeight.size;
  const move = guard(strideAt, stride, sequence(updateRight,
    guard(strideAt + 5 + stride.size + updateRight.size, valid(primary), updateLeft)));
  const sprint = makeSprintClock(asset, names, imports, owner, dependencies, { member, use, math, nativeMath },
    frameDelta, delta, sprinting, sliding);
  // TraceWeaponRetract sets a target only. Native FPP also smooths that target
  // with animation delta, then derives the transform from the smoothed distance.
  // Recompute the same step from the last frame, with the native 5 cm threshold.
  const retract = member('InterpolatedRetractOffsetDist', armsClass);
  const previousRetract = member(lastRetract, owner);
  const wall = instance(member('CurrentRetractTarget', armsClass));
  const prior = instance(previousRetract);
  const inward = math('Greater_FloatFloat', prior, add(wall, f32(5)));
  const decay = nativeMath('MultiplyMultiply_FloatFloat',
    select(0.001953125 / 512, 0.001953125 / 16, inward), instance(delta));
  const retractStep = set(retract, add(wall, multiply(subtract(prior, wall), decay)));
  const sprintStep = sprint.toPlayerClock(strideAt + move.size);
  // As in native FPP, skip the inactive offhand. Do not test the magnitude
  // of the native step: at low world rates it can round to zero.
  const evaluatePose = math('BooleanOR', math('Not_PreBool', instance(member('IsDualWieldedMesh', armsClass))),
    instance(member('IsDualWielding', armsClass)));
  const wallStep = guard(strideAt + move.size + sprintStep.size, evaluatePose, retractStep);
  const corrected = guard(start, ready,
    guard(start + 5 + ready.size, focused, sequence(changeDelta, changeWeight, move, sprintStep, wallStep)));

  // Native arm curves consume these values on the next update; the Blueprint
  // head curves read them after this code. Snapshot stock values outside Focus.
  const remember = sequence(set(previousFrame, now), set(previousWeight, instance(weight)),
    set(previousRight, instance(right)), set(previousMoving, math('Conv_BoolToFloat', moving)),
    set(previousFocus, math('Conv_BoolToFloat', nativeFocus)), sprint.remember, set(previousRetract, instance(retract)));
  return { code: sequence(defaultDelta, corrected, remember), dependencies, delta, nativeFocus, math, add };
}

function patchFirstPersonClocks(asset, rates) {
  const names = [...asset.meta.Names];
  const imp = name => importIndex(asset.meta, name);
  const imports = [];
  const depInserts = [];
  const fields = [...recoilFields, ...walkClockFields, ...sprintClockFields, lastRetract];
  const { owner, edit } = addPrivateFloats(asset, names, 'ABP_FPP_C', 'DT', fields);
  const player = instance(field(names.indexOf('MyPlayerBP'), owner));
  const audioTime = ensureFunctionImport(asset, names, imports, 'GetAudioTimeSeconds', 'GetWorldDeltaSeconds');
  const sample = fn => call(0x68, fn, self);
  const [script, args, original] = splitEvent(asset, frameUpdate);
  const frame = getExport(asset, frameUpdate);
  const frameOwner = asset.layout.exports.indexOf(frame) + 1;
  const frameDelta = sequence(token(0), field(names.indexOf('DeltaTimeX'), frameOwner));
  const focused = context(player, call(0x1c, imp('GetIsSlowMoActive')));
  const walk = makeWalkClock(asset, names, imports, owner, player, focused, frameDelta, sample(audioTime), rates.player, args.size);
  const { delta, nativeFocus, math, add } = walk;
  const graph = readScript(asset.file, 'ExecuteUbergraph_ABP_FPP').statements;
  // The view impulse already measures per-frame camera displacement. Only
  // its integrator needs a delta. The movement impulse also integrates force.
  const springEdits = [movementSpringInput(graph), findSpringUpdate(graph, 'MoveSpring'),
    findSpringUpdate(graph, 'HostageSpring'), findSpringUpdate(graph, 'ViewSpring')]
    .map(s => patchDeltaRead(s, names, owner, delta));

  const [nativeStamp, lastWritten, curveAge, focusPhase] = recoilFields.map(name => field(names.indexOf(name), owner));
  const shotStamp = field(names.indexOf(recoilTime), imp('TrepangAnimInstance_FPP'));
  const worldNow = math('GetTimeSeconds', self);
  const same = math('EqualEqual_FloatFloat', instance(shotStamp), instance(lastWritten));
  const changed = math('Not_PreBool', same);
  const at = args.size + walk.code.size;
  const sampleShot = guard(at, changed, sequence(set(nativeStamp, instance(shotStamp)),
    set(lastWritten, instance(shotStamp)), set(focusPhase, f32(0))));
  const raw = set(shotStamp, instance(nativeStamp));
  // The stock graph uses the actual shot time for its idle check. Native curve
  // evaluation already ran, so only prepare a visual timestamp for the next tick.
  const afterOriginal = at + sampleShot.size + raw.size + original.size;
  const hasShot = math('Greater_FloatFloat', instance(nativeStamp), f32(0));
  const continuing = math('Greater_FloatFloat', instance(focusPhase), f32(0));
  const eligible = math('BooleanAND', math('BooleanAND', hasShot, math('IsValid', player)),
    math('BooleanOR', nativeFocus, continuing));
  // A new shot or Focus entry starts at the existing visual age. A running
  // curve advances in player seconds, including the frame that exits Focus.
  const nextAge = math('SelectFloat', add(instance(curveAge), instance(delta)),
    math('Subtract_FloatFloat', worldNow, instance(lastWritten)), continuing);
  // Native FPP multiplies (world time - shot time) by 1.5 if the previous
  // frame's IsSlowmoActive was set. Undo that factor exactly once.
  const nativeAge = math('SelectFloat', math('Divide_FloatFloat', instance(curveAge), f32(1.5)),
    instance(curveAge), nativeFocus);
  const patch = guard(afterOriginal, eligible, sequence(
    set(curveAge, math('FClamp', nextAge, f32(0), f32(3))),
    set(lastWritten, math('Subtract_FloatFloat', worldNow, nativeAge)),
    set(focusPhase, math('Conv_BoolToFloat', nativeFocus))));
  const deps = new Set([...walk.dependencies, imp('GetIsSlowMoActive'), audioTime]);
  addDeps(asset, frame.record, [...deps], depInserts);
  return rewrite(asset, { names, imports, depInserts, edits: [edit,
    scriptEdit(script, sequence(args, walk.code, sampleShot, raw, original, patch,
      set(shotStamp, instance(lastWritten)), end)),
    ...springEdits,
    patchShotgunExitDelay(asset, names, imports, depInserts, player, rates),
  ] });
}

function applyFocusAnimation(stock, entries, scratch, rates) {
  const current = { entries, get: name => entries.get(name) };
  const patches = [[armsPath, asset => patchFirstPersonClocks(asset, rates), frameUpdate,
    [walkClockFields[0], 'GetAudioTimeSeconds', recoilTime, ...recoilFields]]];
  for (const [name, patch, event, required] of patches) {
    const file = path.join(scratch, name);
    const pair = patch(loadAsset(name, stock, current));
    for (const [suffix, bytes] of [['.uasset', pair[0]], ['.uexp', pair[1]]]) {
      entries.set(name + suffix, bytes);
      write(scratch, name + suffix, bytes);
    }
    {
      const { statements } = readScript(file, event);
      for (const check of required) assert(statements.some(s => s.desc.includes(check)), event + ': ' + check);
      for (const branch of statements.filter(s => s.bytes[0] === 7)) {
        assert(statements.some(s => s.address === branch.bytes.readInt32LE(1)), event);
      }
    }
    if (name === armsPath) {
      const { statements } = readScript(file, frameUpdate);
      const meta = JSON.parse(inspect(file, '^Default__', '--meta'));
      const stock = one(statements, s => s.desc.startsWith('LocalFinalFunction(StackNode=ExecuteUbergraph_'));
      const walkDelta = one(statements, s => /^Let\(Property=\[ModWalkDelta@.*GetAudioTimeSeconds/.test(s.desc));
      assert(walkDelta.bytes.subarray(-6, -1).equals(f32(rates.player).bytes));
      assert(walkDelta.address < stock.address);
      const shots = statements.filter(s => s.desc.startsWith('Let(Property=[Weapon_LastShotTime@'));
      assert.equal(shots.length, 2);
      assert.match(shots[0].desc, /ModRecoilNativeShotTime@/);
      assert.match(shots[1].desc, /ModRecoilWrittenShotTime@/);
      const capture = one(statements, s => s.desc.startsWith('Let(Property=[ModRecoilNativeShotTime@'));
      const change = statements[statements.indexOf(capture) - 1];
      assert.match(change.desc, /Not_PreBool.*EqualEqual_FloatFloat.*Weapon_LastShotTime@.*ModRecoilWrittenShotTime@/);
      assert.equal(change.bytes.readInt32LE(1), shots[0].address);
      assert(capture.address < shots[0].address && shots[0].address < stock.address);
      const age = one(statements, s => s.desc.startsWith('Let(Property=[ModRecoilCurveAge@'));
      assert.match(age.desc, /SelectFloat.*Add_FloatFloat.*ModRecoilCurveAge@.*ModWalkDelta@.*GetTimeSeconds.*ModRecoilWrittenShotTime@.*ModRecoilFocusPhase@/);
      const ageGuard = statements[statements.indexOf(age) - 1];
      assert.match(ageGuard.desc, /BooleanOR.*IsSlowmoActive@.*ModRecoilFocusPhase@/);
      assert.equal(ageGuard.bytes.readInt32LE(1), shots[1].address);
      const visual = statements[statements.indexOf(age) + 1];
      assert.match(visual.desc, /ModRecoilWrittenShotTime@.*GetTimeSeconds.*Divide_FloatFloat.*ModRecoilCurveAge@.*FloatConst\(Value=1\.5\).*IsSlowmoActive@/);
      assert(stock.address < age.address && visual.address < shots[1].address);
      for (const [property, expression] of [
        ['Char_WalkingWeight', /MultiplyMultiply_FloatFloat.*ModWalkDelta@/],
        ['WalkCycle_Right', /ModWalkPreviousRight@.*VSize.*ModWalkDelta@/],
        ['WalkCycle_Left', /DynamicCast.*WalkCycle_Right@.*FloatConst\(Value=0.45\)/],
      ]) {
        const writeState = one(statements, s => s.desc.startsWith(`Let(Property=[${property}@`));
        assert.match(writeState.desc, expression);
        assert(walkDelta.address < writeState.address && writeState.address < stock.address);
      }
      const right = one(statements, s => s.desc.startsWith('Let(Property=[WalkCycle_Right@'));
      assert(right.bytes.includes(instance(field(meta.Names.indexOf('Char_NormalizedVelocity'),
        importIndex(meta, 'TrepangAnimInstance'))).bytes));
      const left = one(statements, s => s.desc.startsWith('Let(Property=[WalkCycle_Left@'));
      assert(left.bytes.includes(call(0x1c, importIndex(meta, 'GetAnimInstance')).bytes));
      const wall = one(statements, s => s.desc.startsWith('Let(Property=[InterpolatedRetractOffsetDist@'));
      const snapshot = one(statements, s => s.desc.startsWith('Let(Property=[ModPreviousRetractDistance@'));
      assert(walkDelta.address < wall.address && wall.address < snapshot.address && snapshot.address < stock.address);
      assert.match(wall.desc, /CurrentRetractTarget@.*ModPreviousRetractDistance@.*MultiplyMultiply_FloatFloat/);
      for (const value of [5, 0.001953125 / 512, 0.001953125 / 16]) assert(wall.bytes.includes(f32(value).bytes));
      assert(wall.bytes.includes(walkDelta.bytes.subarray(17, 34)));
      const wallGate = statements[statements.indexOf(wall) - 1];
      assert.match(wallGate.desc, /^JumpIfNot.*Not_PreBool.*IsDualWieldedMesh@.*IsDualWielding@/);
      assert.equal(wallGate.bytes.readInt32LE(1), statements[statements.indexOf(wall) + 1].address);
      const poseWrites = statements.filter(s => /^Let\(Property=\[\w+@ProceduralAnimPose#/.test(s.desc));
      assert.deepEqual(poseWrites.map(s => s.desc.match(/Property=\[(\w+)@/)[1]),
        ['Alpha', 'TransitionDirectionWeight', 'TransitionDuration_Enter', 'TransitionDuration_Exit']);
      for (const part of poseWrites) {
        assert(walkDelta.address < part.address && part.address < stock.address);
        assert.match(part.desc, /AnimPose_Sprint@TrepangAnimInstance_FPP/);
        assert(part.bytes.includes(walkDelta.bytes.subarray(17, 34)));
      }
      assert.match(poseWrites[0].desc, /ADS_Weight@.*MultiplyMultiply_FloatFloat/);
      assert(poseWrites[0].bytes.includes(statements[0].bytes.subarray(-17)));
      const worldDelta = call(0x68, importIndex(meta, 'GetWorldDeltaSeconds'), self);
      assert(poseWrites[1].bytes.includes(worldDelta.bytes));
      const stateImport = importIndex(meta, 'ProceduralAnimFrameState');
      assert(poseWrites[1].bytes.includes(field(meta.Names.indexOf('FrameState'), stateImport).bytes));
      for (const step of poseWrites.slice(2)) {
        const check = statements[statements.indexOf(step) - 1];
        assert.match(check.desc, /^JumpIfNot.*EqualEqual_ByteByte.*FrameState@ProceduralAnimFrameState/);
        assert.equal(check.bytes.readInt32LE(1), statements[statements.indexOf(step) + 1].address);
        assert.match(step.desc, /GetWorldDeltaSeconds/);
      }
    }
    if (name === armsPath) {
      const spring = readScript(file, 'ExecuteUbergraph_ABP_FPP').statements;
      assert.match(findSpringUpdate(spring, 'HostageSpring').desc, /ModWalkDelta@ABP_FPP_C/);
      assert.match(movementSpringInput(spring).desc, /ModWalkDelta@ABP_FPP_C/);
      assert.match(findSpringUpdate(spring, 'MoveSpring').desc, /ModWalkDelta@ABP_FPP_C/);
      assert.match(findSpringUpdate(spring, 'ViewSpring').desc, /ModWalkDelta@ABP_FPP_C/);
    }
    if (name === armsPath) {
      const shell = readScript(file, 'AnimNotify_ShotgunInsertShell').statements;
      const reschedule = one(shell, s => s.desc.includes('StackNode=EndCurrentReload') && s.desc.includes('NameConst(Value=Exit)'));
      assert(reschedule.bytes.includes(f32(0.25 * rates.world / rates.reloadSpeed).bytes));
      for (const check of shell.filter(s => s.bytes[0] === 7)) {
        assert.equal(check.bytes.readInt32LE(1), shell[shell.indexOf(reschedule) + 1].address);
      }
    }
  }
}

module.exports = { applyFocusAnimation, applyMontagePlayerClock, patchDynamicBlends,
  patchShotgunExitDelay, addPrivateFloats };
