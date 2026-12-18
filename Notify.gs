/**
 * Notify.gs
 * อีเมลสรุปประจำวัน: ส่งให้ผู้รับใน Config.NOTIFY_EMAILS ตามเวลา NOTIFY_HOUR ในวันทำงาน (WORKDAYS)
 * เนื้อหา: จำนวนเที่ยวที่ยังไม่ปิด แยกตามสาเหตุ + รายการ (สูงสุด 30) + ลูกค้าที่ยังไม่มีแผน + ลิงก์เข้าระบบ
 * NOTIFY_ONLY_ISSUES=TRUE: ส่งเฉพาะวันที่มีเรื่องต้องตาม (ไม่ส่งอีเมล "เรียบร้อย" ทุกวัน)
 * ใช้ MailApp (ฟรี — โควตา ~100 ฉบับ/วัน สำหรับบัญชี Gmail ทั่วไป) ต้องอนุญาตสิทธิ์ส่งอีเมลหนึ่งครั้งตอนรันจาก Editor
 */
var NOT_MAX_ROWS_ = 30;
var NOT_MAX_RECIPIENTS_ = 10;
var NOT_HANDLER_ = 'sendDailyDigest';

function notEsc_(s) {
  return String(s === null || s === undefined ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** แยก/ตรวจรายชื่ออีเมล -> {ok, list} | {ok:false, error} (ว่าง = ปิดการส่ง) */
function notEmails_(raw) {
  var parts = String(raw === null || raw === undefined ? '' : raw).split(/[,;\s]+/).map(function (x) { return x.trim().toLowerCase(); }).filter(Boolean);
  var list = [];
  for (var i = 0; i < parts.length; i++) {
    if (!/^[^\s@,;<>()"']+@[^\s@,;<>()"']+\.[^\s@,;<>()"']{2,}$/.test(parts[i])) return { ok: false, error: 'อีเมลไม่ถูกต้อง: "' + parts[i] + '"' };
    if (list.indexOf(parts[i]) < 0) list.push(parts[i]);
  }
  if (list.length > NOT_MAX_RECIPIENTS_) return { ok: false, error: 'ใส่อีเมลได้ไม่เกิน ' + NOT_MAX_RECIPIENTS_ + ' ราย' };
  return { ok: true, list: list };
}

function notThaiDate_(day) {
  var m = String(day || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? m[3] + '/' + m[2] + '/' + m[1] : String(day || '');
}

/**
 * สร้างอีเมล (ฟังก์ชันล้วน) — info: {date, open[], doneCount, byReason{}, total, planMissing[], appUrl}
 * คืน {hasIssues, subject, text, html}
 */
function notDigest_(info) {
  var open = info.open || [], miss = info.planMissing || [];
  var hasIssues = open.length > 0 || miss.length > 0;
  var d = notThaiDate_(info.date);
  var subject = '[Verify OEM] ' + d + ' — ' + (hasIssues ? (open.length ? 'ผิดปกติ ' + open.length + ' เที่ยว' : '') + (open.length && miss.length ? ' · ' : '') + (miss.length ? 'ยังไม่มีแผน ' + miss.length + ' ลูกค้า' : '') : 'เรียบร้อย');
  var names = EXC_LABEL_;   // ใช้ชื่อสาเหตุชุดเดียวกับหน้ารายการผิดปกติ
  var sevTxt = { high: '✕ สูง', medium: '! กลาง', low: '… ต่ำ' };
  var lines = ['สรุปการตรวจ Shipment ประจำวันที่ ' + d, 'เที่ยวทั้งหมด ' + (info.total || 0) + ' · ยังไม่ปิด ' + open.length + ' · รับทราบแล้ว ' + (info.doneCount || 0)];
  var rs = Object.keys(info.byReason || {}).map(function (k) { return (names[k] || k) + ' ' + info.byReason[k]; });
  if (rs.length) lines.push('แยกตามสาเหตุ: ' + rs.join(' | '));
  if (miss.length) lines.push('ยังไม่มีแผน: ' + miss.join(', '));
  if (!hasIssues) lines.push('ไม่มีรายการที่ต้องตามงาน');
  lines.push('');
  open.slice(0, NOT_MAX_ROWS_).forEach(function (it) {
    lines.push('- [' + (sevTxt[it.sev] || it.sev) + '] ' + it.customer + (it.time ? ' ' + it.time : '') + (it.invoice ? ' · ' + it.invoice : '') + (it.orderNo ? ' · ' + it.orderNo : '') +
      ' — ' + it.reasons.map(function (r) { return r.label + (r.detail ? ' (' + r.detail + ')' : ''); }).join('; '));
  });
  if (open.length > NOT_MAX_ROWS_) lines.push('… และอีก ' + (open.length - NOT_MAX_ROWS_) + ' เที่ยว (ดูทั้งหมดในระบบ)');
  if (info.appUrl) { lines.push(''); lines.push('เปิดระบบ: ' + info.appUrl + '?page=exceptions'); }

  var h = ['<div style="font-family:Segoe UI,Tahoma,Arial,sans-serif;color:#1f2937;max-width:720px">',
    '<h2 style="margin:0 0 4px;color:#C8102E">สรุป Shipment ประจำวัน ' + notEsc_(d) + '</h2>',
    '<p style="margin:0 0 12px;color:#4b5563">เที่ยวทั้งหมด <b>' + (info.total || 0) + '</b> · ยังไม่ปิด <b>' + open.length + '</b> · รับทราบแล้ว <b>' + (info.doneCount || 0) + '</b></p>'];
  if (rs.length) h.push('<p style="margin:0 0 12px">' + rs.map(function (x) { return '<span style="display:inline-block;border:1px solid #d1d5db;border-radius:999px;padding:3px 10px;margin:0 6px 6px 0;font-size:13px">' + notEsc_(x) + '</span>'; }).join('') + '</p>');
  if (miss.length) h.push('<p style="background:#fef3c7;border:1px solid #fcd34d;border-radius:8px;padding:8px 12px;margin:0 0 12px">⚠ ยังไม่มีแผนของ <b>' + notEsc_(miss.join(', ')) + '</b></p>');
  if (!hasIssues) h.push('<p style="background:#d1fae5;border:1px solid #6ee7b7;border-radius:8px;padding:8px 12px">✓ ไม่มีรายการที่ต้องตามงาน</p>');
  if (open.length) {
    h.push('<table style="border-collapse:collapse;width:100%;font-size:13px"><thead><tr>' +
      ['ระดับ', 'ลูกค้า', 'เวลา', 'Invoice / Order', 'สาเหตุ'].map(function (x) { return '<th style="text-align:left;border-bottom:2px solid #e5e7eb;padding:6px 8px;color:#6b7280">' + x + '</th>'; }).join('') + '</tr></thead><tbody>');
    open.slice(0, NOT_MAX_ROWS_).forEach(function (it) {
      var col = it.sev === 'high' ? '#9f1239' : it.sev === 'medium' ? '#92400e' : '#374151';
      h.push('<tr><td style="padding:6px 8px;border-bottom:1px solid #f3f4f6;color:' + col + ';font-weight:700;white-space:nowrap">' + notEsc_(sevTxt[it.sev] || it.sev) + '</td>' +
        '<td style="padding:6px 8px;border-bottom:1px solid #f3f4f6">' + notEsc_(it.customer) + '</td>' +
        '<td style="padding:6px 8px;border-bottom:1px solid #f3f4f6">' + notEsc_(it.time) + '</td>' +
        '<td style="padding:6px 8px;border-bottom:1px solid #f3f4f6">' + notEsc_([it.invoice, it.orderNo].filter(Boolean).join(' / ')) + '</td>' +
        '<td style="padding:6px 8px;border-bottom:1px solid #f3f4f6">' + notEsc_(it.reasons.map(function (r) { return r.label + (r.detail ? ' (' + r.detail + ')' : ''); }).join('; ')) + '</td></tr>');
    });
    h.push('</tbody></table>');
    if (open.length > NOT_MAX_ROWS_) h.push('<p style="color:#6b7280">… และอีก ' + (open.length - NOT_MAX_ROWS_) + ' เที่ยว (ดูทั้งหมดในระบบ)</p>');
  }
  if (info.appUrl) h.push('<p style="margin-top:16px"><a href="' + notEsc_(info.appUrl) + '?page=exceptions" style="background:#C8102E;color:#fff;text-decoration:none;padding:9px 16px;border-radius:8px;font-weight:600">เปิดหน้ารายการผิดปกติ</a></p>');
  h.push('<p style="color:#9ca3af;font-size:12px;margin-top:20px">อีเมลอัตโนมัติจากระบบ Verify OEM Shipment — ตั้งค่าผู้รับ/เวลาได้ที่เมนู ตั้งค่า (Admin)</p></div>');
  return { hasIssues: hasIssues, subject: subject, text: lines.join('\n'), html: h.join('') };
}

/** รวบรวมข้อมูลของวัน day แล้วสร้างอีเมล */
function notCollect_(day) {
  var r = dashCompute_({ mode: 'day', date: day });
  if (!r || !r.ok) throw new Error((r && r.error) || 'อ่านข้อมูล Dashboard ไม่ได้');
  var d = r.from, b = excBuild_(r.trips || [], excReadAcks_(d), fmtDate_(new Date()));
  var pl = (r.pipeline && r.pipeline[d]) || { missing: [] };
  var url = ''; try { url = ScriptApp.getService().getUrl() || ''; } catch (e) { url = ''; }
  return notDigest_({ date: d, open: b.open, doneCount: b.done.length, byReason: b.byReason, total: (r.trips || []).length, planMissing: d > fmtDate_(new Date()) ? [] : (pl.missing || []), appUrl: url });
}

/** force=true: ส่งทันทีแม้ไม่ใช่วันทำงาน/ไม่มีเรื่องผิดปกติ (ใช้ทดสอบ) */
function notSend_(force) {
  var cfg = getConfig_(true), em = notEmails_(cfg.NOTIFY_EMAILS);
  if (!em.ok) throw new Error(em.error);
  if (!em.list.length) return { sent: 0, skipped: 'ยังไม่ได้ตั้งผู้รับอีเมล' };
  var today = fmtDate_(new Date());
  if (!force && !dashIsWorkday_(today, cfg.WORKDAYS)) return { sent: 0, skipped: 'ไม่ใช่วันทำงาน' };
  var mail = notCollect_(today);
  var only = String(cfg.NOTIFY_ONLY_ISSUES).toUpperCase() !== 'FALSE';
  if (!force && only && !mail.hasIssues) return { sent: 0, skipped: 'ไม่มีเรื่องผิดปกติ (ตั้งให้ส่งเฉพาะวันที่มีเรื่องต้องตาม)' };
  var quota = 0; try { quota = MailApp.getRemainingDailyQuota(); } catch (e) { quota = 999; }
  if (quota < em.list.length) throw new Error('โควตาส่งอีเมลวันนี้ไม่พอ (เหลือ ' + quota + ')');
  MailApp.sendEmail({ to: em.list.join(','), subject: (force ? '[ทดสอบ] ' : '') + mail.subject, body: mail.text, htmlBody: mail.html, name: 'Verify OEM Shipment' });
  return { sent: em.list.length, to: em.list, subject: mail.subject };
}

/** ฟังก์ชันที่ Trigger เรียก */
function sendDailyDigest() {
  // ฟังก์ชันนี้ต้องเป็น public (Trigger เรียก) จึงมีคนเรียกผ่านเว็บได้ — จำกัดไม่ให้ส่งซ้ำถี่ (กันสแปมผู้รับ/ใช้โควตาหมด)
  var cache = null; try { cache = CacheService.getScriptCache(); } catch (e0) { cache = null; }
  if (cache && cache.get('dig_last')) return { sent: 0, skipped: 'เพิ่งส่งไปเมื่อไม่นานนี้' };
  Log.begin(makeId_('DIG'), '');
  try {
    var r = notSend_(false);
    if (cache && r.sent) cache.put('dig_last', '1', 1800);
    Log.info('DIGEST', r.sent ? 'ส่งอีเมลสรุป ' + r.sent + ' ราย: ' + r.subject : 'ข้ามการส่ง: ' + r.skipped);
    return r;
  } catch (e) {
    Log.error('DIGEST', 'ส่งอีเมลสรุปไม่สำเร็จ: ' + (e && e.message), String(e && e.stack || ''));
    throw e;
  } finally { Log.flush(); }
}

function notTriggers_() { return ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === NOT_HANDLER_; }); }

/** ตั้ง/ลบ Trigger ตามค่า Config ปัจจุบัน -> {scheduled, hour} */
function notApplySchedule_() {
  var cfg = getConfig_(true), em = notEmails_(cfg.NOTIFY_EMAILS);
  notTriggers_().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  if (!em.ok || !em.list.length) return { scheduled: false, hour: null };
  var h = Number(cfg.NOTIFY_HOUR); if (!(h >= 0 && h <= 23)) h = 16;
  ScriptApp.newTrigger(NOT_HANDLER_).timeBased().everyDays(1).atHour(h).create();
  return { scheduled: true, hour: h };
}

function notStatus_() {
  var t = notTriggers_(), cfg = getConfig_();
  return { scheduled: t.length > 0, hour: Number(cfg.NOTIFY_HOUR), recipients: (notEmails_(cfg.NOTIFY_EMAILS).list || []).length };
}

/** สำหรับเมนูในชีต (ผู้แก้ไขไฟล์เท่านั้น) */
function installDigestTrigger() {
  assertEditor_();
  var r = notApplySchedule_();
  var msg = r.scheduled ? 'ตั้งเวลาส่งอีเมลสรุปทุกวัน เวลา ' + r.hour + ':00 น. แล้ว' : 'ปิดการส่งอีเมลสรุป (ยังไม่ได้ตั้ง NOTIFY_EMAILS)';
  uiAlert_('installDigestTrigger', msg);
  return msg;
}

/** ส่งอีเมลทดสอบทันที (Admin ผ่านหน้าตั้งค่า) */
function sendDigestNow(token) {
  return runGuarded_('DIGEST_NOW', token, false, function () {
    var r = notSend_(true);
    if (!r.sent) return { ok: false, error: r.skipped };
    return { ok: true, sent: r.sent, to: r.to, subject: r.subject };
  }, 'ADMIN');
}
