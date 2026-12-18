/**
 * ScanChecklist.gs — เช็กลิสต์ความครบของ Pick List + เอกสารจัดส่ง (ทุกลูกค้า: TOYOTA / MITSUBISHI / ISUZU / NISSAN / HONDA)
 *
 * Flow: ยิง QR Pick List เปิดเที่ยว (chkOpen) -> ยิงป้าย Kanban / KEY / PDS ทีละใบ
 *       Client ตัดสินทันที (ScCore.classify) แล้วส่งบันทึกเป็นชุดมาที่ chkRecord
 *       เมื่อครบทุกรายการและ MatchingResult ของกลุ่มนั้น PASS -> ตั้ง ScanStatus = SCANNED
 * เก็บสถานะใน ScanLog: GroupKey = 'CHK|<CallNo>|<yyyy-MM-dd>'
 */

var CHK_CUSTOMERS = { TOYOTA: 1, MITSUBISHI: 1, ISUZU: 1, NISSAN: 1, HONDA: 1 };
var CHK_COUNTED = { OK: 1, WARN: 1 };

function chkTripKey_(callNo, date) { return 'CHK|' + callNo + '|' + fmtDate_(date); }

/** สร้างโครงเที่ยวจาก Plan ที่ Invoice|InTrip ตรงกับ Pick List */
function chkBuildTrip_(date, callNo) {
  var picks = mtObjectsByDate_(SHEET.PICKLIST, 'CheckDate', date, function (o) {
    return String(o.CallNo || '').trim().toUpperCase() === callNo;
  }, true);
  if (!picks.length) return { error: 'ไม่พบ Pick List Call No. ' + callNo + ' ของวันที่ ' + fmtDate_(date) + ' — อัปโหลด/ตรวจ Pick List ในหน้า "ตรวจเอกสาร" ก่อน' };
  var inv = String(picks[0].Invoice || '').toUpperCase(), it = String(picks[0].InTrip == null ? '' : picks[0].InTrip);
  if (!inv) return { error: 'Pick List ใบนี้ยังไม่มีเลข Invoice — ตรวจผล Parse' };

  var plan = mtObjectsByDate_(SHEET.PLAN, 'DueDate', date, function (o) {
    return String(o.RowState || 'ACTIVE') === 'ACTIVE' &&
      String(o.Invoice || '').toUpperCase() === inv && String(o.InTrip == null ? '' : o.InTrip) === it;
  });
  if (!plan.length) return { error: 'ไม่พบแผน Invoice ' + inv + '-' + it + ' ในวันที่ ' + fmtDate_(date) };
  var cust = String(plan[0].CustomerName).toUpperCase();
  if (!CHK_CUSTOMERS[cust]) return { error: 'เช็กลิสต์สแกนยังไม่รองรับลูกค้า ' + cust };

  var trip = {
    callNo: callNo, customer: cust, invoice: inv, inTrip: it, keyCopies: 2,
    skipKey: cust === 'TOYOTA',   // Toyota ไม่ใช้/ไม่พิมพ์ใบ KEY-SKID ในการจัดส่ง — ไม่ต้องสแกนและไม่นับเป็นรายการค้าง
    truck: String(plan[0].IDTruck || ''), seal: String(plan[0].SealNo || ''),
    forwarder: String(plan[0].Forwarder || ''), dest: String(plan[0].Destination || ''),
    groups: []
  };
  plan.forEach(function (o) {
    var order = String(o.OrderNo || '').trim(), dock = ScCore.dockNorm(o.ReceivingDock);
    var g = null;
    trip.groups.forEach(function (x) { if (x.order === order && x.dock === dock) g = x; });
    if (!g) {
      g = { order: order, dock: dock, orderKey: ScCore.keyNorm(o.OrderKey), keyDisp: String(o.OrderKey || ''), dest: String(o.Destination || ''), parts: [], refs: [] };
      trip.groups.push(g);
    }
    var pn = ScCore.partNorm(o.PartNumber).slice(0, 12), p = null;
    g.parts.forEach(function (x) { if (x.part === pn) p = x; });
    if (!p) g.parts.push(p = { part: pn, qty: 0 });
    p.qty += Number(o.Qty) || 0;
  });
  if (cust === 'NISSAN' || cust === 'HONDA') chkAttachDocInfo_(date, trip, cust);
  return { trip: trip, picks: picks.length };
}

/** อ่านสถานะที่สแกนไว้แล้วของเที่ยวนี้จาก ScanLog -> รายการ acc */
function chkLoadAcc_(date, callNo, trip) {
  var tk = chkTripKey_(callNo, date);
  var rows = mtObjectsByDate_(SHEET.SCAN, 'CheckDate', date, function (o) { return String(o.GroupKey) === tk; }, true);
  var acc = [], seen = [];
  rows.forEach(function (r) {
    var res = String(r.Result || '');
    if (res === 'CHK_KEYTOTAL') {
      var m = String(r.ScannedValue).split('|');
      acc.push({ type: 'KEYTOTAL', orderKey: m[1], total: Number(m[2]) });
    } else if (res === 'CHK_OK' || res === 'CHK_WARN') {
      var p = ScCore.parse(r.ScannedValue);
      if (p.type === 'UNKNOWN') return;
      if (trip) { var v = ScCore.classify(p, trip, acc); if (v.verdict === 'OK' || v.verdict === 'WARN') ScCore.apply(p, v, acc); }
      else acc.push(p);
    }
    seen.push({ at: r.ScannedAt instanceof Date ? Utilities.formatDate(r.ScannedAt, 'Asia/Bangkok', 'HH:mm:ss') : '', raw: String(r.ScannedValue), result: res, by: String(r.ScannedBy || '') });
  });
  return { acc: acc, history: seen.slice(-30) };
}

/** req: { date:'yyyy-MM-dd', code:'<QR Pick List>' } */
function chkOpen(pin, req) {
  return runGuarded_('CHK_OPEN', pin, false, function (runId, auth) {
    var date = parseDate_(req && req.date);
    if (!date) throw new Error('กรุณาเลือกวันที่');
    var p = ScCore.parse(req && req.code);
    if (p.type !== 'PICKLIST') throw new Error('ต้องยิง QR ของ Pick List ก่อนเพื่อเปิดเที่ยว (อ่านได้: ' + p.type + ')');
    var b = chkBuildTrip_(date, p.callNo);
    if (b.error) throw expectedError_(b.error);
    chkLogOpen_(date, p.callNo, b.trip.customer, (auth && auth.username) || '');
    var st = chkLoadAcc_(date, p.callNo, b.trip);
    return { ok: true, trip: b.trip, acc: st.acc, history: st.history, summary: ScCore.summarize(b.trip, st.acc) };
  });
}

/**
 * บันทึกว่า "ยิง Pick List เปิดเที่ยวแล้ว" (Dashboard ใช้บอกว่าสแกน Pick List แล้ว)
 * เก็บเป็น OPEN|CallNo ไม่ใช่ QR ดิบ เพื่อไม่ชนตัวตรวจสแกนซ้ำของ ScanService; บันทึกครั้งเดียวต่อเที่ยว; พลาดแล้วไม่ขวางการเปิดเที่ยว
 */
function chkLogOpen_(date, callNo, customer, who) {
  try {
    var tk = chkTripKey_(callNo, date);
    var seen = mtObjectsByDate_(SHEET.SCAN, 'CheckDate', date, function (o) {
      return String(o.GroupKey) === tk && String(o.Result) === 'CHK_OPEN';
    }, true);
    if (seen.length) return;
    withLock_(function () {
      appendRows_(getSheet_(SHEET.SCAN), [[makeId_('SC'), new Date(), date, customer, tk, 'OPEN|' + callNo, '', 'CHK_OPEN', who]],
        HEADERS.ScanLog.length, formatRow_(SHEET.SCAN));
    });
    dashCacheClear_(date);
  } catch (e) { /* ไม่บังคับ */ }
}

/**
 * บันทึกชุดผลสแกนจาก Client
 * req: { date, callNo, entries:[{raw, verdict, msg}], keyTotals:[{orderKey,total}] }
 * Server ตรวจซ้ำด้วย ScCore เพื่อกันข้อมูลเพี้ยนจาก Client
 */
function chkRecord(pin, req) {
  return runGuarded_('CHK_REC', pin, true, function (runId, auth) {
    var date = parseDate_(req && req.date);
    if (!date) throw new Error('กรุณาเลือกวันที่');
    var callNo = String(req && req.callNo || '').toUpperCase();
    var b = chkBuildTrip_(date, callNo);
    if (b.error) throw expectedError_(b.error);
    var st = chkLoadAcc_(date, callNo, b.trip), acc = st.acc;
    var tk = chkTripKey_(callNo, date), now = new Date(), rows = [], out = [];
    var who = (auth && auth.username) || '';

    (req.keyTotals || []).forEach(function (k) {
      var t = Math.floor(Number(k.total));
      if (!(t >= 1 && t <= 99)) return;
      var ok = ScCore.keyNorm(k.orderKey);
      acc.push({ type: 'KEYTOTAL', orderKey: ok, total: t });
      rows.push([makeId_('SC'), now, date, b.trip.customer, tk, 'KEYTOTAL|' + ok + '|' + t, '', 'CHK_KEYTOTAL', who]);
    });
    (req.entries || []).slice(0, 500).forEach(function (e) {
      var p = ScCore.parse(e.raw), v = ScCore.classify(p, b.trip, acc);
      if (CHK_COUNTED[v.verdict]) ScCore.apply(p, v, acc);
      rows.push([makeId_('SC'), now, date, b.trip.customer, tk, String(e.raw || ''), '', 'CHK_' + v.verdict, who]);
      out.push({ raw: e.raw, verdict: v.verdict, msg: v.msg });
    });
    if (rows.length) {
      appendRows_(getSheet_(SHEET.SCAN), rows, HEADERS.ScanLog.length, formatRow_(SHEET.SCAN));
    }
    dashCacheClear_(date);
    var sum = ScCore.summarize(b.trip, acc), marked = 0, blocked = '';
    if (sum.complete) {
      var r = chkMarkScanned_(date, b.trip);
      marked = r.marked; blocked = r.blocked;
      dashCacheClear_(date);
    }
    return { ok: true, results: out, summary: sum, markedScanned: marked, notPassed: blocked };
  });
}

/** ตั้ง MatchingResult.ScanStatus = SCANNED เฉพาะกลุ่มที่ผลเทียบเอกสาร PASS ทั้งหมด */
function chkMarkScanned_(date, trip) {
  var sh = getSheet_(SHEET.RESULT, true);
  if (!sh || sh.getLastRow() < 2) return { marked: 0, blocked: 'ยังไม่มีผลเทียบเอกสาร' };
  var H = HEADERS.MatchingResult, I = indexMap_(H), n = H.length;
  var data = sh.getRange(2, 1, sh.getLastRow() - 1, n).getValues(), day = date.getTime();
  var tripKey = trip.invoice + '|' + trip.inTrip, docks = {}, hit = [], bad = 0;
  trip.groups.forEach(function (g) { docks[g.order + '|' + g.dock] = 1; });
  data.forEach(function (r, i) {
    if (dateOnlyTime_(r[I.CheckDate]) !== day) return;
    if (!(r[I.IsLatest] === true || String(r[I.IsLatest]).toUpperCase() === 'TRUE')) return;
    var mine = String(r[I.GroupKey]) === tripKey ||
      (String(r[I.CustomerName]).toUpperCase() === trip.customer && docks[String(r[I.OrderNo]) + '|' + ScCore.dockNorm(r[I.Dock])]);
    if (!mine) return;
    hit.push(i);
    if (String(r[I.Status]) !== 'PASS') bad++;
  });
  if (!hit.length) return { marked: 0, blocked: 'ไม่พบผลเทียบเอกสารของเที่ยวนี้' };
  if (bad) return { marked: 0, blocked: 'ผลเทียบเอกสารยังไม่ผ่าน ' + bad + ' รายการ — ยังไม่ปิดสถานะสแกน' };
  withLock_(function () {
    hit.forEach(function (i) { data[i][I.ScanStatus] = 'SCANNED'; });
    sh.getRange(2, 1, data.length, n).setValues(data);
  });
  return { marked: hit.length, blocked: '' };
}


/** ยืนยันครบเที่ยว: อ่านจาก ScanLog จริง ถ้าครบและผลเทียบเอกสาร PASS -> SCANNED */
function chkConfirmTrip(pin, req) {
  return runGuarded_('CHK_CONFIRM', pin, true, function () {
    var date = parseDate_(req && req.date);
    if (!date) throw new Error('กรุณาเลือกวันที่');
    var callNo = String(req && req.callNo || '').toUpperCase();
    var b = chkBuildTrip_(date, callNo);
    if (b.error) throw expectedError_(b.error);
    var st = chkLoadAcc_(date, callNo, b.trip);
    var sum = ScCore.summarize(b.trip, st.acc);
    if (!sum.complete) return { ok: true, summary: sum, notPassed: 'ยังไม่ครบ', message: 'ยังสแกนไม่ครบ: ' + sum.todo.slice(0, 3).join(' · '), markedScanned: 0 };
    var r = chkMarkScanned_(date, b.trip);
    return { ok: true, summary: sum, markedScanned: r.marked, notPassed: r.blocked, message: r.blocked };
  });
}

/** Nissan: จำนวนกล่องตามเอกสาร / Honda: เลข Invoice HO… จาก CustomerDocs */
function chkAttachDocInfo_(date, trip, cust) {
  var docs = mtObjectsByDate_(SHEET.DOCS, 'CheckDate', date, function (o) {
    return String(o.CustomerName).toUpperCase() === cust;
  }, true);
  trip.groups.forEach(function (g) {
    var mine = docs.filter(function (d) { return String(d.OrderNo).trim() === g.order; });
    if (cust === 'HONDA') {
      mine.forEach(function (d) {
        var bc = String(d.BarcodeValue || '').toUpperCase().replace(/\s+/g, '');
        if (bc && g.refs.indexOf(bc) < 0) g.refs.push(bc);
      });
    } else {
      g.parts.forEach(function (pt) {
        var n = 0;
        mine.forEach(function (d) {
          if (ScCore.partNorm(d.PartNorm || d.PartNo).slice(0, 12) !== pt.part) return;
          var bx = Number(d.BoxCount) || (String(d.DocType) === 'NISSAN_LABEL' ? Number(d.LabelCount) : 0) || 0;
          if (bx > n) n = bx;
        });
        if (n) pt.boxes = n;
      });
    }
  });
}