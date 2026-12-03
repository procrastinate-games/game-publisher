(function(){
var A=["https://procrastinate.games","https://staging.procrastinate.games"],K=null,W=window,D=document,P=W.parent,T="pg-save:",O=Object,mk={v:1};
try{if(O.freeze)O.freeze(mk);if(O.defineProperty)O.defineProperty(W,"__pgSave",{value:mk});else W.__pgSave=mk;}catch(e){}
if(!P||P===W)return;
var sp=typeof Storage!=="undefined"?Storage.prototype:0,po="",passive=0,cloud=0,unav=0,rel=0,tm=0,mt=0,fd=0,last=null,seq=0;
var oSet=sp&&sp.setItem,oRem=sp&&sp.removeItem,oClr=sp&&sp.clear;
function ok(o){return A.indexOf(o)!==-1;}
function clr(t){if(t)clearTimeout(t);return 0;}
function post(k,m){
 m=m||{};m.type=T+k;m.v=1;
 try{
  if(po){P.postMessage(m,po);return;}
  var r="";try{r=D.referrer?new URL(D.referrer).origin:"";}catch(e){}
  if(ok(r)){P.postMessage(m,r);return;}
 }catch(e){}
 for(var i=0;i<A.length;i++)try{P.postMessage(m,A[i]);}catch(e){}
}
function stop(){passive=1;tm=clr(tm);mt=clr(mt);}
function fail(){if(!unav){unav=1;stop();post("unavailable");}}
function ls(){try{var s=W.localStorage;if(s){s.getItem("__pg_p");return s;}}catch(e){}return 0;}
function match(k){
 if(!K)return 0;
 if(typeof K==="string")return k.indexOf(K)!==-1;
 for(var i=0;i<K.length;i++){
  var r=K[i];
  if(r.charAt(r.length-1)==="*"){if(k.indexOf(r.slice(0,-1))===0)return 1;}
  else if(k===r)return 1;
 }
 return 0;
}
function keys(s){
 for(var r=[],i=0,k;i<s.length;i++){k=s.key(i);if(k!==null&&match(k))r.push(k);}
 return r;
}
function read(){
 var s=ls();if(!s)return fail(),0;
 try{
  var ks=keys(s).sort(),i,k,d={},v,p=[];
  for(i=0;i<ks.length;i++){
   k=ks[i];v=s.getItem(k);
   if(typeof v==="string"){
    if(k==="__proto__"&&O.defineProperty)O.defineProperty(d,k,{value:v,enumerable:true});else d[k]=v;
    p.push(JSON.stringify(k)+":"+JSON.stringify(v));
   }
  }
  return{data:d,json:"{"+p.join(",")+"}"};
 }catch(e){return fail(),0;}
}
function djb2(s){
 for(var h=5381,i=0;i<s.length;i++)h=((h<<5)+h^s.charCodeAt(i))>>>0;
 return("00000000"+h.toString(16)).slice(-8);
}
function hash(s,cb){
 try{
  if(typeof crypto!=="undefined"&&crypto.subtle&&crypto.subtle.digest&&typeof TextEncoder!=="undefined"){
   crypto.subtle.digest("SHA-256",new TextEncoder().encode(s)).then(function(b){
    var a=new Uint8Array(b),x="",i;
    for(i=0;i<a.length;i++)x+=("0"+a[i].toString(16)).slice(-2);
    cb(x,"sha-256");
   },function(){cb(djb2(s),"djb2-32");});
   return;
  }
 }catch(e){}
 cb(djb2(s),"djb2-32");
}
function flush(){
 if(passive||rel||!cloud)return;
 tm=clr(tm);fd=0;
 var sn=read();if(!sn)return;
 var id=++seq;
 hash(sn.json,function(h,alg){
  if(passive||rel||id!==seq||h===last)return;
  last=h;post("snapshot",{data:sn.data,hash:h,hashAlg:alg});
 });
}
// Debounce 5 s after the last write, but never wait more than 45 s while the game keeps writing.
function dirty(){if(!passive&&!rel&&cloud){var n=+new Date();if(!fd)fd=n;tm=clr(tm);tm=setTimeout(flush,Math.max(0,Math.min(5000,fd+45000-n)));}}
// After a restore, drop the game's own writes until the page reloads, so an unload save
// cannot overwrite the restored progress.
function hook(n,orig){sp[n]=function(){var m=0;try{m=this===W.localStorage;}catch(e){}if(m&&rel)return;var r=orig.apply(this,arguments);try{if(m)dirty();}catch(e){}return r;};}
function enter(){
 if(cloud||passive)return;cloud=1;
 hook("setItem",oSet);hook("removeItem",oRem);hook("clear",oClr);
 D.addEventListener("visibilitychange",function(){if(D.hidden)flush();});
 W.addEventListener("pagehide",flush);flush();
}
function restore(d){
 if(passive||rel||!cloud)return;
 var s=ls();if(!s)return fail();
 if(just){post("restore-skipped");return;}
 if(!d||typeof d!=="object"||Array.isArray(d))return;
 try{
  oSet.call(W.sessionStorage,T+"restored","1");
  var rk=keys(s),i,k;
  for(i=0;i<rk.length;i++)oRem.call(s,rk[i]);
  for(k in d)if(({}).hasOwnProperty.call(d,k)&&typeof d[k]==="string"&&match(k))oSet.call(s,k,d[k]);
 }catch(e){return fail();}
 rel=1;++seq;tm=clr(tm);
 post("restored");W.location.reload();
}
function onMsg(ev){
 if(passive||ev.source!==P||!ok(ev.origin))return;
 var d=ev.data;
 if(!d||typeof d!=="object"||d.v!==1||typeof d.type!=="string"||d.type.indexOf(T)!==0)return;
 po=ev.origin;
 if(d.type===T+"mode"){if(d.mode==="cloud"){mt=clr(mt);enter();}else if(d.mode==="guest")stop();}
 else if(d.type===T+"restore")restore(d.data);
}
if(!sp||!ls())return fail();
// Loop guard: block restore only during the load right after a restore.
var just=0;try{var ss=W.sessionStorage;if(ss.getItem(T+"restored")){just=1;ss.removeItem(T+"restored");}}catch(e){}
W.addEventListener("message",onMsg);
mt=setTimeout(function(){if(!cloud)stop();},3000);
post("hello");
})();
