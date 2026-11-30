const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const Nightly = require("./nightly");

const backend = fs.readFileSync(require.resolve("./apps-script.gs"), "utf8");
const app = fs.readFileSync(require.resolve("./app.js"), "utf8");
const helperStart = app.indexOf("const CHECKLISTS =");
const helperEnd = app.indexOf("async function checklistData");
const ctx = vm.createContext({Date, Nightly});
vm.runInContext(app.slice(helperStart, helperEnd), ctx);

function reports(input){
  const server = vm.createContext({Date, Utilities:{
    formatDate(d, zone, format){
      assert.equal(zone, "America/Chicago");
      const parts = Nightly.chicagoParts(d);
      const time = [parts.hour, parts.minute].map(x => String(x).padStart(2, "0")).join(":");
      return Nightly.chicagoISO(d) + (format.includes("HH:mm") ? " " + time : "");
    }
  }});
  vm.runInContext(backend, server);
  server.settings_ = () => ({"resp.opening":"open","resp.closing":"close"});
  server.fromSheet_ = url => input[url].map(([store, date, at]) => ({store:server.canonStore_(store),date,at}));
  return server.readForms_("", "", true);
}

test("opening and closing use the earliest real submission and strict Chicago deadlines", () => {
  const d = "2026-11-21", summer = "2026-07-06";
  const opening = [
    ["Fort Worth - Alliance",d,"2026-11-21T19:00:00.000Z"],
    ["Alliance 533",d,"2026-11-21T18:59:59.999Z"],
    ["Ft. Worth 421",d,"2026-11-21T19:00:00.000Z"],
    ["Fort Worth - Unknown",d,"2026-11-21T16:00:00.000Z"],
    ["Allen",summer,"2026-07-06T18:00:00.000Z"]
  ];
  const closing = [
    ["Ft. Worth - Alliance",d,"2026-11-24T01:54:44.000Z"],
    ["Hulen",d,"2026-11-22T02:59:59.999Z"],
    ["Plano",d,"2026-11-22T03:00:00.000Z"],
    ["Allen",summer,"2026-07-07T01:59:59.999Z"],
    ["Waco",d,"2026-11-20T21:00:00.000Z"]
  ];
  const {days} = reports({open:opening,close:closing});
  const alliance = days[d]["Fort Worth - Alliance"], hulen = days[d]["Fort Worth - Hulen"];
  assert.equal(alliance.opening.at, opening[1][2]);
  assert.equal(alliance.opening.status, "on-time");
  assert.equal(hulen.opening.status, "late");
  assert.equal(alliance.closing.status, "late");
  assert.equal(hulen.closing.status, "on-time");
  assert.equal(days[d].Plano.closing.status, "late");
  assert.equal(days[summer].Allen.opening.status, "late");
  assert.equal(days[summer].Allen.closing.status, "on-time");
  assert.equal(days[d].Waco?.closing, undefined);
  assert.equal(days[d]["Fort Worth - Unknown"], undefined);
});

test("only submissions count for checklists, and failed reads remain unknown", () => {
  const day = ctx.checklistDay({opening:{by:"manual"},closing:{by:"manual"},bankAM:{by:"staff"}}, {closing:{src:"form"}});
  assert.equal(day.opening, undefined);
  assert.equal(day.closing.src, "form");
  assert.equal(day.bankAM, undefined);
  assert.equal(ctx.checklistLabel("opening","2000-01-01",null,false), "Unable to verify");
  assert.equal(ctx.checklistLabel("opening","2000-01-01",null,true), "Missing");
});

test("a missing or malformed checklist date uses the actual Chicago submission day", () => {
  const s = vm.createContext({Date, Utilities:{formatDate(d, zone){
    assert.equal(zone, "America/Chicago");
    return Nightly.chicagoISO(d);
  }}});
  vm.runInContext(backend,s);
  const stamp = new Date("2026-11-28T02:49:00Z");
  for(const invalid of ["", "11/16/0026", "0026-11-16", "2026-02-31"]){
    assert.equal(s.checklistBusinessDate_(invalid,stamp), "2026-11-27");
  }
  assert.equal(s.checklistBusinessDate_("2026-11-25",stamp), "2026-11-25");
  assert.equal(s.checklistBusinessDate_("11/25/2026",stamp), "2026-11-25");
  assert.equal(s.checklistBusinessDate_("2027-11-27",stamp), "2026-11-27");
});

test("dated initials credit both banking tasks, and only the correct EOD weekday", () => {
  const s = vm.createContext({Date});
  vm.runInContext(backend,s);
  const bank = s.initialsRows_([["Date: ","Initials"],["1","KB"],["2","BM/BM"],["3","CLOSED"],["4",""],["5","N/A"]],"bank");
  const eod = s.initialsRows_([["DAY","INITIALS"],["Monday","AB"],["Tuesday","OFF"]],"eod");
  assert.equal(bank[2].by,"BM/BM");
  assert.equal(bank[3].closed,true);
  assert.equal(bank[4].by,"");
  assert.equal(bank[5].by,"");
  const partial=s.initialsRows_([["Date","Initials"],["1","JM/"],["2","??"],["3","/"]],"bank");
  assert.equal(partial[1].by,"JM/");
  assert.equal(partial[2].by,"");
  assert.equal(partial[3].by,"");
  assert.equal(eod[2].by,"");
  assert.equal(s.initialsRows_([["DAY","FLOOR LEADER"]],"eod"),null);
  const iso = "2026-11-02";
  const data = {days:{[iso]:{}},coverage:{[iso]:{}}};
  s.addInitialsDay_(data,iso,{Allen:bank},1,["bankAM","bankPM"]);
  s.addInitialsDay_(data,iso,{Allen:eod},1,["eod"]);
  assert.equal(data.days[iso].Allen.bankAM.by,"KB");
  assert.equal(data.days[iso].Allen.bankPM.by,"KB");
  assert.equal(data.days[iso].Allen.eod.by,"AB");
  assert.equal(data.days[iso].Allen.bankPM.at,undefined);
});

test("manual set and clear from an old tablet cannot write any of the five daily tasks",()=>{
  const s=vm.createContext({Date});
  vm.runInContext(backend,s);
  s.json_=x=>x;
  const rows=[];
  s.ticksSheet_=()=>({appendRow:row=>rows.push(row)});
  const post=(task,action)=>s.doPost({postData:{contents:JSON.stringify({
    date:"2026-11-30",store:"Allen",task,action
  })}});
  for(const task of ["opening","closing","bankAM","bankPM","eod"]){
    for(const action of ["set","clear"]) assert.equal(post(task,action).ok,false);
  }
  assert.equal(rows.length,0);
  assert.equal(post("supply","set").ok,true);
  assert.equal(post("push:example","set").ok,true);
  assert.equal(rows.length,2);
});
