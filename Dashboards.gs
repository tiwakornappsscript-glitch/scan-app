/**
 * Dashboard.gs
 * รายงานสรุปรายวัน / รายเดือน
 *  - จากแท็บ Plan (DueDate) + MatchingResult (IsLatest = TRUE)
 *  - "รายการส่ง" (trip) = หน่วยที่นับบนรายงาน
 *      CompareLevel ORDER_DAY : OrderNo | OrderKey|Dock | DeliveryDate
 *      อื่น ๆ                 : Invoice | InTrip  (ไม่มี Invoice ใช้ OrderNo|OrderKey|Dock)
 *  *** Matcher ต้องเขียน MatchingResult.GroupKey ให้ตรงกับ dashGroupKey_() ***
 */

function getAppUrl() { return ScriptApp.getService().getUrl(); }

function dashGroupKey_(level, o) {
  if (level === 'ORDER_DAY') {
    // Toyota ฯลฯ ใช้ OrderNo ซ้ำข้ามโรงงานในวันเดียวกัน → ต้องใส่ OrderKey (และ Dock เป็น fallback)
    var dd = o.DeliveryDate instanceof Date ? o.DeliveryDate : (o.DueDate instanceof Date ? o.DueDate : parseDate_(o.DeliveryDate) || parseDate_(o.DueDate));
    var ok = String(o.OrderKey || '').trim();
    var dock = String(o.ReceivingDock || o.Dock || '').trim();
    var base = String(o.OrderNo || '') + '|' + (ok || dock || '-');
    return base + '|' + fmtDate_(dd || new Date(0));
  }
  if (o.Invoice) return String(o.Invoice) + '|' + String(o.InTrip == null ? '' : o.InTrip);
  return String(o.OrderNo || '') + '|' + String(o.OrderKey || '') + '|' + String(o.ReceivingDock || '');
}

/**
 * สรุปผลสแกนของเที่ยวหนึ่ง (นับเฉพาะชั้น PLAN_VS_DOC)
 *  NA = ไม่มีแถวชั้นเอกสาร (เช่น Honda/MG) → ไม่นับเป็น "ยังไม่สแกน"
 */
function dashScanSummary_(list) {
  var total = 0, done = 0;
  (list || []).forEach(function (x) {
    if (!x || x.layer !== 'PLAN_VS_DOC') return;
    total++;
    if (String(x.scan || '').toUpperCase() === 'SCANNED') done++;
  });
  var st = !total ? 'NA' : (done === 0 ? 'NONE' : (done === total ? 'DONE' : 'PARTIAL'));
  return { scanStatus: st, scanDone: done, scanTotal: total };
}

function dashAgg_() {
  return {
    trips: 0, qty: 0, pass: 0, fail: 0, pending: 0, incomplete: 0,
    scanNone: 0, scanPartial: 0, scanDone: 0, scanNA: 0,
    complete: 0, fix: 0
  };
}

/** เพิ่ม 1 เที่ยวเข้า agg: complete = PASS และสแกนครบ/ไม่ต้องสแกน, fix = FAIL */
function dashAdd_(agg, trip) {
  var s = String(trip.status || 'PENDING').toLowerCase();
  agg.trips++;
  agg.qty += Number(trip.qty) || 0;
  if (agg[s] !== undefined) agg[s]++;
  if (trip.incomplete) agg.incomplete++;
  var sc = trip.scanStatus || 'NA';
  if (sc === 'DONE') agg.scanDone++;
  else if (sc === 'PARTIAL') agg.scanPartial++;
  else if (sc === 'NONE') agg.scanNone++;
  else agg.scanNA++;
  if (s === 'pass' && (sc === 'DONE' || sc === 'NA')) agg.complete++;
  if (s === 'fail') agg.fix++;
  return agg;
}

/** passRate สูตรเดิม; scanRate = DONE / (DONE+PARTIAL+NONE) ตัด NA ออกจากฐาน */
function dashRates_(agg) {
  var base = agg.scanDone + agg.scanPartial + agg.scanNone;
  agg.passRate = agg.trips ? Math.round(agg.pass * 1000 / agg.trips) / 10 : 0;
  agg.scanRate = base ? Math.round(agg.scanDone * 1000 / base) / 10 : 0;
  return agg;
}

function dashTally_(trips) {
  var tot = dashAgg_(), byC = {}, days = {};
  (trips || []).forEach(function (g) {
    dashAdd_(tot, g);
    dashAdd_(byC[g.customer] = byC[g.customer] || dashAgg_(), g);
    dashAdd_(days[g.day] = days[g.day] || dashAgg_(), g);
  });
  dashRates_(tot);
  Object.keys(byC).forEach(function (c) { dashRates_(byC[c]); });
  Object.keys(days).forEach(function (d) { dashRates_(days[d]); });
  return { tot: tot, byC: byC, days: days };
}

// ---------- Pipeline 4 ขั้นต่อวัน: แผน → Shipping Schedule → เอกสารลูกค้า → สแกน ----------

/** ผลสแกนของเที่ยวหนึ่งจากแถว ScanLog (CHK_*) — parseFn = ScCore.parse */
function dashScanOutcome_(entries, parseFn) {
  // เที่ยวจะมีแถวใน ScanLog ได้ก็ต่อเมื่อเปิดเที่ยวด้วย QR Pick List แล้ว → มีแถวใดๆ = สแกน Pick List แล้ว
  // (ข้อมูลเก่าก่อนมี CHK_OPEN ก็อนุมานแบบนี้ได้)
  var o = { pick: !!(entries && entries.length), doc: false, bad: 0 };
  (entries || []).forEach(function (e) {
    var res = String(e.result || '');
    if (res === 'CHK_WRONG_TRIP' || res === 'CHK_OVER' || res === 'CHK_UNKNOWN') { o.bad++; return; }
    if (res !== 'CHK_OK' && res !== 'CHK_WARN') return;
    var t = '';
    try { t = (parseFn(e.raw) || {}).type || ''; } catch (x) { t = ''; }
    if (t === 'PICKLIST') o.pick = true;
    else if (t && t !== 'UNKNOWN' && t !== 'KEYTOTAL') o.doc = true;
  });
  return o;
}

/** ผลเทียบของขั้น Pick List / เอกสาร จากรายการเที่ยว */
function dashCompareStage_(rows, trips, key, applicable) {
  var total = trips.length, pass = 0, fail = 0;
  trips.forEach(function (t) { var s = t[key]; if (s === 'PASS') pass++; else if (s === 'FAIL') fail++; });
  var state;
  if (!applicable) state = 'NA';
  else if (!rows) state = 'MISSING';
  else if (fail) state = 'MISMATCH';
  else if (total && pass === total) state = 'MATCH';
  else state = 'UNCHECKED';
  return { state: state, pass: pass, fail: fail, total: total, rows: rows || 0 };
}

/**
 * สถานะ 4 ขั้นของ (วัน × ลูกค้า)
 * f = { planRows, noPlan, future, pickRows, docRows, docApplicable }
 * trips = [{pickStatus, docStatus, scanPick, scanDoc, scanBad}]
 */
function dashStages_(f, trips) {
  trips = trips || [];
  var plan = f.planRows > 0 ? 'UPLOADED' : (f.noPlan ? 'NO_PLAN' : (f.offDay ? 'OFF' : (f.optional ? 'OPTIONAL' : (f.future ? 'WAIT' : 'MISSING'))));
  var out = { plan: { state: plan, rows: f.planRows || 0, trips: trips.length, orphan: plan === 'UPLOADED' ? 0 : (f.pickRows || 0) + (f.docRows || 0) } };
  if (plan !== 'UPLOADED') {
    out.pick = { state: 'NA', pass: 0, fail: 0, total: 0, rows: 0 };
    out.doc = { state: 'NA', pass: 0, fail: 0, total: 0, rows: 0 };
    out.scan = { state: 'NA', result: 'NONE', scanned: 0, total: 0, bad: 0 };
    return out;
  }
  out.pick = dashCompareStage_(f.pickRows, trips, 'pickStatus', true);
  out.doc = dashCompareStage_(f.docRows, trips, 'docStatus', f.docApplicable !== false);
  var p = 0, d = 0, scanned = 0, bad = 0;
  trips.forEach(function (t) {
    if (t.scanPick) p++;
    if (t.scanDoc) d++;
    if (t.scanPick || t.scanDoc) scanned++;
    bad += Number(t.scanBad) || 0;
  });
  out.scan = {
    state: p && d ? 'PICK_DOC' : (p ? 'PICK' : (d ? 'DOC' : 'NONE')),
    result: bad ? 'MISMATCH' : (scanned ? 'MATCH' : 'NONE'),
    scanned: scanned, total: trips.length, bad: bad
  };
  return out;
}

var DASH_PRIORITY_ = {
  cmp: ['MISMATCH', 'MISSING', 'UNCHECKED', 'MATCH', 'NA'],
  plan: ['MISSING', 'UPLOADED', 'NO_PLAN', 'WAIT']
};

/** สรุปหลายลูกค้าเป็นสถานะเดียวของวัน (plan: มีแผนอย่างน้อยหนึ่งรายก็ถือว่าอัปโหลดแล้ว) */
function dashWorst_(kind, states) {
  var set = {}; (states || []).forEach(function (s) { set[s] = 1; });
  if (kind === 'plan') {
    if (set.UPLOADED) return 'UPLOADED';
    if (set.MISSING) return 'MISSING';
    if (set.NO_PLAN) return 'NO_PLAN';
    if (set.OFF) return 'OFF';
    if (set.WAIT) return 'WAIT';
    return set.OPTIONAL ? 'OPTIONAL' : 'MISSING';
  }
  var order = DASH_PRIORITY_.cmp;
  for (var i = 0; i < order.length; i++) if (set[order[i]]) return order[i];
  return 'NA';
}

function dashRollScan_(list) {
  var r = { scanned: 0, total: 0, bad: 0, result: 'NONE', kind: 'NONE' }, p = false, d = false;
  (list || []).forEach(function (s) {
    r.scanned += s.scanned || 0; r.total += s.total || 0; r.bad += s.bad || 0;
    if (s.state === 'PICK' || s.state === 'PICK_DOC') p = true;
    if (s.state === 'DOC' || s.state === 'PICK_DOC') d = true;
  });
  r.result = r.bad ? 'MISMATCH' : (r.scanned ? 'MATCH' : 'NONE');
  r.kind = p && d ? 'PICK_DOC' : (p ? 'PICK' : (d ? 'DOC' : 'NONE'));
  return r;
}

/** วันที่ 'yyyy-MM-dd' เป็นวันทำงานไหม (workdays = '1,2,3,4,5,6' โดย 1=จันทร์ … 7=อาทิตย์; ค่าเพี้ยน/ว่าง = จันทร์–เสาร์) */
function dashIsWorkday_(day, workdays) {
  var m = String(day || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return true;
  var js = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getDay(), iso = js === 0 ? 7 : js;
  var set = {}, n = 0;
  String(workdays == null ? '' : workdays).split(/[,\s]+/).forEach(function (x) { var v = Number(x); if (v >= 1 && v <= 7) { set[v] = 1; n++; } });
  if (!n) set = { 1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1 };
  return !!set[iso];
}

/** 'MG, aat' -> { MG: 1, AAT: 1 } */
function dashParseList_(str) {
  var m = {};
  String(str == null ? '' : str).split(/[,;\n]+/).forEach(function (x) { x = x.trim().toUpperCase(); if (x) m[x] = 1; });
  return m;
}

/** สร้าง pipeline ต่อวัน × ลูกค้า (ฟังก์ชันบริสุทธิ์ ทดสอบนอก Apps Script ได้) */
function dashBuildPipeline_(o) {
  var out = {}, byDC = {};
  (o.trips || []).forEach(function (t) { var k = t.day + '|' + t.customer; (byDC[k] = byDC[k] || []).push(t); });
  (o.days || []).forEach(function (day) {
    var names = {};
    (o.customers || []).forEach(function (c) { if (c.Active) names[c.CustomerName] = c; });
    (o.customers || []).forEach(function (c) { if (o.planRows[day + '|' + c.CustomerName]) names[c.CustomerName] = c; });
    Object.keys(o.planRows || {}).forEach(function (k) {
      var p = k.split('|'); if (p[0] === day && !names[p[1]]) names[p[1]] = { CustomerName: p[1], Active: false, Parser: '' };
    });
    var list = [], states = { plan: [], pick: [], doc: [], scanList: [] }, missing = [];
    Object.keys(names).sort().forEach(function (cn) {
      var c = names[cn], k = day + '|' + cn;
      var np = o.noPlan[k] !== undefined ? o.noPlan[k] : o.noPlan[day + '|ALL'];
      var st = dashStages_({
        planRows: o.planRows[k] || 0, noPlan: np !== undefined, future: day > o.today, offDay: !dashIsWorkday_(day, o.workdays), optional: !!(o.optional || {})[cn],
        pickRows: (o.pickRows || {})[k] || 0, docRows: (o.docRows || {})[k] || 0, docApplicable: !!c.Parser
      }, byDC[k] || []);
      st.customer = cn; st.note = np !== undefined ? String(np) : '';
      st.noPlanScope = np === undefined ? '' : (o.noPlan[k] !== undefined ? 'CUSTOMER' : 'ALL');
      list.push(st);
      states.plan.push(st.plan.state); states.pick.push(st.pick.state); states.doc.push(st.doc.state); states.scanList.push(st.scan);
      if (st.plan.state === 'MISSING') missing.push(cn);
    });
    out[day] = {
      customers: list, missing: missing,
      summary: {
        plan: dashWorst_('plan', states.plan), pick: dashWorst_('cmp', states.pick), doc: dashWorst_('cmp', states.doc),
        scan: dashRollScan_(states.scanList)
      }
    };
  });
  return out;
}

/** อ่านเฉพาะคอลัมน์ที่ใช้ของแท็บ แล้วกรองตามช่วงวัน (ลดปริมาณข้อมูลที่ดึงจากชีต) */
function dashReadCols_(sheetName, names, dateName, from, to) {
  var sh = getSheet_(sheetName, true), H = HEADERS[sheetName];
  if (!sh || sh.getLastRow() < 2) return [];
  var idx = names.map(function (n) { return H.indexOf(n); }), lo = Math.min.apply(null, idx), hi = Math.max.apply(null, idx);
  var di = H.indexOf(dateName), vals = sh.getRange(2, lo + 1, sh.getLastRow() - 1, hi - lo + 1).getValues(), out = [];
  vals.forEach(function (r) {
    var t = dateOnlyTime_(r[di - lo]);
    if (t === null || t < from.getTime() || t > to.getTime()) return;
    var o = { _day: fmtDate_(new Date(t)) };
    names.forEach(function (n, k) { o[n] = r[idx[k] - lo]; });
    out.push(o);
  });
  return out;
}

/** ข้อมูลประกอบ pipeline: จำนวน Pick List/เอกสาร, วันที่ยืนยันไม่มีแผน, ผลสแกนต่อเที่ยว */
function dashAux_(from, to) {
  var aux = { pickRows: {}, docRows: {}, noPlan: {}, scan: {} };
  var calls = {};
  dashReadCols_(SHEET.PICKLIST, ['CheckDate', 'CustomerName', 'CallNo', 'Invoice', 'InTrip'], 'CheckDate', from, to).forEach(function (r) {
    var k = r._day + '|' + String(r.CustomerName).toUpperCase();
    aux.pickRows[k] = (aux.pickRows[k] || 0) + 1;
    var cn = String(r.CallNo || '').trim().toUpperCase();
    if (cn && r.Invoice) calls[r._day + '|' + cn] = r._day + '|' + String(r.Invoice).toUpperCase() + '|' + String(r.InTrip == null ? '' : r.InTrip);
  });
  dashReadCols_(SHEET.DOCS, ['CheckDate', 'CustomerName'], 'CheckDate', from, to).forEach(function (r) {
    var k = r._day + '|' + String(r.CustomerName).toUpperCase();
    aux.docRows[k] = (aux.docRows[k] || 0) + 1;
  });
  dashReadCols_(SHEET.NOPLAN, ['CheckDate', 'CustomerName', 'Note'], 'CheckDate', from, to).forEach(function (r) {
    aux.noPlan[r._day + '|' + (String(r.CustomerName || 'ALL').toUpperCase() || 'ALL')] = String(r.Note || '');
  });
  var ent = {};
  dashReadCols_(SHEET.SCAN, ['CheckDate', 'GroupKey', 'ScannedValue', 'Result'], 'CheckDate', from, to).forEach(function (r) {
    var gk = String(r.GroupKey).split('|');
    if (gk[0] !== 'CHK' || gk.length < 3) return;
    var tk = r._day + '|' + gk[1].toUpperCase();
    (ent[tk] = ent[tk] || []).push({ raw: r.ScannedValue, result: r.Result });
  });
  var parse = typeof ScCore !== 'undefined' && ScCore.parse ? ScCore.parse : function () { return {}; };
  Object.keys(ent).forEach(function (tk) { if (calls[tk]) aux.scan[calls[tk]] = dashScanOutcome_(ent[tk], parse); });
  return aux;
}

/**
 * รายงานหลัก
 * req: { mode:'day'|'month', date:'yyyy-MM-dd' }
 */
function dashCompute_(req) {
  {
    var IDX = indexMap_(HEADERS.Plan), N = HEADERS.Plan.length;
    var levels = {};
    getCustomers_().forEach(function (c) { levels[c.CustomerName] = c.CompareLevel; });

    var sh = getSheet_(SHEET.PLAN), last = sh.getLastRow();
    var data = last > 1 ? sh.getRange(2, 1, last - 1, N).getValues() : [];
    var minT = Infinity, maxT = -Infinity;
    data.forEach(function (r) {
      var t = dateOnlyTime_(r[IDX.DueDate]);
      if (t !== null) { if (t < minT) minT = t; if (t > maxT) maxT = t; }
    });
    var bounds = minT === Infinity ? null : { min: fmtDate_(new Date(minT)), max: fmtDate_(new Date(maxT)) };

    var base = parseDate_(req && req.date) || (bounds ? new Date(maxT) : new Date());
    var month = req && req.mode === 'month';
    var from = month ? new Date(base.getFullYear(), base.getMonth(), 1) : base;
    var to = month ? new Date(base.getFullYear(), base.getMonth() + 1, 0) : base;

    // ผลตรวจล่าสุด: customer|GroupKey -> รายการชั้นตรวจ
    var res = {}, mh = HEADERS.MatchingResult, MI = indexMap_(mh);
    var msh = getSheet_(SHEET.RESULT, true);
    if (msh && msh.getLastRow() > 1) {
      msh.getRange(2, 1, msh.getLastRow() - 1, mh.length).getValues().forEach(function (r) {
        var t = dateOnlyTime_(r[MI.CheckDate]);
        if (String(r[MI.IsLatest]).toUpperCase() !== 'TRUE' || t === null || t < from.getTime() || t > to.getTime()) return;
        var k = String(r[MI.CustomerName]).toUpperCase() + '|' + r[MI.GroupKey];
        (res[k] = res[k] || []).push({
          layer: String(r[MI.Layer] || ''),
          status: String(r[MI.Status] || ''),
          reason: String(r[MI.Reason] || ''),
          planQty: r[MI.PlanQty],
          pickQty: r[MI.PickQty],
          docQty: r[MI.DocQty],
          part: String(r[MI.PartNo] || r[MI.Article] || ''),
          invoice: String(r[MI.Invoice] || ''),
          orderNo: String(r[MI.OrderNo] || ''),
          scan: String(r[MI.ScanStatus] || '')
        });
      });
    }

    var aux = dashAux_(from, to);
    aux.planRows = {};
    var groups = {}, order = [];
    data.forEach(function (r) {
      if (String(r[IDX.RowState]) !== 'ACTIVE') return;
      var t = dateOnlyTime_(r[IDX.DueDate]);
      if (t === null || t < from.getTime() || t > to.getTime()) return;
      var o = {}; HEADERS.Plan.forEach(function (h, i) { o[h] = r[i]; });
      var cust = String(o.CustomerName).toUpperCase(), day = fmtDate_(new Date(t));
      var key = dashGroupKey_(levels[cust] || 'TRIP', o);
      var gk = day + '|' + cust + '|' + key;
      aux.planRows[day + '|' + cust] = (aux.planRows[day + '|' + cust] || 0) + 1;
      var g = groups[gk];
      if (!g) {
        g = groups[gk] = {
          day: day, customer: cust, key: key,
          dest: String(o.Destination || ''),
          invoice: String(o.Invoice || ''),
          inTrip: o.InTrip,
          orderNo: String(o.OrderNo || ''),
          orderKey: String(o.OrderKey || ''),
          orders: [],
          dock: String(o.ReceivingDock || ''),
          truck: String(o.IDTruck || ''),
          forwarder: String(o.Forwarder || ''),
          seal: String(o.SealNo || ''),
          time: String(o.DeliveryTime || ''),
          qty: 0, rows: 0,
          incomplete: false, missing: []
        };
        order.push(gk);
      }
      g.qty += Number(o.Qty) || 0; g.rows++;
      if (o.OrderNo && g.orders.indexOf(String(o.OrderNo)) < 0 && g.orders.length < 5) g.orders.push(String(o.OrderNo));
      if (o.OrderNo && !g.orderNo) g.orderNo = String(o.OrderNo);
      if (o.OrderKey && !g.orderKey) g.orderKey = String(o.OrderKey);
      if (o.Invoice && !g.invoice) g.invoice = String(o.Invoice);
      if (o.ReceivingDock && !g.dock) g.dock = String(o.ReceivingDock);
      if (String(o.DeliveryTime) && (!g.time || String(o.DeliveryTime) < g.time)) g.time = String(o.DeliveryTime);
      if (String(o.PlanStatus) === 'INCOMPLETE') {
        g.incomplete = true;
        String(o.MissingFields || '').split(',').forEach(function (m) {
          m = String(m || '').trim();
          if (m && g.missing.indexOf(m) < 0) g.missing.push(m);
        });
      }
    });

    var trips = order.map(function (gk) {
      var g = groups[gk];
      var list = res[g.customer + '|' + g.key] || [];
      var bad = list.filter(function (x) { return x.status !== 'PASS'; });
      g.status = !list.length ? 'PENDING' : (bad.length ? 'FAIL' : 'PASS');
      g.reason = bad.length ? bad[0].reason : (list.length ? 'ตรงกันทุกรายการ' : 'ยังไม่ได้ตรวจ');
      // สรุปแยกชั้น
      var pick = list.filter(function (x) { return x.layer === 'PLAN_VS_PICKLIST'; });
      var docs = list.filter(function (x) { return x.layer === 'PLAN_VS_DOC'; });
      g.pickStatus = !pick.length ? 'PENDING' : (pick.every(function (x) { return x.status === 'PASS'; }) ? 'PASS' : 'FAIL');
      g.docStatus = !docs.length ? 'PENDING' : (docs.every(function (x) { return x.status === 'PASS'; }) ? 'PASS' : 'FAIL');
      g.pickFail = pick.filter(function (x) { return x.status !== 'PASS'; }).length;
      g.docFail = docs.filter(function (x) { return x.status !== 'PASS'; }).length;
      g.layers = list.slice(0, 40).map(function (x) {
        return { layer: x.layer, status: x.status, reason: x.reason, part: x.part, planQty: x.planQty, pickQty: x.pickQty, docQty: x.docQty };
      });
      g.matchCount = list.length;
      var sm = dashScanSummary_(list);
      g.scanStatus = sm.scanStatus; g.scanDone = sm.scanDone; g.scanTotal = sm.scanTotal;
      g.complete = g.status === 'PASS' && (sm.scanStatus === 'DONE' || sm.scanStatus === 'NA');
      var so = aux.scan[g.day + '|' + String(g.invoice).toUpperCase() + '|' + String(g.inTrip == null ? '' : g.inTrip)] || { pick: false, doc: false, bad: 0 };
      g.scanPick = so.pick || list.some(function (x) { return x.layer === 'PLAN_VS_PICKLIST' && String(x.scan).toUpperCase() === 'SCANNED'; });
      g.scanDoc = so.doc || sm.scanDone > 0;
      g.scanBad = so.bad;
      return g;
    }).sort(function (a, b) {
      if (a.day !== b.day) return a.day < b.day ? -1 : 1;
      var ka = customerSortKey_(a.customer) + '|' + (a.time || '') + '|' + String(a.invoice || a.orderNo || '');
      var kb = customerSortKey_(b.customer) + '|' + (b.time || '') + '|' + String(b.invoice || b.orderNo || '');
      return ka < kb ? -1 : (ka > kb ? 1 : 0);
    });

    var out = {
      ok: true,
      mode: month ? 'month' : 'day',
      from: fmtDate_(from),
      to: fmtDate_(to),
      bounds: bounds,
      version: APP_VERSION,
      generatedAt: fmtDateTime_(new Date())
    };
    var tl = dashTally_(trips);
    var dayList = [], cur = new Date(from.getTime());
    while (cur.getTime() <= to.getTime() && dayList.length < 62) { dayList.push(fmtDate_(cur)); cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1); }
    out.pipeline = dashBuildPipeline_({
      trips: trips, days: dayList, customers: getCustomers_(), planRows: aux.planRows, pickRows: aux.pickRows,
      docRows: aux.docRows, noPlan: aux.noPlan, today: fmtDate_(new Date()), workdays: getConfig_().WORKDAYS,
      optional: dashParseList_(getConfig_().PLAN_OPTIONAL)
    });
    out.totals = tl.tot;
    out.byCustomer = tl.byC;
    if (month) out.days = tl.days;
    if (!month || (req && req.withTrips)) out.trips = trips;
    return out;
  }
}

// ---------- แคชผลรายงาน (ลดการอ่านชีตเมื่อมีหลายคนเปิดหน้านี้/อัปเดตอัตโนมัติ) ----------
var DASH_CACHE_TTL_ = 30;   // วินาที — โหลดด้วยมือ/หลังบันทึกไม่มีแผน ส่ง fresh:true เพื่อข้ามแคช

function dashCacheKey_(req) {
  var d = parseDate_(req && req.date), month = !!(req && req.mode === 'month');
  if (!d) return 'dash|' + (month ? 'm' : 'd') + '|latest';
  return 'dash|' + (month ? 'm|' + fmtDate_(new Date(d.getFullYear(), d.getMonth(), 1)).slice(0, 7) : 'd|' + fmtDate_(d));
}
function dashCacheGet_(key) {
  try { var v = CacheService.getScriptCache().get(key); return v ? JSON.parse(v) : null; } catch (e) { return null; }
}
function dashCachePut_(key, out) {
  try {
    var s = JSON.stringify(out);
    if (s.length < 90000) CacheService.getScriptCache().put(key, s, DASH_CACHE_TTL_);   // เพดานของ CacheService = 100KB/คีย์
  } catch (e) { /* แคชพลาดไม่ทำให้รายงานพัง */ }
}
function dashCacheClear_(date) {
  try {
    var d = parseDate_(date); if (!d) return;
    CacheService.getScriptCache().removeAll([
      dashCacheKey_({ date: fmtDate_(d), mode: 'day' }), dashCacheKey_({ date: fmtDate_(d), mode: 'month' }),
      'dash|d|latest', 'dash|m|latest'
    ]);
  } catch (e) { /* ไม่บังคับ */ }
}

function getDashboard(token, req) {
  return runGuarded_('DASH', token, false, function () {
    var key = dashCacheKey_(req);
    if (!(req && req.fresh)) { var hit = dashCacheGet_(key); if (hit) return hit; }
    var out = dashCompute_(req);
    dashCachePut_(key, out);
    return out;
  }, 'VIEWER');
}

/**
 * ส่งออกแถวรายงานรายวันแบบแบน (สำหรับ CSV ฝั่ง client)
 * req: { date:'yyyy-MM-dd' }
 */
function getDailyReportRows(token, req) {
  return runGuarded_('REPORT', token, false, function () {
    var month = !!(req && req.mode === 'month');
    // รายเดือน: คำนวณตรงๆ พร้อมรายการเที่ยวทุกวัน (ไม่ผ่านแคช เพราะแคชไม่เก็บ trips)
    var r = month ? dashCompute_({ mode: 'month', date: req && req.date, withTrips: true })
                  : getDashboard(token, { mode: 'day', date: req && req.date });
    if (!r || !r.ok) return r;
    if (month) r.trips = (r.trips || []).slice().sort(function (a, b) {
      return a.day < b.day ? -1 : a.day > b.day ? 1 : (String(a.time || '') < String(b.time || '') ? -1 : String(a.time || '') > String(b.time || '') ? 1 : 0);
    });
    var rows = (r.trips || []).map(function (g) {
      return {
        date: g.day,
        customer: g.customer,
        status: g.status,
        pickStatus: g.pickStatus,
        docStatus: g.docStatus,
        scanStatus: g.scanStatus,
        scanDone: g.scanDone,
        scanTotal: g.scanTotal,
        scanPick: g.scanPick ? 'Y' : '',
        scanDoc: g.scanDoc ? 'Y' : '',
        scanBad: g.scanBad || 0,
        time: g.time,
        destination: g.dest,
        invoice: g.invoice,
        inTrip: g.inTrip,
        orderNo: g.orderNo || '',
        orderKey: g.orderKey || '',
        orders: (g.orders || []).join(' '),
        dock: g.dock,
        truck: g.truck,
        seal: g.seal,
        forwarder: g.forwarder,
        qty: g.qty,
        planRows: g.rows,
        incomplete: g.incomplete ? 'Y' : '',
        missing: (g.missing || []).join(','),
        reason: g.reason
      };
    });
    return {
      ok: true,
      date: r.from,
      to: r.to,
      mode: month ? 'month' : 'day',
      generatedAt: r.generatedAt,
      totals: r.totals,
      byCustomer: r.byCustomer,
      rows: rows
    };
  }, 'VIEWER');
}


/**
 * ยืนยัน/ยกเลิก "วันนั้นไม่มีแผน"
 * req: { date:'yyyy-MM-dd', customer:'ALL'|ชื่อลูกค้า, note, undo:boolean }
 */
function setNoPlan(token, req) {
  return runGuarded_('NOPLAN', token, true, function (runId, auth) {
    var date = parseDate_(req && req.date);
    if (!date) throw expectedError_('กรุณาเลือกวันที่');
    var cust = String(req && req.customer || 'ALL').trim().toUpperCase() || 'ALL';
    var day = fmtDate_(date), sh = getSheet_(SHEET.NOPLAN), H = HEADERS.NoPlan;
    var rows = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, H.length).getValues() : [];
    var hit = [];
    rows.forEach(function (r, i) {
      var t = dateOnlyTime_(r[0]);
      if (t !== null && fmtDate_(new Date(t)) === day && String(r[1] || 'ALL').toUpperCase() === cust) hit.push(i + 2);
    });
    if (req && req.undo) {
      hit.reverse().forEach(function (n) { sh.deleteRow(n); });
      Log.info('NOPLAN', 'ยกเลิก "ไม่มีแผน" ' + day + ' ' + cust);
      dashCacheClear_(day);
      return { ok: true, date: day, customer: cust, removed: hit.length };
    }
    var plan = mtObjectsByDate_(SHEET.PLAN, 'DueDate', date, function (o) {
      return String(o.RowState || 'ACTIVE') === 'ACTIVE' && (cust === 'ALL' || String(o.CustomerName).toUpperCase() === cust);
    });
    if (plan.length) throw expectedError_('วันที่ ' + day + ' มีแผนอัปโหลดแล้ว ' + plan.length + ' แถว — ไม่สามารถยืนยันว่าไม่มีแผนได้');
    if (!hit.length) {
      var who = (auth && auth.username) || '';
      appendRows_(sh, [[date, cust, String(req && req.note || '').slice(0, 200), who, new Date()]], H.length, formatRow_(SHEET.NOPLAN));
      Log.info('NOPLAN', 'ยืนยันไม่มีแผน ' + day + ' ' + cust);
    }
    dashCacheClear_(day);
    return { ok: true, date: day, customer: cust, removed: 0 };
  }, 'USER');
}
