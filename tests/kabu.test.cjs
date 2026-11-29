'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{createServer}=require('../scripts/dev.cjs'),{HttpError}=require('../server/errors.cjs'),{requestUrl}=require('../server/router.cjs');
test('market API uses authenticated actor, strict owner/quantity/request ID and fixed actions',async t=>{
 const member={id:'11111111-1111-4111-8111-111111111111',name:'A'},token='R'.repeat(43),requests=[],config={test:true,origins:[],cookieSecret:'c'.repeat(40),sessionCookie:'two_player_session',attemptCookie:'two_player_attempt'};
 const server=createServer({getConfig:()=>config,identity:{requireMember:async req=>{if(req.headers.cookie!=='two_player_session='+token)throw new HttpError(401,'ログインしてください。','AUTHENTICATION_REQUIRED');return member;}},kabuRpc:async(action,input)=>{requests.push({action,input});return {ok:true,price:1000};}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>{server.closeAllConnections();server.close(r);}));const origin='http://127.0.0.1:'+server.address().port;config.origins=[origin];
 const call=(path,body,cookie='two_player_session='+token,site=origin)=>fetch(origin+path,{method:'POST',headers:{origin:site,cookie,'content-type':'application/json'},body:JSON.stringify(body)});
 const order={requestId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',owner:member.id,side:'buy',quantity:5};
 assert.equal((await call('/api/kabu/state',{},'')).status,401);assert.equal((await call('/api/kabu/trade',order,undefined,'https://foreign.invalid')).status,403);
 for(const body of [{...order,quantity:-1},{...order,quantity:1000001},{...order,quantity:1.2},{...order,price:1},{...order,owner:'22222222-2222-4222-8222-222222222222'},{...order,requestId:'bad'},{...order,side:'short'}])assert.equal((await call('/api/kabu/trade',body)).status,400);
 assert.equal((await call('/api/kabu/state?memberId=other',{})).status,400);
 const state=await call('/api/kabu/state',{});assert.equal(state.status,200);assert.deepEqual(await state.json(),{ok:true,price:1000,you:member.id});
 const trade=await call('/api/index?route=kabu%2Ftrade&path=kabu%2Ftrade',order);assert.equal(trade.status,200);
 assert.deepEqual(requests,[{action:'state',input:{memberId:member.id,name:member.name}},{action:'trade',input:{memberId:member.id,name:member.name,requestId:order.requestId,side:'buy',quantity:5}}]);
 assert.equal(requestUrl({url:'/api/index?route=kabu%2Ftrade&path=kabu%2Ftrade'}).pathname,'/api/kabu/trade');
});