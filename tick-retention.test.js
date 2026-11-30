const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const code = fs.readFileSync(require.resolve('./apps-script.gs'),'utf8');
const header = ['Recorded','Date','Store','Task','Label','By','Action'];
const event = (at,date,action,task='push:123') => [new Date(at),date,'Allen',task,'Task','AB',action];
const blank = () => header.map(()=>'');

class Sheet {
  constructor(entries) { this.rows=[header.slice(),...entries]; this.capacity=4; }
  getDataRange(){return {getValues:()=>this.rows.map(row=>row.slice())};}
  getLastRow(){return this.rows.length;}
  getMaxRows(){return this.capacity;}
  insertRowsAfter(_last,extra){this.capacity+=extra;}
  getProtections(){return this.protection ? [this.protection] : [];}
  protect(){
    let editors=['former editor'],domain=true;
    this.protection={
      setDescription(description){this.description=description;},
      getEditors:()=>editors,removeEditors:users=>{editors=editors.filter(user=>!users.includes(user));},
      canDomainEdit:()=>domain,setDomainEdit:value=>{domain=value;}
    };
    return this.protection;
  }
  deleteRows(start,n){
    if(this.interrupt){this.interrupt=false;throw Error('Interrupted after cut');}
    this.rows.splice(start-1,n);
  }
  appendRow(row){this.rows.push(row);}
  getRange(start,col,n,width){
    assert.equal(col,1);assert.equal(width,7);
    const sheet=this;
    return {sheet,start,
      getValues:()=>Array.from({length:n},(_,i)=>(sheet.rows[start-1+i]||blank()).slice()),
      isBlank(){return this.getValues().every(r=>r.every(v=>v===''));},
      moveTo(dest){
        assert.ok(dest.isBlank());
        this.getValues().forEach((r,i)=>{dest.sheet.rows[dest.start-1+i]=r;sheet.rows[start-1+i]=blank();});
      }
    };
  }
}

function fixture(){
  const old=event('2026-09-01T15:00Z','2026-09-01','set');
  const late=event('2026-10-29T17:00Z','2026-08-31','set','supply');
  const cutoff=event('2026-10-30T05:00Z','2026-10-30','set','bankAM');
  const clear=event('2026-11-04T11:00Z','2026-09-01','clear');
  const active=new Sheet([old,old.slice(),late,cutoff,clear]),archive=new Sheet([]);
  const props={};let locked=false, archiveReads=0;
  const s=vm.createContext({Date, Utilities:{
    formatDate:()=> '2026-11-30',parseDate:()=>new Date('2026-10-30T05:00Z')},
    SpreadsheetApp:{ProtectionType:{SHEET:'SHEET'},flush:()=>assert.ok(locked)},
    PropertiesService:{getScriptProperties:()=>({getProperty:k=>props[k],setProperty:(k,v)=>{props[k]=v;}})},
    LockService:{getScriptLock:()=>({waitLock:()=>{assert.equal(locked,false);locked=true;},releaseLock:()=>{locked=false;}})}});
  vm.runInContext(code,s);
  s.ticksSheet_=()=>active;
  s.ss_=()=>({getSheetByName:()=>{archiveReads++;return archive;}});
  s.tab_=()=>archive;s.json_=x=>x;
  return {s,active,archive,old,late,cutoff,clear,archiveReads:()=>archiveReads};
}

test('calendar month cutoffs keep the boundary day in Chicago',()=>{
  const {s}=fixture();
  for(const [day,expected] of [['2026-11-30','2026-10-30'],['2026-03-31','2026-02-28'],
      ['2024-03-31','2024-02-29'],['2027-01-05','2026-12-05']])
    assert.equal(s.tickCutoff_(day,1),expected);
  assert.throws(()=>s.tickCutoff_('2026-11-30',0));
});

test('retention preserves duplicate events, cross-sheet clears, backdated rows and current reads',()=>{
  const {s,active,archive,old,late,cutoff,clear,archiveReads}=fixture();
  const all=()=>s.rowsInRange_('2026-08-01','2026-11-30');
  const before=JSON.stringify(all());
  assert.match(s.archiveOldTicks(),/Archived 3/);
  assert.equal(archive.protection.description,'Ops Deck historical tick log');
  assert.deepEqual(archive.protection.getEditors(),[]);
  assert.equal(archive.protection.canDomainEdit(),false);
  assert.deepEqual(archive.rows.slice(1),[old,old,late]);
  assert.deepEqual(active.rows.slice(1),[cutoff,clear]);
  assert.equal(JSON.stringify(all()),before);
  const day=s.doGet({parameter:{date:'2026-09-01'}});
  assert.equal(day.stores.Allen['push:123'],undefined);
  const reads=archiveReads();
  assert.equal(s.rowsInRange_('2026-10-30','2026-10-30').length,1);
  assert.equal(archiveReads(),reads);
  assert.match(s.archiveOldTicks(),/No ticks/);
});

test('a retry after an interrupted move compacts only blank rows and preserves new appends',()=>{
  const {s,active,archive,cutoff,clear}=fixture();
  const before=JSON.stringify(s.rowsInRange_('2026-08-01','2026-11-30'));
  active.interrupt=true;
  assert.throws(()=>s.archiveOldTicks(),/Interrupted/);
  assert.equal(JSON.stringify(s.rowsInRange_('2026-08-01','2026-11-30')),before);
  const newest=event('2026-11-30T17:00Z','2026-11-30','set');
  s.appendTick_(newest.slice(1));
  const appended=active.rows.at(-1);
  assert.ok(appended[0] instanceof Date);
  assert.deepEqual(Array.from(appended.slice(1)),newest.slice(1));
  s.archiveOldTicks();
  assert.equal(archive.rows.length,4);
  assert.deepEqual(active.rows.slice(1),[cutoff,clear,appended]);
});
