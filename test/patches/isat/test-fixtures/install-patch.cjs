'use strict';

const { runModule } = require('../../../helpers/runtime-context.cjs');

module.exports = function installPatch(context, name) {
  runModule(context, 'patches/isat/' + name + '.js');
  context.pmjsInitializeRpgMakerPlugins(() => {});
  context.PMJS.phases.emit('beforeBoot');
  context.PMJS.optimizations.finalize();
};
