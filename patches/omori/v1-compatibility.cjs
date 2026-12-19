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
function matches(command, code, parameters) {
  return command?.code === code && JSON.stringify(command.parameters) === JSON.stringify(parameters);
}

function script(source) {
  return { code: 355, indent: 0, parameters: [source] };
}

function updateQuests(events) {
  const list = events[63]?.list;
  let changed = false;
  if (matches(list?.[557], 111, [0, 1546, 0]) && list[558]?.code === 355 && list[558].parameters[0].includes('LostBall')) {
    list[557].parameters = [12, '$gameSwitches.value(1546) || $gameActors.actor(2).isLearnedSkill(69)'];
    changed = true;
  }
  if (matches(list?.[607], 111, [10, 62, true]) &&
      [613, 614, 615].every(i => list[i]?.code === 355 && list[i].parameters[0].includes('Hector'))) {
    const incomplete = list.slice(613, 616).map(c => ({ ...c, indent: 3 }));
    list.splice(613, 3, { code: 111, indent: 2, parameters: [12,
      '![1,2,3,4].some(id => $gameActors.actor(id).isEquipped($dataArmors[62]))'] },
      ...incomplete, { code: 0, indent: 3, parameters: [] }, { code: 412, indent: 2, parameters: [] });
    changed = true;
  }
  return changed;
}

function updateLounge(events) {
  const list = events[384]?.list;
  if (list?.length !== 139 || !matches(list[137], 123, ['A', 1]) ||
      !matches(events[412]?.list?.[70], 122, [1089, 1089, 0, 3, 7, 0, 0])) return false;
  // The club interior is shared. The return map identifies the entrance.
  const entrance = '$gameVariables.value(1089)';
  const firstVisit = `[106, 194, 348, 433].includes(${entrance}) && !($gameSystem._clubLounges || []).includes(${entrance})`;
  list.splice(137, 0,
    { code: 111, indent: 0, parameters: [12, firstVisit] },
    { code: 355, indent: 1, parameters: [`
      for (const id of [1, 2, 3, 4]) $gameActors.actor(id).addParam(1, 5);
      $gameSystem._clubLounges = ($gameSystem._clubLounges || []).concat(${entrance});
    `] },
    { code: 101, indent: 1, parameters: ['', 0, 0, 2] },
    { code: 401, indent: 1, parameters: ['Everyone gained 5 JUICE!'] },
    { code: 117, indent: 1, parameters: [304] },
    { code: 0, indent: 1, parameters: [] },
    { code: 412, indent: 0, parameters: [] });
  return true;
}

function fixCommissions(events) {
  const list = events[2]?.pages?.[2]?.list;
  if (!list || !matches(list[135], 125, [1, 1, 1000])) return false;
  const prices = [22, 26, 30, 34, 38].map(index => list[index]?.parameters[4]);
  const checks = [84, 94, 104, 114, 124];
  if (!checks.every((index, i) => matches(list[index], 111, [1, 1001, 0, 2000 + i * 1000, 1]) &&
      Number.isInteger(prices[i]) && prices[i] > 0 &&
      matches(list[22 + 4 * i], 122, [1000, 1000, 0, 0, prices[i]]))) return false;
  checks.forEach((index, i) => { list[index].parameters[3] = prices[i]; });
  return true;
}

function fixHobbeez(events) {
  const pages = events[2]?.pages;
  const story = pages?.[2], cd = pages?.[3];
  if (pages?.length !== 4 || story.list.length !== 15 || story.trigger !== 3 || story.conditions.switch1Id !== 276 ||
      cd.conditions.switch1Id !== 1431 || !matches(story.list[13], 121, [276, 276, 1])) return false;
  story.list.splice(11, 0, { code: 121, indent: 0, parameters: [149, 149, 1] });
  pages.splice(2, 2, cd, story);
  return true;
}

function fixCrown(events) {
  const pages = events[55]?.pages;
  const condition = pages?.[1]?.conditions;
  if (condition?.switch1Id !== 1057 || !condition.selfSwitchValid || condition.selfSwitchCh !== 'A' || condition.switch2Valid ||
      !matches(pages[0].list[0], 117, [435]) || !matches(pages[1].list[0], 117, [439])) return false;
  condition.selfSwitchValid = false;
  condition.switch2Valid = true;
  condition.switch2Id = 421;
  return true;
}

function fixTutoring(events) {
  let changed = false;
  for (const [id, poster, started] of [[6, 125, 270], [8, 126, 269], [2, 125, 270], [11, 126, 269]]) {
    const pages = events[id]?.pages;
    const front = id === 6 || id === 8;
    if (pages?.length !== (front ? 7 : 6) || pages[3].conditions.switch2Id !== poster ||
        pages[1].list.length !== 6 || pages[3].list.length !== 33 ||
        pages[4].conditions.switch1Id === 1023 || pages.at(-1).conditions.switch1Id !== 1059) continue;
    // Reuse the existing knock and entry pages. A poster alone does not start a lesson.
    const knock = structuredClone(pages[1]), enter = structuredClone(pages[3]);
    Object.assign(knock.conditions, { switch1Valid: true, switch1Id: 1023, switch2Valid: false });
    Object.assign(enter.conditions, { switch1Id: started, switch2Valid: front, switch2Id: front ? 1023 : poster });
    pages.splice(4, 0, knock, enter);
    if (front) pages.at(-1).conditions.switch2Id = started;
    changed = true;
  }
  return changed;
}

function fixKitchen(events) {
  const list = events[24]?.pages?.[3]?.list;
  if (list?.length !== 205 || !matches(list[203], 118, ['end'])) return false;
  const ingredients = list.slice(183, 195);
  if (!ingredients.every((c, i) => matches(c, 126, [410 + i, 1, 0, 1]))) return false;
  for (const c of ingredients) c.parameters[3] = 99;
  list.splice(204, 0, ...ingredients.map(c => ({ ...c, indent: 0 })),
    { code: 121, indent: 0, parameters: [1665, 1665, 1] });
  return true;
}

function fixSweeping(events) {
  const input = events[78]?.pages?.[1]?.list?.[0];
  if (!matches(input, 111, [11, 'cancel'])) return false;
  input.parameters = [12, '!$gameMessage.isBusy() && Input.isTriggered("cancel")'];
  return true;
}

function fixShopMovement(events) {
  const list = events[42]?.pages?.[1]?.list;
  const route = list?.[3]?.parameters?.[1];
  if (events[42]?.name !== 'KelsDad2D' || list?.length !== 7 || list[3].code !== 205 || list[3].parameters[0] !== -1 ||
      route?.list?.map(c => c.code).join() !== '22,12,0') return false;
  const detour = { ...route, list: [4, 2, 0].map(code => ({ code })) };
  const original = list.splice(3, 3).map(c => ({ ...c, indent: 1 }));
  list.splice(3, 0, { code: 111, indent: 0, parameters: [12, '$gamePlayer.pos(11, 9)'] },
    { code: 205, indent: 1, parameters: [-1, detour] }, { code: 0, indent: 1, parameters: [] },
    { code: 411, indent: 0, parameters: [] }, ...original,
    { code: 0, indent: 1, parameters: [] }, { code: 412, indent: 0, parameters: [] });
  return true;
}

function fixBreakTime(events) {
  const list = events[41]?.pages?.[0]?.list;
  if (events[23]?.name !== 'GINO2D-S' || list?.[3]?.code !== 205 ||
      !matches(list[130], 356, ['CAM PLAYER 300'])) return false;
  list.splice(130, 0, script(`if (this._restoreAisle) {
    const npc = $gameMap.event(23);
    npc.locate(11, 7);
    npc.setDirection(this._restoreAisle);
    delete this._restoreAisle;
  }`));
  list.splice(3, 0, script(`if ($gameMap.event(23).pos(11, 7)) {
    const npc = $gameMap.event(23);
    this._restoreAisle = npc.direction();
    npc.locate(16, 6);
    npc.setDirection(8);
  }`));
  return true;
}

function fixBed(events) {
  const condition = events[27]?.pages?.[14]?.list?.[11];
  if (!matches(condition, 111, [9, 61, true])) return false;
  condition.parameters = [12, '$gameActors.actor(8).isEquipped($dataWeapons[61])'];
  return true;
}

function tag(enabled) {
  return { code: 121, indent: 0, parameters: [5, 5, enabled ? 0 : 1] };
}

function fixThornPuzzle(events) {
  const pages = events[5]?.pages;
  const start = pages?.[0]?.list, finish = pages?.[2]?.list;
  if (!matches(start?.[55], 118, ['end']) || !matches(start[56], 122, [1001, 1001, 0, 0, 0]) ||
      !matches(finish?.[10], 129, [1, 0, false])) return false;
  start.splice(56, 0, tag(false));
  finish.splice(10, 0, tag(true));
  return true;
}

function fixSpiderForest(events) {
  const entry = events[1]?.pages?.[0]?.list, scene = events[7]?.pages?.[3]?.list;
  if (entry?.[0]?.parameters[1] !== 'fear_spiders_effect' || !matches(scene?.[23], 121, [4, 4, 0]) ||
      !matches(scene[24], 121, [5, 5, 0])) return false;
  entry.unshift({ code: 121, indent: 0, parameters: [4, 4, 1] }, tag(false));
  scene[24] = tag(false);
  return true;
}

function fixCatRoom(events) {
  const list = events[3]?.pages?.[1]?.list;
  if (![9, 4, 5].every((id, i) => matches(list?.[48 + i], 121, [id, id, 0])) ||
      !matches(list[51], 230, [12])) return false;
  list.splice(48, 3);
  return true;
}

const overworldFixes = {
  'data/Map014.json': fixSweeping,
  'data/Map022.json': fixTutoring,
  'data/Map059.json': fixShopMovement,
  'data/Map067.json': fixBreakTime,
  'data/Map068.json': fixHobbeez,
  'data/Map078.json': fixBed,
  'data/Map179.json': fixKitchen,
  'data/Map183.json': fixCrown,
  'data/Map238.json': fixThornPuzzle,
  'data/Map451.json': fixCatRoom,
  'data/Map459.json': fixSpiderForest,
  'data/Map499.json': fixCommissions
};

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
function restoreEncounterPages(troops) {
  let changed = false;
  for (const [id, pageIndex] of [[425, 0], [602, 0], [538, 1]]) {
    const list = troops[id]?.pages?.[pageIndex]?.list;
    if (list?.length !== (id === 602 ? 3 : 2) || list[0].code !== 223 ||
        JSON.stringify(list[0].parameters) !== '[[0,0,0,0],8,false]' || list.at(-1).code !== 0) continue;
    if (id === 602 && (list[1].code !== 313 || JSON.stringify(list[1].parameters) !== '[0,1,0,3]')) continue;
    if (id === 538) {
      list.splice(1, 0, { code: 222, indent: 0, parameters: [] });
    } else {
      list.splice(-1, 0, ...[157, 158].map(state => ({ code: 333, indent: 0, parameters: [0, 0, state] })));
    }
    changed = true;
  }

  const something = troops[445]?.pages?.[6]?.list;
  const remove = something?.[16];
  if (remove?.code === 355 && remove.indent === 2 && remove.parameters?.[0] === '$gameActors.actor(8).unequipSkill(2, 198)' &&
      something[17]?.code === 122) {
    something.splice(16, 1, ...[2, 3, 4, 5].map(slot => ({
      code: slot === 5 ? 655 : 355, indent: 2, parameters: [`$gameActors.actor(8).unequipSkill(${slot})`]
    })));
    changed = true;
  }

  const pages = troops[547]?.pages;
  const ending = pages?.[4], conditions = ending?.conditions;
  if (pages?.length === 5 && conditions?.turnEnding && conditions.enemyValid && conditions.enemyIndex === 0 &&
      conditions.enemyHp === 1 && ending.list?.length === 3 && ending.list[0].code === 230 &&
      ending.list[0].parameters?.[0] === 45 && ending.list[1].code === 221 && ending.list[2].code === 0) {
    pages.pop();
    changed = true;
  }
  return changed;
}

const battlePaths = ['data/Skills.json', 'data/Items.json', 'data/Armors.json', 'data/States.json', 'data/Classes.json'];

function restoreBattleBalance(files, outputs) {
  const tables = battlePaths.map(name =>
    files.exists(name) ? JSON.parse(files.read(name)) : null);
  const [skills, items, armors, states, classes] = tables;
  const changed = new Set();
  for (const [id, damage] of [[53, 300], [54, 600], [55, 1000]]) {
    const skill = skills?.[id];
    if (skill?.name !== 'RELEASE ENERGY DAMAGE ' + (id - 52) || skill.damage?.formula !== String(damage) ||
        !skill.note?.startsWith('\n<HideInMenu>') || /<damage formula>/i.test(skill.note)) continue;
    skill.note = '<damage formula>\nvalue = target.name() === "SPACE EX-HUSBAND" && ' +
      '!target.isAnyEmotionAffected() ? 0 : ' + damage + '\n</damage formula>\n' + skill.note;
    changed.add(skills);
  }

  function replaceNote(table, id, name, before, after) {
    const row = table?.[id];
    if (row?.name !== name || !row.note?.includes(before) || row.note.includes(after)) return;
    row.note = row.note.replace(before, after);
    changed.add(table);
  }
  replaceNote(skills, 73, 'LAST RESORT', 'user.startDamagePopup();\nuser.clearResult();',
    'user.startDamagePopup();\nuser.refresh()\nuser.clearResult();');
  replaceNote(skills, 375, 'SCARE', '<finish action>\nimmortal: targets, false\nanimation 195: user\nwait: 90\n</finish action>',
    '<whole action>\nanimation 195: user\nwait: 90\n</whole action>');
  replaceNote(states, 1, 'UNCONSCIOUS', 'target.removeStateCategoryAll("AFRAID")\nSceneManager.',
    'target.removeStateCategoryAll("AFRAID")\n$gameParty.refreshMembers()\nSceneManager.');
  replaceNote(states, 42, 'MINION BARRIER', '      ally.startDamagePopup();',
    '      ally.result().missed = false\n      ally.startDamagePopup();');

  const strike = skills?.[37];
  if (strike?.name === 'FINAL STRIKE' && strike.damage?.formula === 'a.atk * 3') {
    strike.damage.formula = 'a.atk * (' +
      'a.isStateAffected(6) || a.isStateAffected(10) || a.isStateAffected(14) ? 4 : ' +
      'a.isStateAffected(7) || a.isStateAffected(11) || a.isStateAffected(15) ? 5 : ' +
      'a.isStateAffected(8) || a.isStateAffected(12) || a.isStateAffected(16) ? 6 : 3) - b.def';
    strike.description = 'Strikes all foes. Higher EMOTION stages increase damage.\nCost: 50';
    changed.add(skills);
  }

  const bread = armors?.[17], jam = items?.[89];
  if (bread?.name === 'BREADPHONES' && bread.params?.[0] === 50 && bread.params[3] === 0 &&
      bread.note === '<IconIndex:49>' && jam?.name === 'LIFE JAM' && jam.damage?.formula === 'b.mhp * .5' &&
      jam.note?.includes('value = b.mhp * .5') && states?.[198]?.name === '' && states[198].note === '' &&
      states[199]?.name === '' && states[199].note === '') {
    bread.params[0] = 10;
    bread.params[3] = 5;
    bread.note += '\n<Passive State: 199>';
    bread.description = 'HEART +10, DEF +5<br>\nLIFE JAM restores full HEART in battle.';
    states[198].name = 'BREADPHONES';
    states[199].name = 'BREADPHONES AURA';
    states[199].note = '<Ally Aura: 198>\n<Custom Passive Condition>\ncondition = $gameParty.inBattle();\n</Custom Passive Condition>';
    jam.damage.formula = 'b.isStateAffected(198) ? b.mhp : b.mhp * .5';
    jam.note = jam.note.replace('value = b.mhp * .5', 'value = target.isStateAffected(198) ? b.mhp : b.mhp * .5');
    changed.add(armors);
    changed.add(states);
    changed.add(items);
  }

  for (const [id, name, juice, rate, flat, percent] of [
    [68, 'PRUNE JUICE', 30, 0, -30, 0.3],
    [69, 'ROTTEN MILK', 10, -0.5, 0, 0.5]
  ]) {
    const item = items?.[id], effect = item?.effects?.[0];
    if (item?.name !== name || item.damage?.formula !== String(juice) || item.effects?.length !== 1 ||
        effect?.code !== 11 || effect.value1 !== rate || effect.value2 !== flat) continue;
    item.effects = [];
    item.damage.formula = `b.gainHp(-Math.floor(b.hp * ${percent}));${juice}`;
    changed.add(items);
  }

  const eye = armors?.[78], band = armors?.[121];
  const heart = eye?.traits?.find(trait => trait.code === 21 && trait.dataId === 0);
  if (eye?.name === "ABBI'S EYE" && heart?.value === 0.01) {
    heart.value = 0.1;
    changed.add(armors);
  }
  if (band?.name === 'GLADIOLUS HAIRBAND' && band.params?.[7] === 5) {
    band.params[7] = 10;
    changed.add(armors);
  }
  const kel = classes?.[3], hp = kel?.params?.[0];
  if (kel?.name === 'KEL' && hp?.[1] === 33 && hp[49] === 292 && hp[50] === 300) {
    for (let level = 1; level < 50; level++) hp[level] += 4;
    changed.add(classes);
  }
  for (const [index, table] of tables.entries()) {
    if (changed.has(table)) outputs.set(battlePaths[index], Buffer.from(JSON.stringify(table)));
  }
  return changed.size > 0;
}

const dataBackportKeys = ['battleBalance', 'encounterPages', 'sleepingCharacters', 'summoningCircleGuard', 'generalOptionsSchema', 'tiledMapMetadata',
  'questTracker', 'clubSandwich', 'overworldMaps', 'picnicCameraReset', 'omoriCutMenuGuard', 'minecartMenuGuard', 'fearFadeWaitGuard'];
function asciiLower(name) {
  return String(name).replace(/[A-Z]/g, letter => letter.toLowerCase());
}
const watchedPaths = [
  ...battlePaths,
  ...Object.keys(overworldFixes),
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
  if (restoreBattleBalance(files, outputs)) backports.battleBalance = true;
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

  for (const [name, fix] of Object.entries(overworldFixes)) {
    if (!files.exists(name)) continue;
    const map = JSON.parse(files.read(name));
    if (map.events && fix(map.events)) {
      outputs.set(name, Buffer.from(JSON.stringify(map)));
      backports.overworldMaps = true;
    }
  }

  if (files.exists(commonEventsPath)) {
    const events = JSON.parse(files.read(commonEventsPath));
    if (updateQuests(events)) backports.questTracker = true;
    if (updateLounge(events)) backports.clubSandwich = true;
    const picnic = restorePicnicCamera(events);
    const cut = restoreOmoriCutMenu(picnic || events);
    if (picnic) backports.picnicCameraReset = true;
    if (cut) backports.omoriCutMenuGuard = true;
    if (cut || picnic || backports.questTracker || backports.clubSandwich) {
      outputs.set(commonEventsPath, Buffer.from(JSON.stringify(cut || picnic || events)));
    }
  }

  if (minecartPaths.every(name => files.exists(name))) {
    const maps = restoreMinecartMenu(minecartPaths.map(name => JSON.parse(files.read(name))));
    if (maps) {
      minecartPaths.forEach((name, index) => outputs.set(name, Buffer.from(JSON.stringify(maps[index]))));
      backports.minecartMenuGuard = true;
    }
  }
  if (files.exists(troopsPath)) {
    const troops = JSON.parse(files.read(troopsPath));
    if (restoreEncounterPages(troops)) backports.encounterPages = true;
    const fear = restoreFearFadeWait(troops);
    if (fear) backports.fearFadeWaitGuard = true;
    if (fear || backports.encounterPages) outputs.set(troopsPath, Buffer.from(JSON.stringify(fear || troops)));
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
