'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {loadPmjsRuntime,runModule}=require('../../helpers/runtime-context.cjs');
function fixture(options={}){
  let stop,handle=0;const released=[],loads=[],mods={valid:true};
  class Scene{start(){this.started=true;return 'started';}}
  const command=(code,...parameters)=>({code,parameters});
  const data={events:[null,{pages:[{list:[command(655,'$gameVariables.setValue(9, 95);'),command(117,31)]}]}]};
  const sources=Array.from({length:6},(_v,i)=>'img/tilesets/tile'+i+'.png');
  const c=loadPmjsRuntime({Scene_Map:Scene,$dataMap:data,$gameMap:{mapId:()=>92},$dataSystem:{encryptionKey:'00000000000000000000000000000000'},
    Decrypter:{hasEncryptedImages:true,extToEncryptExt:s=>s.replace('.png','.rpgmvp')},
    NativeHost:{assets:{mapPreparationEnabled:true,preparedMapIndex:{95:{renderer:'tiled',identity:'map95',sources}}},fs:{exists:()=>!options.encrypted},
      images:{loadAsync(path,retain,identity){loads.push({path,retain,identity});return options.loader?options.loader():Promise.resolve({handle:++handle,width:512,height:512});},loadEncryptedAsync(path,key,retain,identity){loads.push({path,key,retain,identity});return Promise.resolve({handle:++handle,width:512,height:512});},release(h){released.push(h);}}},
    PMJS:{omori:{sourceIdentity:()=>({reviewed:!options.unknown,digest:options.unknown?'unknown':'48c9f0905ec88a61d0650a12135dfaad95b5757315362f29a381eaf7c33e7d0a',mods})},images:{shouldRetainPixels:()=>false},
      tasks:{stopped:false,enqueue(fn){fn();},onStop(fn){stop=fn;}},optimizations:{register(){},isEnabled:()=>true,refuse(){}},phases:{on(_p,_id,fn){fn();}}}},[]);
  runModule(c,'patches/omori/map-prefetch.js');return {c,mods,Scene,data,loads,released,stop:()=>stop()};
}
test('authored teleport hints prefetch a bounded set without changing source data or scene return',async()=>{
  const f=fixture(),before=JSON.stringify(f.data),scene=new f.Scene();assert.equal(scene.start(),'started');
  await new Promise(setImmediate);assert.equal(f.loads.length,4);assert.equal(f.c.PMJS.omoriMapPrefetch.diagnostics().bytes,4*512*512*4);
  assert.equal(JSON.stringify(f.data),before);assert.ok(f.loads.every(x=>x.identity==='map95' && x.retain===false));
  new f.Scene().start();await new Promise(setImmediate);assert.equal(f.loads.length,4);
  f.c.PMJS.tasks.stopped=true;f.stop();assert.deepEqual(f.released,[1,2,3,4]);
});
test('encrypted hints use logical-source decryption and oversized images release their owned handle',async()=>{
  const encrypted=fixture({encrypted:true});new encrypted.Scene().start();await new Promise(setImmediate);
  assert.equal(encrypted.loads[0].path,'img/tilesets/tile0.rpgmvp');assert.equal(encrypted.loads[0].identity,'map95');
  const large=fixture({loader:()=>Promise.resolve({handle:99,width:4096,height:4096})});new large.Scene().start();await new Promise(setImmediate);
  assert.deepEqual(large.released,[99,99,99,99,99,99]);assert.equal(large.loads.length,6);assert.equal(large.c.PMJS.omoriMapPrefetch.diagnostics().bytes,0);
});
test('map changes discard late completions and invalidated or unknown sources issue no new requests',async()=>{
  const resolutions=[],f=fixture({loader:()=>new Promise(resolve=>resolutions.push(resolve))});new f.Scene().start();
  f.c.$dataMap={events:[]};new f.Scene().start();resolutions[0]({handle:44,width:512,height:512});await new Promise(setImmediate);
  assert.deepEqual(f.released,[44]);assert.equal(f.c.PMJS.omoriMapPrefetch.diagnostics().bytes,0);
  f.mods.valid=false;f.c.$dataMap=f.data;new f.Scene().start();assert.equal(f.loads.length,1);
  const unknown=fixture({unknown:true});new unknown.Scene().start();assert.equal(unknown.loads.length,0);
});

test('source invalidation discards a pending image and clears current ownership diagnostics',async()=>{
  let resolve;const f=fixture({loader:()=>new Promise(r=>resolve=r)});
  new f.Scene().start();f.mods.valid=false;resolve({handle:77,width:512,height:512});
  await new Promise(setImmediate);
  assert.deepEqual(f.released,[77]);assert.equal(f.loads.length,1);
  const stats=f.c.PMJS.omoriMapPrefetch.diagnostics();assert.equal(stats.bytes,0);
  assert.deepEqual(Array.from(stats.readyImages),[]);assert.deepEqual(Array.from(stats.maps),[]);
});
test('an oversized result does not starve smaller following images and stop releases held ownership',async()=>{
  let count=0;const f=fixture({loader:()=>Promise.resolve({handle:++count,width:count===1?4096:512,height:count===1?4096:512})});
  new f.Scene().start();await new Promise(setImmediate);
  assert.equal(f.loads.length,5);assert.deepEqual(f.released,[1]);
  f.stop();assert.deepEqual(f.released,[1,2,3,4,5]);
  assert.equal(f.c.PMJS.omoriMapPrefetch.diagnostics().readyImages.length,0);
});
test('shutdown discards a pending completion exactly once',async()=>{
  let resolve;const f=fixture({loader:()=>new Promise(r=>resolve=r)});
  new f.Scene().start();f.c.PMJS.tasks.stopped=true;f.stop();resolve({handle:5,width:512,height:512});
  await new Promise(setImmediate);assert.deepEqual(f.released,[5]);assert.equal(f.loads.length,1);
});

test('an invalidated rejected load releases earlier completed ownership',async()=>{
 let reject,attempt=0;const f=fixture({loader:()=>++attempt===1?Promise.resolve({handle:1,width:512,height:512}):new Promise((_resolve,r)=>reject=r)});
 new f.Scene().start();await new Promise(setImmediate);f.mods.valid=false;reject(Error('load'));
 await new Promise(setImmediate);assert.deepEqual(f.released,[1]);
 assert.equal(f.c.PMJS.omoriMapPrefetch.diagnostics().readyImages.length,0);
});

test('a replaced image provider cannot inherit a pending load or its release',async()=>{
  let resolve;
  const f=fixture({loader:()=>new Promise(r=>resolve=r)});
  new f.Scene().start();
  f.c.NativeHost.images={release(){assert.fail('wrong provider');}};
  resolve({handle:48,width:32,height:32});
  await new Promise(setImmediate);
  assert.deepEqual(f.released,[48]);
  assert.equal(f.loads.length,1);
});
