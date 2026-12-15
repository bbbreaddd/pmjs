'use strict';
const sheetName = '$DW_SleepingChars';
const beds = [
  { id: 78, x: 14, y: 16, row: 3, delay: 60, message: 420 },
  { id: 80, x: 14, y: 19, row: 1, delay: 62, message: 423 },
  { id: 81, x: 16, y: 19, row: 0, delay: 66, message: 425 },
  { id: 82, x: 18, y: 19, row: 2, delay: 52, message: 421 }
];
const tiles = [[14, 16, 158], [14, 17, 174], [14, 19, 121], [14, 20, 137],
  [16, 19, 155], [16, 20, 171], [18, 19, 122], [18, 20, 138]];
function page(bed, selfSwitch, message, nextSwitch) {
  const commands = [{ code: 356, indent: 0, parameters: ['ShowMessage black_space_rev.message_' + message] }];
  if (nextSwitch) commands.push({ code: 123, indent: 0, parameters: [nextSwitch, 0] });
  commands.push({ code: 0, indent: 0, parameters: [] });
  return {
    conditions: { actorId: 1, actorValid: false, itemId: 1, itemValid: false,
      selfSwitchCh: selfSwitch || 'A', selfSwitchValid: !!selfSwitch, switch1Id: 1,
      switch1Valid: false, switch2Id: 1, switch2Valid: false, variableId: 1, variableValid: false, variableValue: 0 },
    directionFix: bed.id !== 81 && !selfSwitch,
    image: { tileId: 0, characterName: sheetName, direction: 2 + bed.row * 2, pattern: 0, characterIndex: 0 },
    list: commands, moveFrequency: 3,
    moveRoute: { list: [
      { code: 45, parameters: ['this.setCustomFrameXY(0,' + bed.row + ');'], indent: null },
      { code: 15, parameters: [bed.delay], indent: null },
      { code: 45, parameters: ['this.setCustomFrameXY(1,' + bed.row + ');'], indent: null },
      { code: 15, parameters: [bed.delay], indent: null }, { code: 0, parameters: [] }
    ], repeat: true, skippable: false, wait: false },
    moveSpeed: 3, moveType: 3, priorityType: 0, stepAnime: false, through: false, trigger: 0, walkAnime: bed.id === 81 || !!selfSwitch
  };
}
function restoreBedroom(map, tiled) {
  const set = tiled.tilesets?.find(set => set.source?.toLowerCase() === 'dw_neighbors_room.json');
  const layers = tiled.layers?.filter(layer => layer.name === 'GROUND - IV' && layer.type === 'tilelayer');
  if (map.width !== 33 || map.height !== 55 || tiled.width !== 33 || tiled.height !== 55 ||
      !Array.isArray(map.events) || beds.some(bed => map.events[bed.id] != null) || !set || layers?.length !== 1 ||
      layers[0].data?.length !== 33 * 55 || tiles.some(([x, y, index]) => layers[0].data[y * 33 + x] !== set.firstgid + index)) return null;
  map = JSON.parse(JSON.stringify(map)); tiled = JSON.parse(JSON.stringify(tiled));
  const ground = tiled.layers.find(layer => layer.name === 'GROUND - IV' && layer.type === 'tilelayer');
  for (const [x, y] of tiles) ground.data[y * 33 + x] = 0;
  for (const bed of beds) {
    const pages = [page(bed, null, bed.message, bed.id === 82 ? 'A' : null)];
    if (bed.id === 82) pages.push(page(bed, 'A', 422, 'B'), page(bed, 'B', 421, null));
    map.events[bed.id] = { id: bed.id, name: 'EV' + String(bed.id).padStart(3, '0'),
      note: '<Sprite Offset Y: +38>', pages, x: bed.x, y: bed.y };
  }
  return { map, tiled };
}
function makeSheet(native, bytes) {
  const image = native.images.loadBytes(bytes, true);
  let canvas;
  try {
    if (image.width !== 512 || image.height !== 512) throw new Error('unexpected OMORI bedroom tileset dimensions');
    canvas = native.canvas.create(96, 256);
    for (let row = 0; row < 4; row++) {
      native.canvas.drawImage(canvas.handle, image.handle, 256 + row * 32, 224, 32, 64, 0, row * 64, 32, 64, 1, false);
      native.canvas.drawImage(canvas.handle, image.handle, 352 + row * 32, 288, 32, 64, 32, row * 64, 32, 64, 1, false);
    }
    return Buffer.from(native.canvas.encodePng(canvas.handle));
  } finally {
    if (canvas) native.canvas.release(canvas.handle);
    native.images.release(image.handle);
  }
}
function restoreSummoningCircle(map) {
  const list = map.events?.[10]?.pages?.[6]?.list;
  if (map.width !== 32 || map.height !== 53 || list?.length !== 61 ||
      list[0]?.code !== 356 || list[0].parameters?.[0] !== 'AddChoice XX_GENERAL.message_4 Label1' ||
      list[57]?.code !== 118 || list[57].parameters?.[0] !== 'Label2' ||
      list[59]?.code !== 356 || list[59].parameters?.[0] !== 'ShowMessage dreamworld_extras_doomtomb.message_512' ||
      list[60]?.code !== 0) return null;
  map = JSON.parse(JSON.stringify(map));
  const command = (code, indent, parameters) => ({ code, indent, parameters });
  const route = [
    { code: 45, parameters: ['Fuku_Plugins.EventTremble.start(this._eventId,1,1);'], indent: null },
    { code: 15, parameters: [30], indent: null },
    { code: 45, parameters: ['Fuku_Plugins.EventTremble.stop(this._eventId)'], indent: null }
  ];
  map.events[10].pages[6].list = [
    command(111, 0, [1, 111, 0, 1, 1]),
    command(356, 1, ['StopEventMovement']),
    command(205, 1, [0, { list: [...route, { code: 0 }], repeat: false, skippable: false, wait: false }]),
    ...route.map(step => command(505, 1, [step])),
    command(356, 1, ['ShowMessage XX_MELON.message_184']),
    command(356, 1, ['AllowEventMovement']),
    command(119, 1, ['end']), command(0, 1, []), command(412, 0, []),
    ...map.events[10].pages[6].list.slice(0, -1), command(118, 0, ['end']), command(0, 0, [])
  ];
  return map;
}
function restoreGeneralOptions(system) {
  const general = system.plugins?.optionsMenu?.general;
  const expected = ['screenResolution', 'fullScreen', 'gamepadTips', 'battleLogSpeed', 'alwaysDash'];
  if (!general || JSON.stringify(Object.keys(general)) !== JSON.stringify(expected)) return null;
  system = JSON.parse(JSON.stringify(system));
  const options = {};
  for (const key of expected) {
    if (key === 'battleLogSpeed') options.textSkip = {
      text: 'TEXT SKIP', options: ['ON', 'OFF'],
      help: 'Fast-forward text by pressing or holding CONFIRM or CANCEL.', boolIndex: true, spacing: 80
    };
    options[key] = system.plugins.optionsMenu.general[key];
  }
  system.plugins.optionsMenu.general = options;
  system.plugins.optionsMenu.buttonHints = Object.assign({ confirm: 'CONFIRM', cancel: 'CANCEL' }, system.plugins.optionsMenu.buttonHints);
  return system;
}
function restoreTiledMetadata(text) {
  const restored = text.replace(/^(\s*"tiledversion"\s*:\s*"1\.0\.3)(,\r?\n)/m, '$1"$2');
  if (restored === text) return null;
  try { JSON.parse(restored); } catch { return null; }
  return restored;
}
const commonEventsPath = 'data/CommonEvents.json';
function restorePicnicCamera(events) {
  const event = events?.[399];
  const list = event?.list;
  if (event?.id !== 399 || list?.[0]?.code !== 122 || list[0].parameters?.[0] !== 1087 ||
      list[3]?.code !== 356 || list[3].parameters?.[0] !== 'StopEventMovement') return null;
  const exit = list.findIndex(command => command.code === 111 && command.indent === 0 &&
    command.parameters?.[0] === 0 && command.parameters[1] === 1140 && command.parameters[2] === 0);
  if (exit < 0 || list[exit + 2]?.code !== 115 ||
      !list.slice(exit + 3).some(command => command.code === 117 && command.indent === 0 && command.parameters?.[0] === 382) ||
      list.some(command => command.code === 121 && command.parameters?.[0] <= 1140 && command.parameters[1] >= 1140)) return null;

  const restored = events.slice();
  restored[399] = { ...event, list: [...list.slice(0, 3), { code: 121, indent: 0, parameters: [1140, 1140, 1] }, ...list.slice(3)] };
  return restored;
}
function restoreOmoriCutMenu(events) {
  const event = events?.[101];
  const list = event?.list;
  if (event?.id !== 101 || list?.length !== 45 || list[20]?.parameters?.[0] !== 'this.forceOmoriCut(idA);' ||
      list[41]?.code !== 356 || list[41].parameters?.[0] !== 'AllowPlayerMovement' ||
      list.some(command => command.code === 135 || command.code === 115)) return null;

  const restored = events.slice();
  restored[101] = { ...event, list: [
    ...list.slice(0, 4), { code: 135, indent: 0, parameters: [0] },
    ...list.slice(4, 41), { code: 135, indent: 0, parameters: [1] },
    ...list.slice(41)
  ] };
  return restored;
}
const minecartPaths = ['data/Map158.json', 'data/Map160.json', 'data/Map164.json'];
function restoreMinecartMenu([north, south, destination]) {
  const northReturn = north.events?.[6]?.pages?.[1]?.list;
  const southReturn = south.events?.[6]?.pages?.[1]?.list;
  const departure = destination.events?.[12]?.pages?.[0]?.list;
  const returnToDestination = destination.events?.[12]?.pages?.[1]?.list;
  if (northReturn?.length !== 71 || southReturn?.length !== 79 ||
      departure?.length !== 31 || returnToDestination?.length !== 25 ||
      ![north, south].every(map => map.events?.[5]?.pages?.[1]?.list?.some(command =>
        command.code === 356 && command.parameters?.[0] === 'CallEvent 6, Page 2')) ||
      ![northReturn, southReturn].every(list => list.at(-2)?.code === 122 &&
        list.at(-2).parameters?.join(',') === '1025,1025,0,0,0' && list.at(-1)?.code === 0) ||
      departure[0]?.code !== 356 || departure[0].parameters?.[0] !== 'StopEventMovement' ||
      departure[29]?.parameters?.[0] !== 'CallEvent 1, Page 2' ||
      returnToDestination[22]?.code !== 356 || returnToDestination[22].parameters?.[0] !== 'AllowEventMovement' ||
      returnToDestination[23]?.code !== 123 ||
      [northReturn, southReturn, departure, returnToDestination].some(list =>
        list.some(command => command.code === 135 || command.code === 115))) return null;

  const [northMap, southMap, destinationMap] = structuredClone([north, south, destination]);
  const enable = { code: 135, indent: 0, parameters: [1] };
  northMap.events[6].pages[1].list.splice(-1, 0, enable);
  southMap.events[6].pages[1].list.splice(-1, 0, enable);
  destinationMap.events[12].pages[0].list.unshift({ code: 135, indent: 0, parameters: [0] });
  destinationMap.events[12].pages[1].list.splice(23, 0, enable);
  return [northMap, southMap, destinationMap];
}
const troopsPath = 'data/Troops.json';
function restoreFearFadeWait(troops) {
  const restored = troops.slice();
  for (const [id, pageIndex, commandIndex] of [[441, 4, 6], [444, 0, 62]]) {
    const troop = troops[id];
    const page = troop?.pages?.[pageIndex];
    const condition = page?.list?.[commandIndex];
    const wait = page?.list?.[commandIndex + 1];
    if (condition?.code !== 111 || condition.indent !== 1 || condition.parameters?.[0] !== 12 ||
        condition.parameters[1] !== '!!AudioManager._bgmBuffer' || wait?.code !== 356 || wait.indent !== 2 ||
        wait.parameters?.[0] !== 'Wait for Condition AudioManager._bgmBuffer._gainNode.gain.value <= 0') continue;
    const gain = 'AudioManager._bgmBuffer?._gainNode?.gain';
    const list = page.list.slice();
    list[commandIndex] = { ...condition, parameters: [12, '!!' + gain] };
    list[commandIndex + 1] = { ...wait, parameters: ['Wait for Condition (' + gain + '?.value ?? 0) <= 0'] };
    const pages = troop.pages.slice();
    pages[pageIndex] = { ...page, list };
    restored[id] = { ...troop, pages };
  }
  return restored[441] !== troops[441] || restored[444] !== troops[444] ? restored : null;
}
const dataBackportKeys = ['sleepingCharacters', 'summoningCircleGuard', 'generalOptionsSchema', 'tiledMapMetadata',
  'picnicCameraReset', 'omoriCutMenuGuard', 'minecartMenuGuard', 'fearFadeWaitGuard'];
function asciiLower(name) {
  return String(name).replace(/[A-Z]/g, letter => letter.toLowerCase());
}
const watchedPaths = [
  commonEventsPath,
  ...minecartPaths,
  troopsPath,
  'data/Map343.json',
  'data/Map466.json',
  'maps/map466.json',
  'maps/map288.json',
  'img/characters/' + sheetName + '.png',
  'img/tilesets/DW_NeighborsRoom.png',
  'languages/en/System.yaml'
];
const watchedKeys = new Set(watchedPaths.map(asciiLower));
const sixGeneralOptions = ['screenResolution', 'fullScreen', 'gamepadTips', 'textSkip', 'battleLogSpeed', 'alwaysDash'];
function hasCompatibleGeneralOptions(system) {
  const general = system?.plugins?.optionsMenu?.general;
  return !!general && JSON.stringify(Object.keys(general)) === JSON.stringify(sixGeneralOptions);
}
function tiledMetadata(files) {
  const name = 'maps/map288.json';
  if (!files.exists(name)) return null;
  const restored = restoreTiledMetadata(files.read(name).toString('utf8'));
  return restored ? [name, Buffer.from(restored)] : null;
}
function evaluate({ native, files }) {
  const backports = {};
  const outputs = new Map();
  const tiled = tiledMetadata(files);
  if (tiled) {
    outputs.set(...tiled);
    backports.tiledMapMetadata = true;
  }
  const sheet = 'img/characters/' + sheetName + '.png';
  const data = 'data/Map466.json', map = 'maps/map466.json', atlas = 'img/tilesets/DW_NeighborsRoom.png';
  const hasSheet = files.exists(sheet), hasAtlas = files.exists(atlas);
  let bedroom, mapData;
  if (files.exists(data)) mapData = JSON.parse(files.read(data));
  if (mapData && files.exists(map) && (hasSheet || hasAtlas)) {
    bedroom = restoreBedroom(mapData, JSON.parse(files.read(map)));
  }
  const needsSheet = !hasSheet && hasAtlas && (bedroom || mapData?.events?.some(event =>
    event?.pages?.some(page => page.image?.characterName === sheetName)));
  if (bedroom) {
    outputs.set(data, Buffer.from(JSON.stringify(bedroom.map)));
    outputs.set(map, Buffer.from(JSON.stringify(bedroom.tiled)));
  }
  if (needsSheet) outputs.set(sheet, makeSheet(native, files.read(atlas)));
  if (bedroom || needsSheet) backports.sleepingCharacters = true;

  const circlePath = 'data/Map343.json';
  const circle = files.exists(circlePath) ? restoreSummoningCircle(JSON.parse(files.read(circlePath))) : null;
  if (circle) {
    outputs.set(circlePath, Buffer.from(JSON.stringify(circle)));
    backports.summoningCircleGuard = true;
  }

  if (files.exists(commonEventsPath)) {
    const events = JSON.parse(files.read(commonEventsPath));
    const picnic = restorePicnicCamera(events);
    const cut = restoreOmoriCutMenu(picnic || events);
    if (picnic) backports.picnicCameraReset = true;
    if (cut) backports.omoriCutMenuGuard = true;
    if (cut || picnic) outputs.set(commonEventsPath, Buffer.from(JSON.stringify(cut || picnic)));
  }

  if (minecartPaths.every(name => files.exists(name))) {
    const maps = restoreMinecartMenu(minecartPaths.map(name => JSON.parse(files.read(name))));
    if (maps) {
      minecartPaths.forEach((name, index) => outputs.set(name, Buffer.from(JSON.stringify(maps[index]))));
      backports.minecartMenuGuard = true;
    }
  }
  if (files.exists(troopsPath)) {
    const troops = restoreFearFadeWait(JSON.parse(files.read(troopsPath)));
    if (troops) {
      outputs.set(troopsPath, Buffer.from(JSON.stringify(troops)));
      backports.fearFadeWaitGuard = true;
    }
  }

  const systemPath = 'languages/en/System.yaml';
  if (files.exists(systemPath) && native.fs?.exists?.('js/libs/js-yaml-master/index.js') &&
      typeof native.fs?.resolvePath === 'function') {
    const yaml = require(native.fs.resolvePath('js/libs/js-yaml-master/index.js'));
    const parsed = yaml.safeLoad(files.read(systemPath).toString('utf8'));
    const system = restoreGeneralOptions(parsed);
    if (system) {
      outputs.set(systemPath, Buffer.from(yaml.dump(system)));
      backports.generalOptionsSchema = true;
    } else if (hasCompatibleGeneralOptions(parsed)) {
      backports.generalOptionsSchema = true;
    }
  }
  return { files: outputs, backports };
}
function applyDataBackports(native, backports) {
  const next = { ...(native.runtime.omoriBackports || {}) };
  for (const key of dataBackportKeys) delete next[key];
  Object.assign(next, backports);
  native.runtime.omoriBackports = next;
}
function prepare({ native, files }) {
  const evaluated = evaluate({ native, files });
  if (!evaluated.files.size) {
    applyDataBackports(native, evaluated.backports);
    return null;
  }
  const output = files.createLayer('omori-v1');
  try {
    for (const [name, bytes] of evaluated.files) output.write(name, bytes);
    const result = output.finish();
    applyDataBackports(native, evaluated.backports);
    return result;
  } finally { output.dispose(); }
}
module.exports = {
  prepare,
  evaluate,
  applyDataBackports,
  restoreBedroom,
  restoreSummoningCircle,
  restoreGeneralOptions,
  restoreTiledMetadata, tiledMetadata,
  watchedPaths,
  watchedKeys
};
