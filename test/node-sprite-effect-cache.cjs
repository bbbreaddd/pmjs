'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {temporaryDirectory} = require('./helpers/temp.cjs');
const {png} = require('./helpers/png.cjs');
const root = temporaryDirectory('sprite-effect-cache-');
const size = 2600, pixels = Buffer.alloc(size * size * 2 * 4);
for (let y = 0; y < size * 2; y++) for (let x = 0; x < size; x++) {
  if (x < 300 || x >= size - 300 || y % size < 300 || y % size >= size - 300) continue;
  const index = (y * size + x) * 4;
  pixels[index] = x % 256; pixels[index + 1] = y % 256;
  pixels[index + 2] = (x + y) % 256; pixels[index + 3] = 64 + (y % 192);
}
fs.writeFileSync(path.join(root, 'large.png'), png(size, size * 2, pixels));
const frameSize=1024,frames=Buffer.alloc(frameSize*frameSize*4*4);
for(let y=0;y<frameSize;y++)for(let x=0;x<frameSize*4;x++) {
  const i=(y*frameSize*4+x)*4;
  frames[i]=x%256;frames[i+1]=y%256;frames[i+2]=(x+y+Math.floor(x/frameSize)*71)%256;frames[i+3]=128;
}
fs.writeFileSync(path.join(root,'frames.png'),png(frameSize*4,frameSize,frames));
const native = require(path.resolve(process.argv[2]));
native.initialize({gameRoot:root, width:16, height:16, windowTitle:'sprite effect cache budget'});
async function main() {
  try {
    const directory = path.join(root, 'prepared'); fs.mkdirSync(directory);
    const descriptor = await native.assets.processImage('large.png', directory, {grid:[1,2], backdrop:[0,0,0,0], framePages:true});
    assert.equal(descriptor.framePages, true);
    native.assets.installPrepared([{source:'large.png', directory, descriptor,
      sourceIdentity:native.assets.sourceIdentity('large.png')}]);
    const image = await native.images.loadAsync('large.png');
    try {
      const before = native.images.memory(0).preparedColorFrameBuilds;
      const schema = native.scene.schema, values = new Float32Array(schema.valueStride);
      values.set([1,0,0,1,0,0,1]); values.set([0,0,size,size,16,16],9);
      values.set([-17/255,-17/255,-17/255,1],33);
      for(let attempt=0;attempt<3;attempt++) {
        native.beginFrame();
        native.scene.submit(schema.version,new Uint32Array([1,0xffffffff,image.handle,0xffffff,0,16|8,0]),values,1);
        native.renderScene();
      }
      assert.ok(Buffer.from(native.canvas.captureSceneRawPremultiplied()).some((value,index) => index % 4 === 3 && value > 0),
        'the oversized frame still renders through the ordinary shader');
      assert.ok(native.images.memory(0).preparedRegionCacheBytes <= 12 * 1024 * 1024);
      assert.equal(native.images.memory(0).preparedColorFrameBuilds, before,
        'a grayscale frame larger than the shared region budget uses the shader without retaining a variant');
    } finally {native.images.release(image.handle);}
    const framesDirectory=path.join(root,'frames-prepared');fs.mkdirSync(framesDirectory);
    const framesDescriptor=await native.assets.processImage('frames.png',framesDirectory,
      {grid:[4,1],backdrop:[0,0,0,0],framePages:true});
    native.assets.installPrepared([{source:'frames.png',directory:framesDirectory,descriptor:framesDescriptor,
      sourceIdentity:native.assets.sourceIdentity('frames.png')}]);
    const sheet=await native.images.loadAsync('frames.png');
    try {
      assert.equal(native.images.prepareGrayFrames(sheet.handle,[[0,0,frameSize,frameSize]],-17),1);
      assert.equal(native.images.memory(0).preparedRegionCacheBytes,frameSize*frameSize*2);
      function highlight(frame) {
        const schema=native.scene.schema,values=new Float32Array(schema.valueStride);
        values.set([1,0,0,1,0,0,1]);values.set([frame*frameSize,0,frameSize,frameSize,16,16],9);
        values.set([1,1,1,64/255],37);
        native.beginFrame();native.scene.submit(schema.version,
          new Uint32Array([1,0xffffffff,sheet.handle,0xffffff,0,16|8,0]),values,1);
        native.renderScene();
      }
      for(const frame of [0,1,2,3]) {
        highlight(frame);highlight(frame);
        assert.ok(native.images.memory(0).preparedRegionCacheBytes<=12*1024*1024);
      }
      assert.equal(native.images.memory(0).preparedRegionCacheBytes,12*1024*1024,
        'grayscale and blend variants share the same bounded LRU');
      const builds=native.images.memory(0).preparedBlendFrameBuilds;
      highlight(0);
      assert.equal(native.images.memory(0).preparedBlendFrameBuilds,builds,
        'an evicted frame must establish reuse before reconstruction');
      highlight(0);
      assert.equal(native.images.memory(0).preparedBlendFrameBuilds,builds+1);
      const schema=native.scene.schema,values=new Float32Array(schema.valueStride);
      values.set([1,0,0,1,0,0,1]);values.set([0,0,frameSize*4,frameSize,16,16],9);
      native.beginFrame();native.scene.submit(schema.version,
        new Uint32Array([1,0xffffffff,sheet.handle,0xffffff,0,0,0]),values,1);
      native.renderScene();
      assert.equal(native.images.prepareGrayFrames(sheet.handle,[[0,0,frameSize,frameSize]],-17),1,
        'source texture realization does not disable prepared frame reconstruction');

    } finally {native.images.release(sheet.handle);}
  } finally {native.runtime.quit();}
}
main().then(() => process.exit(0), error => {console.error(error);process.exit(1);});
