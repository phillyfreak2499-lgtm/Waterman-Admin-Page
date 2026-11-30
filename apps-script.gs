/**
 * Waterman Ops Deck — shared backend
 * ---------------------------------------------------------------------------
 * One Apps Script web app behind the whole deck. It does five jobs:
 *
 *   1. Tick log      — which store ticked which task, when, and who ticked it.
 *   1b. Notes        — what a closing shift left for whoever opens next.
 *   1c. Pushed tasks — one-off jobs a manager sends to some or all stores.
 *   2. Settings      — module links and options the Admin page saves, so a new
 *                      workbook reaches all eleven stores without a redeploy.
 *   3. Schedule      — reads the Work Schedule workbook and hands the deck the
 *                      current periods, so nobody has to rebuild the site.
 *   4. Pace          — reads the EOD workbook's Dashboard tab for sales vs goal.
 *   5. Form truth    — reads the Google Forms (or their linked response sheets), so
 *                      opening/closing/workshop are scored on real submissions rather
 *                      than on somebody ticking a box.
 *
 * Plus a nudge: a timed email showing which stores are done and which are outstanding.
 * Set "pilot.stores" in Settings (a comma-separated list) to limit it to the stores
 * actually running the pilot; leave it empty to cover all eleven.
 *
 * SETUP (once)
 *  1. Create a Google Sheet. Name it "Ops Deck Log" or similar.
 *  2. Extensions > Apps Script. Delete the placeholder, paste this file in.
 *  3. Save, then Deploy > New deployment > Web app.
 *       Execute as:     Me
 *       Who has access: Anyone
 *     "Anyone" is required — store tablets are not signed in to Google.
 *  4. Copy the deployment URL (ends in /exec) into CONFIG.sync.url in index.html.
 *  5. Run installNudges() once from the editor to switch on the reminder emails and
 *     the Monday self-check.
 *     It will ask for permission the first time; that is expected.
 *
 * Changing this file later: Deploy > Manage deployments > edit > New version, so
 * the URL stays the same and the site needs no change.
 * ---------------------------------------------------------------------------
 */

var TICKS_NAME    = 'Ticks';
var SETTINGS_NAME = 'Settings';
var NOTES_NAME    = 'Notes';
var TASKS_NAME    = 'Tasks';

var STORES = ['Waxahachie','Arlington','Southlake','Fort Worth - Alliance','Fort Worth - Hulen',
              'Plano','Rockwall','Temple','Allen','College Station','Waco'];

var TASK_IDS = ['opening','bankAM','eod','closing','bankPM'];

/* Store names as they appear in the schedule workbook, mapped to ours. */
var STORE_ALIASES = {
  'Alliance FW': 'Fort Worth - Alliance', 'Alliance': 'Fort Worth - Alliance',
  'FW Alliance': 'Fort Worth - Alliance', 'Ft Worth Alliance': 'Fort Worth - Alliance',
  'Alliance Fort Worth': 'Fort Worth - Alliance',
  'Hulen': 'Fort Worth - Hulen', 'FW Hulen': 'Fort Worth - Hulen', 'Ft Worth Hulen': 'Fort Worth - Hulen',
  'College S': 'College Station', 'College Station': 'College Station',
  'Ft Worth': 'Fort Worth - Hulen', 'Fort Worth': 'Fort Worth - Hulen',
  'Rocwall': 'Rockwall', 'Rockwall': 'Rockwall'
};

// ---------------------------------------------------------------- utilities

function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }

function tab_(name, header) {
  var sh = ss_().getSheetByName(name);
  if (!sh) {
    sh = ss_().insertSheet(name);
    sh.appendRow(header);
    sh.setFrozenRows(1);
  }
  return sh;
}

function ticksSheet_()    { return tab_(TICKS_NAME, ['Recorded','Date','Store','Task','Label','By','Action']); }
function settingsSheet_() { return tab_(SETTINGS_NAME, ['Updated','Key','Value','By']); }
function notesSheet_()    { return tab_(NOTES_NAME, ['Recorded','For date','Store','Note','By']); }
function tasksSheet_()    { return tab_(TASKS_NAME, ['Created','Id','Title','Detail','Scope','Due','By','Status']); }

/* ---------------------------------------------------------------------------
   CACHING
   The schedule parser walks eleven tabs of a thousand rows; the pace reader opens a
   second workbook. Neither changes more than once a day, and both were running on
   every tablet load. Cache them.
   Script cache tops out at 100KB per key, so an oversized payload is simply not cached
   rather than silently truncated.
   --------------------------------------------------------------------------- */
function cacheGet_(key) {
  try {
    var hit = CacheService.getScriptCache().get(key);
    return hit ? JSON.parse(hit) : null;
  } catch (e) { return null; }
}

function cachePut_(key, value, seconds) {
  try {
    var s = JSON.stringify(value);
    if (s.length > 95000) return;            // too big to cache — read it fresh each time
    CacheService.getScriptCache().put(key, s, seconds);
  } catch (e) {}
}

function cacheBust_() {
  try { CacheService.getScriptCache().removeAll(['schedule', 'pace']); } catch (e) {}
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function isoDate_(d) {
  return Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

/**
 * Sheets silently turns "2026-08-25" into a Date when it is appended, so reading the
 * column back gives a Date object whose String() is "Tue Aug 25 2026 00:00:00 GMT…".
 * Comparing that to "2026-08-25" never matches — which made every store look untouched.
 * Normalise whatever the cell actually holds.
 */
function asISO_(v) {
  if (v instanceof Date) return isoDate_(v);
  var s = String(v || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  var d = new Date(s);
  return isNaN(d.getTime()) ? s : isoDate_(d);
}


function nextDay_(iso) {
  var d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// Release the shared lock after the snapshot; date filtering needs no lock.
function rowsInRange_(from, to) {
  var rows = withTickLock_(function() {
    var maxDate = PropertiesService.getScriptProperties().getProperty('TICKS_ARCHIVE_MAX_DATE');
    var archive = !maxDate || from <= maxDate ? ss_().getSheetByName('Ticks Archive') : null;
    var older = archive ? archive.getDataRange().getValues().slice(1) : [];
    return older.concat(ticksSheet_().getDataRange().getValues().slice(1));
  });
  var dates = Object.create(null);
  return rows.filter(function(row) {
    var date = tickBusinessDate_(row[1],dates);
    return date && date >= from && date <= to;
  });
}

function tickBusinessDate_(value, dates) {
  if (!(value instanceof Date)) return asISO_(value);
  var key = value.getTime();
  return dates[key] || (dates[key] = asISO_(value));
}

function withTickLock_(work) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { return work(); } finally { lock.releaseLock(); }
}

function appendTick_(fields) {
  withTickLock_(function() {
    ticksSheet_().appendRow([new Date()].concat(fields));
    SpreadsheetApp.flush();
  });
}

/** During a pilot, only nag the stores that are actually running it. */
function pilotStores_() {
  var raw = setting_('pilot.stores', '');
  if (!raw) return STORES;
  var want = raw.split(',').map(function (s) { return canonStore_(s.trim()); })
                 .filter(function (s) { return STORES.indexOf(s) >= 0; });
  return want.length ? want : STORES;
}

/** Latest row per key wins, so the sheet doubles as a change history. */
function settings_() {
  return workbookSettings_().settings;
}

function workbookSettings_() {
  var rows = settingsSheet_().getDataRange().getValues();
  var state = {settings:{}, banking:{}, eod:{}, known:{banking:Object.create(null), eod:Object.create(null)}};
  for (var i = 1; i < rows.length; i++) {
    var k = String(rows[i][1]);
    var v = String(rows[i][2]);
    if (k === '_initials.banking' || k === '_initials.eod') {
      var kind = k.split('.')[1], source = JSON.parse(v);
      state.known[kind][source.id] = source;
      if (kind === 'banking') state.banking[source.month] = source.id;
      else source.periods.forEach(function(p) { state.eod[p.start] = {id:source.id, n:p.n, plain:source.plain}; });
    } else if (k) {
      if (v) state.settings[k] = v; else delete state.settings[k];
    }
  }
  return state;
}

function setting_(key, fallback) {
  var s = settings_();
  return s[key] || fallback || '';
}

/** Pull a spreadsheet id out of any Google Sheets URL. */
function sheetIdFrom_(url) {
  if (!url) return '';
  var m = String(url).match(/\/spreadsheets\/(?:u\/\d+\/)?d\/([\w-]+)/);
  return m ? m[1] : '';
}

function canonStore_(name) {
  var n = String(name || '').trim();
  // Match the whole name after removing punctuation and an optional banking tab number.
  function key(s) { return s.toLowerCase().replace(/\s+\d+$/, '').replace(/[^a-z0-9]/g, ''); }
  var lookup = key(n);
  var names = STORES.concat(Object.keys(STORE_ALIASES));
  for (var i = 0; i < names.length; i++) {
    if (key(names[i]) === lookup) return STORE_ALIASES[names[i]] || names[i];
  }
  return n;
}

// ---------------------------------------------------------------- writes

/**
 * A tablet ticked something, or the Admin page saved settings.
 */
function doPost(e) {
  try {
    var b = JSON.parse(e.postData.contents);

    if (b.kind === 'settings' || b.kind === 'links') {
      var map = b.settings || {};
      if (b.kind === 'links') {                 // older payload shape
        map = {};
        var links = b.links || {};
        Object.keys(links).forEach(function (k) { map['link.' + k] = links[k]; });
      }
      return json_(saveWorkbookSettings_(map, b.by));
    }

    /* A shift leaving a note for whoever opens next. One per store per date; the
       latest row wins, so editing it before you leave just appends another. */
    if (b.kind === 'note') {
      if (!b.date || !b.store) return json_({ ok: false, error: 'date and store are required' });
      notesSheet_().appendRow([new Date(), String(b.date), String(b.store),
                               String(b.text || ''), String(b.by || '')]);
      return json_({ ok: true });
    }

    /* A manager pushing a one-off job to some or all stores. */
    if (b.kind === 'task') {
      var id = String(b.id || ('t' + new Date().getTime()));
      tasksSheet_().appendRow([new Date(), id, String(b.title || ''), String(b.detail || ''),
                               String(b.scope || 'all'), String(b.due || ''),
                               String(b.by || ''), 'open']);
      return json_({ ok: true, id: id });
    }

    if (b.kind === 'task_close') {
      if (!b.id) return json_({ ok: false, error: 'id is required' });
      tasksSheet_().appendRow([new Date(), String(b.id), '', '', '', '', String(b.by || ''), 'closed']);
      return json_({ ok: true });
    }

    if (!b.date || !b.store || !b.task) {
      return json_({ ok: false, error: 'date, store and task are required' });
    }
    if (TASK_IDS.indexOf(b.task) >= 0) {
      return json_({ ok:false, error:'Daily completion comes from the form submission or dated workbook initials.' });
    }
    appendTick_([
      String(b.date), String(b.store), String(b.task),
      String(b.label || ''), String(b.by || ''),
      b.action === 'clear' ? 'clear' : 'set'
    ]);
    return json_({ ok: true });

  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

// ---------------------------------------------------------------- reads

/**
 *   ?settings=1                     -> { settings: { key: value } }
 *   ?links=1                        -> { links: { module: url } }   (compatibility)
 *   ?date=YYYY-MM-DD                -> { stores: { Store: { task: {at,by} } } }
 *   ?from=YYYY-MM-DD&to=YYYY-MM-DD  -> { days: { date: { Store: {...} } } }
 *   ?schedule=1                     -> { periods: { n: { weeks: [...] } } }
 *   ?pace=1                         -> { company: {...}, stores: { Store: {...} } }
 *   ?notes=1&store=&from=&to=       -> { notes: [ {date, store, text, by} ] }
 *   ?tasks=1                        -> { tasks: [ {id,title,detail,scope,due,done:{}} ] }
 *   ?forms=1&from=&to=              -> { days: { date: { Store: { task: {at,by} } } } }
 *                                      resp.* may be a Form EDIT url or a linked
 *                                      responses spreadsheet url — either works.
 */
function doGet(e) {
  try {
    var pr = (e && e.parameter) || {};

    if (pr.settings) return json_(deckSettings_());

    if (pr.links) {
      var s = settings_(), links = {};
      Object.keys(s).forEach(function (k) {
        if (k.indexOf('link.') === 0) links[k.substring(5)] = s[k];
      });
      return json_({ ok: true, links: links });
    }

    if (pr.schedule) {
      if (!pr.fresh) { var cs = cacheGet_('schedule'); if (cs) return json_(cs); }
      var sched = readSchedule_();
      if (sched.ok) cachePut_('schedule', sched, 1800);      // 30 minutes
      return json_(sched);
    }
    if (pr.pace) {
      if (!pr.fresh) { var cp = cacheGet_('pace'); if (cp) return json_(cp); }
      var pace = readPace_();
      if (pace.ok) cachePut_('pace', pace, 900);             // 15 minutes
      return json_(pace);
    }
    if (pr.forms)    return json_(readForms_(pr.from || '', pr.to || '', pr.forms === 'daily'));
    if (pr.initials) return json_(readInitials_(pr.from || '', pr.to || '', pr.store || ''));
    if (pr.notes)    return json_(readNotes_(pr.store || '', pr.from || '', pr.to || ''));
    if (pr.tasks)    return json_(readTasks_());

    var date = pr.date || '', from = pr.from || '', to = pr.to || '';
    if (!date && !(from && to)) return json_({ ok: false, error: 'pass date, or from and to' });

    var lo = date || from, hi = date || to;
    var rows = rowsInRange_(lo, hi);
    var days = {};
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i], d = asISO_(r[1]);
      var store = String(r[2]), task = String(r[3]);
      if (!days[d]) days[d] = {};
      if (!days[d][store]) days[d][store] = {};
      if (String(r[6]) === 'clear') {
        delete days[d][store][task];
      } else {
        days[d][store][task] = {
          at: (r[0] instanceof Date) ? r[0].toISOString() : String(r[0]),
          by: String(r[5] || '')
        };
      }
    }
    if (date) return json_({ ok: true, date: date, stores: days[date] || {} });
    return json_({ ok: true, from: from, to: to, days: days });

  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

// ---------------------------------------------------------------- notes

/** Latest note wins for a given store and date. */
function readNotes_(store, from, to) {
  var rows = notesSheet_().getDataRange().getValues();
  var out = {};
  for (var i = 1; i < rows.length; i++) {
    var d = asISO_(rows[i][1]);
    var s = String(rows[i][2]);
    if (store && s !== store) continue;
    if (from && (d < from || d > to)) continue;
    out[s + '|' + d] = { date: d, store: s, text: String(rows[i][3] || ''),
                         by: String(rows[i][4] || ''),
                         at: (rows[i][0] instanceof Date) ? rows[i][0].toISOString() : '' };
  }
  var list = Object.keys(out).map(function (k) { return out[k]; })
                   .filter(function (n) { return n.text; });
  return { ok: true, notes: list };
}

// ---------------------------------------------------------------- pushed tasks

/**
 * Open tasks a manager pushed out, each with the stores that have ticked it.
 * Completion lives in the ordinary tick log under the id "push:<id>", so a pushed task
 * needs no separate bookkeeping and shows up in the CSV export like anything else.
 */
function readTasks_() {
  var rows = tasksSheet_().getDataRange().getValues();
  var byId = {};
  for (var i = 1; i < rows.length; i++) {
    var id = String(rows[i][1]);
    if (!id) continue;
    var status = String(rows[i][7] || 'open');
    if (status === 'closed') { delete byId[id]; continue; }
    byId[id] = {
      id: id,
      created: (rows[i][0] instanceof Date) ? isoDate_(rows[i][0]) : asISO_(rows[i][0]),
      title: String(rows[i][2] || ''),
      detail: String(rows[i][3] || ''),
      scope: String(rows[i][4] || 'all'),
      due: String(rows[i][5] || ''),
      by: String(rows[i][6] || ''),
      done: {}
    };
  }

  var ids = Object.keys(byId);
  if (!ids.length) return { ok: true, tasks: [] };

  var earliest = ids.map(function (k) { return byId[k].created; })
                    .sort()[0] || isoDate_(new Date());
  var ticks = rowsInRange_(earliest, isoDate_(new Date()));
  ticks.forEach(function (r) {
    var task = String(r[3]);
    if (task.indexOf('push:') !== 0) return;
    var id = task.substring(5);
    if (!byId[id]) return;
    var store = String(r[2]);
    if (String(r[6]) === 'clear') delete byId[id].done[store];
    else byId[id].done[store] = {
      at: (r[0] instanceof Date) ? r[0].toISOString() : String(r[0]),
      by: String(r[5] || '')
    };
  });

  return { ok: true, tasks: ids.map(function (k) { return byId[k]; }) };
}

// ---------------------------------------------------------------- schedule

/**
 * Reads the Work Schedule workbook and returns the same shape the deck used to
 * carry baked in. Only the current period and its neighbours are returned, so a
 * tablet is not downloading the whole year.
 */
function readSchedule_() {
  var id = sheetIdFrom_(setting_('link.schedule', ''));
  if (!id) return { ok: false, error: 'no schedule link saved in Admin' };

  var book = SpreadsheetApp.openById(id);
  var sheets = book.getSheets();
  var periods = {};
  var today = isoDate_(new Date());

  for (var s = 0; s < sheets.length; s++) {
    var name = sheets[s].getName();
    var m = name.match(/Period\s*(\d+)/i);
    if (!m) continue;

    var rows = sheets[s].getDataRange().getValues();
    var weeks = [];

    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i][0]).trim() !== 'Date:') continue;

      var days = [];
      for (var c = 1; c <= 7; c++) {
        var cell = rows[i][c];
        if (cell instanceof Date) {
          days.push({ d: isoDate_(cell), label: '' });
        } else if (cell) {
          var txt = String(cell).trim();
          var dm = txt.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
          if (dm) {
            var yy = parseInt(dm[3], 10); if (yy < 100) yy += 2000;
            var iso = yy + '-' + ('0' + dm[1]).slice(-2) + '-' + ('0' + dm[2]).slice(-2);
            days.push({ d: iso, label: txt.substring(0, dm.index).trim() });
          } else {
            days.push({ d: '', label: txt });
          }
        } else {
          days.push({ d: '', label: '' });
        }
      }

      var stores = {};
      for (var j = i + 1; j < rows.length; j++) {
        var label = String(rows[j][0]).trim();
        if (!label || label === 'Date:') break;
        var key = canonStore_(label);
        if (STORES.indexOf(key) < 0) continue;

        var shifts = [], notes = [];
        for (var k = 1; k <= 7; k++) shifts.push(String(rows[j][k] == null ? '' : rows[j][k]).trim());
        for (var n = 8; n < rows[j].length; n++) {
          var t = String(rows[j][n] == null ? '' : rows[j][n]).trim();
          if (t) notes.push(t);
        }
        stores[key] = { shifts: shifts, notes: notes };
      }
      if (Object.keys(stores).length) weeks.push({ days: days, stores: stores });
    }
    if (weeks.length) periods[m[1]] = { weeks: weeks };
  }

  // Keep the period containing today, plus the one either side of it.
  var keys = Object.keys(periods).sort(function (a, b) { return a - b; });
  var currentIdx = -1;
  for (var p = 0; p < keys.length; p++) {
    var wks = periods[keys[p]].weeks;
    for (var w = 0; w < wks.length; w++) {
      for (var dd = 0; dd < wks[w].days.length; dd++) {
        if (wks[w].days[dd].d === today) { currentIdx = p; break; }
      }
    }
  }
  if (currentIdx < 0) currentIdx = keys.length - 1;

  var keep = {};
  [currentIdx - 1, currentIdx, currentIdx + 1].forEach(function (idx) {
    if (idx >= 0 && idx < keys.length) keep[keys[idx]] = periods[keys[idx]];
  });

  return { ok: true, periods: keep };
}

// ---------------------------------------------------------------- pace

/**
 * Reads the Dashboard tab of the EOD workbook. Column positions are found by
 * header text rather than assumed, so the workbook can move columns around
 * without silently returning wrong numbers.
 */
function readPace_() {
  var id = sheetIdFrom_(setting_('link.eod', ''));
  if (!id) return { ok: false, error: 'no EOD link saved in Admin' };

  var book = SpreadsheetApp.openById(id);
  var sh = book.getSheetByName('Dashboard');
  if (!sh) return { ok: false, error: 'no Dashboard tab in the EOD workbook' };

  var rows = sh.getDataRange().getValues();
  var hdr = -1, col = {};

  for (var i = 0; i < rows.length; i++) {
    var joined = rows[i].map(function (c) { return String(c).toLowerCase(); });
    if (joined.indexOf('store') >= 0 && joined.join('|').indexOf('current sales') >= 0) {
      hdr = i;
      for (var c2 = 0; c2 < joined.length; c2++) {
        var h = joined[c2];
        if (h === 'store') col.store = c2;
        else if (h.indexOf('current sales') >= 0) col.sales = c2;
        else if (h.indexOf('store goal') >= 0) col.goal = c2;
        else if (h.indexOf('daily needed') >= 0) col.needed = c2;
        else if (h.indexOf('pace variance') >= 0) col.variance = c2;
      }
      break;
    }
  }
  if (hdr < 0 || col.store == null) return { ok: false, error: 'could not find the Dashboard header row' };

  var stores = {}, totalSales = 0, totalGoal = 0;
  for (var r = hdr + 1; r < rows.length; r++) {
    var nm = canonStore_(rows[r][col.store]);
    if (STORES.indexOf(nm) < 0) continue;
    var sales = Number(rows[r][col.sales]) || 0;
    var goal  = Number(rows[r][col.goal]) || 0;
    stores[nm] = {
      sales: sales,
      goal: goal,
      pct: goal ? sales / goal : 0,
      needed: col.needed != null ? (Number(rows[r][col.needed]) || 0) : 0,
      variance: col.variance != null ? (Number(rows[r][col.variance]) || 0) : 0
    };
    totalSales += sales; totalGoal += goal;
  }

  // Selling-day counters sit above the table as label/value pairs.
  var totalDays = 0, doneDays = 0;
  for (var q = 0; q < Math.min(hdr, rows.length); q++) {
    var lab = String(rows[q][0]).toLowerCase();
    if (lab.indexOf('total selling days') >= 0) totalDays = Number(rows[q][1]) || 0;
    if (lab.indexOf('days completed') >= 0)     doneDays  = Number(rows[q][1]) || 0;
  }

  return {
    ok: true,
    company: {
      sales: totalSales, goal: totalGoal,
      pct: totalGoal ? totalSales / totalGoal : 0,
      totalDays: totalDays, doneDays: doneDays,
      expectedPct: totalDays ? doneDays / totalDays : 0
    },
    stores: stores
  };
}

// ---------------------------------------------------------------- form truth

/**
 * Opening, closing and workshop already produce a row in a Form response sheet.
 * That row is the real record of submission; a tick is only a convenience. Save
 * the response sheet URLs in Admin and the company view scores those three on
 * actual submissions.
 */
function readForms_(from, to, checklistsOnly) {
  var map = { opening: 'resp.opening', closing: 'resp.closing', workshop: 'resp.workshop' };
  if (checklistsOnly) delete map.workshop;
  var cacheKey = 'forms-v4:' + (checklistsOnly ? 'daily' : 'all') + ':' + from + ':' + to;
  var cached = cacheGet_(cacheKey);
  if (cached) return cached;
  var settings = settings_();
  var days = {}, used = [], problems = [];

  Object.keys(map).forEach(function (task) {
    var url = settings[map[task]];
    if (!url) return;
    try {
      var rows = url.indexOf('/forms/') >= 0
        ? fromForm_(url, task !== 'workshop')
        : fromSheet_(url, task !== 'workshop');
      if (!rows.length) { used.push(task); return; }
      used.push(task);
      rows.forEach(function (r) {
        if (from && (r.date < from || r.date > to)) return;
        if (STORES.indexOf(r.store) < 0) return;
        if (!days[r.date]) days[r.date] = {};
        if (!days[r.date][r.store]) days[r.date][r.store] = {};
        var daily = task === 'opening' || task === 'closing';
        var previous = days[r.date][r.store][task];
        if (daily && previous && previous.at <= r.at) return;
        var record = { at: r.at, by: r.by, src: 'form' };
        if (daily) {
          var local = Utilities.formatDate(new Date(r.at), 'America/Chicago', 'yyyy-MM-dd HH:mm');
          if (local.slice(0, 10) < r.date) return;
          record.status = local < r.date + (task === 'opening' ? ' 13:00' : ' 21:00') ? 'on-time' : 'late';
        }
        days[r.date][r.store][task] = record;
      });
    } catch (err) {
      problems.push(task + ': ' + String(err));
    }
  });

  var result = { ok: true, checklistVersion: 1, tasks: used, problems: problems, days: days };
  if (!problems.length) cachePut_(cacheKey, result, 30);
  return result;
}

/** A Google Form read straight from its edit URL. */
function fromForm_(url, daily) {
  var form = FormApp.openByUrl(url);
  var items = form.getItems();
  var storeIds = {}, nameIds = {}, dateIds = {};
  items.forEach(function (it) {
    var t = it.getTitle().toLowerCase();
    if (t.indexOf('store') >= 0) storeIds[it.getId()] = true;
    else if (t.indexOf('name') >= 0) nameIds[it.getId()] = true;
    else if (t.indexOf('date') >= 0) dateIds[it.getId()] = true;
  });

  return form.getResponses().map(function (resp) {
    var ts = resp.getTimestamp();
    var store = '', by = '', stated = '';
    resp.getItemResponses().forEach(function (ir) {
      var id = ir.getItem().getId();
      var v = ir.getResponse();
      if (storeIds[id]) store = String(v);
      else if (nameIds[id]) by = String(v);
      else if (dateIds[id]) stated = String(v);
    });
    return {
      date: daily ? checklistBusinessDate_(stated, ts) :
        (stated && stated.match(/^\d{4}-\d{2}-\d{2}$/) ? stated : isoDate_(ts)),
      store: canonStore_(store),
      by: by,
      at: ts.toISOString()
    };
  });
}

/** A linked responses spreadsheet. */
function fromSheet_(url, daily) {
  var id = sheetIdFrom_(url);
  if (!id) throw new Error('Invalid response sheet');
  var book = SpreadsheetApp.openById(id);
  var sh = book.getSheetByName('Form Responses 1') || book.getSheets()[0];
  var zone = book.getSpreadsheetTimeZone();
  var rows = sh.getRange(1, 1, Math.max(sh.getLastRow(), 1), daily ? 4 : sh.getLastColumn()).getValues();

  var head = rows[0].map(function (c) { return String(c).trim().toLowerCase(); });
  var cStore = -1, cName = -1, cDate = -1;
  for (var i = 0; i < head.length; i++) {
    if (cStore < 0 && head[i].indexOf('store') >= 0) cStore = i;
    if (cName < 0 && head[i].indexOf('name') >= 0 && head[i].indexOf('store') < 0) cName = i;
    if (cDate < 0 && head[i] === 'date') cDate = i;
  }
  if (cStore < 0 || (daily && (head[0] !== 'timestamp' || cDate < 0))) throw new Error('Check the response sheet headers');

  var out = [];
  for (var r = 1; r < rows.length; r++) {
    var stamp = rows[r][0];
    var when = (stamp instanceof Date) ? stamp : new Date(stamp);
    if (!stamp || isNaN(when.getTime())) continue;
    var stated = cDate >= 0 ? rows[r][cDate] : '';
    var businessDate = stated instanceof Date ? Utilities.formatDate(stated, zone, 'yyyy-MM-dd') : String(stated).trim();
    if (daily) businessDate = checklistBusinessDate_(businessDate, when);
    else if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) businessDate = isoDate_(when);
    out.push({
      date: businessDate,
      store: canonStore_(rows[r][cStore]),
      by: cName >= 0 ? String(rows[r][cName] || '') : '',
      at: when.toISOString()
    });
  }
  return out;
}

function checklistBusinessDate_(stated, timestamp) {
  var iso = String(stated || '').trim();
  var us = iso.match(/^(\d{1,2})\/(\d{1,2})\/(20\d{2})$/);
  if (us) iso = us[3] + '-' + ('0' + us[1]).slice(-2) + '-' + ('0' + us[2]).slice(-2);
  if (/^20\d{2}-\d{2}-\d{2}$/.test(iso)) {
    var parsed = new Date(iso + 'T12:00:00Z');
    if (!isNaN(parsed.getTime()) && parsed.toISOString().slice(0,10) === iso) {
      // Compare local dates only for an apparent future-year typo.
      if (parsed.getTime() - timestamp.getTime() > 360 * 86400000) {
        var submitted = Utilities.formatDate(timestamp, 'America/Chicago', 'yyyy-MM-dd');
        if (+iso.slice(0,4) === +submitted.slice(0,4)+1 && iso.slice(4) === submitted.slice(4)) return submitted;
      }
      return iso;
    }
  }
  return Utilities.formatDate(timestamp, 'America/Chicago', 'yyyy-MM-dd');
}

// ---------------------------------------------------------------- nudges

/**
 * Run once from the editor to switch the reminder emails on. Safe to re-run —
 * it clears its own triggers first.
 */
var OUR_TRIGGERS = ['nudgeMorning', 'nudgeEvening', 'weeklySelfCheck'];

function installNudges() {
  removeNudges();
  ScriptApp.newTrigger('nudgeMorning').timeBased().atHour(11).everyDays(1).create();
  ScriptApp.newTrigger('nudgeEvening').timeBased().atHour(19).everyDays(1).create();
  ScriptApp.newTrigger('weeklySelfCheck').timeBased()
    .onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(8).create();
  return 'Installed: nudges at 11am and 7pm, self-check Monday 8am.';
}

function removeNudges() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (OUR_TRIGGERS.indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t);
  });
  return 'Removed.';
}

/* ---------------------------------------------------------------------------
   WEEKLY SELF-CHECK
   Not a compliance report. This is the thing that tells you the plumbing broke,
   in days rather than whenever somebody happens to notice. It deliberately reports
   what it FAILED to do as loudly as what it managed.
   --------------------------------------------------------------------------- */
function weeklySelfCheck() {
  var to = setting_('nudge.to', '');
  if (!to) return;

  var today = new Date();
  var end = isoDate_(today);
  var startD = new Date(today.getTime() - 6 * 86400000);
  var start = isoDate_(startD);

  var lines = [];
  lines.push('Ops Deck self-check — ' + start + ' to ' + end);
  lines.push('');

  // what landed
  var rows = [];
  var readErr = '';
  try { rows = rowsInRange_(start, end); }
  catch (e) { readErr = String(e); }

  if (readErr) {
    lines.push('COULD NOT READ THE LOG: ' + readErr);
  } else {
    var byStore = {}, byDay = {};
    rows.forEach(function (r) {
      var s = String(r[2]), d = asISO_(r[1]);
      byStore[s] = (byStore[s] || 0) + 1;
      byDay[d] = (byDay[d] || 0) + 1;
    });
    var stores = pilotStores_();
    lines.push('Ticks recorded: ' + rows.length);
    lines.push('Days with any activity: ' + Object.keys(byDay).length + ' of 7');
    lines.push('');
    lines.push('BY STORE');
    stores.forEach(function (s) {
      lines.push('  ' + s + ' — ' + (byStore[s] || 0) + (byStore[s] ? '' : '   <-- nothing all week'));
    });
    var strangers = Object.keys(byStore).filter(function (s) { return stores.indexOf(s) < 0; });
    if (strangers.length) lines.push('  Outside the pilot list: ' + strangers.join(', '));
    lines.push('');
  }

  // is everything it depends on actually readable
  lines.push('DEPENDENCIES');
  var totalRows = 0;
  try { totalRows = ticksSheet_().getLastRow() - 1; } catch (e) {}
  lines.push('  Active tick log: ' + totalRows + ' rows');

  var checks = [
    ['Schedule workbook', function () { var r = readSchedule_(); return r.ok ? Object.keys(r.periods).length + ' periods' : r.error; }],
    ['EOD workbook (pace)', function () { var r = readPace_(); return r.ok ? Object.keys(r.stores).length + ' stores' : r.error; }],
    ['Form responses', function () {
      var r = readForms_(start, end);
      if (r.problems && r.problems.length) return 'PROBLEM — ' + r.problems.join('; ');
      if (!r.tasks.length) return 'none connected';
      return r.tasks.join(', ');
    }]
  ];
  checks.forEach(function (c) {
    var v;
    try { v = c[1](); } catch (e) { v = 'FAILED — ' + String(e); }
    lines.push('  ' + c[0] + ': ' + v);
  });

  lines.push('');
  lines.push('If a store reads zero all week, check the build number in that tablet\'s footer');
  lines.push('before assuming anyone skipped anything.');

  MailApp.sendEmail(to, 'Ops Deck self-check — ' + end, lines.join('\n'));
}

// Clamp the day to the end of the target calendar month, including leap years.
function tickCutoff_(today, months) {
  if (!Number.isInteger(months) || months < 1) throw Error('Retention must be at least one calendar month.');
  var parts = today.split('-').map(Number);
  var end = new Date(Date.UTC(parts[0],parts[1]-months,0));
  end.setUTCDate(Math.min(parts[2],end.getUTCDate()));
  return end.toISOString().slice(0,10);
}

function archiveOldTicks(keepMonths) {
  var zone = 'America/Chicago', today = Utilities.formatDate(new Date(),zone,'yyyy-MM-dd');
  var cutoff = tickCutoff_(today,typeof keepMonths === 'number' ? keepMonths : 1);
  var midnight = Utilities.parseDate(cutoff,zone,'yyyy-MM-dd').getTime();
  return withTickLock_(function() {
    var sh = ticksSheet_(), rows = sh.getDataRange().getValues(), header = rows.shift();
    // A successful cut followed by an interruption can leave blank leading rows.
    var blanks = 0;
    while (blanks < rows.length && rows[blanks].every(function(v){return v === '';})) blanks++;
    if (blanks) {
      if (!sh.getRange(2,1,blanks,header.length).isBlank()) throw Error('Unexpected content in leading tick rows.');
      sh.deleteRows(2,blanks);
      rows = rows.slice(blanks);
      SpreadsheetApp.flush();
    }
    // Move a prefix in original append order. Business dates may be backdated.
    var count = 0;
    while (count < rows.length) {
      var stamp = rows[count][0];
      if (!(stamp instanceof Date) || isNaN(stamp.getTime())) throw Error('Check Recorded in Ticks row '+(count+2)+'.');
      if (stamp.getTime() >= midnight) break;
      count++;
    }
    if (!count) return 'No ticks to archive before '+cutoff+'.';
    var archive = tab_('Ticks Archive',header);
    if (JSON.stringify(archive.getRange(1,1,1,header.length).getValues()[0]) !== JSON.stringify(header))
      throw Error('The tick archive header does not match the active log.');
    // The workbook owner runs retention and keeps edit access automatically.
    var protection = archive.getProtections(SpreadsheetApp.ProtectionType.SHEET)[0] || archive.protect();
    protection.setDescription('Ops Deck historical tick log');
    protection.removeEditors(protection.getEditors());
    if (protection.canDomainEdit()) protection.setDomainEdit(false);
    var destRow = archive.getLastRow()+1;
    var extra = destRow+count-1-archive.getMaxRows();
    if (extra > 0) archive.insertRowsAfter(archive.getMaxRows(),extra);
    var block = rows.slice(0,count), dates = Object.create(null);
    var props = PropertiesService.getScriptProperties();
    var maxDate = props.getProperty('TICKS_ARCHIVE_MAX_DATE') || '';
    function include(row) {
      var date = tickBusinessDate_(row[1],dates);
      if (date > maxDate) maxDate = date;
    }
    if (!maxDate && destRow > 2) archive.getDataRange().getValues().slice(1).forEach(include);
    block.forEach(include);
    // Publish before the cut so a retry never skips records that already moved.
    props.setProperty('TICKS_ARCHIVE_MAX_DATE',maxDate);
    var source = sh.getRange(2,1,count,header.length);
    var target = archive.getRange(destRow,1,count,header.length);
    source.moveTo(target);
    SpreadsheetApp.flush();
    if (JSON.stringify(target.getValues()) !== JSON.stringify(block) || !source.isBlank())
      throw Error('Check the moved tick rows before compacting the active tab.');
    sh.deleteRows(2,count);
    SpreadsheetApp.flush();
    return 'Archived '+count+' ticks recorded before '+cutoff+'.';
  });
}

function runDailyTickRetention() {
  console.log(archiveOldTicks(1));
}

function installTickRetention() {
  var present = ScriptApp.getProjectTriggers().some(function(t){return t.getHandlerFunction() === 'runDailyTickRetention';});
  if (!present) ScriptApp.newTrigger('runDailyTickRetention').timeBased().inTimezone('America/Chicago').atHour(3).everyDays(1).create();
}

function nudgeMorning() { sendNudge_('morning', ['opening', 'bankAM']); }
function nudgeEvening() { sendNudge_('evening', ['closing', 'bankPM', 'eod']); }

function sendNudge_(which, tasks) {
  var to = setting_('nudge.to', '');
  if (!to) return;                                   // nobody configured — stay quiet

  var day = new Date();
  if (day.getDay() === 0) return;                    // stores are shut on Sunday
  var iso = isoDate_(day);

  var stores = pilotStores_();
  var done = [], missing = [], unverified = [];
  var dailyTask = which === 'morning' ? 'opening' : 'closing';
  var forms = readForms_(iso, iso, true);
  var readable = forms.tasks.indexOf(dailyTask) >= 0;
  var formDay = forms.days[iso] || {};
  var initials = readInitials_(iso, iso, '');
  var sheetDay = initials.days[iso] || {}, coverage = initials.coverage[iso] || {};

  stores.forEach(function (s) {
    var form = (formDay[s] || {})[dailyTask];
    var gaps = [], unknown = [], details = [];
    tasks.forEach(function(t){
      var verified = t === dailyTask ? readable : (coverage[s] || {})[t];
      var entry = t === dailyTask ? form : (sheetDay[s] || {})[t];
      if (verified === 'closed') return;
      if (!verified) unknown.push(t);
      else if (!entry) gaps.push(t);
      else details.push(t + ' ' + (entry.at ?
        Utilities.formatDate(new Date(entry.at),'America/Chicago','h:mm a') + ' CT ' + entry.status : entry.by));
    });
    if (unknown.length) unverified.push(s + ' — ' + unknown.join(', '));
    if (gaps.length) missing.push(s + ' — still open: ' + gaps.join(', '));
    else if (!unknown.length) done.push(s + ' — ' + details.join(', '));
  });

  var label = which === 'morning' ? 'Morning check' : 'Evening check';
  var subject = missing.length
    ? 'Ops Deck: ' + missing.length + ' of ' + stores.length + ' outstanding (' + which + ')'
    : (unverified.length ? 'Ops Deck: checklist verification unavailable' : 'Ops Deck: all clear (' + which + ')');

  var body = label + ' — ' + iso + '\n';
  body += 'Covering ' + stores.length + ' store' + (stores.length === 1 ? '' : 's') + '.\n\n';

  if (done.length) {
    body += 'DONE (' + done.length + ')\n' + done.join('\n') + '\n\n';
  }
  if (missing.length) {
    body += 'OUTSTANDING (' + missing.length + ')\n' + missing.join('\n') + '\n\n';
  } else if (!unverified.length) {
    body += 'Nothing outstanding.\n\n';
  }
  if (unverified.length) body += 'UNABLE TO VERIFY\n' + unverified.join('\n') + '\n';
  body += 'Checklist times come from Google Forms. Banking and EOD use the dated initials in their workbooks.\n';

  MailApp.sendEmail(to, subject, body);
}

// Bank titles identify a calendar month. Period 1 of sales year 2026 began
// December 21, 2025. Each sales year in the deck has 13 four-week periods.
function bankMonth_(title) {
  var months = 'january february march april may june july august september october november december'.split(' ');
  var words = String(title).toLowerCase().match(/[a-z]+|[0-9]+/g) || [];
  var years = words.filter(function(w) { return /^20\d\d$/.test(w); });
  var named = months.filter(function(m) { return words.indexOf(m) >= 0 || words.indexOf(m.slice(0,3)) >= 0; });
  if (years.length === 1 && named.length === 1) return years[0] + '-' + ('0' + (months.indexOf(named[0])+1)).slice(-2);
  var iso = String(title).match(/\b(20\d{2})[-_ /](0?[1-9]|1[0-2])\b/);
  if (years.length === 1 && !named.length && iso) return iso[1] + '-' + ('0'+iso[2]).slice(-2);
  throw Error('Banking needs a month and year in its workbook title, such as January 2027 Banking Sheet.');
}

function eodPeriods_(numbers, year, today) {
  var anchor = Date.UTC(2025,11,21), day = 86400000, when = Date.parse(today);
  var salesYear = 2026 + Math.floor((when-anchor)/(364*day));
  var years = year ? [year] : [salesYear-1,salesYear,salesYear+1];
  var best, distance = Infinity;
  years.forEach(function(y) {
    var dates = numbers.map(function(n) {
      var start = anchor + ((y-2026)*364 + (n-1)*28)*day;
      return {start:new Date(start).toISOString().slice(0,10), n:n};
    });
    var gap = Math.min.apply(null, dates.map(function(p) {
      var start = Date.parse(p.start);
      return Math.max(0, start-when, when-start-27*day);
    }));
    if (gap < distance) { best = dates; distance = gap; }
  });
  return best;
}

// The shared settings endpoint runs as the deck owner. Only onboard finance
// templates maintained by the organization or by an existing workbook editor.
function financeTeamBook_(book, id, kind) {
  var seed = JSON.parse(PropertiesService.getScriptProperties().getProperty('INITIALS_SOURCES') || '{}');
  var prior = kind === 'banking' ? Object.keys(seed.banking || {}).map(function(m){return seed.banking[m];})
                                : (seed.eod || []).map(function(p){return p.id;});
  if (prior.indexOf(id) >= 0) return true;
  function emails(sheet) {
    var users = sheet.getEditors().concat([sheet.getOwner()]);
    return users.filter(Boolean).map(function(user){return String(user.getEmail() || '').toLowerCase();}).filter(Boolean);
  }
  var team = emails(ss_()), people = emails(book);
  function common() { return people.some(function(email){return team.indexOf(email) >= 0;}); }
  if (common()) return true;
  return prior.some(function(anchor){
    try { team = emails(SpreadsheetApp.openById(anchor)); return common(); }
    catch (err) { return false; }
  });
}

function inspectInitialsBook_(kind, id, today) {
  var book;
  try { book = SpreadsheetApp.openById(id); }
  catch (err) { throw Error('The Ops Deck cannot open the ' + kind.toUpperCase() + ' workbook. Check its link and Google sharing, then save again.'); }
  if (!financeTeamBook_(book,id,kind)) throw Error('The new workbook must have an owner or editor in common with the Ops Deck log or an existing finance template. Check Google sharing and save again.');
  var title = book.getName(), groups = {}, plain = false;
  var isBank = kind === 'banking';
  var month = isBank ? bankMonth_(title) : '';
  var legacy = title.match(/\b(1[0-3]|[1-9])\s+(\d{2})\s+EOD\b/i);
  var label = title.match(/\b(?:P(?:eriod)?\s*)(1[0-3]|[1-9])\b(?:\s*[-–—]\s*(?:P(?:eriod)?\s*)?(1[0-3]|[1-9])\b)?/i);
  var start = label ? +label[1] : legacy ? +legacy[1] : 0;
  var end = label && label[2] ? +label[2] : start;
  if (!isBank && end < start) throw Error('Use an EOD workbook covering periods in one sales year.');
  var sheets = book.getSheets(), hasNumbered = sheets.some(function(sh) { return /^P\d+\s+/i.test(sh.getName()); });
  plain = !isBank && !hasNumbered;
  if (plain && (!start || start !== end)) throw Error('Name the sales period in the EOD workbook title or use period-labeled store tabs.');
  sheets.forEach(function(sh){
    var name = sh.getName(), period = 0;
    if (!isBank) {
      var match = name.match(/^P(1[0-3]|[1-9])\s+(.+)$/i);
      if (!plain && !match) return;
      period = plain ? start : +match[1];
      if (start && (period < start || period > end)) return;
      if (match) name = match[2];
    }
    var store = canonStore_(name);
    if (STORES.indexOf(store) < 0) return;
    var group = groups[period] || (groups[period] = {});
    if (group[store]) throw Error('Two workbook tabs match the same store. Check the tab names and save again.');
    group[store] = sh;
  });
  var numbers = Object.keys(groups).map(Number).sort(function(a,b){return a-b;});
  if (!numbers.length || (!isBank && start && numbers.length !== end-start+1)) {
    throw Error('The ' + kind.toUpperCase() + ' workbook is missing the expected store tabs. Check the link and period labels.');
  }
  numbers.forEach(function(n) {
    var group = groups[n], sample = group[Object.keys(group)[0]];
    var rows = sample.getRange(isBank ? 'A4:B5' : 'A6:B7').getDisplayValues();
    var parsed = initialsRows_(rows, isBank ? 'bank' : 'eod');
    if (!parsed || !parsed[1]) throw Error('The ' + kind.toUpperCase() + ' workbook needs the usual dated Initials column on its store tabs.');
  });
  if (isBank) return {id:id, month:month};
  var year = title.match(/\b(20\d\d)\b/);
  return {id:id, periods:eodPeriods_(numbers, year ? +year[1] : legacy ? 2000+(+legacy[2]) : 0, today), plain:plain};
}

function saveWorkbookSettings_(map, by) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var now = new Date(), today = Utilities.formatDate(now, 'America/Chicago', 'yyyy-MM-dd');
    var state = workbookSettings_(), rows = [], messages = [];
    var settings = state.settings;
    function row(k,v) { rows.push([now,k,v,String(by || '').replace(/^=/,"'=")]); }
    Object.keys(map).forEach(function(k) {
      if (!/^[a-zA-Z][\w.-]*$/.test(k) || ['constructor','prototype'].indexOf(k)>=0) throw Error('Invalid settings key.');
      var value = String(map[k] == null ? '' : map[k]).trim();
      if (k === 'link.banking' || k === 'link.eod') {
        var kind = k.slice(5);
        var link = value.match(/^https:\/\/docs\.google\.com\/spreadsheets\/(?:u\/\d+\/)?d\/([\w-]+)(?:[/?#]|$)/i);
        if (!link) throw Error('Paste a Google Sheets workbook link for ' + kind.toUpperCase() + ' before saving.');
        var id = link[1], known = state.known[kind][id];
        if (!known || sheetIdFrom_(settings[k]) !== id) {
          var source = known || inspectInitialsBook_(kind,id,today);
          row('_initials.' + kind, JSON.stringify(source));
          messages.push(kind === 'banking' ? 'Banking checks use ' + source.month + '.' :
            'EOD checks use ' + source.periods.map(function(p){return 'P' + p.n + ' (' + p.start + ')';}).join(', ') + '.');
        }
      }
      if (value === (settings[k] || '')) return;
      row(k,value.replace(/^=/,"'="));
      if (value) settings[k]=value; else delete settings[k];
    });
    if (rows.length) {
      var sh = settingsSheet_();
      sh.getRange(sh.getLastRow()+1,1,rows.length,4).setValues(rows);
      SpreadsheetApp.flush();
      cacheBust_();
    }
    return {ok:true, settings:settings, workbookUpdates:messages};
  } finally { lock.releaseLock(); }
}

// The existing script property supplies historical workbooks from before
// Admin tracked them. Each subsequent saved link overrides only its own dates.
function readInitials_(from, to, store) {
  var data = {ok:true, days:{}, coverage:{}};
  var valid = /^\d{4}-\d{2}-\d{2}$/;
  if (!valid.test(from) || !valid.test(to) || from > to ||
      Date.parse(to) - Date.parse(from) > 31 * 86400000) return {ok:false, error:'Invalid date range'};
  if (store && STORES.indexOf(store) < 0) return {ok:false, error:'Unknown store'};
  var sources = JSON.parse(PropertiesService.getScriptProperties().getProperty('INITIALS_SOURCES') || '{}');
  var saved = workbookSettings_();
  var today = Utilities.formatDate(new Date(), 'America/Chicago', 'yyyy-MM-dd');
  if (from <= today && today <= to) data.dailyLinks = dailyWorkbookLinks_(today,saved,sources);
  var books = {}, pages = {};
  function page(id, kind, period, plain) {
    var key = ['initials-v3', id, kind, period, plain ? 'plain' : 'numbered', store || 'all'].join(':');
    if (pages[key]) return pages[key];
    var hit = cacheGet_(key);
    if (hit) return pages[key] = hit;
    var result = {};
    try {
      var book = books[id] || (books[id] = SpreadsheetApp.openById(id));
      book.getSheets().forEach(function(sh) {
        var name = sh.getName(), location;
        if (kind === 'bank' || plain) location = canonStore_(name);
        else {
          var m = name.match(/^P(\d+)\s+(.+)$/i);
          if (!m || Number(m[1]) !== period) return;
          location = canonStore_(m[2]);
        }
        if (STORES.indexOf(location) < 0 || (store && location !== store)) return;
        var values = sh.getRange(kind === 'bank' ? 'A4:B35' : 'A6:B34').getDisplayValues();
        var parsed = initialsRows_(values, kind);
        if (parsed) result[location] = parsed;
      });
      cachePut_(key, result, 45);
    } catch(err) { console.warn('Initials workbook read failed: ' + kind); }
    return pages[key] = result;
  }
  for (var iso = from; iso <= to && iso <= today; iso = nextDay_(iso)) {
    var weekday = new Date(iso + 'T12:00:00Z').getUTCDay();
    if (weekday === 0) continue;
    data.days[iso] = {};
    data.coverage[iso] = {};
    var selection = datedWorkbooks_(iso,saved,sources);
    var bankId = selection.banking;
    if (bankId) addInitialsDay_(data, iso, page(bankId,'bank',0), Number(iso.slice(-2)), ['bankAM','bankPM']);
    var selected = selection.eod;
    if (selected) {
      addInitialsDay_(data, iso, page(selected.id,'eod',selected.n,selected.plain), selection.day, ['eod']);
    }
  }
  return data;
}

function datedWorkbooks_(iso, saved, legacy) {
  var month = iso.slice(0,7), ms = Date.parse(iso);
  var day = ((ms-Date.UTC(2025,11,21))/86400000 % 28+28) % 28;
  var start = new Date(ms-day*86400000).toISOString().slice(0,10);
  var eod = saved.eod[start];
  if (!eod) (legacy.eod || []).forEach(function(source) {
    var offset = (ms-Date.parse(source.start))/86400000;
    if (offset >= 0 && offset < source.count*28) {
      eod = {id:source.id,n:source.firstPeriod+Math.floor(offset/28)};
      day = offset % 28;
    }
  });
  return {banking:saved.banking[month] || (legacy.banking || {})[month],eod:eod,day:day};
}

function dailyWorkbookLinks_(date, saved, legacy) {
  var selected = datedWorkbooks_(date,saved,legacy);
  function url(key,id) {
    if (!id) return '';
    var configured = saved.settings['link.'+key];
    return sheetIdFrom_(configured) === id ? configured : 'https://docs.google.com/spreadsheets/d/'+id+'/edit';
  }
  return {date:date,banking:url('banking',selected.banking),eod:url('eod',selected.eod && selected.eod.id)};
}

function deckSettings_() {
  var saved = workbookSettings_();
  var legacy = JSON.parse(PropertiesService.getScriptProperties().getProperty('INITIALS_SOURCES') || '{}');
  var today = Utilities.formatDate(new Date(),'America/Chicago','yyyy-MM-dd');
  return {ok:true,settings:saved.settings,dailyLinks:dailyWorkbookLinks_(today,saved,legacy)};
}

function initialsRows_(values, kind) {
  var header = String(values[0][0]).trim().replace(/:$/, '').toLowerCase();
  if (String(values[0][1]).trim().toLowerCase() !== 'initials') return null;
  if (kind === 'bank' ? header !== 'date' && !(header === '' && Number((values[1] || [])[0]) === 1)
                      : header !== 'day' && header !== 'date') return null;
  var out = {};
  var weekdays = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  for (var i = 1; i < values.length; i++) {
    var label = String(values[i][0]).trim();
    var day = kind === 'bank' ? Number(label) : i;
    if (kind === 'bank' ? !/^\d{1,2}$/.test(label) || day < 1 || day > 31 :
        label.toLowerCase() !== String(weekdays[(i-1)%7]).toLowerCase()) continue;
    var initials = String(values[i][1]).trim();
    var entry = initials.replace(/^[\/,&+\s-]+|[\/,&+\s-]+$/g,'');
    var closed = /^(closed|holiday|thanksgiving|christmas)$/i.test(entry);
    var groups = entry.toUpperCase().split(/[\/,&+\s-]+/);
    var signed = !closed && !/^(?:N\/?A|NONE|OFF|PTO|SICK|TBD)$/i.test(entry) &&
      groups.every(function(g){ return /^[A-Z]{1,4}$/.test(g); });
    out[day] = {by:signed ? initials : '', closed:closed};
  }
  return out;
}

function addInitialsDay_(data, iso, stores, index, tasks) {
  Object.keys(stores).forEach(function(store){
    var cell = stores[store][index];
    if (!cell) return;
    var coverage = data.coverage[iso][store] || (data.coverage[iso][store] = {});
    var day = data.days[iso][store] || (data.days[iso][store] = {});
    tasks.forEach(function(task){
      coverage[task] = cell.closed ? 'closed' : 'read';
      if (cell.by) day[task] = {src:'initials', by:cell.by};
    });
  });
}
