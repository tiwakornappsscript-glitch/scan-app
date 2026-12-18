/**
 * Exceptions.gs
 * รายการผิดปกติรายวัน: รวมเที่ยวที่ต้องตามงาน (ไม่ผ่าน / สแกนเจอรายการผิด / ข้อมูลแผนไม่ครบ / ยังไม่ตรวจ / ยังไม่สแกน)
 * User กด "รับทราบ" พร้อมหมายเหตุได้ — บันทึกในแท็บ Ack; ถ้าสาเหตุเปลี่ยนหลังรับทราบ รายการจะกลับมาเป็น "ยังไม่ปิด"
 * อ่าน = VIEWER ขึ้นไป, รับทราบ = USER ขึ้นไป
 */
var EXC_SEV_ = { high: 3, medium: 2, low: 1 };
var EXC_LABEL_ = {
  FAIL: 'ผลเทียบไม่ตรง',
  SCAN_BAD: 'สแกนเจอรายการผิด',
  INCOMPLETE: 'ข้อมูลแผนไม่ครบ',
  PICK_PENDING: 'ยังไม่มี Pick List',
  SCAN_PENDING: 'ยังสแกนไม่ครบ'
};

/**
 * จัดสาเหตุของ 1 เที่ยว -> [{code,label,sev,detail}]
 * today = 'yyyy-MM-dd' (เที่ยวในอนาคตยังไม่ถือว่าผิดปกติ)
 */
function excClassify_(t, today) {
  var out = [], day = String(t.day || ''), future = day > today, past = day < today;
  function add(code, sev, detail) { out.push({ code: code, label: EXC_LABEL_[code], sev: sev, detail: detail || '' }); }
  if (future) return out;
  if (t.status === 'FAIL') {
    var n = (Number(t.pickFail) || 0) + (Number(t.docFail) || 0);
    add('FAIL', 'high', (t.reason || '') + (n > 1 ? ' (รวม ' + n + ' รายการ)' : ''));
  }
  if ((Number(t.scanBad) || 0) > 0) add('SCAN_BAD', 'high', 'สแกนผิด ' + t.scanBad + ' ครั้ง');
  if (t.incomplete) add('INCOMPLETE', 'medium', (t.missing || []).join(', '));
  if (t.pickStatus === 'PENDING' && t.status !== 'FAIL') add('PICK_PENDING', past ? 'medium' : 'low', '');
  if (t.status === 'PASS' && (t.scanStatus === 'NONE' || t.scanStatus === 'PARTIAL')) {
    add('SCAN_PENDING', past ? 'medium' : 'low', (t.scanDone || 0) + '/' + (t.scanTotal || 0));
  }
  return out;
}

function excMaxSev_(reasons) {
  var m = 0, name = 'low';
  reasons.forEach(function (r) { if (EXC_SEV_[r.sev] > m) { m = EXC_SEV_[r.sev]; name = r.sev; } });
  return name;
}

/** ยังเปิดอยู่ไหม: ไม่มี ack หรือมีสาเหตุใหม่ที่ ack ตอนนั้นไม่ได้ครอบคลุม */
function excIsOpen_(reasons, ack) {
  if (!ack) return true;
  var seen = String(ack.reasons || '').split(',');
  return reasons.some(function (r) { return seen.indexOf(r.code) < 0; });
}

/** สร้างรายการจากเที่ยวทั้งวัน + ack (ฟังก์ชันล้วน ทดสอบได้) */
function excBuild_(trips, acks, today) {
  var open = [], done = [], byReason = {};
  (trips || []).forEach(function (t) {
    var rs = excClassify_(t, today);
    if (!rs.length) return;
    var key = t.customer + '|' + t.key, ack = acks[key] || null, isOpen = excIsOpen_(rs, ack);
    var item = {
      key: t.key, customer: t.customer, day: t.day, time: t.time || '', invoice: t.invoice || '', orderNo: t.orderNo || '',
      dest: t.dest || '', status: t.status, reasons: rs, sev: excMaxSev_(rs),
      ack: ack ? { by: ack.by, at: ack.at, note: ack.note, stale: isOpen } : null
    };
    if (isOpen) { open.push(item); rs.forEach(function (r) { byReason[r.code] = (byReason[r.code] || 0) + 1; }); }
    else done.push(item);
  });
  open.sort(function (a, b) {
    if (EXC_SEV_[a.sev] !== EXC_SEV_[b.sev]) return EXC_SEV_[b.sev] - EXC_SEV_[a.sev];
    return (a.time + a.customer) < (b.time + b.customer) ? -1 : 1;
  });
  done.sort(function (a, b) { return (a.time + a.customer) < (b.time + b.customer) ? -1 : 1; });
  return { open: open, done: done, byReason: byReason };
}

function excReadAcks_(day) {
  var rows = mtObjectsByDate_(SHEET.ACK, 'CheckDate', parseDate_(day), null, true), map = {};
  rows.forEach(function (o) {
    var at = o.AckAt instanceof Date ? o.AckAt : null, key = String(o.CustomerName).toUpperCase() + '|' + String(o.TripKey);
    var prev = map[key];
    if (prev && prev.t > (at ? at.getTime() : 0)) return;   // เก็บรายการล่าสุด
    map[key] = { by: String(o.AckBy || ''), at: at ? fmtDateTime_(at) : '', t: at ? at.getTime() : 0, note: String(o.Note || ''), reasons: String(o.Reasons || '') };
  });
  return map;
}

function getExceptions(token, req) {
  return runGuarded_('EXCEPTIONS', token, false, function () {
    var r = dashCompute_({ mode: 'day', date: req && req.date });
    if (!r || !r.ok) return r;
    var day = r.from, today = fmtDate_(new Date());
    var acks = excReadAcks_(day);
    var b = excBuild_(r.trips || [], acks, today);
    var pl = (r.pipeline && r.pipeline[day]) || { missing: [] };
    return {
      ok: true, date: day, bounds: r.bounds, today: today, generatedAt: r.generatedAt,
      total: (r.trips || []).length, open: b.open, done: b.done, byReason: b.byReason,
      planMissing: day > today ? [] : (pl.missing || [])
    };
  }, 'VIEWER');
}

/** รับทราบ / ยกเลิกรับทราบ — req: {date, customer, key, reasons:[code], note, undo} */
function ackException(token, req) {
  return runGuarded_('EXCEPTIONS_ACK', token, true, function (runId, auth) {
    req = req || {};
    var date = parseDate_(req.date);
    if (!date) throw expectedError_('กรุณาเลือกวันที่');
    var cust = String(req.customer || '').trim().toUpperCase(), key = String(req.key || '').trim();
    if (!cust || !key) throw expectedError_('ไม่พบเที่ยวที่ต้องการรับทราบ');
    var day = fmtDate_(date), sh = getSheet_(SHEET.ACK), H = HEADERS.Ack;
    var rows = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, H.length).getValues() : [];
    var hit = [];
    rows.forEach(function (r, i) {
      var t = dateOnlyTime_(r[0]);
      if (t !== null && fmtDate_(new Date(t)) === day && String(r[1]).toUpperCase() === cust && String(r[2]) === key) hit.push(i + 2);
    });
    if (req.undo) {
      hit.reverse().forEach(function (n) { sh.deleteRow(n); });
      Log.info('EXCEPTIONS', 'ยกเลิกรับทราบ ' + day + ' ' + cust + ' ' + key);
      return { ok: true, removed: hit.length };
    }
    var codes = (Array.isArray(req.reasons) ? req.reasons : []).map(function (c) { return String(c); })
      .filter(function (c) { return EXC_LABEL_[c]; });
    if (!codes.length) throw expectedError_('ไม่พบสาเหตุที่ต้องรับทราบ');
    hit.reverse().forEach(function (n) { sh.deleteRow(n); });   // แทนที่ของเดิม (กัน ack ซ้อน)
    appendRows_(sh, [[date, cust, key, codes.join(','), String(req.note || '').slice(0, 300), (auth && auth.username) || '', new Date()]], H.length, formatRow_(SHEET.ACK));
    Log.info('EXCEPTIONS', 'รับทราบ ' + day + ' ' + cust + ' ' + key + ' [' + codes.join(',') + ']');
    return { ok: true, removed: hit.length };
  }, 'USER');
}
