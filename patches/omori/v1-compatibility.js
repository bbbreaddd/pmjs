;(function() {
  PMJS.omori = PMJS.omori || {};
  function syncBackports() {
    PMJS.omori.backports = Object.freeze(Object.assign({}, NativeHost.runtime.omoriBackports));
    return PMJS.omori.backports;
  }
  Object.defineProperty(PMJS.omori, 'syncBackports', { value: syncBackports, configurable: true });
  syncBackports();
  var readScript = NativeHost.runtime.readGameScript;
  if (readScript) NativeHost.runtime.readGameScript = function(name) {
    var source = readScript(name);
    if (name === 'js/main.js' && source && /\bkey\s*=\s*['"][a-f0-9]{32}['"]/i.test(source) &&
        source.includes('PluginManager=class extends PluginManager')) return '{\n' + source + '\n}';
    return source;
  };
  function applied(name) {
    NativeHost.runtime.omoriBackports = Object.assign({}, NativeHost.runtime.omoriBackports);
    NativeHost.runtime.omoriBackports[name] = true;
    syncBackports();
  }
  PMJS.plugins.interceptLoad('fuku_EventTremble', 'port.omori.v1.event-tremble', function(next) {
    return next(function(source) {
      return source.replace(/(var restore=function\(ev\)\{\s*)(if\(ev\._fuku_trembleinfo\)\{)/,
        '$1if (ev && ev._fuku_trembleinfo) {');
    });
  });
  var slotCount = 6;
  PMJS.plugins.onLoaded('Omori Save & Load', 'port.omori.v1.save-slots', function() {
    var scene = globalThis.Scene_OmoriFile?.prototype;
    if (!String(scene?.onCommandWindowOk).includes('% 3') || !String(scene.createfileWindows).includes('i < 3')) return;
    var create = scene.createfileWindows, input = scene.updateSelectInput;
    scene.createfileWindows = function() {
      create.call(this);
      var rows = this._fileWindows;
      var spacing = rows[1].y - rows[0].y;
      while (rows.length < slotCount) {
        var row = new Window_OmoriFileInformation(rows.length);
        row.x = rows[0].x;
        row.y = rows[0].y + spacing * rows.length;
        rows.push(row);
        this.addChild(row);
      }
    };
    scene.onCommandWindowOk = function() {
      var slot = this._canSave ? DataManager.lastAccessedSavefileId() : DataManager.latestSavefileId();
      this._canSelect = true;
      this._saveIndex = slot >= 1 && slot <= slotCount ? slot - 1 : 0;
      this.updateSaveIndexCursor();
    };
    scene.updateSelectInput = function() {
      var before = this._saveIndex;
      input.call(this);
      var row = this._fileWindows[before];
      if (!row || before !== this._saveIndex || !this._canSelect || Input.isTriggered('ok')) return;
      var step = row.y + row.height > Graphics.boxHeight ? -28 : row.y < (before ? 0 : 28) ? 28 : 0;
      if (step) for (var entry of this._fileWindows) entry.y += step;
    };
    var reserve = scene.loadReservedBitmaps;
    scene.loadReservedBitmaps = function() {
      reserve.call(this);
      for (var id = 5; id <= slotCount; id++) {
        var actor = DataManager.loadSavefileInfo(id)?.actorData;
        if (actor) ImageManager.reserveFace(actor.faceName, actor.faceIndex, this._imageReservationId);
      }
    };
    applied('sixSaveSlots');
  });
  var textHandler, configHandler, beforeText;
  function textSkipReady() { if (textHandler && configHandler) applied('textSkip'); }
  PMJS.plugins.onLoading('TDDP_NoFastForward', 'port.omori.v1.text-skip', function() {
    beforeText = Window_Message.prototype.updateShowFast;
  });
  PMJS.plugins.onLoaded('TDDP_NoFastForward', 'port.omori.v1.text-skip', function() {
    if (!PMJS.omori.backports.generalOptionsSchema || !beforeText ||
        !String(Window_Message.prototype.updateShowFast).includes('isTextFfDisabled')) return;
    Window_Message.prototype.updateShowFast = function() {
      if (ConfigManager.textSkip) return beforeText.apply(this, arguments);
      return false;
    };
    textHandler = true;
    textSkipReady();
  });
  PMJS.plugins.onLoaded('Omori BASE', 'port.omori.v1.config', function() {
    if (!PMJS.omori.backports.generalOptionsSchema) return;
    var make = ConfigManager.makeData, apply = ConfigManager.applyData, restore = ConfigManager.restoreDefaultConfig;
    if (String(make).includes('textSkip') && String(apply).includes('textSkip')) return;
    if (ConfigManager.textSkip === undefined) ConfigManager.textSkip = false;
    ConfigManager.makeData = function() {
      return Object.assign({}, make.apply(this, arguments), { textSkip: !!this.textSkip });
    };
    ConfigManager.applyData = function(config) {
      var result = apply.apply(this, arguments);
      this.textSkip = !!config.textSkip;
      return result;
    };
    ConfigManager.restoreDefaultConfig = function() {
      this.textSkip = false;
      return restore.apply(this, arguments);
    };
    configHandler = true;
    textSkipReady();
  });
  PMJS.plugins.onLoaded('Omori Main Menu - Scene Options', 'port.omori.v1.options', function() {
    if (!PMJS.omori.backports.generalOptionsSchema) return;
    var original = Window_OmoMenuOptionsGeneral.prototype.processOptionCommand;
    if (String(original).includes('textSkip')) return;
    Window_OmoMenuOptionsGeneral.prototype.processOptionCommand = function() {
      var index = this.index(), choice = this._optionsList[index].index;
      if (index < 3) {
        var result = original.apply(this, arguments);
        if (index === 2 && PMJS.omori.backports.titleCommandHints && SceneManager._scene instanceof Scene_OmoriTitleScreen) {
          SceneManager._scene.refreshCommandHints();
        }
        return result;
      }
      if (index === 3) ConfigManager.textSkip = choice === 0;
      if (index === 4) ConfigManager.battleLogSpeed = choice;
      if (index === 5) ConfigManager.alwaysDash = choice === 0;
    };
  });
  PMJS.plugins.onLoaded('Omori Title Screen', 'port.omori.v1.title-hints', function() {
    var prototype = Scene_OmoriTitleScreen.prototype;
    if (prototype.refreshCommandHints || prototype.createCommandHints) return;
    prototype.refreshCommandHints = function() {
      var bitmap = this._commandHints.bitmap;
      var labels = LanguageManager.languageData().text.System.plugins.optionsMenu.buttonHints || {};
      bitmap.clear();
      bitmap.fontSize = 28;
      var x = 0;
      [['ok', labels.confirm || 'CONFIRM'], ['escape', labels.cancel || 'CANCEL']].forEach(function(hint) {
        bitmap.drawInputIcon(hint[0], x, 4);
        bitmap.drawText(hint[1], x + 29, 4, bitmap.width - x - 29, 16, 'left');
        x += 39 + bitmap.measureTextWidth(hint[1]);
      });
    };
    prototype.createCommandHints = function() {
      if (!this._commandHints) {
        this._commandHints = new Sprite(new Bitmap(Math.ceil(Graphics.boxWidth / 2.8), Math.ceil(Graphics.boxHeight / 8)));
        this.addChild(this._commandHints);
        this._commandHints.position.set(Graphics.boxWidth - this._commandHints.width, 0);
      }
      this.refreshCommandHints();
    };
    var create = prototype.create;
    prototype.create = function() {
      var result = create.apply(this, arguments);
      this.createCommandHints();
      var prompt = this._controlOptionsWindow?._keyPromptWindow;
      if (prompt) {
        var close = prompt.close;
        var title = this;
        prompt.close = function() {
          var result = close.apply(this, arguments);
          title.refreshCommandHints();
          return result;
        };
      }
      return result;
    };
    applied('titleCommandHints');
  });
  PMJS.plugins.onLoaded('Omori Title Screen', 'port.omori.v1.title-world', function() {
    var prototype = Scene_OmoriTitleScreen.prototype;
    var initialize = prototype.initialize;
    if (!String(initialize).includes('DataManager.readFromFile("File")') ||
        String(initialize).includes('TITLEDATA')) return;
    prototype.initialize = function() {
      var result = initialize.apply(this, arguments);
      if (PMJS.omori.backports.sixSaveSlots && !this._canContinue) {
        for (var id = 4; id <= slotCount; id++) {
          if (StorageManager.exists(id)) this._canContinue = true;
        }
      }
      var titleData = DataManager.readFromFile('TITLEDATA');
      if (titleData) this._worldType = parseInt(titleData);
      if (![0, 444, 445, 446, 447, 448, 449].includes(this._worldType)) this._worldType = 0;
      return result;
    };
    applied('titleWorldGuard');
  });
  PMJS.plugins.onLoaded('YIN_OmoriFixes', 'port.omori.v1.title-write', function() {
    if (!PMJS.omori.backports.titleWorldGuard) return;
    var write = DataManager.writeToFile;
    DataManager.writeToFile = function(text, filename) {
      var result = write.apply(this, arguments);
      // An imported TITLEDATA takes precedence over File on the next title screen.
      if (filename === 'File' && NativeHost.storage.exists('TITLEDATA')) {
        write.call(this, text, 'TITLEDATA');
      }
      return result;
    };
  });
  PMJS.plugins.onLoaded('Omori Main Menu - Scene Equip', 'port.omori.v1.equip-cancel', function() {
    var prototype = Scene_OmoMenuEquip.prototype;
    var cancel = prototype.onActorEquipWindowCancel;
    if (!/^function\s*\(\)\s*\{\s*this\.hideActorEquipWindow\(this\._selectedIndex\);\s*\}$/.test(String(cancel))) return;
    prototype.onActorEquipWindowCancel = function() {
      var actor = this._actorEquipWindow.actor();
      if (actor) this._selectedIndex = actor.index();
      return cancel.apply(this, arguments);
    };
    applied('equipCancelActor');
  });
  PMJS.plugins.onLoaded('Omori Battle System', 'port.omori.v1.battle-input', function() {
    var previous = BattleManager.selectPreviousCommand;
    var source = String(previous);
    if (!source.includes('getActorInputOrder') || source.includes('clearInputtingAction')) return;
    BattleManager.selectPreviousCommand = function() {
      var result = previous.apply(this, arguments);
      if (this._actorIndex >= 0) this.clearInputtingAction();
      return result;
    };
    applied('battleInputCleanup');
  });
  PMJS.plugins.onLoaded('Omori Battle System', 'port.omori.v1.party-command-rows', function() {
    var prototype = Window_PartyCommand.prototype;
    if (Object.prototype.hasOwnProperty.call(prototype, 'maxTopRow')) return;
    var maxTopRow = prototype.maxTopRow;
    prototype.maxTopRow = function() {
      if (typeof this.maxRows !== 'function') return 0;
      return maxTopRow.apply(this, arguments);
    };
  });
  PMJS.plugins.onLoaded('GTP_OmoriFixes', 'port.omori.v1.follow-up', function() {
    var prototype = globalThis.Window_BattleLog?.prototype;
    var update = prototype?.updateWaitCount;
    if (typeof update !== 'function' || String(update).includes('ACS_SKILLS')) return;
    var checks = new Set([46, 49, 52, 86, 89, 92, 126, 129, 132, 168, 171, 174]);
    prototype.updateWaitCount = function() {
      if (this._waitCount > 0 && BattleManager._phase !== 'battleEnd') {
        var item = BattleManager._action?._item?.object();
        if (item && DataManager.isSkill(item) && checks.has(item.id)) this._waitCount = 0;
      }
      return update.apply(this, arguments);
    };
    applied('followUpTiming');
  });
  PMJS.plugins.onLoaded('GTP_OmoriFixes', 'port.omori.v1.humphrey-retry', function() {
    var manager = globalThis.BattleManager;
    var setup = manager?.setup, retry = manager?.processRetry;
    if (typeof setup !== 'function' || typeof retry !== 'function' || String(setup).includes('_bb1Name')) return;
    manager.setup = function() {
      var result = setup.apply(this, arguments);
      $gameTemp._bb1Name = $gameTroop.isHumphreyBattle() ? $gameMap.battleback1Name() : undefined;
      return result;
    };
    manager.processRetry = function() {
      if ($gameTroop.isHumphreyBattle() && $gameTemp._bb1Name) {
        $gameMap.changeBattleback($gameTemp._bb1Name, $gameMap.battleback2Name());
      }
      return retry.apply(this, arguments);
    };
    applied('humphreyRetry');
  });
  var retryOwner = 'port.omori.v1.battle-retry';
  PMJS.plugins.interceptLoad('Omori Battle System', retryOwner, function(next) {
    return next(function(source) {
      return source.replace('if (BattleManager._waitingForRetryVideo == false) {',
        'if (!BattleManager._waitingForRetryVideo) {');
    });
  });
  PMJS.plugins.onLoaded('Omori Battle System', retryOwner, function() {
    if (!Object.getOwnPropertyDescriptor(BattleManager, 'waitingForRetryVideo')) {
      Object.defineProperty(BattleManager, 'waitingForRetryVideo', {
        configurable: true,
        get: function() { return this._waitingForRetryVideo; },
        set: function(waiting) { this._waitingForRetryVideo = waiting; }
      });
    }
  });
  PMJS.plugins.onLoaded('GTP_OmoriFixes', retryOwner, function() {
    var prototype = Scene_Battle.prototype;
    var terminate = prototype.terminate;
    if (typeof terminate !== 'function' || String(terminate).includes('_battleRetried')) return;
    prototype.terminate = function() {
      var result = terminate.apply(this, arguments);
      BattleManager._battleRetried = false;
      return result;
    };
  });
  PMJS.plugins.onLoaded('GTP_OmoriFixes', 'port.omori.v1.map-game-over', function() {
    var prototype = globalThis.Scene_Base?.prototype;
    var check = prototype?.checkGameover;
    if (!/^function\s*\(\)\s*\{\s*if\s*\(\$gameParty\.isAllDead\(\)\)\s*\{\s*SceneManager\.goto\(Scene_Gameover\);\s*\}\s*\}$/.test(String(check))) return;
    prototype.checkGameover = function() {
      if (!$gameParty.inBattle()) {
        var omori = $gameActors.actor(1);
        if (omori && omori.index() >= 0 && (omori.isDead() || omori.hp <= 0)) {
          return SceneManager.goto(Scene_Gameover);
        }
      }
      return check.apply(this, arguments);
    };
    applied('mapOmoriDeath');
  });
  PMJS.plugins.onLoaded('GTP_OmoriFixes', 'port.omori.v1.menu-game-over', function() {
    var prototype = globalThis.Scene_OmoMenuBase?.prototype;
    var stop = prototype?.stop;
    if (typeof stop !== 'function' || String(stop).includes('Scene_Gameover')) return;
    prototype.stop = function() {
      if (SceneManager.isNextScene(Scene_Gameover)) this.startFadeOut(30);
      return stop.apply(this, arguments);
    };
    applied('menuGameOverFade');
  });

  PMJS.plugins.onLoaded('GTP_OmoriFixes', 'port.omori.v1.follower-offset', function() {
    var system = globalThis.Game_System?.prototype;
    var after = system?.onAfterLoad;
    if (typeof after !== 'function' || String(after).includes('_spriteOffsetX')) return;
    system.onAfterLoad = function() {
      var result = after.apply(this, arguments);
      var first = $gamePlayer._followers?.follower(0);
      if (first?._spriteOffsetX === 32 && first._spriteOffsetY === -18) {
        first._spriteOffsetX = first._spriteOffsetY = 0;
      }
      return result;
    };
  });
  PMJS.plugins.onLoaded('GTP_OmoriFixes', 'port.omori.v1.save-index', function() {
    if (!globalThis.DataManager || !globalThis.Scene_OmoriTitleScreen || !NativeHost.storage ||
        typeof DataManager._restoreGlobalInfo === 'function') return;


    function hasSaveInfo(info) {
      return typeof info?.actorData?.faceName === 'string' && Number.isInteger(info.actorData.faceIndex);
    }

    function readSaveInfo(slot) {
      var contents = JsonEx.parse(StorageManager.load(slot));
      var gameObjects = ['system', 'screen', 'timer', 'switches', 'variables', 'selfSwitches',
        'selfVariables', 'actors', 'party', 'map', 'player'];
      if (!contents || !gameObjects.every(function(key) { return contents[key] && typeof contents[key] === 'object'; })) return null;
      var mapId = contents.map.mapId();
      if (!Number.isSafeInteger(mapId) || mapId <= 0) return null;
      var bytes = readGameBytes(gameReadPath('data/Map' + String(mapId).padStart(3, '0') + '.json'));
      if (!bytes) return null;
      var map = JSON.parse(Buffer.from(bytes).toString('utf8'));
      var globals = {
        $gameSystem: contents.system, $gameSwitches: contents.switches, $gameVariables: contents.variables,
        $gameActors: contents.actors, $gameParty: contents.party, $gameMap: contents.map,
        $gamePlayer: contents.player, $dataMap: map
      };
      var previous = {};
      var frame = Graphics.frameCount;
      try {
        for (var name of Object.keys(globals)) {
          previous[name] = globalThis[name];
          globalThis[name] = globals[name];
        }
        Graphics.frameCount = contents.system._framesOnSave || 0;
        var info = DataManager.makeSavefileInfo();
        info.timestamp = NativeHost.storage.stat(writablePath(StorageManager.localFilePath(slot))).mtimeMs;
        return hasSaveInfo(info) ? info : null;
      } finally {
        Graphics.frameCount = frame;
        Object.assign(globalThis, previous);
      }
    }

    var loadGlobalInfo = DataManager.loadGlobalInfo;
    DataManager.loadGlobalInfo = function() {
      var info;
      try { info = loadGlobalInfo.apply(this, arguments); }
      catch (error) {
        if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
        return [];
      }
      if (!Array.isArray(info)) return [];
      for (var slot = 1; slot <= slotCount; slot++) {
        if (!hasSaveInfo(info[slot])) delete info[slot];
      }
      return info;
    };

    var commandContinue = Scene_OmoriTitleScreen.prototype.commandContinue;
    Scene_OmoriTitleScreen.prototype.commandContinue = function() {
      var index = DataManager.loadGlobalInfo();
      var recovered = false;
      for (var slot = 1; slot <= slotCount; slot++) {
        if (index[slot] || !StorageManager.exists(slot)) continue;
        try {
          var info = readSaveInfo(slot);
          if (info) {
            index[slot] = info;
            recovered = true;
          }
        } catch (error) {
          console.warn('[omori] Could not rebuild save information for slot ' + slot, error);
        }
      }
      if (recovered) {
        try { DataManager.saveGlobalInfo(index); }
        catch (error) { console.warn('[omori] Could not write the rebuilt save index', error); }
      }
      return commandContinue.apply(this, arguments);
    };
  });

  var owner = 'port.omori.crash-guards';
  PMJS.plugins.onLoaded('Custom Picture Controls', owner, function() {
    var prototype = Game_Interpreter.prototype;
    if (!String(prototype.removePictureCustomFrames).includes('this.getPictureSprite.resetFrame()')) return;
    prototype.removePictureCustomFrames = function(pictureId) {
      var picture = $gameScreen.picture(pictureId);
      if (!picture) return;
      picture.clearCustomFrame();
      var sprites = SceneManager._scene?._spriteset?._pictureContainer?.children;
      var sprite = sprites?.find(function(child) { return child._pictureId === Number(pictureId); });
      sprite?.resetFrame?.();
    };
  });

  PMJS.plugins.onLoaded('Omori Main Menu', owner, function() {
    var prototype = Scene_OmoMenuBase.prototype;
    if (!/^function\s*\(targets\)\s*\{\s*return this\.user\(\)\.canUse\(this\.item\(\)\) && this\.isItemEffectsValid\(targets\);\s*\}$/.test(String(prototype.canUse))) return;
    prototype.canUse = function(targets) {
      var user = this.user();
      return !!user && user.canUse(this.item()) && this.isItemEffectsValid(targets);
    };
  });

  PMJS.plugins.onLoaded('YEP_EventMiniLabel', owner, function() {
    var prototype = Sprite_Character.prototype;
    var positionLabel = prototype.positionMiniLabel;
    var updateZoom = prototype.updateMiniLabelZoom;
    prototype.positionMiniLabel = function() {
      if (!this._miniLabel?.parent) return;
      return positionLabel.apply(this, arguments);
    };
    prototype.updateMiniLabelZoom = function() {
      if (!this._miniLabel?.parent || !SceneManager._scene?._spriteset) return;
      return updateZoom.apply(this, arguments);
    };
  });

  PMJS.plugins.interceptLoad('YIN - Minigame - SpaceInvaders', owner, function(next) {
    return next(function(source) {
      return source.replace(/^Scene_SpaceInvader\.prototype\.updateEnemyMovement = function\(\) \{[\s\S]*?^\}/m, function(method) {
        return method
          .replace(/^([ \t]*)if \(this\._enemies\[i\]\.dead\) continue;/gm, '$1if (!this._enemies[i] || this._enemies[i].dead) continue;')
          .replace(/^([ \t]*)(this\._enemies\[j\]\.movingDown =)/gm, '$1if (!this._enemies[j]) continue;\n$1$2')
          .replace(/^(?:[ \t]*if\(!this\._player\) \{continue;\}\s*if\(!!this\._player\.dead\) \{break;\}\r?\n)?([ \t]*)(if \(this\._enemies\[i\]\.x < this\._player\.x\))/m,
            '$1if (!this._player) continue;\n$1if (this._player.dead) break;\n$1$2')
          .replace(/^([ \t]*)(var p = this\._player;)(?:\s*if\(!!this\._player\.dead\) \{break;\})?/m,
            '$1if (!this._player || this._player.dead) break;\n$1$2');
      });
    });
  });

  PMJS.plugins.interceptLoad('Omori Main Menu - Scene Skill', owner, function(next) {
    return next(function(source) {
      return source.replace(/^Scene_OmoMenuSkill\.prototype\.hideActorEquipWindow = function\(index\) \{[\s\S]*?^\};/m, function(method) {
        return method
          .replace('this._statusWindow._statusWindows[index].animateFace(false);',
            'this._statusWindow._statusWindows[index]?.animateFace(false);')
          .replace(/(var obj = this\._statusWindow\._statusWindows\[index\];\s*)(\/\/ Create Movement Data\s*var data = [^\r\n]+\s*\/\/ Start Move\s*this\.move\.startMove\(data\);)/,
            '$1if (obj) {\n      $2\n    }')
          .replace(/(var obj = this\._statusWindow\._statusWindows\[index\];)(\s*\/\/ Create Movement Data\s*var data = \{\s*obj: obj,)/,
            '$1\n    if (!obj) return;$2')
          .replace('this._statusWindow.select(index);',
            'var windows = this._statusWindow._statusWindows;\n    this._statusWindow.select(windows[index] ? index : windows.findIndex(Boolean));');
      });
    });
  });
})();
