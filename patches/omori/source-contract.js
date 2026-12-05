'use strict';
(function() {
  PMJS.omori=PMJS.omori || {};
  var identity;
  PMJS.omori.sourceIdentity=function() {
    if(identity)return identity;
    var mods=PMJS.omori.modSourceIdentity && PMJS.omori.modSourceIdentity();
    var hash=__pmjsBuiltinRequire('node:crypto').createHash('sha256');
    var Buffer=__pmjsBuiltinRequire('node:buffer').Buffer;
    function source(file){return Buffer.from(readGameBytes(file)).toString('utf8').replace(/\r\n/g,'\n');}
    hash.update(source('js/plugins.js'));
    $plugins.forEach(function(plugin){
      if(plugin.status)hash.update((mods && mods.pluginNames[plugin.name] || plugin.name)+'\0').update(source('js/plugins/'+plugin.name+'.js'));
    });
    if(mods)hash.update('\0modloader\0'+mods.digest);
    identity={digest:hash.digest('hex'),mods:mods};
    return identity;
  };
})();
