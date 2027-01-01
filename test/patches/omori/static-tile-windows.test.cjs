'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {fixture}=require('./static-tile-window-fixture.cjs');

function points(f){return f.layers.map(l=>Array.from(l.children[0].pointsBuf));}
function compare(a,b,x,y){
  a.map.origin={x:x*16+3,y:y*16+5};b.map.origin={...a.map.origin};
  assert.equal(a.api.prepare(a.map,x,y),true);assert.equal(b.api.prepare(b.map,x,y),true);
  a.api.materializeStaticTiles(a.map);
  assert.deepEqual(points(a),points(b));
  assert.deepEqual(a.layers.map(l=>l.position),b.layers.map(l=>l.position));
  for(const layer of a.layers){const view=a.context.PMJS.pixi4.tileWindow(layer.children[0]);
    if(view){
      const rendered=[...(view.handle?a.views.get(view.handle):[]),...(view.animatedLayer?.pointsBuf || [])];
      const quads=[];for(let i=0;i<rendered.length;i+=9)quads.push(rendered.slice(i,i+9));
      quads.sort((a,b)=>a[3]-b[3] || a[2]-b[2]);
      assert.deepEqual(quads.flat(),Array.from(layer.children[0].pointsBuf));
    }}
}
test('indexed windows preserve uniform, empty and nonuniform clipping without repainting',()=>{
  const a=fixture(),b=fixture(false);
  for(const x of [-4,-1,0,1,4,5,6,8])for(const y of [-3,-1,0,1,4,5,7])compare(a,b,x,y);
  assert.equal(a.api.staticLayerDiagnostics().staticLayers,4);
  assert.ok(a.api.staticLayerDiagnostics().views>0);
  assert.ok(a.api.staticLayerDiagnostics().viewReuses>0);
  assert.equal(a.layers[0].clears,0);assert.equal(a.layers[1].clears,0);assert.equal(a.layers[2].clears,0);
  assert.equal(a.layers[3].clears,0,'animated cells do not repaint the layer');
});
test('source, display, dimensions, bindings and resource release replace attachments',()=>{
  for(const change of [f=>{f.map.tiledData={...f.map.tiledData,layers:f.map.tiledData.layers.map(l=>({...l,data:l.data.map(g=>g===1?2:g)}))};},
    f=>{f.layers[0].children[0].textures=[{baseTexture:{source:{_nativeImage:{handle:2}}}}];},
    f=>{f.map._width=48;},f=>{f.context.pmjsReleaseNativeGeometry(f.layers[0].children[0]);}]){
    const a=fixture(),b=fixture(false);compare(a,b,1,1);change(a);change(b);compare(a,b,2,1);
    assert.ok(a.api.staticLayerDiagnostics().attachments>1);
  }
});
test('replacing a viewport reuses an unchanged native tile source', () => {
  const a = fixture(), b = fixture(false);
  compare(a, b, 1, 1);
  a.api.clearStaticTileCache();
  const before = a.api.staticLayerDiagnostics();
  for (const f of [a, b]) f.map._width += 16;
  compare(a, b, 2, 1);
  const after = a.api.staticLayerDiagnostics();
  assert.ok(after.attachments > before.attachments);
  assert.ok(after.cacheHits > before.cacheHits);
});

test('texture changes only rebuild windows that use the changed slot', () => {
  const f = fixture();
  const rect = f.layers[0].children[0];
  const texture = handle => ({baseTexture: {source: {_nativeImage: {handle}}}});
  rect.textures.push(texture(2));
  assert.equal(f.api.prepare(f.map, 0, 0), true);
  const windowFor = () => f.context.PMJS.pixi4.tileWindow(rect);
  const first = windowFor();
  rect.textures[1] = texture(3);
  assert.equal(f.api.prepare(f.map, 0, 0), true);
  assert.equal(windowFor(), first);
  rect.textures[0] = texture(4);
  assert.equal(f.api.prepare(f.map, 0, 0), true);
  assert.notEqual(windowFor(), first);
  assert.equal(windowFor().bindings[0], 4);
});
test('fallback materializes the last prepared arrays before ordinary callbacks run',()=>{
  const a=fixture(),b=fixture(false);compare(a,b,1,1);const observed=[[],[]];
  for(const [i,f] of [a,b].entries()){
    const layer=f.layers[3],clear=layer.clear;
    layer.clear=function(){observed[i].push(Array.from(f.layers[0].children[0].pointsBuf));return clear.call(this);};
  }
  compare(a,b,2,1);assert.deepEqual(observed[0],observed[1]);
  assert.ok(a.api.staticLayerDiagnostics().revocations>0);
});
test('cache eviction does not revoke live source ownership',()=>{
  const a=fixture(),b=fixture(false);compare(a,b,1,1);
  a.api.clearStaticTileCache();assert.equal(a.api.staticLayerDiagnostics().cacheBytes,0);
  compare(a,b,2,1);compare(a,b,3,1);
  a.api.releaseStaticTiles(a.map);a.api.invalidate(a.map);compare(a,b,1,1);
  assert.equal(a.sources.size,0);
});
test('source cache releases its ownership after the last layer owner retires',()=>{
  const registrations=new Map();let cleanup;
  class Registry{
    constructor(callback){cleanup=callback;}
    register(target,token){registrations.set(target,token);}
    unregister(token){for(const [target,value] of registrations)if(value===token)registrations.delete(target);}
  }
  const a=fixture(true,Registry);
  a.map.tiledData.layers[2].data.fill(1);
  assert.equal(a.api.prepare(a.map,1,1),true);
  assert.equal(a.sources.size,1,'identical layers share a source');
  const first=registrations.get(a.layers[0].children[0]),last=registrations.get(a.layers[2].children[0]);
  cleanup(first);
  assert.equal(a.sources.size,1,'remaining layer keeps shared geometry alive');
  assert.ok(a.api.staticLayerDiagnostics().cacheBytes>0);
  cleanup(last);
  assert.equal(a.sources.size,0,'retired source has no cache owner');
  assert.equal(a.api.staticLayerDiagnostics().cacheBytes,0);
  cleanup(last);
  assert.equal(a.sources.size,0,'repeated cleanup cannot release another owner');
});
test('wrapped native windows match ordinary tiles across both map edges',()=>{
  for(const [wrapX,wrapY] of [[true,false],[false,true],[true,true]]){
    const a=fixture(),b=fixture(false);
    for(const f of [a,b]){
      f.map.horizontalWrap=wrapX;f.map.verticalWrap=wrapY;
      f.map.tiledData.layers[2].data[0]=3;
      f.map.tiledData.layers[2].data[29]=3;
    }
    for(const [x,y] of [[-1,-1],[5,4],[6,5],[11,9],[-7,-6]])compare(a,b,x,y);
    assert.ok(a.api.staticLayerDiagnostics(a.map).active.layers>0);
  }
  assert.equal(fixture(false).refusals.length,1);
});

test('mixed layers follow animation frames across windows and reconstruct ordinary order',()=>{
  const a=fixture(),b=fixture(false);
  for(const f of [a,b])f.map.tiledData.layers[2].data=f.map.tiledData.layers[2].data.map((g,i)=>i%7===0?3:g);
  for(const x of [0,1,3,1,-1])for(let frame=0;frame<4;frame++){
    for(const f of [a,b])f.api.updateAnimation(f.map);
    compare(a,b,x,1);
  }
  assert.equal(a.layers[2].clears,0);
  assert.equal(a.layers[3].clears,0);
  a.api.releaseStaticTiles(a.map);b.api.materializeStaticTiles?.(b.map);
  assert.deepEqual(points(a),points(b));
});

test('uniform animated geometry stays bounded by the visible window',()=>{
  const f=fixture();
  f.map._mapWidth=1000;f.map._mapHeight=1000;
  for(const meta of f.map.tiledData.layers)meta.data=new Array(1000000).fill(3);
  f.api.prepare(f.map,500,500);
  const view=f.context.PMJS.pixi4.tileWindow(f.layers[0].children[0]);
  assert.equal(view.source.animated.length,6);
  assert.equal(view.animatedLayer.pointsBuf.length,54);
  assert.equal(f.api.staticLayerDiagnostics(f.map).cacheBytes,0);
});

test('reviewed animated tile queries are shared, while a replacement reads every cell', () => {
  const a = fixture();
  const b = fixture(false);
  const ordinary = a.map._getAnimTileId;
  let calls = 0;
  a.map._getAnimTileId = function(texture, id) {
    calls++;
    return ordinary.call(this, texture, id);
  };
  a.map._getAnimTileId.reviewed = true;
  compare(a, b, 0, 0);
  assert.equal(calls, 1);
  calls = 0;
  compare(a, b, 0, 0);
  assert.equal(calls, 1);

  a.map._getAnimTileId = function(texture, id) {
    calls++;
    return ordinary.call(this, texture, id);
  };
  for (const f of [a, b]) f.api.updateAnimation(f.map);
  calls = 0;
  compare(a, b, 0, 0);
  assert.equal(calls, 6);
});
