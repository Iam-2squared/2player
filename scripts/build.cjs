'use strict';
const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..'),out=path.join(root,'dist');
fs.rmSync(out,{recursive:true,force:true});
fs.cpSync(path.join(root,'public'),out,{recursive:true});
// Retired games are no longer published; keep historical source and ledger data.
for(const page of ['rocket.html','war.html','rooftop.html','submarine.html','trace.html','kabu.html']){
  fs.rmSync(path.join(out,page),{force:true});
}
console.log('Built active KUSO Game assets.');
