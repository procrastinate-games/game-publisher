import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectDomain } from '../scripts/connect-domain.mjs';
const manifest = {schemaVersion:1,slug:'sample',status:'published',title:'Sample',shortDescription:'Play',description:'Play',primaryCategory:'Casual',categories:['Casual'],dimension:'2D',controls:['Tap'],languages:'English',saveNote:'Local',coverAlt:'Game',accent:'lime',useCustomDomain:true};
const settings = {repo:'sample',manifest,accountId:'account',token:'test-only',dnsOptions:{resolverFactory:()=>{throw new Error('Unexpected DNS wait');}}};
const json = result => new Response(JSON.stringify({success:true,result}));
const hostname = 'sample.procrastinate.games';
const binding = {hostname,service:'pg-sample',enabled:true};

// The discovery resolver must never look up the new hostname. Each subsequent
// resolver must query a zone authority directly, including after a negative reply.
function fakeDns({readyAfter = [1, 2], ipv6 = false} = {}) {
 const nameservers = ['ns1.example', 'ns2.example'];
 const probes = [0, 0];
 const state = {waits:0,cancelled:0,probes};
 const dnsOptions = {
  resolverFactory() {
   let servers;
   return {
    async resolveNs(name) {assert.equal(name,'procrastinate.games');return nameservers;},
    setServers(value) {servers=value;},
    async resolve4(name) {
     if (!servers) {
      assert.ok(nameservers.includes(name), `Unexpected recursive lookup: ${name}`);
      return [`192.0.2.${nameservers.indexOf(name) + 1}`];
     }
     assert.equal(name,hostname);
     const index = Number(servers[0].split('.').at(-1)) - 1;
     probes[index]++;
     if (!ipv6 && probes[index] > readyAfter[index]) return ['192.0.2.10'];
     throw new Error('ENOTFOUND');
    },
    async resolve6(name) {
     if (servers) {
      assert.equal(name,hostname);
      const index = Number(servers[0].split('.').at(-1)) - 1;
      if (ipv6 && probes[index] > readyAfter[index]) return ['2001:db8::10'];
     } else assert.ok(nameservers.includes(name), `Unexpected recursive lookup: ${name}`);
     throw new Error('ENODATA');
    },
    cancel() {state.cancelled++;},
   };
  },
  async sleepImpl() {state.waits++;},
 };
 return {dnsOptions,state};
}

test('legacy games and drafts make no domain API calls or DNS queries', async () => {
 for (const game of [{...manifest,useCustomDomain:undefined},{...manifest,status:'draft'}]) await connectDomain({...settings,manifest:game,fetchImpl:()=>{throw new Error('Unexpected mutation');}});
});
test('created domain waits for addresses from every authority after attaching only the derived hostname', async () => {
 const calls=[];
 const {dnsOptions,state} = fakeDns();
 const resolverFactory = dnsOptions.resolverFactory;
 dnsOptions.resolverFactory = () => {assert.equal(calls.at(-1).method,'PUT');return resolverFactory();};
 await connectDomain({...settings,dnsOptions,fetchImpl:async (url,options)=>{calls.push(options);return json(options.method==='GET'?[]:{});}});
 assert.equal(calls.length,2);
 assert.deepEqual(JSON.parse(calls[1].body),{hostname,service:'pg-sample',zone_id:'e1c104370a5c1d78a7e76190bc7b236b',enabled:true,previews_enabled:false});
 assert.equal(state.waits,2);
 assert.deepEqual(state.probes,[3,3]);
 assert.equal(state.cancelled,3);
});
test('an existing disabled domain is enabled and waits, accepting IPv6 addresses', async () => {
 const {dnsOptions,state} = fakeDns({readyAfter:[0,1],ipv6:true});
 const methods=[];
 await connectDomain({...settings,dnsOptions,fetchImpl:async (url,options)=>{methods.push(options.method);return json(options.method==='GET'?[{...binding,enabled:false}]:{});}});
 assert.deepEqual(methods,['GET','PUT']);
 assert.equal(state.waits,1);
 assert.deepEqual(state.probes,[2,2]);
});
test('an existing enabled binding makes no mutation or DNS wait', async () => {
 let calls=0;
 await connectDomain({...settings,fetchImpl:async (url,options)=>{calls++;assert.equal(options.method,'GET');return json([binding]);}});
 assert.equal(calls,1);
});
test('unavailable authoritative DNS times out with a safe message and cancels queries', async () => {
 const {dnsOptions,state} = fakeDns({readyAfter:[Infinity,Infinity]});
 delete dnsOptions.sleepImpl;
 await assert.rejects(connectDomain({...settings,dnsOptions:{...dnsOptions,timeoutMs:20,pollIntervalMs:1},fetchImpl:async (url,options)=>json(options.method==='GET'?[]:{})}), error => {
  assert.equal(error.message,`Timed out after 20 ms waiting for authoritative DNS for ${hostname}; HTTPS verification has not started`);
  assert.doesNotMatch(error.message,/test-only|Authorization|Bearer/);
  return true;
 });
 assert.ok(state.probes.every(count=>count>0));
 assert.equal(state.cancelled,3);
});
test('the total timeout also bounds a stalled nameserver discovery', async () => {
 let cancelled=false;
 await assert.rejects(connectDomain({...settings,dnsOptions:{timeoutMs:20,resolverFactory:()=>({resolveNs:()=>new Promise(()=>{}),cancel:()=>{cancelled=true;}})},fetchImpl:async (url,options)=>json(options.method==='GET'?[]:{})}),/Timed out after 20 ms/);
 assert.equal(cancelled,true);
});
test('refuses conflicting bindings and propagates Cloudflare denial without credentials', async () => {
 await assert.rejects(connectDomain({...settings,fetchImpl:async()=>json([{...binding,service:'other'}])}),/refusing/);
 for (const method of ['GET','PUT']) {
  await assert.rejects(connectDomain({...settings,fetchImpl:async (url,options)=>options.method===method?new Response(JSON.stringify({success:false}),{status:403}):json([])}), error => {
   assert.match(error.message,/HTTP 403/);
   assert.doesNotMatch(error.message,/test-only|Authorization|Bearer/);
   return true;
  });
 }
 await assert.rejects(connectDomain({...settings,manifest:{...manifest,useCustomDomain:'true'}}),/useCustomDomain/);
 await assert.rejects(connectDomain({...settings,token:''}),/Missing Cloudflare deployment credentials/);
});
