'use strict';

(function() {
  var states = new WeakMap();
  var deferredPriorities = new WeakMap(), priorityHolders = new WeakMap();
  function deferPriorityTiles(map) {
    for (var sprite of map._priorityTiles) {
      if (sprite.parent !== map || sprite.layerId !== -1 || !sprite._hiding ||
          !PMJS.yedPriorityUpdates || !PMJS.yedPriorityUpdates.canDefer(sprite)) continue;
      var holder = priorityHolders.get(map);
      if (!holder) {
        holder = new PIXI.Container(); holder.visible = false;
        map.addChild(holder); priorityHolders.set(map, holder);
      }
      holder.addChild(sprite);
      sprite.visible = false;
      deferredPriorities.set(sprite, holder);
    }
  }
  function activatePriorityTile(map, sprite) {
    var holder = sprite && deferredPriorities.get(sprite);
    if (!holder) return;
    deferredPriorities.delete(sprite);
    if (sprite.parent === holder) map.addChild(sprite);
  }
  function wakePriorityTile(sprite) {
    var holder = deferredPriorities.get(sprite);
    if (holder && holder.parent) activatePriorityTile(holder.parent, sprite);
  }
  function restorePriorityTiles(map, keepDeferred) {
    var holder = priorityHolders.get(map);
    if (!holder || !holder.children.length || !Array.isArray(map._priorityTiles)) return;
    for (var sprite of map._priorityTiles) {
      if (sprite.parent === holder && (!keepDeferred || !keepDeferred(sprite))) activatePriorityTile(map, sprite);
    }
  }

  // A row of one solid opaque tile looks the same as a single stretched sprite, and sorts the same.
  // Its frame is the middle of the tile, so that smooth sampling never reaches a neighboring tile.
  function solidTile(map, material) {
    if (material.solid === undefined) {
      var set = material.set, tile = set.tiles && set.tiles[material.local];
      material.solid = !!api.solidTile && set.tilewidth === map._tileWidth && set.tileheight === map._tileHeight &&
        set.tilewidth % 4 === 0 && set.tileheight % 4 === 0 && !(tile && tile.animation) &&
        api.solidTile(set, material.local) === true;
    }
    return material.solid;
  }
  function setRun(sprite, material, columns) {
    var set = material.set, uv = material.uv, width = set.tilewidth, height = set.tileheight;
    sprite._pmjsRun = { x: columns * width / 2, y: height };
    sprite.scale.x = 2 * columns; sprite.scale.y = 2;
    sprite.setFrame(uv[0] + width / 4, uv[1] + height / 4, width / 2, height / 2);
  }
  function clearRun(sprite) {
    if (!sprite._pmjsRun) return;
    sprite._pmjsRun = null;
    sprite.scale.x = 1; sprite.scale.y = 1;
  }

  function supported(map) {
    var data = map.tiledData;
    if (!(data && (!data.orientation || data.orientation === 'orthogonal') && Array.isArray(data.layers) &&
      Array.isArray(data.tilesets) && Array.isArray(map._layers) &&
      Array.isArray(map._priorityTiles) && Array.isArray(map.bitmaps) && !data.infinite)) return false;
    var tileWidth = map._tileWidth, tileHeight = map._tileHeight;
    var mapWidth = map._mapWidth, mapHeight = map._mapHeight, width = map._width, height = map._height;
    if (!(Number.isFinite(tileWidth) && tileWidth > 0 && Number.isFinite(tileHeight) && tileHeight > 0 &&
        Number.isFinite(mapWidth) && mapWidth > 0 && Number.isFinite(mapHeight) && mapHeight > 0 &&
        Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)) return false;
    return map._layers.every(function(layer) {
        var rect = layer && layer.children && layer.children[0];
        return !!(layer && data.layers[layer.layerId] && rect && Array.isArray(rect.pointsBuf) &&
          Array.isArray(rect.textures) && typeof rect.addRect === 'function' && typeof layer.clear === 'function');
      }) &&
      data.tilesets.every(function(set) {
        if (!set) return false;
        var columns = set.columns, tileWidth = set.tilewidth, tileHeight = set.tileheight;
        return Number.isFinite(columns) && columns > 0 && Number.isFinite(tileWidth) && tileWidth > 0 &&
          Number.isFinite(tileHeight) && tileHeight > 0 && Number.isFinite(set.firstgid) &&
          !set.margin && !set.spacing && (!Array.isArray(set.tiles) ||
            Object.keys(set.tiles).length === set.tiles.length && set.tiles.every(function(tile, index) { return tile && tile.id === index; }));
      }) && data.layers.every(function(layer) {
        return layer && !layer.chunks && !layer.layers &&
          (layer.type !== 'tilelayer' || Array.isArray(layer.data)) &&
          (layer.type !== 'objectgroup' || Array.isArray(layer.objects));
      });
  }

  function windowSize(map) {
    return [Math.ceil(map._width / map._tileWidth) + 1,
      Math.ceil(map._height / map._tileHeight) + 1];
  }

  // Qualified static owners keep ordinary point arrays current without cell/point snapshots.
  // `cells` receives each visible tile layer's window; readCells lists its cells for it.
  function visit(map, x, y, value, points, cells, staticLayers) {
    var data = map.tiledData, size = windowSize(map);
    value(data); value(data.layers); value(data.tilesets); value(map._layers);
    value(map._priorityTiles); value(map._priorityTiles.length);
    for (var active = 0; active < (map._pmjsActivePriorityTileCount || 0); active++) {
      value(map._priorityTiles[active]);
    }
    value(map.bitmaps); value(map.bitmaps.length);
    value(x); value(y); value(size[0]); value(size[1]);
    value(map._width); value(map._height);
    value(map._tileWidth); value(map._tileHeight); value(map._mapWidth); value(map._mapHeight);
    value(map.horizontalWrap); value(map.verticalWrap);
    data.tilesets.forEach(function(set, index) {
      value(set); value(set.firstgid); value(set.tilewidth); value(set.tileheight);
      value(set.columns); value(map.bitmaps[index]);
    });
    var retained = states.get(map);
    if (retained) retained.materials.forEach(function(material) {
      var tiles = material.set.tiles, tile = tiles && tiles[material.local];
      value(tiles); value(tile);
      if (tile) {
        value(tile.id); value(tile.animation);
        if (tile.animation) tile.animation.forEach(function(frame) { value(frame.tileid); value(frame.duration); });
      }
    });
    map._layers.forEach(function(layer) {
      var meta = data.layers[layer.layerId], rect = layer.children[0];
      value(layer); value(layer.layerId); value(rect); value(rect.pointsBuf);
      value(rect.pointsBuf.length);
      if (!staticLayers || !staticLayers.has(layer)) points(rect.pointsBuf);
      value(rect.textures); value(rect.textures.length);
      rect.textures.forEach(value);
      value(meta); value(meta.type); value(meta.visible); value(meta.offsetx); value(meta.offsety);
      value(meta.properties && meta.properties.priority); value(meta.properties && meta.properties.zIndex);
      value(meta.properties && meta.properties.hideOnLevel); value(meta.data);
      if (meta.type !== 'tilelayer' || !meta.visible) return;
      if (!staticLayers || !staticLayers.has(layer)) cells(map, meta, x, y, size);
    });
    data.layers.forEach(function(layer) {
      if (layer.type !== 'objectgroup') return;
      value(layer); value(layer.offsetx); value(layer.offsety);
      value(layer.properties && layer.properties.priority);
      value(layer.properties && layer.properties.zIndex);
      value(layer.properties && layer.properties.hideOnLevel);
      value(layer.objects); value(layer.objects.length);
      layer.objects.forEach(function(object) {
        value(object.gid); value(object.visible); value(object.x); value(object.y);
        value(object.width); value(object.height);
      });
    });
  }

  function capture(map, state) {
    var cursor = 0, values = state.values;
    visit(map, state.x, state.y, function(value) { values[cursor++] = value; },
      function(points) {
        for (var index = 0; index < points.length; index++) values[cursor++] = points[index];
      },
      function(target, layer, x, y, size) {
        var cells = readCells(target, layer, x, y, size);
        for (var index = 0; index < cells.length; index++) values[cursor++] = cells[index];
      }, state.staticLayers);
    values.length = cursor;
  }

  // Positions along one axis for `count` cells from `start`: wrapped into the map, or -1 outside it.
  function axis(start, count, length, wrap, result) {
    result.length = count;
    for (var index = 0; index < count; index++) {
      var at = start + index;
      if (wrap) at = ((at % length) + length) % length;
      result[index] = at < 0 || at >= length ? -1 : at;
    }
    return result;
  }

  // The window's cells of one tile layer, row by row; 0 outside the map. This runs on every frame
  // for every visible cell, so positions are worked out once per row and column.
  var cellScratch = [], columnScratch = [], rowScratch = [];
  function readCells(map, layer, x, y, size, expected, offset) {
    var width = map._mapWidth, data = layer.data, count = 0, same = true;
    var columns = axis(x, size[0], width, map.horizontalWrap, columnScratch);
    var rows = axis(y, size[1], map._mapHeight, map.verticalWrap, rowScratch);
    if (!expected) cellScratch.length = size[0] * size[1];
    for (var row = 0; row < size[1]; row++) {
      var outside = rows[row] < 0, base = rows[row] * width;
      for (var column = 0; column < size[0]; column++) {
        var value = outside || columns[column] < 0 ? 0 : data[base + columns[column]] || 0;
        if (expected) {
          if (expected[offset + count] !== value) same = false;
        } else cellScratch[count] = value;
        count++;
      }
    }
    return expected ? same : cellScratch;
  }

  function source(map, material) {
    var id = map._getAnimTileId(material.texture, material.local);
    return [id % material.set.columns * material.set.tilewidth,
      Math.floor(id / material.set.columns) * material.set.tileheight];
  }

  function paint(map, x, y, staticLayers) {
    if (!supported(map)) return false;
    var previous = states.get(map), size = windowSize(map);
    if (staticLayers === undefined) staticLayers = api.staticLayers ? api.staticLayers(map, x, y, size) : null;
    var revision = PMJS.pixi4 && PMJS.pixi4.tilePointRevision;
    var reuse = previous && previous.grid && revision && !map._needsRepaint &&
      previous.columns === size[0] && previous.rows === size[1] &&
      (x !== previous.x || y !== previous.y) && Math.abs(x - previous.x) <= 1 && Math.abs(y - previous.y) <= 1 &&
      map._layers.every(function(layer) {
        var rect = layer.children[0];
        return !rect.pointsBuf.length || revision(rect, rect.pointsBuf) >= 0;
      });
    var state = { x: x, y: y, staticLayers: staticLayers, staticProvider: api.staticLayers,
      staticSource: map.tiledData, staticLayerArray: map._layers, values: [], records: [], materials: [], dependencies: Object.create(null), generations: [], grid: revision ? [] : null, columns: size[0], rows: size[1] };
    var candidates = [], materials = Object.create(null), fastRects = new WeakSet();
    function collect(gid, layerId, rect, dx, dy, priority, retained) {
      if (!gid) return true;
      if (!Number.isInteger(gid) || gid < 0 || gid >= 0x10000000) return false;
      var material = materials[gid];
      if (!material) {
        var texture = map._getTextureId(gid), set = map.tiledData.tilesets[texture];
        if (!set) return false;
        material = materials[gid] = { texture: texture, set: set, local: gid - set.firstgid };
        material.uv = source(map, material);
        state.materials.push(material);
      }
      if (retained) candidates.push({ record: retained, material: material, dx: dx, dy: dy,
        reused: material.set.tilewidth === material.set.tileheight });
      else {
        var record = { material: material, layerId: layerId, rect: rect, dx: dx, dy: dy, priority: priority };
        if (state.grid) record.gid = gid;
        candidates.push(record);
      }
      return true;
    }
    for (var i = 0; i < map._layers.length; i++) {
      var layer = map._layers[i], meta = map.tiledData.layers[layer.layerId];
      if (!meta || !layer.children[0] || typeof layer.children[0].addRect !== 'function') return false;
      if (staticLayers && staticLayers.has(layer)) continue;
      var grid = state.grid && (state.grid[i] = new Array(size[0] * size[1]));
      if (meta.type !== 'tilelayer' || !meta.visible) continue;
      var priority = map._isPriorityTile(layer.layerId);
      var cells = readCells(map, meta, x, y, size);
      for (var row = 0; row < size[1]; row++) {
        for (var column = 0; column < size[0]; column++) {
          var gid = cells[row * size[0] + column];
          if (!gid) continue;
          var last = priority && candidates[candidates.length - 1];
          if (last && last.gid === gid && last.layerId === layer.layerId && last.row === row &&
              last.column + last.columns === column && solidTile(map, last.material)) {
            last.columns++;
            continue;
          }
          var retained = null;
          if (reuse && previous.grid[i] && !priority) {
            var oldX = column + x - previous.x, oldY = row + y - previous.y;
            if (oldX >= 0 && oldX < size[0] && oldY >= 0 && oldY < size[1]) {
              retained = previous.grid[i][oldY * size[0] + oldX];
              if (retained && (retained.gid !== gid || retained.layerId !== layer.layerId || retained.rect !== layer.children[0])) retained = null;
            }
          }
          var count = candidates.length;
          if (!collect(gid, layer.layerId, layer.children[0], column * map._tileWidth,
            row * map._tileHeight, priority, retained)) return false;
          if (priority && candidates.length !== count) {
            last = candidates[count];
            last.gid = gid; last.row = row; last.column = column; last.columns = 1;
          }
          if (grid && !priority && candidates.length !== count) grid[row * size[0] + column] = candidates[count].record || candidates[count];
        }
      }
    }
    for (var id = 0; id < map.tiledData.layers.length; id++) {
      var objects = map.tiledData.layers[id];
      if (objects.type !== 'objectgroup') continue;
      for (var oi = 0; oi < objects.objects.length; oi++) {
        var object = objects.objects[oi];
        if (object.visible && !collect(object.gid, id, null,
          object.x - x * map._tileWidth, object.y - y * map._tileHeight - object.height, true)) return false;
      }
    }
    map._layers.forEach(function(item) { if (!staticLayers || !staticLayers.has(item)) item.clear(); });
    var active = 0;
    candidates.forEach(function(candidate) {
      var record = candidate.record || candidate, material = candidate.material, uv = material.uv, set = material.set;
      record.material = material; record.dx = candidate.dx; record.dy = candidate.dy;
      if (record.priority) {
        if (active === map._priorityTiles.length) PMJS.yedPriorityUpdates?.ensureCapacity?.(map, active + 1);
        var sprite = map._priorityTiles[active];
        if (!sprite) return;
        active++;
        record.sprite = sprite;
        sprite.layerId = record.layerId;
        sprite.anchor.x = 0.5; sprite.anchor.y = 1;
        sprite.origX = record.dx; sprite.origY = record.dy;
        sprite.bitmap = map.bitmaps[material.texture];
        if (record.columns > 1) setRun(sprite, material, record.columns);
        else {
          clearRun(sprite);
          sprite.setFrame(uv[0], uv[1], set.tilewidth, set.tileheight);
        }
        sprite.priority = map._getPriority(record.layerId);
        sprite.z = sprite.zIndex = map._getZIndex(record.layerId);
        sprite.show();
        activatePriorityTile(map, sprite);
      } else {
        record.offset = record.rect.pointsBuf.length;
        if (candidate.reused || set.tilewidth === set.tileheight && fastRects.has(record.rect)) {
          var points = record.rect.pointsBuf, offset = record.offset;
          record.rect.hasAnim = record.rect.hasAnim || false;
          points[offset] = uv[0]; points[offset + 1] = uv[1];
          points[offset + 2] = record.dx; points[offset + 3] = record.dy;
          points[offset + 4] = set.tilewidth; points[offset + 5] = set.tileheight;
          points[offset + 6] = 0; points[offset + 7] = 0; points[offset + 8] = material.texture;
          record.rect._pmjsNativeGeneration = (record.rect._pmjsNativeGeneration || 0) + 1;
        } else {
          record.rect.addRect(material.texture, uv[0], uv[1], record.dx, record.dy,
            set.tilewidth, set.tileheight);
          if (set.tilewidth === set.tileheight && revision && revision(record.rect, record.rect.pointsBuf) >= 0)
            fastRects.add(record.rect);
        }
        record.length = record.rect.pointsBuf.length - record.offset;
      }
      record.uv = uv;
      state.records.push(record);
      (state.dependencies[String(material.local)] || (state.dependencies[String(material.local)] = [])).push(record);
    });
    map._pmjsActivePriorityTileCount = active;
    for (var tail = active; tail < map._priorityTiles.length; tail++) {
      map._priorityTiles[tail].hide(); map._priorityTiles[tail].layerId = -1;
    }
    deferPriorityTiles(map);
    map._priorityTilesCount = map._priorityTiles.length;
    map._pmjsChangedAnimKeys = null; map._needsAnimRepaint = false;
    map._lastStartX = x; map._lastStartY = y; map._needsRepaint = false;
    states.set(map, state);
    capture(map, state);
    state.generations = map._layers.map(function(item) { return item.children[0]._pmjsNativeGeneration || 0; });
    map._pmjsPriorityRepaintGeneration = (map._pmjsPriorityRepaintGeneration || 0) + 1;
    updatePositions(map, x, y);
    if (globalThis.$gameMap) {
      map.hideOnLevel($gameMap.currentMapLevel);
      map._pmjsLastHideLevel = $gameMap.currentMapLevel;
      map._pmjsLastHideRepaintGeneration = map._pmjsPriorityRepaintGeneration;
    }
    return true;
  }

  function flushAnimation(map, pending) {
    var state = states.get(map);
    if (!state) return false;
    var changed = pending || map._pmjsChangedAnimKeys;
    if (!changed) return true;
    var dirty = new Set(), rebuild = false, sources = new Map(), affected = [];
    Object.keys(changed).forEach(function(key) {
      (state.dependencies[key] || []).forEach(function(record) {
        var material = record.material, uv = sources.get(material);
        if (!uv) { uv = source(map, material); sources.set(material, uv); }
        if (uv[0] === record.uv[0] && uv[1] === record.uv[1]) return;
        if (!record.sprite && material.set.tilewidth !== material.set.tileheight) rebuild = true;
        affected.push(record);
      });
    });
    if (rebuild) return paint(map, state.x, state.y);
    affected.forEach(function(record) {
      var material = record.material, uv = sources.get(material);
      if (record.sprite) record.sprite.setFrame(uv[0], uv[1], material.set.tilewidth, material.set.tileheight);
      else {
        record.rect.pointsBuf[record.offset] = uv[0];
        record.rect.pointsBuf[record.offset + 1] = uv[1]; dirty.add(record.rect);
      }
      record.uv = uv;
    });
    dirty.forEach(function(rect) {
      rect._pmjsNativeGeneration = (rect._pmjsNativeGeneration || 0) + 1;
      rect.modificationMarker = 0;
      if (rect.parent) rect.parent.modificationMarker = 0;
    });
    state.generations = map._layers.map(function(item) { return item.children[0]._pmjsNativeGeneration || 0; });
    capture(map, state);
    map._pmjsChangedAnimKeys = null; map._needsAnimRepaint = false;
    return true;
  }

  // YED replaces the duration table on setup. IDs are local to a tileset
  // but the clocks are shared, so process duplicate IDs in tileset order.
  var animationIndexes = new WeakMap();
  function advanceFrames(map) {
    var sets = map.tiledData.tilesets, clocks = map._animDuration;
    var index = animationIndexes.get(clocks);
    if (!index) {
      index = [];
      animationIndexes.set(clocks, index);
    }
    for (var i = 0; i < sets.length; i++) {
      var tiles = sets[i].tiles;
      if (!tiles) continue;
      var group = index[i];
      if (!group || group.tiles !== tiles) {
        var ids = Object.keys(tiles).filter(function(key) { return tiles[key].animation; });
        group = index[i] = {tiles: tiles, ids: ids};
      }
      for (var j = 0; j < group.ids.length; j++) {
        var key = group.ids[j], animation = tiles[key]?.animation;
        if (!animation) continue;
        var frame = map._animFrame[key];
        if (!animation[frame]) map._animFrame[key] = frame = 0;
        if (clocks[key] <= 0) clocks[key] = animation[frame].duration / 1000 * 60;
      }
    }
  }

  function updateAnimation(map, reviewedFrames) {
    if (!supported(map)) return false;
    var changed = null;
    for (var key in map._animDuration) {
      if (!Object.prototype.hasOwnProperty.call(map._animDuration, key)) continue;
      map._animDuration[key]--;
      if (map._animDuration[key] <= 0) {
        if (!changed) changed = map._pmjsChangedAnimKeys || Object.create(null);
        map._animFrame[key]++;
        changed[key] = true;
      }
    }
    if (changed) {
      if (reviewedFrames && map._updateAnimFrames === reviewedFrames) advanceFrames(map);
      else map._updateAnimFrames();
      if (map._lastBitmapLength !== undefined && map.bitmaps.length !== map._lastBitmapLength) map.refresh();
      map._pmjsChangedAnimKeys = changed;
      map._needsAnimRepaint = true;
    }
    return true;
  }

  function updatePositions(map, x, y) {
    var ox = map.roundPixels ? Math.floor(map.origin.x) : map.origin.x;
    var oy = map.roundPixels ? Math.floor(map.origin.y) : map.origin.y;
    var layers = map.tiledData.layers, left = x * map._tileWidth, top = y * map._tileHeight;
    map._layers.forEach(function(layer) {
      var meta = layers[layer.layerId];
      layer.position.x = left - ox + (meta.offsetx || 0);
      layer.position.y = top - oy + (meta.offsety || 0);
    });
    var sprites = map._priorityTiles;
    for (var index = 0, count = map._pmjsActivePriorityTileCount || 0; index < count; index++) {
      var sprite = sprites[index], meta = layers[sprite.layerId], run = sprite._pmjsRun;
      sprite.x = sprite.origX + left - ox + (meta.offsetx || 0) + (run ? run.x : sprite.width / 2);
      sprite.y = sprite.origY + top - oy + (meta.offsety || 0) + (run ? run.y : sprite.height);
    }
    return true;
  }

  function prepare(map, x, y) {
    if (!supported(map)) return false;
    var state = states.get(map), staticLayers = null;
    if (api.staticLayers && !(state && state.staticLayers === null && state.staticProvider === api.staticLayers &&
        state.staticSource === map.tiledData && state.staticLayerArray === map._layers)) {
      staticLayers = api.staticLayers(map, x, y);
    }
    var same = !!state && state.staticLayers === staticLayers && state.x === x && state.y === y && !map._needsRepaint;
    var cursor = 0;
    if (same) {
      visit(map, x, y, function(value) { if (state.values[cursor++] !== value) same = false; },
        function(points) {
          for (var index = 0; index < points.length; index++) {
            if (state.values[cursor++] !== points[index]) same = false;
          }
        },
        function(target, layer, cx, cy, size) {
          if (!readCells(target, layer, cx, cy, size, state.values, cursor)) same = false;
          cursor += size[0] * size[1];
        }, staticLayers);
      if (cursor !== state.values.length) same = false;
      map._layers.forEach(function(layer, index) {
        if ((layer.children[0]._pmjsNativeGeneration || 0) !== state.generations[index]) same = false;
      });
    }
    if (!same || map._needsRepaint) { if (!paint(map, x, y, staticLayers)) return false; }
    else if (!flushAnimation(map)) return false;
    return updatePositions(map, x, y);
  }

  var api = { deferPriorityTiles: deferPriorityTiles, activatePriorityTile: activatePriorityTile,
    wakePriorityTile: wakePriorityTile, restorePriorityTiles: restorePriorityTiles,
    invalidate: function(map) {
      states.delete(map);
      // Any other painter expects sprites of one tile.
      if (Array.isArray(map._priorityTiles)) map._priorityTiles.forEach(clearRun);
    },
    supported: supported, paint: paint, prepare: prepare,
    updatePositions: updatePositions, updateAnimation: updateAnimation, flushAnimation: flushAnimation,
    animationChecksSupport: function() {
      var operation = Object.getOwnPropertyDescriptor(api, 'updateAnimation');
      var predicate = Object.getOwnPropertyDescriptor(api, 'supported');
      return !!(operation && operation.value === updateAnimation && predicate && predicate.value === supported);
    } };
  PMJS.yedRetainedTiles = api;
})();
