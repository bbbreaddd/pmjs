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
    var digest=hash.digest('hex');
    identity={digest:digest,mods:mods,reviewed:[
      '48c9f0905ec88a61d0650a12135dfaad95b5757315362f29a381eaf7c33e7d0a',
      '3fa40da1c03a6bc5ec8b5406c20e81de2235bd3700329d98815eda1bf8a4b6bd',
      '4ba742bff415f762939fc1aa61d93ed3a95de7fe2764de19e6a93cbf82fed489'
    ].includes(digest)};
    return identity;
  };
})();
