/**
 * Logs.gs
 * ดู Log ระบบผ่านเว็บ (ADMIN เท่านั้น) — อ่านเฉพาะท้ายแท็บ Log (LOGS_TAIL_ROWS_ แถวล่าสุด) เพื่อไม่ให้ช้าเมื่อ Log สะสมมาก
 * ตัวกรอง: ระดับ (INFO/WARN/ERROR), ช่วงเวลา (ชั่วโมงย้อนหลัง), คำค้น (Step / ไฟล์ / ข้อความ / รายละเอียด / RunID)
 */
var LOGS_TAIL_ROWS_ = 3000;
var LOGS_MAX_OUT_ = 200;
var LOGS_HOURS_ = [1, 6, 24, 72, 168, 720];

function logsParseReq_(req) {
  req = req || {};
  var level = String(req.level || 'ALL').toUpperCase();
  if (['ALL', 'INFO', 'WARN', 'ERROR'].indexOf(level) < 0) level = 'ALL';
  var hours = Number(req.hours);
  if (LOGS_HOURS_.indexOf(hours) < 0) hours = 24;
  return { level: level, hours: hours, q: histNorm_(req.q).slice(0, 80) };
}

/** เลือกแถว Log (ฟังก์ชันล้วน): rows = อาเรย์ของ object ตามหัวคอลัมน์, now = Date */
function logsSelect_(rows, p, now) {
  var since = now.getTime() - p.hours * 3600000, out = [], total = 0, counts = { INFO: 0, WARN: 0, ERROR: 0 };
  for (var i = rows.length - 1; i >= 0; i--) {   // ใหม่ → เก่า
    var o = rows[i], ts = o.Timestamp instanceof Date ? o.Timestamp.getTime() : 0;
    if (!ts || ts < since) continue;
    var lv = String(o.Level || '').toUpperCase();
    if (counts[lv] !== undefined) counts[lv]++;
    if (p.level !== 'ALL' && lv !== p.level) continue;
    if (p.q) {
      var hay = histNorm_([o.Step, o.FileName, o.Message, o.Detail, o.RunID].join(' | '));
      if (hay.indexOf(p.q) < 0) continue;
    }
    total++;
    if (out.length < LOGS_MAX_OUT_) {
      out.push({
        at: fmtDateTime_(o.Timestamp), atT: ts, level: lv, runId: String(o.RunID || ''), step: String(o.Step || ''),
        fileName: String(o.FileName || ''), message: String(o.Message || ''), detail: String(o.Detail || '').slice(0, 600),
        ms: o.DurationMs === '' || o.DurationMs === null || o.DurationMs === undefined ? null : Number(o.DurationMs)
      });
    }
  }
  return { rows: out, total: total, truncated: total > out.length, counts: counts };
}

function logsReadTail_() {
  var sh = getSheet_(SHEET.LOG, true);
  if (!sh || sh.getLastRow() < 2) return [];
  var H = HEADERS.Log, last = sh.getLastRow(), n = Math.min(LOGS_TAIL_ROWS_, last - 1);
  var vals = sh.getRange(last - n + 1, 1, n, H.length).getValues();
  return vals.map(function (r) { var o = {}; H.forEach(function (h, i) { o[h] = r[i]; }); return o; });
}

function getLogs(token, req) {
  return runGuarded_('LOGS', token, false, function () {
    var p = logsParseReq_(req), all = logsReadTail_();
    var r = logsSelect_(all, p, new Date());
    r.ok = true; r.scanned = all.length; r.hours = p.hours;
    return r;
  }, 'ADMIN');
}
