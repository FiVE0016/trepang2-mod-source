'use strict';

const assert = require('node:assert/strict');
const { concat, f32, field, i32, importIndex, instance, letFloat, op, readScript,
  sequence, token } = require('./upgrade-reload.cjs');
const { addDeps, ensureFunctionImport, getExport, getProperty, replaceExport, rewrite } =
  require('./upgrade-cheat-persistence.cjs');

const klass = 'PlayerBP_C';
const edges = ['BPActivateSlowMoFX', 'BPDectivateSlowMoFX'];
const tick = 'ReceiveTick', end = 'ReceiveEndPlay';
const pairs = [['Right', 'Mesh1P'], ['Left', 'Mesh1P2'],
  ['Item', 'Mesh1P', true], ['Other', 'Mesh1P2', true]];
const ptr = index => op(i32(index), 8);
const call = (kind, func, ...args) => sequence(token(kind), ptr(func), ...args, token(0x16));
const context = (object, expr, result = op(i32(0, 0), 8)) =>
  sequence(token(0x19), object, op(i32(expr.size)), result, expr);
const read = (object, key) => context(object, instance(key), key);
const write = (object, key, value) => letFloat(key, read(object, key), value);
const set = (key, value) => letFloat(key, instance(key), value);
const object = (key, value) => sequence(token(0x5f), instance(key), value);
const zero = f32(0), none = token(0x2a);

// The game retimes live montage play rates and registered timers itself.
// UE4's running FAlphaBlend is a copy. Changing the source BlendIn on the
// Focus edge only fixes future plays. For the unfinished part of a foreground
// fade, lend its clock to the mesh and divide the clip rate by the same
// factor. No seeking, stopping or replaying an animation or its notifies.
function patchLiveBlends(asset, rates) {
  if (rates.world === rates.player && rates.world === rates.reloadSpeed) return [asset.head, asset.body];
  const names = [...asset.meta.Names], imports = [], depInserts = [];
  const deps = new Set(), refs = new Map();
  const name = label => {
    if (!names.includes(label)) names.push(label);
    return names.indexOf(label);
  };
  const ref = (label, template) => {
    if (!refs.has(label)) {
      const id = template ? ensureFunctionImport(asset, names, imports, label, template) : importIndex(asset.meta, label);
      deps.add(id);
      refs.set(label, id);
    }
    return refs.get(label);
  };
  const base = asset.meta.Imports.includes('AnimSequenceBase') ? ref('AnimSequenceBase') :
    -asset.meta.Imports.length - imports.push(i32(name('/Script/CoreUObject'), 0, name('Class'), 0,
      ref('/Script/Engine'), name('AnimSequenceBase'), 0));
  deps.add(base);
  const math = (label, ...args) => call(0x68, ref(label), ...args);
  const mul = (a, b) => math('Multiply_FloatFloat', a, b);
  const div = (a, b) => math('Divide_FloatFloat', a, b);
  const gt = (a, b = zero) => math('Greater_FloatFloat', a, b);
  const eq = (a, b) => math('EqualEqual_FloatFloat', a, b);
  const same = (a, b) => math('Not_PreBool', math('NotEqual_ObjectObject', a, b));
  const valid = a => math('IsValid', a);
  const type = getExport(asset, klass), owner = asset.layout.exports.indexOf(type) + 1;
  const properties = [];
  const make = (label, type) => {
    const rec = type ? getProperty(asset, klass, 'ObjectProperty', 'ABP_FPP', 51) :
      getProperty(asset, klass, 'FloatProperty', 'InvisLerpedWeight', 47);
    assert(!names.includes(label), label);
    rec.writeInt32LE(name(label), 8);
    rec.writeBigUInt64LE(0x2000n, 28);
    if (type) rec.writeInt32LE(ref(type), 47);
    properties.push(rec);
    return field(name(label), owner);
  };
  const playing = ref('Montage_IsPlaying', 'Montage_Play');
  const active = ref('GetCurrentActiveMontage', 'Montage_Play');
  const getRate = ref('Montage_GetPlayRate', 'Montage_Play');
  const change = ref('Montage_SetPlayRate', 'Montage_Play');
  const blendTime = ref('Montage_GetBlendTime', 'Montage_Play');
  const position = ref('Montage_GetPosition', 'Montage_Play');
  const global = field(name('GlobalAnimRateScale'), ref('SkeletalMeshComponent'));
  const scale = field(name('RateScale'), base);
  const duration = field(name('BlendTime'), ref('AlphaBlend'));
  const currentWeapon = call(0x1c, ref('GetCurrentWeapon'));
  const waiting = instance(field(name('ModFocusClockPending'), owner));
  const addMethod = (event, emit) => {
    const script = readScript(asset.file, event);
    const at = script.statements.at(edges.includes(event) ? -3 : -2);
    assert.match(at.desc, edges.includes(event) ? /^LocalFinalFunction.*ExecuteUbergraph_PlayerBP/ : /^Return\(/);
    const parts = [], jumps = [], labels = new Map();
    let pc = at.address;
    function add(code) { parts.push(code); pc += code.size; }
    function mark(key) { assert(!labels.has(key)); labels.set(key, pc); }
    function skip(key, test) {
      const branch = sequence(token(test ? 7 : 6), op(i32(0)), ...(test ? [test] : []));
      jumps.push([branch, key]);
      add(branch);
    }
    emit({ add, mark, skip });
    mark('done');
    for (const [jump, dest] of jumps) {
      assert(labels.has(dest), dest);
      jump.bytes.writeInt32LE(labels.get(dest), 1);
    }
    const extra = sequence(...parts);
    const body = concat(asset.body.subarray(script.start, at.offset), extra.bytes,
      asset.body.subarray(at.offset, script.start + script.size));
    addDeps(asset, getExport(asset, event).record, [...deps], depInserts);
    return { start: script.start - 8, end: script.start + script.size,
      bytes: concat(i32(script.memory + extra.size, body.length), body) };
  };

  const lanes = pairs.map(([side, slot, item]) => {
    const component = field(name(slot), ref(item ? 'BaseWeapon' : 'BasePlayer'));
    const source = item ? read(currentWeapon, component) : instance(component);
    const prop = (part, type) => make('ModFade' + side + part, type);
    const meshKey = prop('Mesh', 'SkeletalMeshComponent'), clipKey = prop('Clip', 'AnimMontage');
    const mesh = instance(meshKey), clip = instance(clipKey);
    const saved = prop('Saved'), adjusted = prop('Adjusted'), original = prop('Original'), applied = prop('Applied');
    const factor = prop('Factor'), limit = prop('Limit');
    const anim = context(mesh, call(0x1c, ref('GetAnimInstance')));
    const query = method => context(anim, call(0x1c, method, clip));
    const latest = context(anim, call(0x1c, active));
    const speed = query(getRate), pos = query(position);
    const writePlay = value => context(anim, call(0x1c, change, clip, value));
    const rate = read(mesh, global);
    const time = label => {
      const blend = field(name(label), ref('AnimMontage'));
      return sequence(token(0x42), duration, read(clip, blend));
    };
    const fade = time('BlendIn');
    const own = gt(instance(saved));
    const key = value => side + value;
    function release({ add, mark, skip }, edge) {
      skip(key('clear'), valid(mesh));
      // setClock resets both player meshes on a Focus edge. Do not undo it.
      if (!edge || item) {
        skip(key('play'), gt(instance(original)));
        skip(key('play'), eq(rate, instance(applied)));
        add(write(mesh, global, instance(original)));
        mark(key('play'));
      }
      skip(key('clear'), own);
      skip(key('clear'), valid(anim));
      skip(key('clear'), valid(clip));
      skip(key('clear'), query(playing));
      skip(key('clear'), eq(speed, instance(adjusted)));
      add(writePlay(instance(saved)));
      mark(key('clear'));
      add(set(factor, zero));
      add(set(saved, zero));
      add(set(original, zero));
      add(object(clipKey, none));
      add(object(meshKey, none));
    }
    function capture(block, entering) {
      const { add, mark, skip } = block;
      skip(key('start'), valid(mesh));
      release(block, true);
      mark(key('start'));
      if (item) skip(key('next'), valid(currentWeapon));
      skip(key('next'), valid(source));
      add(object(meshKey, source));
      skip(key('discard'), valid(anim));
      add(object(clipKey, latest));
      skip(key('discard'), valid(clip));
      skip(key('discard'), query(playing));
      skip(key('discard'), gt(speed));

      // Dynamic slot montages are transient copies, absent from the static
      // asset list. Adjust the pending exit and the new blend target once.
      if (rates.world !== rates.player) {
        const title = call(0x68, ref('GetObjectName', 'GetDisplayName'), clip);
        const dynamic = call(0x68, ref('StartsWith', 'Conv_FloatToString'), title,
          op(Buffer.from('\x1fAnimMontage_\0', 'ascii')), sequence(token(0x24), token(0)));
        skip(key('static'), dynamic);
        for (const field of [fade, time('BlendOut')]) {
          add(letFloat(duration, field, mul(field, f32(entering ? rates.world / rates.player : rates.player / rates.world))));
        }
        mark(key('static'));
      }
      // Wait for native retiming before testing the position. This also
      // accounts for independent reload speeds and the asset's RateScale.
      add(set(factor, zero));
      skip(key('first'), gt(fade));
      skip(key('first'), gt(query(blendTime)));
      skip(key('first'), math('NotEqual_FloatFloat', query(blendTime), fade));
      add(set(factor, div(query(blendTime), fade)));
      mark(key('first'));
      // Focus input runs after the current world delta was sampled, but
      // native playback rates change immediately. Avoid advancing an old
      // full frame at the new accelerated rate. setClock will take over on
      // the next tick for arms. Item meshes need their own restoration.
      if (entering && rates.compensation > 1) {
        if (item) {
          add(set(original, rate));
          add(set(applied, div(rate, f32(rates.compensation))));
          add(write(mesh, global, instance(applied)));
        } else add(write(mesh, global, f32(1 / rates.compensation)));
      }
      skip(key('next'));
      mark(key('discard'));
      add(object(clipKey, none));
      add(object(meshKey, none));
      mark(key('next'));
    }
    function advance(block) {
      const { add, mark, skip } = block;
      skip(key('next'), valid(mesh));
      skip(key('release'), valid(clip));
      if (item) skip(key('release'), valid(currentWeapon));
      skip(key('release'), same(source, mesh));
      skip(key('release'), valid(anim));
      skip(key('release'), same(latest, clip));
      skip(key('release'), query(playing));
      skip(key('start'), own);
      skip(key('release'), eq(speed, instance(adjusted)));
      skip(key('release'), eq(rate, instance(applied)));
      skip(key('release'), gt(instance(limit), pos));
      skip(key('next'));
      mark(key('start'));
      if (item && rates.compensation > 1) {
        skip(key('restored'), gt(instance(original)));
        skip(key('release'), eq(rate, instance(applied)));
        add(write(mesh, global, instance(original)));
        add(set(original, zero));
        mark(key('restored'));
      }
      skip(key('release'), gt(instance(factor)));
      skip(key('release'), gt(rate));
      skip(key('release'), gt(speed));
      add(set(limit, mul(mul(fade, speed), read(clip, scale))));
      skip(key('release'), gt(instance(limit), pos));
      add(set(original, rate));
      add(set(saved, speed));
      add(set(applied, mul(rate, instance(factor))));
      add(set(adjusted, div(speed, instance(factor))));
      add(write(mesh, global, instance(applied)));
      add(writePlay(instance(adjusted)));
      skip(key('next'));
      mark(key('release'));
      release(block, false);
      mark(key('next'));
    }
    return { capture, advance, release };
  });
  const data = Buffer.from(asset.body.subarray(type.offset, type.offset + type.size));
  const children = i32(owner - 1, ...Array.from({ length: owner - 1 }, (_, i) => owner - 1 - i));
  const at = data.indexOf(children);
  assert(at >= 0 && data.lastIndexOf(children) === at);
  const count = at + children.length;
  data.writeInt32LE(data.readInt32LE(count) + properties.length, count);
  addDeps(asset, type.record, [ref('AnimMontage'), ref('SkeletalMeshComponent')], depInserts);
  const edits = [replaceExport(asset, klass,
    concat(data.subarray(0, count + 4), ...properties, data.subarray(count + 4)))];
  for (const event of edges) edits.push(addMethod(event, block => {
    for (const lane of lanes) lane.capture(block, event === edges[0]);
  }));
  edits.push(addMethod(tick, block => {
    block.skip('done', eq(waiting, zero));
    for (const lane of lanes) lane.advance(block);
  }));
  edits.push(addMethod(end, block => {
    for (const lane of lanes) lane.release(block, false);
  }));
  return rewrite(asset, { names, imports, edits, depInserts });
}

function verifyLiveBlends(file, rates) {
  const enabled = rates.world !== rates.player || rates.world !== rates.reloadSpeed;
  for (const event of [...edges, tick, end]) {
    const { statements } = readScript(file, event);
    const addresses = new Set(statements.map(s => s.address));
    for (const s of statements.filter(s => [6, 7, 0x4c].includes(s.bytes[0]))) {
      assert(addresses.has(s.bytes.readInt32LE(1)), event);
    }
    const code = statements.filter(s => s.desc.includes('ModFade'));
    if (!enabled) { assert.equal(code.length, 0); continue; }
    for (const [side] of pairs) {
      const lane = code.filter(s => s.desc.includes('ModFade' + side));
      assert(lane.some(s => /Montage_SetPlayRate.*Saved@/.test(s.desc)));
      assert(lane.some(s => /LetObj.*Clip@.*NoObject/.test(s.desc)));
      if (edges.includes(event)) {
        assert(lane.some(s => /Factor@.*Divide_FloatFloat.*Montage_GetBlendTime.*BlendIn@/.test(s.desc)));
        assert.equal(lane.filter(s => /Let\(Property=\[BlendTime@AlphaBlend/.test(s.desc)).length,
          rates.world === rates.player ? 0 : 2);
      } else if (event === tick) {
        assert(lane.some(s => /Limit@.*Multiply_FloatFloat.*RateScale@AnimSequenceBase/.test(s.desc)));
        assert(lane.some(s => /Greater_FloatFloat.*Limit@.*Montage_GetPosition/.test(s.desc)));
        assert(lane.some(s => /Adjusted@.*Divide_FloatFloat.*Factor@/.test(s.desc)));
        assert(lane.some(s => /Montage_SetPlayRate.*Adjusted@/.test(s.desc)));
      }
      assert(!lane.some(s => /StackNode=Montage_(?:Play|Stop|SetPosition|JumpToSection)#/.test(s.desc)));
    }
  }
}

module.exports = { patchLiveBlends, verifyLiveBlends };
