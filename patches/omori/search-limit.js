'use strict';
(function() {
  var id = 'port.omori.search-limit';
  var filter = Array.prototype.filter, mapArray = Array.prototype.map, slice = Array.prototype.slice, some = Array.prototype.some;
  var parse = parseInt;
  var contains = Array.prototype.contains, indexOf = Array.prototype.indexOf;
  var species = Object.getOwnPropertyDescriptor(Array, Symbol.species).get;
  var lowerCase = String.prototype.toLowerCase;
  var hasOwn = Object.hasOwn;
  var lookupGetter = Object.prototype.__lookupGetter__;
  var isProxy = __pmjsBuiltinRequire('node:util').types.isProxy;

  PMJS.plugins.installOptimization('GALV_EventDetectors', {
    id: id, owner: 'pmjs-omori', fallback: 'complete bounded search',
    phaseKey: id, order: 'module',
    install: function() {
      if (!PMJS.mv.pathfinding) return;
      if (!PMJS.methods.matchesSource(lookupGetter, 'f1718c19187248760785acf84bfc48345223cc2d7ebdb02c1707ed7f6577ca08')) {
        PMJS.optimizations.refuse(id, 'unrecognized property lookup', 'Object.__lookupGetter__'); return;
      }
      var methods = [
        [Game_CharacterBase.prototype, 'isThrough', '4ec225207f2b96c07625fce51727824234e2d059c1fd31c7401f43a851e45af5'],
        [Game_CharacterBase.prototype, 'isDebugThrough', 'feb57cf5786befc3fbd78772a52a8d3fa3a3350e9df674ddf5ea9319f2f9c834'],
        [Game_CharacterBase.prototype, 'isNormalPriority', '9818c505b73c2bc9f9ebf9c1165bdb6c287150e271e676b6f3f06d1b151b97a6'],
        [Game_CharacterBase.prototype, 'posNt', '24649f0796faa64b85ecf9c0e00258bd5f34ed6dbd84a6f5e8f9fafff89c5f94'],
        [Game_CharacterBase.prototype, 'reverseDir', '8425c07de98053a4b17ddfc23484b12a3fa106d70a0e1a41cd22b68853a3228e'],
        [Game_CharacterBase.prototype, 'isCollidedWithVehicles', '3a517cc91af80238b56fea3e4b06fb916cb48b5446a29b53cf8090bf20e219ff'],
        [Game_CharacterBase.prototype, 'isCollidedWithCharacters', '1bbf46c0539b030fd64a30cfd0d516c87b76705a0a85c968c36aeb71335a2d5d'],
        [Game_Event.prototype, 'isCollidedWithCharacters', '9a60b91f53fc7a9ded4528b982f2c1c284963d799c85ea7ab14f4a4d8b8668ec'],
        [Game_Event.prototype, 'isCollidedWithEvents', '6c4342c1061f7bcb42703f12650c376be518161edf0b8bf38a72a978fc616594'],
        [Game_Event.prototype, 'isCollidedWithPlayerCharacters', '451ef7f2aa4440c263296da4982e6741f833103f1fb4ea98e3167897de80a51f'],
        [Game_Player.prototype, 'isCollided', '188c81d2e7d43c34dc21c40a62091e89976a0cc91575d5c33d8f479a31d691f9'],
        [Game_Player.prototype, 'followers', '5adc2e2c89336eb6b2ebd61c4e00d9b87563ac5f12c0e975feb3597d8add383a'],
        [Game_Followers.prototype, 'isSomeoneCollided', 'b24a149daace42723d04f87f40cb091197d4e1e862fb60b437e478983886166a'],
        [Game_Followers.prototype, 'visibleFollowers', 'a9e76f8cbc81a6358d44f6b35330c03c6bc03e17495b088dcf244c3ffcca17ac'],
        [Game_Followers.prototype, 'isVisible', 'c336ae9fecd52d2b5de413c8c4d2360c43e22f4ef63ebd360c3a68c034ac039a'],
        [Game_Follower.prototype, 'actor', '85d13f07c8f7453aae7b01a2e0f58c092eae021c56af301cd08e6a0312dacc3e'],
        [Game_Party.prototype, 'battleMembers', 'a3bf83f0fa677fbec56a9a8bba8c380b86bb84e6054b1e4b5f8f222b9648cd40'],
        [Game_Party.prototype, 'maxBattleMembers', '3d4e937cde38233072d8e52aaa5ac9931555dd26db5840b3175c1d82efd1b673'],
        [Game_Actors.prototype, 'actor', 'bfb6605b53d578af134c3950ce754036b9a51541663de8b848c653c4057d9fe4'],
        [Game_BattlerBase.prototype, 'isAppeared', '02e597f867361580000bf42b0be723b98f708911c758b4256d9cc293a52d420a'],
        [Game_BattlerBase.prototype, 'isHidden', '8283a6d844b8f9a1006fbe84dad3a19ca15eeafbda9dd0caa56748d749cc3f50'],
        [Game_Switches.prototype, 'value', '252e9a77de26cd3a0bd55fec35c6873544ebd8114e7280ce5685556d00dfac87'],
        [Game_Map.prototype, 'eventsXyNt', 'b29186784b56febc978c7e4cdc8d91ffc598c548f6ff1f63ddb6b43c062d6932'],
        [Game_Map.prototype, 'events', '506f1ee64fd3bfb33a91e517d0dd955534d0979c8e7696d4cfcb7f3c3b694994'],
        [Game_Map.prototype, 'boat', '62f9e6f5448e7d5735d508b7a4a3d2e06e6e1ee7da868640871fa4e0c6e4ccb6'],
        [Game_Map.prototype, 'ship', 'e1a8c34cebdd566949b2a5d645deee51c370c6c11987951abf870249d257e508'],
        [Game_Map.prototype, 'mapId', '393333f7b7cb7a18d6f97c3a6627bce537bc6dd5340fb7bd0dce81ba9cee2b62'],
        [Game_Vehicle.prototype, 'pos', '673695f9f3306be47201598d6b37f4b8151aee8c0527aa0e2ec11bb1f675b0f0'],
        [Game_CharacterBase.prototype, 'canPass', '63d998290245adc33eb6a2ee728f14bc97e1d45a1088822f9caa51b183ed6e98'],
        [Game_CharacterBase.prototype, 'pos', 'f7cc2b22802c7703edde4782a5e8b969adf0e9cba5f7e4a4e946075f43063636'],
        [Game_CharacterBase.prototype, 'isWithinHitboxes', 'd5fe3251a03f650837e9d399c3641f046a6e6371452a11e515e0706fd01a6c3e'],
        [Game_CharacterBase.prototype, 'isMapPassable', '8c2cf67110b0e470ac0ce63fe20035bbb57771d3e67de1f101c4516647c6acf5'],
        [Game_CharacterBase.prototype, 'isPlayer', 'feb57cf5786befc3fbd78772a52a8d3fa3a3350e9df674ddf5ea9319f2f9c834'],
        [Game_CharacterBase.prototype, 'isEventRegionForbid', 'b022a3b2ef630ee8ca79a6252a9d3a05e7141d8b9ce7d47385531221de84e197'],
        [Game_CharacterBase.prototype, 'isPlayerRegionForbid', 'e364e4d2eff0c4dc87606885c522c54aac78f01bd5ea6a762b88bf86bebdbf85'],
        [Game_CharacterBase.prototype, 'isEventRegionAllow', 'c65825f9fe397c24817b9e2216a1c5b47c9eb7005c2578e8fef2b2dadc57e865'],
        [Game_CharacterBase.prototype, 'isPlayerRegionAllow', '7bf0da8f2c87c81f58fef63d67d3b342e436c56c5c1990e046ec6c170d9ee8d3'],
        [Game_CharacterBase.prototype, 'getRegionId', '6f0b8a53465b8b7b559c4cb83c5b115500d7ae35fa0820ce9f02aa73d8b042d9'],
        [Game_Event.prototype, 'isEvent', '59d970ec76aa49dd256286168f3a2fb122e03247533834e3703df8f7590ae7ba'],
        [Game_Map.prototype, 'restrictEventRegions', '75dadd5329570a5789670b4c8c2c7bc5940a430a0ff6393e90ef7e6860cf9b93'],
        [Game_Map.prototype, 'allowEventRegions', '9e412c6fe666a6c1740d27f1c151285663dd4ab6aca77c99148729843c1cac29'],
        [Game_Map.prototype, 'width', '534c56c5ec894a95f7b3f04087821e890f7ce5942c767b710ccbeffbf5e881b0'],
        [Game_Map.prototype, 'height', 'e73277cb4abb04863468ebe53d5a74c11abee87eb73f1c69141807c0be572955'],
        [Game_Map.prototype, 'isHalfTile', 'd70c76e7841074447fc5ccd4295d0e2a5fb2a71d8a7bdb1860b15ab93fe5ac0b'],
        [Game_Map.prototype, 'isTiledMap', 'ab604a2024455928bebc39cc9c7d749b6a6149c8df3541e68e1fb73dd5cabb0b'],
        [Game_Map.prototype, 'isPassable', 'abb7923101646074fbb3854627ef6b3d60dd3a18330c497032f7573df5ec6cfd'],
        [Game_Map.prototype, 'regionId', '7c2e048eb034b94157ac4be179311d604d867ff30bb2d9dc6a81a797ff69af6a'],
        [Game_Follower.prototype, 'isVisible', '12b2a91de61892170dd830bb11107988c063c14c06cf47d33a714cd4cb7a0ebb'],
        [Game_Party.prototype, 'allMembers', 'd6e4ca463c403519abd77855cbc5b141d6629e4ca6de0ea99eb16b91031076ff'],
        [Game_Party.prototype, 'isInFaraway', '8551d894752d60cdaff323ef9d9b0d8b1ef9ab2cb2d4341575b35821ea07c15e'],
        [_TDS_.ExtraFollowers, 'Game_Follower_isVisible', '17b03e989bf1ce3ee8513720737d946fdb58700f845447d72fe0f46cdcb2f9e9'],
        [_TDS_.OmoriBASE, 'Game_Party_allMembers', 'a6cfd0a7b5870d7f524869a03ead6c8798111affc292b1c3906d803c9522ac29'],
        [Yanfly.EvHbRs, 'Game_CharacterBase_canPass', '3157b43e6bf024acf6f594c99319d77784c00c263650d4f174e5da5007072167'],
        [Yanfly.EvHbRs, 'Game_CharacterBase_pos', '0662f77c5fbbc557fe9826aee1827b3982e9e8618815a7552f8cfabe5713076b'],
        [Yanfly.RR, 'Game_CharacterBase_isMapPassable', '3045cba44ea562e6c1700cc22286906fbb9120f57940810472c4687ca3944750'],
        [Yanfly.MoveRoute, 'Game_Event_isPlayerCollided', 'e2e22049179713b525b493c62f2ba763005d8368808ccb511066af2d91bea463'],
        [Game_Variables.prototype, 'value', 'fb9ad36786c6527747a0ae927380a8987ca2ab1ecb347a241096105e2ba76afd']
      ];
      var refused = methods.filter(function(row) {
        var fn = row[0][row[1]];
        return !PMJS.methods.matchesSource(fn, row[2], row[1] === 'isHalfTile' && PMJS.plugins.yedHalfTile);
      });
      if (refused.length) {
        PMJS.optimizations.refuse(id, 'unrecognized search queries: ' + refused.map(function(row) { return row[1]; }).join(', ')); return;
      }
      methods.forEach(function(row) { row[2] = row[0][row[1]]; });
      var extra = _TDS_.ExtraFollowers, base = _TDS_.OmoriBASE, hitboxes = Yanfly.EvHbRs, regions = Yanfly.RR, routes = Yanfly.MoveRoute;
      var sets = new Map();
      methods.forEach(function(row) {
        if (!sets.has(row[1])) sets.set(row[1], new Set());
        sets.get(row[1]).add(row[2]);
      });
      var getters = ['tiledData', 'currentMapLevel'].map(function(name) {
        return (descriptor(Game_Map.prototype, name) || {}).get;
      });
      var eventPosition = Game_CharacterBase.prototype.pos, eventCollision = Game_Event.prototype.isCollidedWithCharacters;
      var playerMethods = [
        [Game_Player.prototype, 'isDebugThrough', '8414b382a18b8a863ce10b9277fb3d7ac1d00579502b1a8cd655a1e3427eaad5'],
        [Game_Player.prototype, 'isMapPassable', '013b17c859d2140b4c8e5bfe0d90538bc4def82d531f408ad49eca75df652735'],
        [Game_Player.prototype, 'vehicle', 'c5df717484014e0f818174ccbd31c1978a2f71310a0ce668a67fad32b3396d12'],
        [Game_Player.prototype, 'isPlayer', '59d970ec76aa49dd256286168f3a2fb122e03247533834e3703df8f7590ae7ba'],
        [Game_Player.prototype, 'isEvent', 'feb57cf5786befc3fbd78772a52a8d3fa3a3350e9df674ddf5ea9319f2f9c834'],
        [Game_Player.prototype, 'isCollidedWithCharacters', '66cdb0fd5c915072400db085c83e8781cd5b142c687bef69289094e54085b901'],
        [Game_Player.prototype, 'isCollidedWithFollowers', '94f5f34f9fab3d016b6e7e1782dc49c4b7c39ef124b2acadf796ac5b695f0d70'],
        [Game_Player.prototype, 'isCollidedWithEvents', 'e8d26ff4dc236f8000c6f0dff377b91a654071a8e15a51127a0e4cd56c72dbbb'],
        [Game_Map.prototype, 'vehicle', '956fc59155b24063e1e5af66e721f484abbf5da4022208e09f45310491e15069'],
        [Game_Map.prototype, 'restrictPlayerRegions', '1dda3cba4ed4579865a6b20b77561b23364aa44255dacb77f3b4d8c6a16a95e1'],
        [Game_Map.prototype, 'allowPlayerRegions', 'ace820828b87cd46b89945b45dce6950c0dcad4342a452ec7276a6c3d96af957']
      ];
      var playerReviewed = playerMethods.every(function(row) {
        var fn = method(row[0], row[1]);
        if (!PMJS.methods.matchesSource(fn, row[2])) return false;
        row[2] = fn;
        return true;
      });
      var positionGetters = ['x', 'y'].map(function(name) { return (descriptor(Game_CharacterBase.prototype, name) || {}).get; });
      var mismatch = PMJS.methods.sourceMismatch('Game_Map.tiledData', getters[0], 'e687609b1430802d1ccfad336b7fdfb9c13a5a0747799b335420b2b4b4534beb') ||
        PMJS.methods.sourceMismatch('Game_Map.currentMapLevel', getters[1],
          'cd9c0d777cfc22b9405f01ae0b87db05fc8bc5d215aa81e858f0cba04439ef27', PMJS.plugins.yedMapLevel) ||
        PMJS.methods.sourceMismatch('Game_CharacterBase.x', positionGetters[0], 'd1a06e1e325456ed37c44c69edf36e91d5ebda0d2cb75a40b705e6f0902911d3') ||
        PMJS.methods.sourceMismatch('Game_CharacterBase.y', positionGetters[1], '33f22310bb5dd92f04a568e0177b8f961a0db09a04472035da4d9c66c7ce4748');
      if (mismatch) {
        PMJS.optimizations.refuse(id, 'unrecognized search data getters', mismatch); return;
      }
      var unsafe = {};
      var admittedEvents = new WeakSet(), terrainRecords = new WeakMap();
      var eventRecords = new WeakMap();
      var profile, sourceIdentity, revoked = false;
      var qualifiedActorLookup;
      var partyMethods = new WeakMap(), partyRecord;
      var dataFiles = new Map(), databaseReviewed;
      var qualificationStats = { methodAudits: 0, methodHits: 0, terrainAudits: 0, terrainHits: 0, eventLayouts: 0, eventHits: 0, eventArrayAudits: 0, eventArrayHits: 0, partyAudits: 0, partyHits: 0, invalidations: 0, revocations: 0 };
      function lifecycleEnabled() {
        if (revoked) return false;
        if (profile === undefined) {
          profile = false;
          try {
            sourceIdentity = PMJS.omori.sourceIdentity();
            if (!sourceIdentity.reviewed || sourceIdentity.mods && !sourceIdentity.mods.valid) return false;
            var hash = __pmjsBuiltinRequire('node:crypto').createHash('sha256');
            ['rpg_core', 'rpg_managers', 'rpg_objects', 'rpg_scenes', 'rpg_sprites', 'rpg_windows'].forEach(function(name) {
              hash.update(name + '\0').update(Buffer.from(readGameBytes('js/' + name + '.js')).toString('utf8').replace(/\r\n/g, '\n'));
            });
            profile = ['7f03e26222151969aa6d17ff5801c10ae338fe6751876f094b9cf0ca75ef1f0a',
              'e92c64540f9f1c260ceacad4e87d6ab884c541a33abda15cfc6a56ccfa202a2f'].includes(hash.digest('hex'));
          } catch (_) { profile = false; }
        }
        return profile && !(sourceIdentity.mods && !sourceIdentity.mods.valid);
      }
      function reviewedDataFile(file) {
        var key = file.toLowerCase();
        if (dataFiles.has(key)) return dataFiles.get(key);
        var reviewed = false;
        try {
          var hashes = PMJS.omori.searchDataSources[file];
          reviewed = !!hashes && hashes.includes(__pmjsBuiltinRequire('node:crypto').createHash('sha256')
            .update(Buffer.from(readGameBytes(file))).digest('hex'));
        } catch (_) { reviewed = false; }
        dataFiles.set(key, reviewed);
        return reviewed;
      }
      function reviewedMapFile(mapId) {
        return Number.isInteger(mapId) && reviewedDataFile('data/Map' + String(mapId).padStart(3, '0') + '.json');
      }
      function databaseSourcesReviewed() {
        if (databaseReviewed === undefined) {
          databaseReviewed = Object.keys(PMJS.omori.searchDataSources || {}).filter(function(file) {
            return !/^data\/map\d+\.json$/i.test(file);
          }).every(reviewedDataFile) && Object.keys(Yanfly.PreloadedMaps || {}).every(function(mapId) {
            return reviewedMapFile(Number(mapId));
          });
        }
        return databaseReviewed;
      }
      function dataReviewed(gameMap) {
        return databaseSourcesReviewed() && reviewedMapFile(field(gameMap, '_mapId'));
      }
      function invalidateMap(map) {
        terrainRecords.delete(map); qualificationStats.invalidations++;
      }
      PMJS.omoriSearchQualification = {
        diagnostics: function() { return Object.assign({ enabled: lifecycleEnabled(), revoked: revoked, dataFiles: dataFiles.size, databaseReviewed: databaseReviewed }, qualificationStats); },
        invalidateMap: invalidateMap,
        reviewedEventData: function(map) { return lifecycleEnabled() && dataReviewed(map); },
        revoke: function() {
          if (profile) { revoked = true; qualificationStats.revocations++; }
          qualifiedActorLookup = undefined;
          partyMethods = new WeakMap(); partyRecord = undefined;
          admittedEvents = new WeakSet(); terrainRecords = new WeakMap();
          eventRecords = new WeakMap();
        },
        validate: function(mover, map, limit) { return PMJS.mv.pathfinding.isPureSearch(mover, map, limit, true); }
      };
      function field(object, name) {
        if (!object || isProxy(object)) return unsafe;
        if (!hasOwn(object, name)) {
          for (var owner = Object.getPrototypeOf(object); owner; owner = Object.getPrototypeOf(owner)) {
            if (isProxy(owner) || hasOwn(owner, name)) return unsafe;
          }
          return undefined;
        }
        return lookupGetter.call(object, name) === undefined ? object[name] : unsafe;
      }
      function descriptor(object, name) {
        while (object) {
          if (isProxy(object)) return undefined;
          var d = Object.getOwnPropertyDescriptor(object, name);
          if (d) return d;
          object = Object.getPrototypeOf(object);
        }
      }
      function method(object, name) {
        while (object) {
          if (isProxy(object)) return unsafe;
          if (hasOwn(object, name)) return lookupGetter.call(object, name) === undefined ? object[name] : unsafe;
          object = Object.getPrototypeOf(object);
        }
        return unsafe;
      }
      function partyMethod(object, name) {
        if (!object || isProxy(object)) return unsafe;
        if (hasOwn(object, name)) return lookupGetter.call(object, name) === undefined ? object[name] : unsafe;
        var prototype = Object.getPrototypeOf(object);
        if (!prototype || isProxy(prototype)) return unsafe;
        var methods = partyMethods.get(prototype);
        if (!methods) {
          methods = new Map();
          partyMethods.set(prototype, methods);
        }
        if (!methods.has(name)) {
          var current = method(prototype, name);
          if (current === unsafe) return unsafe;
          methods.set(name, current);
        }
        return methods.get(name);
      }
      function known(object, names, lookup) {
        lookup = lookup || method;
        return object && names.every(function(name) { return sets.get(name).has(lookup(object, name)); });
      }
      function array(value, lookup) {
        lookup = lookup || method;
        return Array.isArray(value) && !isProxy(value) && Object.getPrototypeOf(value) === Array.prototype &&
          lookup(value, 'constructor') === Array && lookup(value, 'filter') === filter && lookup(value, 'map') === mapArray &&
          lookup(value, 'slice') === slice && lookup(value, 'some') === some && lookup(value, 'contains') === contains && lookup(value, 'indexOf') === indexOf;
      }
      function primitives(value, lookup) {
        if (!array(value, lookup)) return false;
        for (var i = 0; i < value.length; i++) {
          var item = field(value, i);
          if (item !== undefined && typeof item !== 'number' && typeof item !== 'boolean') return false;
        }
        return true;
      }
      function character(value, lookup) {
        if (!known(value, ['pos', 'posNt', 'isThrough'], lookup) ||
            !Number.isFinite(field(value, '_x')) || !Number.isFinite(field(value, '_y')) ||
            typeof field(value, '_through') !== 'boolean') return false;
        for (var axis = 0; axis < 2; axis++) {
          var position = descriptor(value, axis ? 'y' : 'x');
          if (!position || position.get !== positionGetters[axis]) return false;
        }
        for (var name of ['_addedHitboxUp', '_addedHitboxDown', '_addedHitboxLeft', '_addedHitboxRight']) {
          var extent = field(value, name);
          if (extent !== undefined && !Number.isFinite(extent)) return false;
        }
        return field(value, '_addedHitboxUp') === undefined || known(value, ['isWithinHitboxes'], lookup);
      }
      function liveEventFields(event, extents) {
        if (!Number.isFinite(event._x) || !Number.isFinite(event._y) || typeof event._through !== 'boolean' ||
            !Number.isFinite(event._priorityType)) return false;
        for (var e = 0; e < extents.length; e++) {
          var extent = event[extents[e]];
          if (extent !== undefined && !Number.isFinite(extent)) return false;
        }
        return true;
      }
      function eventFields(events, admitted, revision) {
        var prototype = Game_Event.prototype;
        var names = ['pos', 'posNt', 'isThrough', 'isNormalPriority', 'isWithinHitboxes'];
        var extents = ['_addedHitboxUp', '_addedHitboxDown', '_addedHitboxLeft', '_addedHitboxRight'];
        if (!known(prototype, names) || method(prototype, 'pos') !== eventPosition ||
            (descriptor(prototype, 'x') || {}).get !== positionGetters[0] ||
            (descriptor(prototype, 'y') || {}).get !== positionGetters[1]) return false;
        var entries;
        if (revision !== undefined) {
          var record = eventRecords.get(events);
          if (record && record.revision === revision && record.length === events.length) {
            entries = record.entries;
            for (var index = 0; index < entries.length; index++) {
              if (!liveEventFields(entries[index], extents)) return false;
            }
            qualificationStats.eventArrayHits++;
            qualificationStats.eventHits += entries.length;
            return true;
          }
          entries = [];
        }
        for (var i = 0; i < events.length; i++) {
          if (!hasOwn(events, i)) {
            if (i in events) return false;
            continue;
          }
          if (lookupGetter.call(events, i) !== undefined) return false;
          var event = events[i];
          if (!event) continue;
          if (entries) entries.push(event);
          if (isProxy(event) || Object.getPrototypeOf(event) !== prototype || hasOwn(event, 'x') || hasOwn(event, 'y')) return false;
          for (var n = 0; n < names.length; n++) {
            if (!hasOwn(event, names[n])) continue;
            var current = method(event, names[n]);
            if (names[n] === 'pos' ? current !== eventPosition : !sets.get(names[n]).has(current)) return false;
          }
          if (admitted && admitted.has(event)) {
            if (!liveEventFields(event, extents)) return false;
            qualificationStats.eventHits++;
            continue;
          }
          if (!Number.isFinite(field(event, '_x')) || !Number.isFinite(field(event, '_y')) ||
              typeof field(event, '_through') !== 'boolean' || !Number.isFinite(field(event, '_priorityType'))) return false;
          for (var e = 0; e < extents.length; e++) {
            var extent = field(event, extents[e]);
            if (extent !== undefined && !Number.isFinite(extent)) return false;
          }
          if (admitted) { admitted.add(event); qualificationStats.eventLayouts++; }
        }
        if (entries) {
          eventRecords.set(events, { revision: revision, length: events.length, entries: entries });
          qualificationStats.eventArrayAudits++;
        }
        return true;
      }
      function followersReady(player, actorLookup, lookup, record) {
        var followers = field(player, '_followers'), data = field(followers, '_data');
        if (!known(player, ['followers', 'isCollided'], lookup) || !known(followers, ['isSomeoneCollided', 'visibleFollowers', 'isVisible'], lookup) ||
            typeof field(followers, '_visible') !== 'boolean' || !array(data, lookup)) return false;
        var members = record && [];
        for (var i = 0; i < data.length; i++) {
          var follower = field(data, i);
          if (!character(follower, lookup) || lookup(follower, 'actor') !== actorLookup || !known(follower, ['isVisible'], lookup) ||
              !Number.isInteger(field(follower, '_memberIndex')) || field(follower, '_graphicsData') === unsafe) return false;
          if (members) members.push(follower);
        }
        var party = globalThis.$gameParty, actors = globalThis.$gameActors, switches = globalThis.$gameSwitches;
        if (!known(party, ['allMembers', 'battleMembers', 'maxBattleMembers', 'isInFaraway'], lookup) ||
            !known(actors, ['actor'], lookup) || !known(switches, ['value'], lookup)) return false;
        var ids = field(party, '_actors'), actorData = field(actors, '_data'), switchData = field(switches, '_data');
        if (!primitives(ids, lookup) || !array(actorData, lookup) || !array(switchData, lookup) || !array($dataActors, lookup) || field(switchData, 7) === unsafe) return false;
        var bindings = record && [];
        var faraway = field(switchData, 7);
        function ready(id) {
          var actor = field(actorData, id), definition = field($dataActors, id);
          if (bindings) bindings.push({ id: id, actor: actor, definition: definition, replacement: field(actor, '_farawayActorId') });
          return definition && definition !== unsafe && known(actor, ['isAppeared', 'isHidden'], lookup) &&
            typeof field(actor, '_hidden') === 'boolean' && field(actor, '_farawayActorId') !== unsafe;
        }
        for (var i = 0; i < ids.length; i++) {
          if (!Number.isInteger(ids[i]) || !ready(ids[i])) return false;
          var replacement = field(actorData[ids[i]], '_farawayActorId');
          if (faraway && replacement && (!Number.isInteger(replacement) || !ready(replacement))) return false;
        }
        if (record) {
          record.player = player;
          record.followers = followers;
          record.data = data;
          record.members = members;
          record.party = party;
          record.ids = ids;
          record.actorIds = ids.slice();
          record.actors = actors;
          record.actorData = actorData;
          record.definitions = $dataActors;
          record.switches = switches;
          record.switchData = switchData;
          record.faraway = faraway;
          record.bindings = bindings;
        }
        return true;
      }
      function livePartyCharacter(character) {
        if (!Number.isFinite(character._x) || !Number.isFinite(character._y) ||
            typeof character._through !== 'boolean') return false;
        return character._addedHitboxUp === undefined &&
          (character._addedHitboxDown === undefined || Number.isFinite(character._addedHitboxDown)) &&
          (character._addedHitboxLeft === undefined || Number.isFinite(character._addedHitboxLeft)) &&
          (character._addedHitboxRight === undefined || Number.isFinite(character._addedHitboxRight));
      }
      function partyRecordReady(record, player) {
        if (record.player !== player || player._followers !== record.followers ||
            record.followers._data !== record.data || typeof record.followers._visible !== 'boolean' ||
            record.data.length !== record.members.length || !livePartyCharacter(player) ||
            globalThis.$gameParty !== record.party || record.party._actors !== record.ids ||
            record.ids.length !== record.actorIds.length ||
            globalThis.$gameActors !== record.actors || record.actors._data !== record.actorData ||
            $dataActors !== record.definitions || globalThis.$gameSwitches !== record.switches ||
            record.switches._data !== record.switchData || record.switchData[7] !== record.faraway) return false;
        for (var i = 0; i < record.members.length; i++) {
          var follower = record.members[i];
          if (record.data[i] !== follower || !Number.isInteger(follower._memberIndex) ||
              !livePartyCharacter(follower)) return false;
        }
        for (var i = 0; i < record.actorIds.length; i++) {
          if (record.ids[i] !== record.actorIds[i]) return false;
        }
        for (var i = 0; i < record.bindings.length; i++) {
          var binding = record.bindings[i];
          if (record.actorData[binding.id] !== binding.actor || record.definitions[binding.id] !== binding.definition ||
              typeof binding.actor._hidden !== 'boolean' || binding.actor._farawayActorId !== binding.replacement) return false;
        }
        return true;
      }
      function partyReady(player, actorLookup, lifetime) {
        if (lifetime && partyRecord && partyRecordReady(partyRecord, player)) {
          qualificationStats.partyHits++;
          return true;
        }
        var lookup = lifetime ? partyMethod : method;
        var record = lifetime ? {} : null;
        if (!character(player, lookup) || !followersReady(player, actorLookup, lookup, record)) return false;
        if (record) {
          partyRecord = record;
          qualificationStats.partyAudits++;
        }
        return true;
      }
      function reject(reason) { PMJS.optimizations.reportFallback(id, reason); return false; }
      function queryMethodsReady(followerPrototype, actorLookup) {
        var followerOptimization = PMJS.omoriFollowerActor;
        qualificationStats.methodAudits++;
        return !(parseInt !== parse || Array.prototype.filter !== filter || Array.prototype.map !== mapArray ||
            Array.prototype.slice !== slice || Array.prototype.some !== some ||
            Array.prototype.contains !== contains || Array.prototype.indexOf !== indexOf ||
            (Object.getOwnPropertyDescriptor(Array, Symbol.species) || {}).get !== species || String.prototype.toLowerCase !== lowerCase ||
            _TDS_.ExtraFollowers !== extra || _TDS_.OmoriBASE !== base || Yanfly.EvHbRs !== hitboxes || Yanfly.RR !== regions || Yanfly.MoveRoute !== routes ||
            method(Game_Character.prototype, 'pos') !== method(Game_CharacterBase.prototype, 'pos') ||
            method(Game_Character.prototype, 'isCollidedWithCharacters') !== method(Game_CharacterBase.prototype, 'isCollidedWithCharacters') ||
            methods.some(function(row) {
              var current = method(row[0], row[1]);
              return current !== row[2] && !(row[0] === followerPrototype && row[1] === 'actor' &&
                followerOptimization && followerOptimization.matchesActorLookup(row[2], current));
            }));
      }
      PMJS.mv.pathfinding.isPureSearch = function(mover, gameMap, limit, forceFull, playerSearch) {
        if (!PMJS.optimizations.isEnabled(id) || !Number.isInteger(limit) || limit > 64)
          return reject('query-method-changed');
        var followerPrototype = Game_Follower.prototype;
        var actorLookup = method(followerPrototype, 'actor');
        var lifetime = !forceFull && lifecycleEnabled() && dataReviewed(gameMap);
        if (lifetime && qualifiedActorLookup !== undefined && qualifiedActorLookup === actorLookup) {
          qualificationStats.methodHits++;
        } else {
          if (!queryMethodsReady(followerPrototype, actorLookup)) return reject('query-method-changed');
          if (lifetime) {
            if (qualifiedActorLookup !== actorLookup) {
              partyMethods = new WeakMap(); partyRecord = undefined;
            }
            qualifiedActorLookup = actorLookup;
          }
        }
        if (!playerSearch && (method(mover, 'isCollidedWithCharacters') !== eventCollision ||
            !known(mover, ['isDebugThrough', 'isMapPassable', 'isPlayer', 'isEvent', 'isCollidedWithPlayerCharacters', 'isCollidedWithEvents'])) ||
            !known(mover, ['canPass', 'isThrough', 'isNormalPriority',
            'isEventRegionForbid', 'isPlayerRegionForbid', 'isEventRegionAllow',
            'isPlayerRegionAllow', 'getRegionId', 'reverseDir',
            'isCollidedWithVehicles']) || !character(mover) ||
            !Number.isFinite(field(mover, '_priorityType'))) return reject('mover-composition');
        if (Object.getPrototypeOf(gameMap) !== Game_Map.prototype || !known(gameMap, ['width', 'height', 'isHalfTile', 'isTiledMap', 'isPassable', 'regionId',
            'restrictEventRegions', 'allowEventRegions', 'events', 'eventsXyNt', 'boat', 'ship', 'mapId']) ||
            (descriptor(gameMap, 'tiledData') || {}).get !== getters[0] ||
            (descriptor(gameMap, 'currentMapLevel') || {}).get !== getters[1] ||
            Object.hasOwn(gameMap, 'tiledData') || Object.hasOwn(gameMap, 'currentMapLevel')) return reject('map-composition');
        var parameters = typeof YED_TiledParameters === 'undefined' ? null : YED_TiledParameters;
        var levelParameter = field(parameters, 'Map Level Variable');
        var forbidden = field($dataMap, playerSearch ? 'restrictPlayerRegions' : 'restrictEventRegions');
        var allowed = field($dataMap, playerSearch ? 'allowPlayerRegions' : 'allowEventRegions');
        var missingRegions = forbidden === undefined && allowed === undefined;
        if (field(globalThis.$gameTemp, '_moveAllowPlayerCollision') === unsafe || typeof levelParameter !== 'string' ||
            typeof field(parameters, 'Half-tile movement') !== 'string' ||
            !Number.isInteger(field($dataMap, 'scrollType')) ||
            !missingRegions && (!primitives(forbidden) || !primitives(allowed))) return reject('map-parameters');
        var tileData = field(DataManager, '_tempTiledData'), level = field(gameMap, '_currentMapLevel');
        var levelVariable = parse(levelParameter);
        if (levelVariable) {
          var variables = globalThis.$gameVariables, values = field(variables, '_data');
          if (!Number.isInteger(levelVariable) || !known(variables, ['value']) || !array(values)) return reject('map-level-variable');
          var selected = field(values, levelVariable);
          if (selected !== undefined && typeof selected !== 'number') return reject('map-level-value');
          level = selected || 0;
        }
        if (!Number.isInteger(field(tileData, 'width')) || !Number.isInteger(field(tileData, 'height')) ||
            !Number.isInteger(level) || !Number.isInteger(field(gameMap, '_mapId'))) return reject('map-data');
        var events = field(gameMap, '_events'), vehicles = field(gameMap, '_vehicles');
        if (isProxy(events) || !array(events) || !array(vehicles) ||
            !partyReady($gamePlayer, actorLookup, lifetime)) return reject('party-or-collections');
        var eventStorage = lifetime && PMJS.omoriEventArray;
        var revision = eventStorage ? eventStorage.layoutRevision(events) : undefined;
        if (!eventFields(events, lifetime ? admittedEvents : null, revision)) return reject('event-fields');
        for (var i = 0; i < 2; i++) {
          var vehicle = field(vehicles, i);
          if (!character(vehicle) || !Number.isInteger(field(vehicle, '_mapId'))) return reject('vehicle-fields');
        }
        var width = gameMap.width(), height = gameMap.height();
        var loopX = gameMap.isLoopHorizontal(), loopY = gameMap.isLoopVertical();
        function numeric(grid, index) {
          if (lookupGetter.call(grid, index) !== undefined) return false;
          var value = grid[index];
          return value === undefined || typeof value === 'number';
        }
        if (Object.getPrototypeOf(Array.prototype) !== Object.prototype || Object.getPrototypeOf(Object.prototype) !== null) return reject('grid-prototype');
        var grids = [];
        for (var key of ['_regions', '_collisionMap', '_arrowCollisionMap']) {
          var levels = field(gameMap, key), grid = field(levels, level);
          if (!Array.isArray(levels) || isProxy(levels) || !Array.isArray(grid) || isProxy(grid) || Object.getPrototypeOf(grid) !== Array.prototype) return reject('grid-shape');
          grids.push(grid);
        }
        var audited = lifetime && Number.isSafeInteger(width * height) && width * height <= 65536;
        if (audited) {
          var record = terrainRecords.get(gameMap);
          if (record && record.data === $dataMap && record.tiles === tileData && record.level === level &&
              record.width === width && record.height === height && record.loopX === loopX && record.loopY === loopY &&
              record.grids.every(function(grid, index) { return grid === grids[index]; })) {
            qualificationStats.terrainHits++;
          } else {
            qualificationStats.terrainAudits++;
            for (var index = -width; index < width * (height + 1); index++) {
              if (!numeric(grids[0], index) || !numeric(grids[1], index) || !numeric(grids[2], index)) return reject('grid-accessor');
            }
            terrainRecords.set(gameMap, { data: $dataMap, tiles: tileData, level: level, width: width, height: height,
              loopX: loopX, loopY: loopY, grids: grids });
          }
          if (!missingRegions) return true;
        }
        // A same-map reload can leave both lists uninitialized. Only region zero
        // skips the plugin's lazy lookup. Grid identity does not freeze cell values.
        function regionReady(index) {
          if (!missingRegions) return numeric(grids[0], index);
          return lookupGetter.call(grids[0], index) === undefined && grids[0][index] === 0;
        }
        var originX = mover.x, originY = mover.y;
        for (var dy = -limit; dy <= limit; dy++) {
          var y = originY + dy;
          if (loopY) y = (y % height + height) % height;
          if (y < 0 || y >= height) continue;
          var row = y * width, radius = limit - Math.abs(dy);
          for (var dx = -radius; dx <= radius; dx++) {
            var x = originX + dx;
            if (loopX) x = (x % width + width) % width;
            if (x < 0 || x >= width) continue;
            var index = row + x;
            if (!regionReady(index)) return reject(missingRegions ? 'map-parameters' : 'grid-accessor');
            if (!audited && (!numeric(grids[1], index) || !numeric(grids[2], index))) return reject('grid-accessor');
            if (loopX && x === 0 && !regionReady(row - 1) ||
                loopX && x === width - 1 && !regionReady(row + width) ||
                loopY && y === 0 && !regionReady(x - width) ||
                loopY && y === height - 1 && !regionReady(height * width + x)) return reject('region-edge-accessor');
          }
        }
        return true;
      };
      if (playerReviewed) PMJS.mv.pathfinding.preparePlayerSearch = function(mover, gameMap, limit) {
        if (limit < 1 || Object.getPrototypeOf(mover) !== Game_Player.prototype ||
            field(mover, '_through') !== false || field(mover, '_vehicleType') !== 'walk' ||
            !playerMethods.every(function(row) {
              var object = row[0] === Game_Map.prototype ? gameMap : mover;
              return method(object, row[1]) === row[2];
            }) || !globalThis.EXA || !EXA.FC || typeof field(EXA.FC, 'followerCollision') !== 'boolean' ||
            !PMJS.mv.pathfinding.isPureSearch(mover, gameMap, limit, false, true) ||
            mover.isDebugThrough()) return null;
        var width = gameMap.width(), height = gameMap.height();
        if (!Number.isSafeInteger(width * height) || width * height > 65536) return null;
        var blocked = new Uint8Array(width * height);
        var events = gameMap._events;
        for (var i = 0; i < events.length; i++) {
          var event = events[i];
          if (!event || event._through || event._priorityType !== 1) continue;
          var hitbox = event._addedHitboxUp !== undefined;
          var left = Math.max(0,Math.ceil(event.x - (hitbox ? event._addedHitboxLeft : 0)));
          var right = Math.min(width - 1,Math.floor(event.x + (hitbox ? event._addedHitboxRight : 0)));
          var top = Math.max(0,Math.ceil(event.y - (hitbox ? event._addedHitboxUp : 0)));
          var bottom = Math.min(height - 1,Math.floor(event.y + (hitbox ? event._addedHitboxDown : 0)));
          if (left > right) continue;
          for (var y = top; y <= bottom; y++) blocked.fill(1, y * width + left, y * width + right + 1);
        }
        return {
          canPass: function(x,y,d,x2,y2) {
            return x2 >= 0 && y2 >= 0 && x2 < width && y2 < height && mover.isMapPassable(x,y,d) &&
              !mover.isCollidedWithFollowers(x2,y2) && !blocked[y2 * width + x2] && !mover.isCollidedWithVehicles(x2,y2);
          }
        };
      };
      // Collision state belongs to one synchronous search and is rebuilt for the next call.
      PMJS.mv.pathfinding.prepareEventSearch = function(mover, gameMap, limit, goalX, goalY, distance) {
        var adjacentPlayer = distance === 1 && goalX === field($gamePlayer, '_x') && goalY === field($gamePlayer, '_y') &&
          field($gamePlayer, '_through') === false && !field($gameTemp, '_moveAllowPlayerCollision');
        if (limit < 1 || !Number.isInteger(goalX) || !Number.isInteger(goalY) ||
            isProxy(mover) || Object.getPrototypeOf(mover) !== Game_Event.prototype ||
            field(mover, '_through') !== false || field(mover, '_priorityType') !== 1 ||
            distance <= limit && (goalX !== field($gamePlayer, '_x') || goalY !== field($gamePlayer, '_y') ||
              field($gameTemp, '_moveAllowPlayerCollision') || field($gamePlayer, '_through') !== false) ||
            !PMJS.mv.pathfinding.isPureSearch(mover, gameMap, limit)) return null;
        // No node can improve on the adjacent occupied goal; retain ordinary fallback direction selection.
        if (adjacentPlayer) return { terminal: true };
        var width = gameMap.width(), height = gameMap.height();
        if (width * height > 65536) return null;
        var blocked = new Uint8Array(width * height), writes = 0;
        function occupy(character, player) {
          var up = character._addedHitboxUp;
          var left = Math.max(0, Math.ceil(character.x - (up === undefined ? 0 : character._addedHitboxLeft)));
          var right = Math.min(width - 1, Math.floor(character.x + (up === undefined ? 0 : character._addedHitboxRight)));
          var top = Math.max(0, Math.ceil(character.y - (up === undefined ? 0 : up)));
          var bottom = Math.min(height - 1, Math.floor(character.y + (up === undefined ? 0 : character._addedHitboxDown)));
          if (!(left <= right && top <= bottom)) return true;
          writes += (right - left + 1) * (bottom - top + 1);
          if (writes > 4096) return false;
          for (var y = top; y <= bottom; y++) for (var x = left; x <= right; x++) {
            if (!player || mover.isCollidedWithPlayerCharacters(x, y)) blocked[y * width + x] = 1;
          }
          return true;
        }
        var events = gameMap._events;
        for (var i = 0; i < events.length; i++) {
          var event = events[i];
          if (event && !event._through && event._priorityType === 1 && !occupy(event, false)) return null;
        }
        if (!occupy($gamePlayer, true)) return null;
        var followers = $gamePlayer._followers._data;
        for (var i = 0; i < followers.length; i++) if (!occupy(followers[i], true)) return null;
        var level = gameMap.currentMapLevel;
        var regions = gameMap._regions[level], collision = gameMap._collisionMap[level], arrows = gameMap._arrowCollisionMap[level];
        var forbidden = $dataMap.restrictEventRegions, allowed = $dataMap.allowEventRegions;
        return {
          isBlocked: function(x, y) {
            return x >= 0 && y >= 0 && x < width && y < height &&
              (!!blocked[y * width + x] || mover.isCollidedWithVehicles(x, y));
          },
          canPass: function(x, y, direction, x2, y2) {
            if (x2 < 0 || y2 < 0 || x2 >= width || y2 >= height) return false;
            // Region restrictions use the unwrapped coordinate even on looping maps.
            var region = regions[(y + (direction === 2 ? 1 : direction === 8 ? -1 : 0)) * width +
              x + (direction === 6 ? 1 : direction === 4 ? -1 : 0)];
            if (region !== 0 && forbidden.indexOf(region) >= 0) return false;
            var from = y * width + x, to = y2 * width + x2;
            if (!(region !== 0 && allowed.indexOf(region) >= 0)) {
              var bit = direction === 4 ? 1 : direction === 8 ? 2 : direction === 6 ? 4 : 8;
              var reverse = direction === 4 ? 4 : direction === 8 ? 8 : direction === 6 ? 1 : 2;
              if (!(arrows[from] & bit) || collision[from] !== 0 || !(arrows[to] & reverse) || collision[to] !== 0) return false;
            }
            return !blocked[to] && !mover.isCollidedWithVehicles(x2, y2);
          }
        };
      };

      PMJS.phases.on('beforeBoot', id + '.qualification', function() {
        if (!PMJS.optimizations.isEnabled(id)) return;
        // YED can install its reviewed replacement after the initial method snapshot.
        var row = methods.find(function(entry) { return entry[0] === Game_Map.prototype && entry[1] === 'isHalfTile'; });
        var current = method(Game_Map.prototype, 'isHalfTile');
        var replacement = PMJS.plugins.yedHalfTile;
        if (replacement && current === replacement.method && row[2] === replacement.original) {
          row[2] = current;
          sets.set('isHalfTile', new Set([current]));
        }
        var level = (descriptor(Game_Map.prototype, 'currentMapLevel') || {}).get;
        var levelReplacement = PMJS.plugins.yedMapLevel;
        if (levelReplacement && level === levelReplacement.method && getters[1] === levelReplacement.original) {
          getters[1] = level;
        }
        if (!lifecycleEnabled()) return;
        databaseSourcesReviewed();
        var loadTemplate = Yanfly.loadMapData;
        if (typeof loadTemplate === 'function') {
          Yanfly.loadMapData = function(mapId) {
            if (lifecycleEnabled() && !reviewedMapFile(typeof mapId === 'number' ? Math.max(1, Math.min(mapId, 999)) : mapId))
              PMJS.omoriSearchQualification.revoke();
            return loadTemplate.apply(this, arguments);
          };
        }
        ['setup', '_setupTiled', '_setupRegion'].forEach(function(name) {
          var original = Game_Map.prototype[name];
          if (typeof original !== 'function') return;
          Game_Map.prototype[name] = function() {
            invalidateMap(this);
            var result = original.apply(this, arguments);
            if (name === 'setup') dataReviewed(this);
            return result;
          };
        });
      });
    }
  });
})();
