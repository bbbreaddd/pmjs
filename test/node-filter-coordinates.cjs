'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const native = require(path.resolve(process.argv[2]));
native.initialize({ gameRoot: path.resolve(process.argv[3]), assetRoot: '',
  width: 64, height: 64, windowTitle: 'filter coordinate precision' });
native.render.setClearColor(0, 0, 0, 0);
const { coordinateImage, coordinatePlan, captureCoordinates } = require('./helpers/filter-coordinates.cjs');
const image = coordinateImage(native);
const capture = plan => captureCoordinates(native, image, plan);
const vertex = 'attribute vec2 aVertexPosition; attribute vec2 aTextureCoord; ' +
  'uniform mat3 projectionMatrix; varying vec2 vTextureCoord; void main(void) {' +
  'gl_Position=vec4((projectionMatrix*vec3(aVertexPosition,1.0)).xy,0.0,1.0);' +
  'vTextureCoord=aTextureCoord;}';
const fragment = 'varying vec2 vTextureCoord; uniform sampler2D uSampler; void main(){' +
  'gl_FragColor=vec4(equal(fract(vTextureCoord*64.0),vec2(0.5)),' +
  'texture2D(uSampler,vTextureCoord).a,1.0);}';
const program = native.render.createFilterProgram(fragment, vertex);
const interpolatedProgram = native.render.createFilterProgram(fragment, vertex + '\n// Authored interpolation reference.');
const plan = coordinatePlan(native, program);
const referencePlan = coordinatePlan(native, interpolatedProgram);
assert.deepEqual(capture(plan), capture(referencePlan),
  'coordinate arithmetic must preserve the authored varying');
const samplerProgram = native.render.createFilterProgram(
  'varying vec2 vTextureCoord; uniform sampler2D uSampler; ' +
  'void main(){gl_FragColor=texture2D(uSampler,vTextureCoord);}', vertex);
const samplerPlan = coordinatePlan(native, samplerProgram);
const pixels = capture(samplerPlan);
for (let y = 4; y < 60; y++) for (let x = 4; x < 60; x++) {
  const offset = (y * 64 + x) * 4;
  const value = x >= 8 && x < 56 && y >= 8 && y < 56 ? 255 : 0;
  assert.deepEqual(Array.from(pixels.subarray(offset, offset + 4)), Array(4).fill(value),
    `direct sampler reads must retain texel centers at ${x},${y}`);
}
const edgeProgram = native.render.createFilterProgram(
  'varying vec2 vTextureCoord; uniform sampler2D uSampler; ' +
  'void main(){gl_FragColor=texture2D(uSampler,vTextureCoord+vec2(1.0,0.0));}', vertex);
const edgeDescription = { frame: [8, 8, 48, 48], resolutions: [1, 1],
  passes: [{ program: edgeProgram.handle, input: 0, output: 1, clear: false,
    blend: 0, uniforms: [], samplers: [] }] };
const screenPlan = native.render.createFilterPlan({ ...edgeDescription, screenSize: [48, 48] });
const paddedPlan = native.render.createFilterPlan({ ...edgeDescription, screenSize: [64, 64] });
const edge = (24 * 64 + 55) * 4;
assert.deepEqual(capture(screenPlan).subarray(edge, edge + 4), Buffer.alloc(4, 255),
  'screen-sized filters clamp to the last content texel');
assert.deepEqual(capture(paddedPlan).subarray(edge, edge + 4), Buffer.alloc(4),
  'smaller filter rectangles still sample transparent padding');
native.canvas.release(image.handle);
native.runtime.quit();
console.log('Filter arithmetic retains interpolation and direct reads retain texel centers');
