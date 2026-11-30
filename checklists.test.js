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
  assert.equal(day.bankAM.by, "staff");
  assert.equal(ctx.checklistLabel("opening","2000-01-01",null,false), "Unable to verify");
  assert.equal(ctx.checklistLabel("opening","2000-01-01",null,true), "Missing");
});
