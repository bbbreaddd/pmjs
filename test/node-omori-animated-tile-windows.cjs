'use strict';
const assert=require('node:assert/strict'),path=require('node:path');
const {fixture}=require('./patches/omori/static-tile-window-fixture.cjs');
const {temporaryDirectory}=require('./helpers/temp.cjs');
const native=require(path.resolve(process.argv[2]));
native.initialize({gameRoot:temporaryDirectory('animated-tile-windows-'),width:64,height:48,windowTitle:'animated tile windows'});
const image=native.canvas.create(64,16),pixels=new Uint8Array(64*16*4);
for(let y=0;y<16;y++)for(let x=0;x<64;x++)pixels.set([x*3,y*15,220-Math.floor(x/16)*50,(x+y)%3?255:96],(y*64+x)*4);
native.canvas.writePixels(image.handle,0,0,64,16,pixels);
const accelerated=fixture(true,null,native.render),ordinary=fixture(false);
for(const f of [accelerated,ordinary]){
  for(const l of f.layers)l.children[0].textures[0].baseTexture.source._nativeImage.handle=image.handle;
  f.map.tiledData.layers[2].data=f.map.tiledData.layers[2].data.map((g,i)=>i%7===0?3:g);
}
const schema=native.scene.schema;
function capture(handles,transform,nearest){
  native.beginFrame();
  const metadata=new Uint32Array(handles.length*schema.metadataStride),values=new Float32Array(handles.length*schema.valueStride);
  handles.forEach((handle,i)=>{metadata.set([4,0xffffffff,handle,0xffffff,0,nearest?8:0,0],i*schema.metadataStride);values.set([...transform,0.73],i*schema.valueStride);});
  native.scene.submit(schema.version,metadata,values,handles.length);native.renderScene();
  return Buffer.from(native.canvas.captureSceneRawPremultiplied());
}
require('node:test')('split animated cells match ordinary native pixels while scrolling',()=>{
  let comparisons=0;
  try{
    for(const wrap of [false,true])for(const x of [-1,0,1,3,5])for(let frame=0;frame<4;frame++){
      const y=wrap?4:1;
      for(const f of [accelerated,ordinary]){
        f.map.horizontalWrap=f.map.verticalWrap=wrap;
        f.api.updateAnimation(f.map);assert.equal(f.api.prepare(f.map,x,y),true);
      }
      const expected=[],actual=[],owned=[];
      for(let i=0;i<accelerated.layers.length;i++){
        const rect=accelerated.layers[i].children[0],window=accelerated.context.PMJS.pixi4.tileWindow(rect);
        if(window.handle)actual.push(window.handle);
        if(window.animatedLayer?.pointsBuf.length){const h=native.render.createTileLayer(window.animatedLayer.pointsBuf,[image.handle]);actual.push(h);owned.push(h);}
        const p=ordinary.layers[i].children[0].pointsBuf;
        if(p.length){const h=native.render.createTileLayer(p,[image.handle]);expected.push(h);owned.push(h);}
      }
      for(const transform of [[1,0,0,1,0,0],[1,0,0,1,0.25,0.5],[0.9,0.2,-0.2,0.9,8,0]])for(const nearest of [true,false]){
        assert.deepEqual(capture(actual,transform,nearest),capture(expected,transform,nearest),`window=${x},${y} frame=${frame} nearest=${nearest}`);comparisons++;
      }
      owned.forEach(h=>native.render.releaseTileLayer(h));
    }
    accelerated.api.releaseStaticTiles(accelerated.map);native.beginFrame();
    assert.equal(native.render.stats().tileGeometryGpuBytes,0);
    console.log(JSON.stringify({comparisons}));
  }finally{native.canvas.release(image.handle);}
});
