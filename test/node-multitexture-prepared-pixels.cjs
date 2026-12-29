'use strict';
process.env.PMJS_GRAPHICS_DIAGNOSTICS = '1';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {temporaryDirectory} = require('./helpers/temp.cjs');
const {png} = require('./helpers/png.cjs');
const root = temporaryDirectory('multitexture-prepared-');
for (let source = 0; source < 5; source++) {
  const pixels = Buffer.alloc(32 * 16 * 4);
  for (let i = 0; i < 32 * 16; i++)
    pixels.set([(i * 37 + source * 53) % 256, (i * 71) % 256, (i * 19) % 256, (i * 31) % 256], i * 4);
  const bytes = png(32,16,pixels), name = 'source-' + source + '.png';
  fs.writeFileSync(path.join(root,name), bytes);
}
const native = require(path.resolve(process.argv[2]));
native.initialize({gameRoot:root, assetRoot:'', width:96, height:64, windowTitle:'prepared sprite batching'});
native.render.setClearColor(0, 0, 0, 0);
const schema = native.scene.schema;
const owners = [];
function draw(sprites, separate = false, position = 0) {
  const metadata = new Uint32Array(sprites.length * schema.metadataStride);
  const values = new Float32Array(sprites.length * schema.valueStride);
  sprites.forEach((sprite, index) => {
    const clip = sprite.clip || (separate && index % 2 === 0 ? [0,0,96,64] : null);
    const flags = (sprite.nearest ? 8 : 0) | (sprite.tone || sprite.blend ? 16 : 0) |
      (sprite.premultiplied ? 1024 : 0) | (clip ? 1 : 0) | (sprite.packed ? 2048 : 0);
    const tint = sprite.packed ? 0xb57189a7 : 0xa1c5ef;
    metadata.set([1,0xffffffff,sprite.image.handle,tint,sprite.blendMode || 0,flags,0], index * schema.metadataStride);
    const at = index * schema.valueStride;
    const matrix = sprite.aligned ? [1,0,0,1] : [1.37,0.13,-0.11,1.19];
    const width = sprite.full ? 32 : 16;
    values.set([...matrix,5 + index * 9 + position,8 + index * 3,0.71], at);
    values.set([16 * (sprite.frame || 0),0,width,16,width,16], at + 9);
    if (clip) values.set(clip, at + 17);
    if (sprite.tone) values.set(sprite.tone, at + 33);
    if (sprite.blend) values.set(sprite.blend, at + 37);
  });
  const before = native.render.stats();
  native.beginFrame(); native.scene.submit(schema.version, metadata, values, sprites.length);
  native.renderScene();
  return {pixels:Buffer.from(native.canvas.captureSceneRawPremultiplied()),
    draws:native.render.stats().drawCalls - before.drawCalls};
}
function compare(sprites, draws, label, positions = [0.25, 1.73]) {
  for (const position of positions) {
    const reference = draw(sprites, true, position), actual = draw(sprites, false, position);
    assert.equal(actual.draws, draws, label);
    assert.ok(actual.pixels.equals(reference.pixels), label + ': batched pixels preserve order and alpha');
    assert.ok(actual.pixels.some(value => value > 0));
  }
}
async function main() {
  try {
    const prepared = [], straight = [];
    for (let source = 0; source < 5; source++) {
      const name = 'source-' + source + '.png', bytes = fs.readFileSync(path.join(root,name));
      straight.push(native.images.loadBytes(bytes)); owners.push(straight.at(-1));
      const directory = path.join(root, 'prepared-' + source); fs.mkdirSync(directory);
      const descriptor = await native.assets.processImage(name,directory,{grid:[2,1],framePages:true,backdrop:[0,0,0,0]});
      native.assets.installPrepared([{source:name,directory,descriptor,sourceIdentity:native.assets.sourceIdentity(name)}]);
      prepared.push(await native.images.loadAsync(name)); owners.push(prepared.at(-1));
      assert.equal(native.images.prepareGrayFrames(prepared.at(-1).handle,[[0,0,16,16]],-17),1);
    }
    // Alternating full-screen clips force the single-sprite reference path.
    const colored = straight.map((image,i) => ({
      image, packed:true, premultiplied:true, nearest:true, aligned:true, full:true,
      blend:[i / 4, 101 / 255, 1 - i / 4, 1]
    }));
    compare(colored, 2, 'four solid-color sprites batch before the fifth texture', [0]);
    compare(colored.map(s => ({...s, image:straight[0]})), 1, 'one texture with different colors', [0]);
    compare(colored, 5, 'fractional placement retains individual sampling', [0.25]);
    compare([colored[0], {...colored[1],blend:[1,0,0,0.5]}, ...colored.slice(2)], 3,
      'partial blend separates adjacent solid colors', [0]);
    compare([colored[0], {...colored[1],full:false}, ...colored.slice(2)], 3,
      'source crop separates adjacent solid colors', [0]);
    compare([colored[0], {...colored[1],blend:null}, ...colored.slice(2)], 3,
      'regular and solid-color sprites retain their draw order', [0]);

    const gray = prepared.slice(0,4).map(image => ({image,tone:[-17/255,-17/255,-17/255,1]}));
    compare(gray, 1, 'four private RG8 grayscale frames share one draw');
    compare(gray.map(sprite => ({...sprite,packed:true})),1,'packed vertex alpha survives batching');
    compare([gray[0],{...gray[1],clip:[0,0,28,64]},gray[2]],3,'clip changes retain batch boundaries');
    compare([gray[0],{...gray[1],blendMode:1},gray[2]],3,'blend mode changes retain batch boundaries');
    const blends = prepared.slice(0,4).map((image,index) =>
      ({image,blend:[1,index/4,1,64/255],frame:1,nearest:!!(index%2)}));
    draw(blends); draw(blends);
    compare(blends, 1, 'cached blend frames with distinct colors and filtering share one draw');
    compare([gray[0],blends[1],{image:straight[2],nearest:true},gray[3]],1,
      'ordinary and cached sprites share one draw');
    const mixed = straight.slice(0,4).map((image,index) =>
      ({image,nearest:!!(index%2),premultiplied:!!(index%2)}));
    compare(mixed,1,'distinct textures carry independent filtering and premultiplication');
    compare([{image:straight[0]},{image:straight[0],premultiplied:true}],1,
      'one physical texture can have distinct alpha interpretations');
    const samplingBreaks = native.render.stats().spriteBatchSamplingBreaks;
    compare([{image:straight[0]},{image:straight[0],nearest:true}],2,
      'conflicting filtering on one physical texture splits the batch');
    assert.equal(native.render.stats().spriteBatchSamplingBreaks - samplingBreaks,2);
    const slotBreaks = native.render.stats().spriteBatchSlotBreaks;
    compare(straight.map(image => ({image})),2,'a fifth texture starts a new batch');
    assert.equal(native.render.stats().spriteBatchSlotBreaks - slotBreaks,2);
    const preparedExclusions = native.render.stats().spriteBatchPreparedExcluded;
    compare([gray[0],{image:prepared[1],tone:[-18/255,-17/255,-17/255,1]},gray[2]],3,
      'uncached tone retains its effect shader boundary');
    assert.equal(native.render.stats().spriteBatchPreparedExcluded - preparedExclusions,4);
  } finally {
    for (const image of owners) native.images.release(image.handle);
    native.runtime.quit();
  }
}
main().catch(error => {console.error(error);process.exitCode=1;});
