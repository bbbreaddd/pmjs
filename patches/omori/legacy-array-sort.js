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

      // V8 6.5 compares the preceding item to the item being inserted.
      for (var i = 1; i < length; i++) {
        var next = this[i], j = i - 1;
        for (; j >= 0; j--) {
          var previous = this[j];
          if (!(+compare(previous, next) > 0)) break;
          this[j + 1] = previous;
        }
        this[j + 1] = next;
      }
      return this;
    } }.sort
  });
})();
