'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { temporaryDirectory } = require('./helpers/temp.cjs');
const { png } = require('./helpers/png.cjs');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
if (!process.argv.includes('--worker')) {
 const results = [1,2,4,null].map(textures=>{
  const env={...process.env,PMJS_GRAPHICS_DIAGNOSTICS:'1'};
  if(textures===null)delete env.PMJS_TILE_BATCH_TEXTURES;else env.PMJS_TILE_BATCH_TEXTURES=String(textures);
  const child=spawnSync(process.execPath,[__filename,process.argv[2],'--worker'],{env,encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);return JSON.parse(child.stdout.trim().split('\n').find(line=>line.startsWith('{"hashes":')));
 });
 assert.deepEqual(results[0].hashes,results[1].hashes,'texture changes, fifth-texture flush, overlaps, alpha and animation preserve pixels');
 assert.deepEqual(results[0].hashes,results[2].hashes,'four-texture fallback preserves pixels');
 assert.deepEqual(results[1].hashes,results[3].hashes,'default path uses the two-texture contract');
 assert.ok(results[1].draws<results[0].draws,JSON.stringify(results));
 assert.ok(results[2].draws<=results[1].draws,JSON.stringify(results));
 assert.ok(results[1].two>0 && results[3].two>0,'two-texture/default shader actually draws');
 assert.equal(results[0].two,0);assert.equal(results[2].two,0);
 assert.ok(results[0].skipped>0,'adjacent batches reuse dimensions or alpha mode');
 console.log(JSON.stringify({comparisons:results[0].hashes.length,draws:results.map(r=>r.draws)}));
} else {
 const native=require(path.resolve(process.argv[2]));
 const root=temporaryDirectory('pmjs-four-tiles-');
 const sources=[8,8,10,10,12].map((width,i)=>{
  const pixels=new Uint8Array(width*8*4);
  for(let p=0;p<pixels.length;p+=4){pixels[p]=(p+i*23)%91;pixels[p+1]=i*17;pixels[p+2]=63;pixels[p+3]=127;}
  if(i%2)fs.writeFileSync(path.join(root,`source-${i}.png`),png(width,8,Buffer.from(pixels)));
  return {width,pixels};
 });
 native.initialize({gameRoot:root,width:40,height:32,windowTitle:'four texture tiles'});
 const images=sources.map(({width,pixels},i)=>{
  if(i%2)return {...native.images.load(`source-${i}.png`),file:true};
  const image=native.canvas.create(width,8);
  native.canvas.writePremultipliedPixels(image.handle,0,0,width,8,pixels);return image;
 });
 const tiles=[];for(let i=0;i<30;i++)tiles.push(0,0,(i%7)*4,Math.floor(i/7)*4,8,8,1,0,[0,1,0,2,3,1,4][i%7]);
 const layer=native.render.createTileLayer(new Float32Array(tiles),images.map(i=>i.handle));
 const schema=native.scene.schema,hashes=[];
 try {
  for(const masked of [false,true])for(const nearest of [false,true])for(const animation of [0,1,2])for(const offset of [0,0.25]){
   const values=new Float32Array(schema.valueStride);values.set([1,0,0,1,offset,offset*2,0.73]);values.set([animation,0],15);if(masked)values.set([1,0,0,1,0,0],22);
   native.beginFrame();native.scene.submit(schema.version,new Uint32Array([4,0xffffffff,layer,0xc3e7af,0,(nearest?8:0)|(masked?4:0),masked?images[0].handle:0]),values,1);native.renderScene();
   hashes.push(crypto.createHash('sha256').update(Buffer.from(native.canvas.captureSceneRawPremultiplied())).digest('hex'));
  }
  const stats=native.render.stats();
  console.log(JSON.stringify({hashes,draws:stats.tileDrawCalls,two:stats.twoTextureTileDrawCalls,uniforms:stats.tileBatchUniformUpdates,skipped:stats.tileBatchUniformUpdatesSkipped}));
 } finally {native.render.releaseTileLayer(layer);images.forEach(i=>i.file?native.images.release(i.handle):native.canvas.release(i.handle));fs.rmSync(root,{recursive:true,force:true});}
}
