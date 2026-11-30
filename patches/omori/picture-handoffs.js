'use strict';

(function() {
  var black = 'black_screen';
  var left = 'mari_window_left';
  var right = 'mari_window_right';
  var firstSlide = 'before_white_space_1';

  function show(id, name, x, y, scale, opacity) {
    return [231, [id, name, 0, 0, x, y, scale, scale, opacity, 0]];
  }

  function fade(id, opacity, duration, wait) {
    return [232, [id, 0, 0, 0, 0, 0, 100, 100, opacity, 0, duration, wait]];
  }

  function door(event, erase, cover, mask, leftX, exterior, mari) {
    var commands = [
      [-6, show(cover, black, 0, 0, 100, 0)],
      [-5, fade(cover, 255, 25, true)],
      [-3, show(mask, left, leftX, 0, 100, 255)],
      [-2, show(mask + 1, right, -30, 0, 100, 255)],
      [0, [235, [cover]]],
      [2, show(mask - 3, black, 0, 0, 100, 255)],
      [3, show(mask - 2, exterior, 0, 0, 100, 255)]
    ];
    var pictures = [black, left, right, exterior];
    if (mari) {
      commands.push([5, mari]);
      pictures.push(mari[1][1]);
    }
    return { event: event, index: erase, commands: commands, pictures: pictures };
  }

  function slide(event, index, cover, slideId, name, fadeOffset, duration) {
    return {
      event: event,
      index: index,
      commands: [
        [0, show(cover, black, 0, 0, 100, 255)],
        [fadeOffset, fade(cover, 0, duration, false)],
        [fadeOffset + 2, show(slideId, name, 0, 0, 100, 255)]
      ],
      pictures: [black, name]
    };
  }

  var doorHandoffs = {
    14: [door(114, 39, 15, 12, -30, 'fa_outside_day', show(11, 'mari_mannequin_day', 90, 0, 175, 255))],
    78: [door(10, 38, 65, 62, -20, 'fa_outside_night', show(61, 'mari_mannequin_night', 100, 45, 100, 255))],
    503: [door(2, 39, 15, 12, -30, 'bs_mari_parallax')]
  };
  var slideHandoffs = {
    80: [slide(24, 169, 30, 17, firstSlide, 2, 720)],
    999: [
      slide(1, 12, 5, 2, firstSlide, 1, 720),
      slide(1, 103, 5, 2, '00_Intro', 1, 240)
    ]
  };

  function shouldWait(interpreter, handoffs) {
    var candidates = handoffs[interpreter._mapId];
    if (!candidates) return false;
    var handoff = candidates.find(function(candidate) {
      return candidate.event === interpreter._eventId && candidate.index === interpreter._index;
    });
    if (!handoff || !handoff.commands.every(function(entry) {
      var command = interpreter._list[interpreter._index + entry[0]];
      var expected = entry[1][1];
      return command && command.indent === 0 && command.code === entry[1][0] &&
        command.parameters.length === expected.length && expected.every(function(parameter, index) {
          return command.parameters[index] === parameter;
        });
    })) return false;

    var bitmaps = handoff.pictures.map(function(name) { return ImageManager.loadPicture(name); });
    return bitmaps.some(function(bitmap) { return !bitmap.isReady() && !bitmap.isError(); });
  }

  PMJS.phases.on('afterPlugins', 'pmjs.omori.picture-handoffs', function() {
    var interpreter = Game_Interpreter.prototype;
    var showPicture = interpreter.command231;
    var erasePicture = interpreter.command235;
    interpreter.command231 = function() {
      if (shouldWait(this, slideHandoffs)) return false;
      return showPicture.apply(this, arguments);
    };
    interpreter.command235 = function() {
      if (shouldWait(this, doorHandoffs)) return false;
      return erasePicture.apply(this, arguments);
    };
  });
})();
