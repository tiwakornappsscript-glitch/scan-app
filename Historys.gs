/**
 * History.gs
 * ค้นหาประวัติย้อนหลัง: ผลเทียบเอกสาร (MatchingResult ล่าสุด) + บันทึกการสแกน (ScanLog)
 * ค้นด้วยเลข Invoice / Order / Part / เลขเที่ยว (Call No) ในช่วงวันที่ไม่เกิน HIST_MAX_DAYS_ วัน
 * VIEWER ขึ้นไปใช้ได้ (อ่านอย่างเดียว)
 */
var HIST_MAX_DAYS_ = 62;
var HIST_MAX_ROWS_ = 300;
var HIST_MAX_SCANS_ = 200;
var HIST_DAY_MS_ = 86400000;

/** ตัวพิมพ์เล็ก + ตัดช่องว่างซ้ำ (ไม่แตะอักขระอื่น เพื่อให้ค้นเลขที่มี - / ได้) */
function histNorm_(s) { return String(s === null || s === undefined ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase(); }

/** ตรวจ/แปลงคำขอ -> {q, fromT, toT, customer, bucket} หรือโยน error ภาษาไทย */
function histParseReq_(req) {
  req = req || {};
  var q = histNorm_(req.q).slice(0, 60);
  var f = parseDate_(req.from), t = parseDate_(req.to);
  if (!f || !t) throw ocrError_('เลือกช่วงวันที่ให้ครบ (ตั้งแต่ – ถึง)');
  if (t.getTime() < f.getTime()) throw ocrError_('วันที่สิ้นสุดต้องไม่ก่อนวันที่เริ่มต้น');
  var days = Math.round((t.getTime() - f.getTime()) / HIST_DAY_MS_) + 1;
  if (days > HIST_MAX_DAYS_) throw ocrError_('ค้นได้ไม่เกิน ' + HIST_MAX_DAYS_ + ' วันต่อครั้ง (เลือกมา ' + days + ' วัน)');
  var bucket = String(req.status || 'ALL').toUpperCase();
  if (['ALL', 'PASS', 'FAIL', 'PENDING'].indexOf(bucket) < 0) bucket = 'ALL';
  if (!q && bucket === 'ALL' && !String(req.customer || '').trim()) {
    throw ocrError_('ใส่คำค้น (เช่น Invoice / Order / Part / เลขเที่ยว) อย่างน้อย 2 ตัวอักษร หรือเลือกลูกค้า/สถานะ');
  }
  if (q && q.length < 2) throw ocrError_('คำค้นต้องมีอย่างน้อย 2 ตัวอักษร');
  return { q: q, fromT: f.getTime(), toT: t.getTime(), customer: String(req.customer || '').trim().toUpperCase(), bucket: bucket };
}

/** PASS/FAIL/PENDING ตามสถานะดิบของ MatchingResult (ตรงกับที่ Dashboard ใช้) */
function histBucket_(status) {
  var s = String(status || '').toUpperCase();
  if (s === 'PASS') return 'PASS';
  if (s === 'PENDING' || s === 'INCOMPLETE_DATA' || s === 'PLAN_INCOMPLETE' || s === '') return 'PENDING';
  return 'FAIL';
}

var HIST_FIELDS_ = ['Invoice', 'OrderNo', 'OrderKey', 'PartNo', 'Article', 'GroupKey', 'Reason', 'TripDetail', 'Dock'];

function histRowMatches_(o, p) {
  var d = dateOnlyTime_(o.CheckDate);
  if (d === null || d < p.fromT || d > p.toT) return false;
  if (String(o.IsLatest).toUpperCase() !== 'TRUE') return false;
  if (p.customer && String(o.CustomerName || '').toUpperCase() !== p.customer) return false;
  if (p.bucket !== 'ALL' && histBucket_(o.Status) !== p.bucket) return false;
  if (p.q) {
    var hit = false;
    for (var i = 0; i < HIST_FIELDS_.length; i++) {
      if (histNorm_(o[HIST_FIELDS_[i]]).indexOf(p.q) >= 0) { hit = true; break; }
    }
    if (!hit) return false;
  }
  return true;
}

function histShapeRow_(o) {
  var d = parseDate_(o.CheckDate);
  return {
    date: d ? fmtDate_(d) : '', customer: String(o.CustomerName || ''), layer: String(o.Layer || ''),
    groupKey: String(o.GroupKey || ''), invoice: String(o.Invoice || ''), orderNo: String(o.OrderNo || ''),
    dock: String(o.Dock || ''), partNo: String(o.PartNo || ''),
    planQty: o.PlanQty === '' ? null : o.PlanQty, pickQty: o.PickQty === '' ? null : o.PickQty, docQty: o.DocQty === '' ? null : o.DocQty,
    status: String(o.Status || ''), bucket: histBucket_(o.Status), reason: String(o.Reason || ''), scanStatus: String(o.ScanStatus || '')
  };
}

function histScanMatches_(o, p) {
  var d = dateOnlyTime_(o.CheckDate);
  if (d === null || d < p.fromT || d > p.toT) return false;
  if (p.customer && String(o.CustomerName || '').toUpperCase() !== p.customer) return false;
  if (!p.q) return false;   // ไม่ใส่คำค้น = ไม่ดึงประวัติสแกน (ข้อมูลเยอะ)
  return histNorm_(o.ScannedValue).indexOf(p.q) >= 0 || histNorm_(o.GroupKey).indexOf(p.q) >= 0 ||
    histNorm_(o.ExpectedValue).indexOf(p.q) >= 0 || histNorm_(o.ScannedBy).indexOf(p.q) >= 0;
}

function histShapeScan_(o) {
  var at = o.ScannedAt instanceof Date ? o.ScannedAt : null;
  return {
    at: at ? fmtDateTime_(at) : String(o.ScannedAt || ''), atT: at ? at.getTime() : 0,
    date: (function () { var d = parseDate_(o.CheckDate); return d ? fmtDate_(d) : ''; })(),
    customer: String(o.CustomerName || ''), groupKey: String(o.GroupKey || ''),
    value: String(o.ScannedValue || ''), expected: String(o.ExpectedValue || ''),
    result: String(o.Result || ''), by: String(o.ScannedBy || '')
  };
}

/** เลือกแถวผลเทียบ — แยกเป็นฟังก์ชันล้วนเพื่อทดสอบง่าย */
function histSelect_(results, scans, p) {
  var rows = [], total = 0;
  results.forEach(function (o) {
    if (!histRowMatches_(o, p)) return;
    total++;
    if (rows.length < HIST_MAX_ROWS_) rows.push(histShapeRow_(o));
  });
  rows.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : (a.customer + a.groupKey + a.orderNo) < (b.customer + b.groupKey + b.orderNo) ? -1 : 1; });
  var sc = [], scTotal = 0;
  scans.forEach(function (o) {
    if (!histScanMatches_(o, p)) return;
    scTotal++;
    sc.push(histShapeScan_(o));
  });
  sc.sort(function (a, b) { return b.atT - a.atT; });
  return {
    rows: rows, total: total, truncated: total > rows.length,
    scans: sc.slice(0, HIST_MAX_SCANS_), scanTotal: scTotal, scanTruncated: scTotal > HIST_MAX_SCANS_
  };
}

function searchHistory(token, req) {
  return runGuarded_('HISTORY', token, false, function () {
    var p = histParseReq_(req);
    var results = mtObjectsByDate_(SHEET.RESULT, null, null, function (o) { return histRowMatches_(o, p); }, true);
    var scans = p.q ? mtObjectsByDate_(SHEET.SCAN, null, null, function (o) { return histScanMatches_(o, p); }, true) : [];
    var out = histSelect_(results, scans, p);
    out.ok = true;
    return out;
  }, 'VIEWER');
}
