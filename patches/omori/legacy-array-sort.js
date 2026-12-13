;(function() {
  'use strict';

  var nativeSort = Array.prototype.sort;
  var isArray = Array.isArray;
  var isProxy = __pmjsBuiltinRequire('node:util').types.isProxy;
  var getOwn = Object.getOwnPropertyDescriptor;
  var apply = Reflect.apply;

  Object.defineProperty(Array.prototype, 'sort', {
    value: { sort(compare) {
      if (typeof compare !== 'function' || !isArray(this) || isProxy(this) || this.length > 10)
        return apply(nativeSort, this, arguments);
      var length = this.length;
      for (var index = 0; index < length; index++) {
        var entry = getOwn(this, index);
        if (!entry || !entry.writable || entry.value === undefined)
          return apply(nativeSort, this, arguments);
      }

      insertionSort(this, 0, length, compare);
      return this;
    } }.sort
  });
  function insertionSort(items, start, end, compare) {
    for (var i = start + 1; i < end; i++) {
      var next = items[i], j = i - 1;
      for (; j >= start; j--) {
        var previous = items[j];
        if (!(+compare(previous, next) > 0)) break;
        items[j + 1] = previous;
      }
      items[j + 1] = next;
    }
  }

  function sortElevenBattlers(items, compare) {
    // V8 6.5 partitions eleven elements once around the median candidate.
    var first = items[0], pivot = items[10], last = items[5];
    if (compare(first, pivot) > 0) [first, pivot] = [pivot, first];
    if (compare(first, last) >= 0) [first, pivot, last] = [last, first, pivot];
    else if (compare(pivot, last) > 0) [pivot, last] = [last, pivot];
    items[0] = first;
    items[10] = last;
    items[5] = items[1];
    items[1] = pivot;

    var low = 1, high = 10;
    for (var index = 2; index < high; index++) {
      var item = items[index];
      var order = compare(item, pivot);
      if (order > 0) {
        do {
          high--;
          if (high === index) break;
          order = compare(items[high], pivot);
        } while (order > 0);
        if (high === index) break;
        items[index] = items[high];
        items[high] = item;
      }
      if (order < 0) {
        var lower = items[index];
        items[index] = items[low];
        items[low++] = lower;
      }
    }
    insertionSort(items, 0, low, compare);
    insertionSort(items, high, 11, compare);
  }

  if (typeof PMJS !== 'undefined') {
    PMJS.phases.on('afterGuestPlugins', 'port.omori.legacy-battle-order', function() {
      if (typeof BattleManager === 'undefined' ||
          !PMJS.methods.matchesSource(BattleManager.makeActionOrders, '02ebd6d5da1c209ec2972e9cd6a5f27f5bdabbf9825d9c2e1cefae36b1394c35')) return;
      BattleManager.makeActionOrders = function() {
        var battlers = [];
        if (!this._surprise) battlers = battlers.concat($gameParty.members());
        if (!this._preemptive) battlers = battlers.concat($gameTroop.members());
        battlers.forEach(function(battler) { battler.makeSpeed(); });
        var compare = function(a, b) { return b.speed() - a.speed(); };
        if (battlers.length === 11) sortElevenBattlers(battlers, compare);
        else battlers.sort(compare);
        this._actionBattlers = battlers;
      };
    });
  }
})();
