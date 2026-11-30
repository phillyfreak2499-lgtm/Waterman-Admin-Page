const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const backend = fs.readFileSync(require.resolve('./apps-script.gs'), 'utf8');
const app = fs.readFileSync(require.resolve('./app.js'), 'utf8');
const url = id => 'https://docs.google.com/spreadsheets/d/' + id + '/edit?gid=1';
function book(title, tabs, kind, initials){
  return {getOwner:()=>({getEmail:()=>'team@example.org'}), getEditors:()=>[], getName:()=>title, getSheets:()=>tabs.map(name=>({
    getName:()=>name, getRange:()=>({getDisplayValues:()=>kind === 'bank'
      ? [['Date:','Initials'],...Array.from({length:31},(_,i)=>[String(i+1),initials])]
      : [['Day','INITIALS'],...Array.from({length:28},(_,i)=>[['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Closed'][i%7],initials])]})
  }))};
}
function deck(){
  const books = {
    old:book('November 2026 Banking Sheet',['Ft. Worth 421'],'bank','KB'),
    dec:book('December 2026 Banking Sheet',['Alliance 533'],'bank','AJ'),
    revised:book('December 2026 Banking Sheet',['Alliance 533'],'bank','MM'),
    eod:book('EOD P11–P13',['P11 Alliance','P12 Alliance','P13 Alliance'],'eod','EM'),
    one:book('EOD P13 2026',['P13 Fort Worth'],'eod','HK'),
    next:book('EOD P1–P2',['P1 Alliance','P2 Alliance','P13 Alliance'],'eod','JL'),
    ambiguous:book('EOD P1–P2',['P1 Alliance'],'eod','AA'),
    wrong:book('January 2027 Banking Sheet',['Alliance'],'eod','BA')
  };
  let locked = false, writes = 0;
  const log = [['Updated','Key','Value','By']];
  const s = vm.createContext({Date, SpreadsheetApp:{openById:id=>{
    if(!books[id]) throw Error('not shared');
    return books[id];
  }, flush:()=>{}}, Utilities:{formatDate:()=> '2026-11-30'},
    LockService:{getScriptLock:()=>({waitLock:()=>{assert.equal(locked,false);locked=true;},releaseLock:()=>{locked=false;}})},
    PropertiesService:{getScriptProperties:()=>({getProperty:()=>JSON.stringify({banking:{'2026-11':'old'},
      eod:[{id:'eod',firstPeriod:11,count:3,start:'2026-09-27'}]})})}});
  vm.runInContext(backend,s);
  s.ss_=()=>books.old;
  s.json_ = x=>x;
  s.settingsSheet_ = ()=>({getDataRange:()=>({getValues:()=>log}),getLastRow:()=>log.length,
    getRange:(start,col,count,width)=>({setValues:rows=>{
      assert.equal(locked,true); assert.deepEqual([start,col,count,width],[log.length+1,1,rows.length,4]);
      writes++;log.push(...rows);
    }})});
  const save = settings=>s.doPost({postData:{contents:JSON.stringify({kind:'settings',settings})}});
  return {s,save,writes:()=>writes};
}

test('Admin save switches only the covered month or periods and preserves earlier credits',()=>{
  const {s,save,writes} = deck();
  assert.equal(save({'link.banking':url('dec'),'link.eod':url('eod')}).ok,true);
  assert.equal(writes(),1);
  assert.equal(save({'link.banking':url('dec'),'link.eod':url('eod')}).workbookUpdates.length,0);
  assert.equal(writes(),1);
  assert.equal(save({'link.eod':url('one')}).ok,true);
  assert.equal(save({'link.eod':url('next'),'link.banking':url('revised')}).ok,true);
  const todayLinks = ()=>s.doGet({parameter:{settings:'1'}}).dailyLinks;
  assert.equal(s.sheetIdFrom_(todayLinks().banking),'old');
  assert.equal(s.sheetIdFrom_(todayLinks().eod),'one');
  s.Utilities.formatDate=()=> '2026-12-21';
  assert.equal(s.sheetIdFrom_(todayLinks().banking),'revised');
  assert.equal(s.sheetIdFrom_(todayLinks().eod),'next');
  s.Utilities.formatDate=()=> '2027-02-15';
  const day = date=>s.readInitials_(date,date,'').days[date];
  assert.equal(day('2026-11-21')['Fort Worth - Hulen'].bankAM.by,'KB');
  assert.equal(day('2026-11-21')['Fort Worth - Alliance'].eod.by,'EM');
  assert.equal(day('2026-12-01')['Fort Worth - Alliance'].bankPM.by,'MM');
  assert.equal(day('2026-12-01')['Fort Worth - Alliance'].eod,undefined);
  assert.equal(day('2026-12-19')['Fort Worth - Hulen'].eod.by,'HK');
  assert.equal(day('2026-12-21')['Fort Worth - Alliance'].eod.by,'JL');
  assert.equal(day('2027-01-18')['Fort Worth - Alliance'].eod.by,'JL');
  assert.deepEqual(Object.keys(s.settings_()).sort(),['link.banking','link.eod']);
  // An old link still addresses its original dates after a year has passed.
  s.Utilities.formatDate=()=> '2027-12-01';
  assert.equal(save({'link.eod':url('eod')}).ok,true);
  assert.equal(day('2026-12-01')['Fort Worth - Alliance'].eod.by,'EM');
});

test('invalid, inaccessible and wrong-template links leave every setting intact',()=>{
  const {s,save,writes}=deck();
  assert.equal(save({'link.banking':url('dec')}).ok,true);
  for(const changes of [{'link.eod':url('missing')},{'link.banking':url('wrong')},
    {'link.eod':url('ambiguous')},{'link.banking':'https://example.com/spreadsheets/d/dec/edit'},
    {'_initials.eod':'{}'}]){
    assert.equal(save({'link.schedule':'https://example.com',...changes}).ok,false);
    assert.equal(writes(),1);
    assert.equal(s.settings_()['link.banking'],url('dec'));
    assert.equal(s.settings_()['link.schedule'],undefined);
  }
});

test('sales year and single-period legacy titles work across the December boundary',()=>{
  const {s}=deck();
  s.SpreadsheetApp.openById=()=>book('9 26 EOD Form',['Allen'],'eod','HK');
  const p=s.inspectInitialsBook_('eod','old','2027-08-01');
  assert.equal(p.plain,true); assert.equal(p.periods[0].start,'2026-08-02');
  assert.equal(s.eodPeriods_([1],0,'2026-11-30')[0].start,'2026-12-20');
  assert.equal(s.bankMonth_('Banking 2027-01'),'2027-01');
});

test('a workbook maintained outside the finance team cannot become an initials source',()=>{
  const {s}=deck();
  const privateSheet=book('January 2027 Banking Sheet',['Allen'],'bank','XX');
  privateSheet.getOwner=()=>({getEmail:()=>'other@example.com'});
  assert.equal(s.financeTeamBook_(privateSheet,'unrelated','banking'),false);
  privateSheet.getEditors=()=>[{getEmail:()=>'team@example.org'}];
  assert.equal(s.financeTeamBook_(privateSheet,'shared','banking'),true);
});

test('the Admin client confirms the server result and keeps rejected links out of the cache',async()=>{
  let cache, payload, response={ok:false,error:'Wrong workbook'};
  const c=vm.createContext({SETTINGS:{'link.banking':url('old'),'link.schedule':'untouched'},
    active:null,syncOn:()=>true,cacheSettings:v=>{cache=v;},CONFIG:{sync:{url:'script'}},getWho:()=>'admin',
    fetch:async(u,o)=>{payload=JSON.parse(o.body);return {ok:true,json:async()=>response};}});
  vm.runInContext(app.slice(app.indexOf('async function saveSettings('),app.indexOf('function buildGate(')),c);
  const changed={...c.SETTINGS,'link.banking':url('dec')};
  assert.equal((await c.saveSettings(changed)).error,'Wrong workbook'); assert.equal(cache,undefined);
  assert.deepEqual(payload.settings,{'link.banking':url('dec')});
  c.fetch=async()=>{throw Error('offline');};
  assert.ok((await c.saveSettings(changed)).error); assert.equal(cache,undefined);
  c.fetch=async()=>({ok:true,json:async()=>({ok:true,settings:changed,workbookUpdates:['Banking checks use 2026-12.']})});
  assert.equal((await c.saveSettings(changed)).status,'live'); assert.equal(cache,changed);
});
