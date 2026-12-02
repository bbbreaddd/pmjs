'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {temporaryDirectory}=require('./helpers/temp.cjs');
const {png}=require('./helpers/png.cjs');
const root=temporaryDirectory('sprite-blend-cache-');
const bytes=Buffer.alloc(32*16*4);
for(let i=0;i<512;i++)bytes.set([(i*73)%256,(i*31)%256,(i*137)%256,(i*19)%256],i*4);
bytes.set([255,255,255,255,0,0,0,0],0);
fs.writeFileSync(path.join(root,'source.png'),png(32,16,bytes));
const native=require(path.resolve(process.argv[2]));
native.initialize({gameRoot:root,width:40,height:40,windowTitle:'sprite blend cache',imageWarmCacheBytes:0});
native.render.setClearColor(0,0,0,0);
const schema=native.scene.schema;
function draw(handle,blend,{reference=false,nearest=false,alpha=1,packed=false,scale=1,offset=.25,frame=0}={}) {
  const tint=packed?((Math.floor(alpha*255)<<24)|(Math.round(alpha*255)<<16)|(Math.round(alpha*255)<<8)|Math.round(alpha*255))>>>0:0xffffff;
  const values=new Float32Array(schema.valueStride);
  values.set([scale,0,0,scale,offset,offset,alpha]);
  values.set([reference?0:frame*16,0,16,16,16,16],9);
  if(blend)values.set(blend.map(v=>v/255),37);
  native.beginFrame();
  native.scene.submit(schema.version,new Uint32Array([1,0xffffffff,handle,tint,0,
    (reference?1024:blend?16:0)|(nearest?8:0)|(packed?2048:0),0]),values,1);
  native.renderScene();
  return Buffer.from(native.canvas.captureSceneRawPremultiplied());
}
function referencePixels(blend,frame=0) {
  const pixels=Buffer.alloc(16*16*4),weight=Math.floor(255*Math.round(blend[3]*256/255)/256);
  for(let y=0;y<16;y++)for(let x=0;x<16;x++) {
    const source=(y*32+frame*16+x)*4,dest=(y*16+x)*4,alpha=bytes[source+3];
    for(let c=0;c<3;c++) {
      const premultiplied=Math.floor((bytes[source+c]*alpha+127)/255);
      const atop=Math.floor((premultiplied*(255-weight)+blend[c]*weight+127)/255);
      pixels[dest+c]=Math.floor(atop*(alpha+1)/256);
    }
    pixels[dest+3]=alpha;
  }
  return pixels;
}
async function prepare(name) {
  const directory=path.join(root,name);fs.mkdirSync(directory);
  const descriptor=await native.assets.processImage('source.png',directory,{grid:[2,1],backdrop:[0,0,0,0]});
  native.assets.installPrepared([{source:'source.png',directory,descriptor,sourceIdentity:native.assets.sourceIdentity('source.png')}]);
  return native.images.loadAsync('source.png');
}
async function main() {
 let image;
 const reference=native.canvas.create(16,16);
 try {
  image=await prepare('prepared');
  const blend=[255,255,255,64],before=native.images.memory(0).preparedBlendFrameBuilds;
  const pairMetadata=new Uint32Array(2*schema.metadataStride),pairValues=new Float32Array(2*schema.valueStride);
  for(let i=0;i<2;i++) {
    pairMetadata.set([1,0xffffffff,image.handle,0xffffff,0,16,0],i*schema.metadataStride);
    pairValues.set([1,0,0,1,i*20,0,1],i*schema.valueStride);
    pairValues.set([16,0,16,16,16,16],i*schema.valueStride+9);
    pairValues.set([1,1,1,64/255],i*schema.valueStride+37);
  }
  native.beginFrame();native.scene.submit(schema.version,pairMetadata,pairValues,2);native.renderScene();
  assert.equal(native.images.memory(0).preparedBlendFrameBuilds,before,'two draws in one frame do not admit a one-off effect');
  draw(image.handle,blend);
  assert.equal(native.images.memory(32).largest.find(entry=>entry.handle===image.handle).fullTextureResident,false,
    'pending effect admission reuses a source frame without realizing the full sheet');
  assert.equal(native.images.memory(0).preparedBlendFrameBuilds,before,'one use retains the shader path');
  draw(image.handle,blend);
  assert.equal(native.images.memory(0).preparedBlendFrameBuilds,before+1,'a repeated effect admits its frame');
  for(const color of [[255,255,255,64],[0,32,127,128],[80,151,240,255]])for(const frame of [0,1]) {
    draw(image.handle,color,{frame});draw(image.handle,color,{frame});
    const builds=native.images.memory(0).preparedBlendFrameBuilds;
    native.canvas.writePremultipliedPixels(reference.handle,0,0,16,16,referencePixels(color,frame));
    for(const nearest of [true,false])for(const alpha of [1,.5])for(const packed of [false,true])for(const scale of [1,.75]) {
      const options={nearest,alpha,packed,scale,frame};
      const expected=draw(reference.handle,null,{...options,reference:true}),actual=draw(image.handle,color,options);
      let maximum=0;for(let i=0;i<actual.length;i++)maximum=Math.max(maximum,Math.abs(actual[i]-expected[i]));
      assert.ok(maximum<=1,`blend ${color}, frame ${frame}, ${nearest}/${alpha}/${packed}/${scale}: ${maximum}`);
    }
    assert.equal(native.images.memory(0).preparedBlendFrameBuilds,builds,'stable draws reuse the transformed frame');
  }
  const stable=native.images.memory(0).preparedBlendFrameBuilds;
  for(let alpha=65;alpha<75;alpha++)draw(image.handle,[255,255,255,alpha]);
  assert.equal(native.images.memory(0).preparedBlendFrameBuilds,stable,'changing effects do not rebuild textures');
  draw(image.handle,null);draw(image.handle,[80,151,240,255]);
  assert.equal(native.images.memory(0).preparedBlendFrameBuilds,stable,'neutral selection does not discard the prior variant');
  assert.ok(native.images.memory(0).preparedRegionCacheBytes<=12*1024*1024);
  const previous=draw(image.handle,[80,151,240,255]);
  bytes.set([17,33,88,173],0);
  fs.writeFileSync(path.join(root,'source.png'),png(32,16,bytes));
  const replacement=await prepare('replacement');
  try {
    assert.notEqual(replacement.handle,image.handle,'a source revision has its own effect cache');
    draw(replacement.handle,[80,151,240,255]);
    const changed=draw(replacement.handle,[80,151,240,255]);
    assert.ok(!changed.equals(previous),'replacement pixels invalidate the prior transformed frame');
    assert.ok(draw(image.handle,[80,151,240,255]).equals(previous),'a retained source keeps its own pixels');
  } finally {native.images.release(replacement.handle);}
  native.beginFrame();native.images.release(image.handle);image=null;native.beginFrame();
  assert.equal(native.images.memory(0).preparedRegionCacheBytes,0,'source release releases its transformed regions');
 } finally {
  if(image)native.images.release(image.handle);
  native.canvas.release(reference.handle);native.runtime.quit();
 }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
