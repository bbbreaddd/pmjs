'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');
if(!process.argv.includes('--worker')){
  for(const textures of [1,2,4]){
    const child=spawnSync(process.execPath,[__filename,process.argv[2],'--worker'],{
      env:{...process.env,PMJS_TILE_BATCH_TEXTURES:String(textures),PMJS_GRAPHICS_DIAGNOSTICS:'1'},encoding:'utf8'});
    assert.equal(child.status,0,child.stderr+'\n'+child.stdout);
    console.log(child.stdout.trim().split('\n').filter(l=>l.startsWith('{')).join('\n'));
  }
}else{
  const {temporaryDirectory}=require('./helpers/temp.cjs'),{png}=require('./helpers/png.cjs');
  const native=require(path.resolve(process.argv[2])),root=temporaryDirectory('pmjs-tile-windows-');
  for(let i=0;i<4;i++){
    const pixels=Buffer.alloc(64*64*4);for(let p=0;p<4096;p++)pixels.set([i*60,(p%64)%8*29,Math.floor(p/64)%8*27,p%3?255:127],p*4);
    fs.writeFileSync(path.join(root,'tile'+i+'.png'),png(64,64,pixels));
  }
  native.initialize({gameRoot:root,width:48,height:40,windowTitle:'tile windows'});
  const schema=native.scene.schema;
  let comparisons=0;
  function draw(handles,nearest,transform=[1,0,0,1,0.25,0.5],release,offscreen=false){
    native.beginFrame();
    const metadata=new Uint32Array(handles.length*schema.metadataStride),values=new Float32Array(handles.length*schema.valueStride);
    handles.forEach((h,i)=>{metadata.set([4,0xffffffff,h,0xc3e7af,0,nearest?8:0,0],i*schema.metadataStride);
      values.set([...transform,0.73],i*schema.valueStride);values.set([7,3],i*schema.valueStride+15);});
    native.scene.submit(schema.version,metadata,values,handles.length);
    if(release)release();
    native.renderScene();
    let pixels;
    if(offscreen){const target=native.canvas.create(48,40);try{native.render.renderToCanvas(target.handle);pixels=native.canvas.readPremultipliedPixels(target.handle,0,0,48,40);}finally{native.canvas.release(target.handle);}}
    else pixels=native.canvas.captureSceneRawPremultiplied();
    return crypto.createHash('sha256').update(Buffer.from(pixels)).digest('hex');
  }
  async function run(prepared){
    const images=[],width=9,height=7,points=[];
    if(prepared){
      const specs=[];
      for(let i=0;i<4;i++){
        const file=path.join(root,'tile'+i+'.png');specs.push({file,rectangles:[[0,0,8,8]]});
      }
      const directory=path.join(root,'packed');fs.mkdirSync(directory);
      const descriptor=await native.assets.processTiles(specs,directory);
      descriptor.sources.forEach((source,i)=>Object.assign(source,{source:'tile'+i+'.png',snapshot:specs[i].file,
        sourceIdentity:native.assets.sourceIdentity('tile'+i+'.png'),sourceHash:crypto.createHash('sha256').update(fs.readFileSync(specs[i].file)).digest('hex')}));
      const set={identity:'tile-window-fixture',directory,descriptor};
      assert.equal(native.assets.installTileSets([set],true),1);
      assert.equal(native.assets.installTileSetCatalog([set]),1);
      for(let i=0;i<4;i++){
        const image=await native.images.loadAsync('tile'+i+'.png',false,'tile-window-fixture');images.push(image);
        const info=native.images.memory(100).largest.find(entry=>entry.handle===image.handle);
        assert.equal(info.fullTextureResident,false,'prepared case actually uses compact tile backing: '+JSON.stringify(info));
      }
    }else{
      for(let i=0;i<4;i++){
        const image=native.canvas.create(8,8),pixels=new Uint8Array(8*8*4);
        for(let p=0;p<64;p++)pixels.set([i*60,(p%8)*29,Math.floor(p/8)*27,p%3?255:127],p*4);
        native.canvas.writePixels(image.handle,0,0,8,8,pixels);images.push(image);
      }
    }
    for(let y=0;y<height;y++)for(let x=0;x<width;x++)if((x+2*y)%5!==0)points.push(0,0,x*8,y*8,8,8,0,0,(x+y)%4);
    const handles=images.map(i=>i.handle),source=native.render.createTileSource(new Float32Array(points),handles,width,height,8,8);
    assert.ok(source,'valid row-major source');
    const reversed=[];for(let p=points.length-9;p>=0;p-=9)reversed.push(...points.slice(p,p+9));
    assert.equal(native.render.createTileSource(new Float32Array(reversed),handles,width,height,8,8),0);
    assert.equal(native.render.createTileWindow(source,40,40,4,3),0);
    const views=[];
    try{
      for(const [x,y] of [[0,0],[1,0],[1,1],[-1,-1],[7,5],[2,2]]){
        const view=native.render.createTileWindow(source,x,y,4,3);assert.ok(view);views.push(view);
        const selected=[];
        for(let p=0;p<points.length;p+=9){const record=points.slice(p,p+9),cx=record[2]/8,cy=record[3]/8;
          if(cx>=x&&cx<x+4&&cy>=y&&cy<y+3){record[2]-=x*8;record[3]-=y*8;selected.push(...record);}}
        const ordinary=native.render.createTileLayer(new Float32Array(selected),handles);assert.ok(ordinary);
        try{
          for(const nearest of [true,false,true])for(const transform of [[1,0,0,1,0,0],[1,0,0,1,0.25,0.5],[0.9,0.1,-0.1,0.9,3,2]]){
            const before=native.render.stats().tileDrawCalls;
            const actual=draw([view],nearest,transform),middle=native.render.stats().tileDrawCalls;
            assert.equal(actual,draw([ordinary],nearest,transform),'indexed selection preserves pixels: '+JSON.stringify({prepared,x,y,nearest,transform}));
            assert.ok(middle-before<=new Set(selected.filter((_,index)=>index%9===8)).size,
              'disjoint cells sharing a texture form one indexed draw');comparisons++;
            if(nearest && transform[4]===0.25){assert.equal(draw([view],nearest,transform,null,true),draw([ordinary],nearest,transform,null,true),'offscreen selection preserves pixels');comparisons++;}
          }
        }finally{native.render.releaseTileLayer(ordinary);}
      }
      const a=views[1],b=views[2],combined=draw([a,b],true);
      if(prepared){
        const before=native.images.memory();
        assert.ok(before.tileRegions>0);
        const unrelated=native.images.loadBytes(fs.readFileSync(path.join(root,'tile0.png')));
        try{
          assert.ok(native.images.memory().textureCreates>before.textureCreates);
          assert.equal(draw([a,b],true),combined);
          assert.equal(native.images.memory().tileRegions,before.tileRegions,'new images preserve existing tile mappings');
        }finally{native.images.release(unrelated.handle);}
        assert.equal(native.images.memory().liveCount,before.liveCount);
        assert.equal(draw([a,b],true),combined);
        assert.equal(native.images.memory().tileRegions,before.tileRegions,'released images preserve existing tile mappings');
      }
      native.render.releaseTileLayer(source);
      images.splice(0).forEach(i=>prepared?native.images.release(i.handle):native.canvas.release(i.handle));
      assert.equal(draw([a,b],true),combined,'view ownership retains released source');comparisons++;
      assert.equal(draw([a,b],true,[1,0,0,1,0.25,0.5],()=>{
        views.forEach(h=>native.render.releaseTileLayer(h));views.length=0;
      }),combined,'queued views retain resources until frame consumption');comparisons++;
      native.beginFrame();
      assert.equal(native.render.createTileWindow(source,0,0,4,3),0,'source dies after its final view');
    }finally{
      views.forEach(h=>native.render.releaseTileLayer(h));native.render.releaseTileLayer(source);native.beginFrame();
      images.forEach(i=>prepared?native.images.release(i.handle):native.canvas.release(i.handle));
    }
  }
  require('node:test')('indexed tile windows preserve pixels, batching and queued ownership',async()=>{try{await run(false);await run(true);assert.equal(native.render.stats().tileGeometryGpuBytes,0);
    console.log(JSON.stringify({comparisons,batchTextures:process.env.PMJS_TILE_BATCH_TEXTURES}));
  }finally{fs.rmSync(root,{recursive:true,force:true});}});
}
