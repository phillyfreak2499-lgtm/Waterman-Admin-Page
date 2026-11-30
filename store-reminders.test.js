const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('./app.js'), 'utf8');

function supplyScreen() {
  const storage = new Map(), requests = [];
  let reply = {ok:true, stores:{}};
  const screen = vm.createContext({
    active:{name:'Store A'}, todayISO:()=> '2026-11-30',
    salesPeriodOn:()=>({year:2026,n:13,start:'2026-11-22'}),
    firstThursdayISO:()=> '2026-11-26', fmtPeriodEnd:()=> 'Nov 26',
    localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
    CONFIG:{sync:{url:'https://example.test/'}}, syncOn:()=>true, canonStores:x=>x,
    render:()=>{}, maybeSupplyPopup:()=>{}, closeSupplyAsk:()=>{},
    fetchWithTimeout:async url=>{requests.push(String(url));return {ok:true,json:()=>reply};}
  });
  const slice=(a,b)=>source.slice(source.indexOf(a),source.indexOf(b));
  vm.runInContext(slice('function supplyTickKey','function doneAt')+
    slice('function tileTag','function storeContactsTile')+
    slice('async function readJsonOk','/* Period 13 roster')+
    slice('async function sharedSupplyOn','async function showMissedNotice'),screen);
  return {screen,requests,reply:value=>{reply=value;}};
}

test('supply status uses the shared period tick on a fresh tablet and follows a later clear',async()=>{
  const {screen,requests,reply}=supplyScreen();
  assert.doesNotMatch(screen.tileTag({key:'supply'}),/Was due/);
  const credit={at:'2026-11-24T20:10:26Z',by:'AB'};
  reply({ok:true,stores:{'Store A':{supply:credit}}});
  await screen.refreshSupplyTick();
  assert.match(requests[0],/date=2026-11-22/);
  assert.equal(screen.loadSupplyTick().by,'AB');
  assert.equal(screen.tileTag({key:'supply'}),'Submitted');
  reply({ok:true,stores:{'Store B':{supply:credit}}});
  await screen.refreshSupplyTick();
  assert.equal(screen.loadSupplyTick(),null);
  assert.match(screen.tileTag({key:'supply'}),/Was due/);
  reply({ok:false});
  await screen.refreshSupplyTick();
  assert.doesNotMatch(screen.tileTag({key:'supply'}),/Was due/);
});

test('a previously installed cache-first worker cannot serve the old daily controls on reload',()=>{
  const html=fs.readFileSync(require.resolve('./index.html'),'utf8');
  const worker=fs.readFileSync(require.resolve('./sw.js'),'utf8');
  const {build,assets}=vm.runInNewContext(worker+'\n;({build:BUILD,assets:SHELL})',{
    self:{addEventListener(){},registration:{scope:'https://example.test/'}}, URL
  });
  assert.equal(source.match(/const BUILD = "([^"]+)"/)[1],build);
  const scripts=Array.from(html.matchAll(/<script src="([^"]+)"/g),m=>m[1]);
  for(const file of ['nightly.js','app.js']){
    const url=scripts.find(s=>s.startsWith(file+'?v='));
    assert.ok(url,'New HTML must bypass the old '+file+' cache key');
    assert.ok(assets.includes('./'+url),'Offline installation must include '+url);
  }
});
