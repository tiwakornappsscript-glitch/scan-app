/**
 * Ocr.gs
 * อัปโหลดรูป/PDF -> Google Drive OCR (Advanced Drive Service v3) -> ดึงข้อความ -> ลบไฟล์ทันที
 *
 * หลักการ:
 *  - เรียกทีละไฟล์ (หน้าเว็บวนเรียกเอง เพื่อแสดง progress และลองใหม่เฉพาะไฟล์ที่พัง)
 *  - บันทึกลงแท็บ TempFiles "ทันทีที่สร้างไฟล์บน Drive" เพื่อให้ Trigger ลบไฟล์ตามเก็บได้ถ้าสคริปต์ล้มกลางทาง
 *  - ลบไฟล์ใน finally เสมอ ไม่ว่า OCR จะสำเร็จหรือไม่
 *  - สถานะ TempFiles: UPLOADED -> DELETED | DELETE_FAILED
 *  - ไม่ถือ Lock ระหว่างรอ OCR (ช้า) — ล็อกเฉพาะตอนเขียนแท็บ TempFiles
 *  - ผ่าน OCR สองภาษา (th/en) แล้วเลือกข้อความที่ได้คะแนนสูงกว่า
 *  - แก้ตัวอักษรที่ OCR มักสับสนในรหัสชิ้นส่วน / เลขออเดอร์
 */

var OCR_ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/gif', 'application/pdf'];
var OCR_MIN_CHARS = 10;          // ข้อความสั้นกว่านี้ (ไม่นับช่องว่าง) ถือว่าอ่านได้น้อย
var OCR_LOG_PREVIEW = 500;
var OCR_MAX_ATTEMPTS = 3;
/** คะแนนต่ำกว่านี้ → ลองภาษาสำรอง / ทางเลือก PDF */
var OCR_SCORE_RETRY = 90;

function ocrError_(msg, kind) {
  var e = new Error(msg);
  e.expected = true;
  if (kind) e.kind = kind;
  return e;
}

/** จัดประเภท error ของ Drive/Docs เพื่อเลือกว่าจะลองใหม่หรือแจ้งผู้ใช้ */
function classifyDriveError_(e) {
  var m = String((e && e.message) || e);
  if (/too many times.*(day|today)|daily limit|dailyLimit/i.test(m)) return 'DAILY_QUOTA';
  if (/storage ?quota|storageQuotaExceeded/i.test(m)) return 'STORAGE';
  if (/rate ?limit|too many|backend error|internal error|timed? ?out|try again|service unavailable|\b(429|500|502|503|504)\b/i.test(m)) return 'TRANSIENT';
  if (/not found|\b404\b/i.test(m)) return 'NOT_FOUND';
  if (/invalid|unsupported|corrupt|cannot be converted|failed to convert|malformed/i.test(m)) return 'BAD_FILE';
  return 'OTHER';
}

/** เรียกฟังก์ชัน Drive พร้อม retry/backoff เฉพาะข้อผิดพลาดชั่วคราว; หยุดถ้าใกล้หมดเวลา */
function withRetry_(label, fn, deadlineMs) {
  var attempt = 0;
  while (true) {
    attempt++;
    try {
      return fn();
    } catch (e) {
      var kind = classifyDriveError_(e);
      var wait = 1000 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 300);
      if (kind === 'TRANSIENT' && attempt < OCR_MAX_ATTEMPTS && Date.now() + wait < deadlineMs) {
        Log.warn('OCR', label + ' ล้มเหลวชั่วคราว ลองใหม่ครั้งที่ ' + (attempt + 1), (e && e.message) || String(e));
        Utilities.sleep(wait);
        continue;
      }
      if (kind === 'DAILY_QUOTA') throw ocrError_('โควตารายวันของ Google เต็ม — รอให้โควตารีเซ็ตแล้วลองใหม่', kind);
      if (kind === 'STORAGE') throw ocrError_('พื้นที่ Google Drive เต็ม — ล้างพื้นที่ (รวมถังขยะ) แล้วลองใหม่', kind);
      if (kind === 'BAD_FILE') throw ocrError_('Drive แปลงไฟล์นี้ไม่ได้ (ไฟล์เสียหรือรูปแบบไม่รองรับ) — ลองบันทึกเป็น JPG/PNG ใหม่', kind);
      if (kind === 'TRANSIENT') throw ocrError_('Google Drive ไม่ตอบสนองชั่วคราว (ลองแล้ว ' + attempt + ' ครั้ง) — กด "ลองใหม่" อีกครั้ง', kind);
      e.kind = kind;
      throw e;
    }
  }
}

/** ล็อกสั้นๆ ตอนเขียนชีต */
function withLock_(fn, waitMs) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(waitMs || 15000)) {
    throw ocrError_('ระบบกำลังประมวลผลงานอื่นอยู่ กรุณารอสักครู่แล้วลองใหม่');
  }
  try { return fn(); } finally { try { lock.releaseLock(); } catch (e) { /* ignore */ } }
}

/**
 * ทำความสะอาดข้อความ OCR
 * - ตัด zero-width / NBSP
 * - แปลงตัวเลข/ตัวอักษร full-width → ASCII
 * - รวมช่องว่าง / บรรทัดว่างซ้ำ
 */
function ocrNormalizeText_(s) {
  var t = String(s == null ? '' : s);
  t = t.replace(/[\u00a0\u200b\u200c\u200d\ufeff]/g, ' ');
  t = t.replace(/[\uFF10-\uFF19]/g, function (ch) {
    return String.fromCharCode(ch.charCodeAt(0) - 0xFF10 + 0x30);
  });
  t = t.replace(/[\uFF21-\uFF3A]/g, function (ch) {
    return String.fromCharCode(ch.charCodeAt(0) - 0xFF21 + 0x41);
  });
  t = t.replace(/[\uFF41-\uFF5A]/g, function (ch) {
    return String.fromCharCode(ch.charCodeAt(0) - 0xFF41 + 0x61);
  });
  // dash variants → ASCII hyphen
  t = t.replace(/[\u2010-\u2015\u2212\uFF0D]/g, '-');
  // smart quotes → plain
  t = t.replace(/[\u2018\u2019\u201A]/g, "'").replace(/[\u201C\u201D\u201E]/g, '"');
  t = t.replace(/\r\n?/g, '\n');
  t = t.split('\n').map(function (l) {
    return l.replace(/[ \t\u3000]+$/g, '').replace(/[ \t\u3000]+/g, ' ');
  }).join('\n');
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * แก้ตัวอักษรที่ OCR มักอ่านผิดในบริบทรหัสชิ้นส่วน / ออเดอร์
 * ทำเฉพาะโทเคนที่คล้ายรหัส (มีตัวเลขผสม) เพื่อไม่ทำลายคำภาษาอังกฤษทั่วไป
 */
function ocrFixConfusables_(s) {
  var t = String(s || '');
  // Part Toyota: 42652-BZE10-00 / 42652BZE1000
  t = t.replace(/\b(\d{5})[- ]?([A-Z0-9IlO]{4,6})[- ]?(\d{2})\b/gi, function (_, a, b, c) {
    // ห้ามแปลง I/L เป็น 1: Part จริงมีตัว L/I (เช่น 0KL10, 0KL40) การแปลงทำให้กลายเป็น 0K110 แล้วไม่ตรงกับ Plan
    // แก้เฉพาะตัว O ที่นำหน้าช่วงกลาง (OKK30 -> 0KK30)
    var mid = String(b).toUpperCase().replace(/^O/, '0');
    return a + '-' + mid + '-' + c;
  });
  // Article S0917 / R7977 — ตัวหลังตัวอักษรแรกเป็นตัวเลข
  t = t.replace(/\b([SR])[O0](\d{3})\b/gi, function (_, a, d) {
    return String(a).toUpperCase() + '0' + d;
  });
  t = t.replace(/\b([SR])([0-9OIl]{3,5})\b/gi, function (_, a, rest) {
    return String(a).toUpperCase() + String(rest)
      .replace(/O/g, '0')
      .replace(/I/g, '1')
      .replace(/l/g, '1');
  });
  // Order No. 2026090101
  t = t.replace(/\b(20)[Oo](\d{7,8})\b/g, function (_, a, b) {
    return a + String(b).replace(/O/g, '0').replace(/o/g, '0');
  });
  // Dock P0 / PO / S6 / G6 / T8
  t = t.replace(/\bP[O0]\b/gi, 'P0');
  t = t.replace(/\b([GST])[O0]\b/gi, function (_, a) { return String(a).toUpperCase() + '0'; });
  // Invoice PP242544-3 — ตัว O ในเลข
  t = t.replace(/\b([A-Z]{1,3})([0-9O]{4,8})(-\d{1,2})?\b/g, function (full, pre, num, suf) {
    if (!/[0-9]/.test(num)) return full;
    return pre + String(num).replace(/O/g, '0') + (suf || '');
  });
  return t;
}

/** นับตัวอักษรที่มีความหมาย (ไทย + ละติน + ตัวเลข) */
function ocrSignificantLen_(s) {
  var m = String(s || '').match(/[0-9A-Za-z\u0E00-\u0E7F]/g);
  return m ? m.length : 0;
}

/**
 * ให้คะแนนคุณภาพข้อความ OCR — ใช้เลือกผลจากหลายรอบ
 * โบนัสเมื่อเจอคำสำคัญของเอกสาร OEM / รูปแบบรหัสชิ้นส่วน
 */
function ocrScoreText_(t) {
  var text = String(t || '');
  var score = ocrSignificantLen_(text);
  if (/\b(ORDER|PART\s*NO|DOCK|SEAL|INVOICE|QTY|ART\.?|DELIVERY|KANBAN|SHIPMENT|PICK\s*LIST)\b/i.test(text)) score += 45;
  if (/\d{5}-[A-Z0-9]{4,6}-\d{2}/.test(text)) score += 35;
  if (/\b[SR]\d{4}\b/i.test(text)) score += 25;
  if (/\b20\d{8}\b/.test(text)) score += 25;
  if (/\b(P0|G6|S6|T8|P5)\b/i.test(text)) score += 15;
  if (/\bPP\d{5,}/i.test(text)) score += 15;
  if (/[\u0E00-\u0E7F]{3,}/.test(text)) score += 12;
  // ลงโทษข้อความที่เกือบว่างหรือมีแต่สัญลักษณ์
  if (score < 8) score = 0;
  return score;
}

// ---------- TempFiles ----------

function tempRecord_(id, name, purpose, batchId, now, expireAt) {
  withLock_(function () {
    var sh = getSheet_(SHEET.TEMP);
    appendRows_(sh, [[id, name, purpose, batchId, now, expireAt, 'UPLOADED', '']], HEADERS.TempFiles.length, formatRow_(SHEET.TEMP));
  });
}

/** อัปเดตสถานะแถวของไฟล์ (หาจาก DriveFileId เพราะเลขแถวอาจเลื่อนจากการตัดแถวเก่า) */
function tempUpdate_(id, status, deletedAt) {
  return withLock_(function () {
    var sh = getSheet_(SHEET.TEMP);
    var last = sh.getLastRow();
    if (last < 2) return false;
    var ids = sh.getRange(2, 1, last - 1, 1).getValues();
    for (var i = ids.length - 1; i >= 0; i--) {
      if (String(ids[i][0]) === String(id)) {
        sh.getRange(i + 2, 7, 1, 2).setValues([[status, deletedAt || '']]);
        return true;
      }
    }
    return false;
  });
}

// ---------- Drive ----------

/** ลบไฟล์บน Drive; ถือว่าสำเร็จถ้าไฟล์ไม่อยู่แล้ว; คืน true/false */
function deleteDriveFile_(id) {
  try {
    Drive.Files.remove(id);
    return true;
  } catch (e1) {
    if (classifyDriveError_(e1) === 'NOT_FOUND') return true;
    try {
      DriveApp.getFileById(id).setTrashed(true);
      return true;
    } catch (e2) {
      if (classifyDriveError_(e2) === 'NOT_FOUND') return true;
      Log.warn('CLEANUP', 'ลบไฟล์ไม่สำเร็จ ' + id, (e2 && e2.message) || String(e2));
      return false;
    }
  }
}

/**
 * สร้าง Google Doc จากรูป/PDF (Drive ทำ OCR ตอนแปลง)
 * lang: รหัสภาษา ISO เช่น th, en (ค่าเริ่มต้นจาก Config = th)
 */
function createOcrDoc_(blob, title, folderId, lang) {
  var code = String(lang || 'th').toLowerCase().slice(0, 8) || 'th';
  if (code.indexOf('-') > 0) code = code.split('-')[0];
  if (code === 'thai') code = 'th';
  if (code === 'eng' || code === 'english') code = 'en';
  var res = Drive.Files.create(
    { name: title, mimeType: 'application/vnd.google-apps.document', parents: [folderId] },
    blob,
    { ocrLanguage: code }
  );
  if (!res || !res.id) throw new Error('Drive ไม่คืนรหัสไฟล์');
  return res.id;
}

function readDocText_(id) {
  return DocumentApp.openById(id).getBody().getText();
}

/**
 * รัน OCR หนึ่งภาษา คืน { id, text, score }
 */

/** นับสัญญาณในข้อความ OCR ว่ามีกี่ใบ Pick List (ช่วยไล่กรณีอ่านไม่ครบหน้า) */

/** บันทึกข้อความ OCR ลงไฟล์ชั่วคราวบน Drive */
function ocrSaveTextFile_(folderId, title, text, purpose, batchId, now, expireAt) {
  var body = String(text || '');
  if (!body || !folderId) return '';
  var blob = Utilities.newBlob(body, 'text/plain', title + '.txt');
  var meta = withRetry_('บันทึกข้อความ OCR', function () {
    return Drive.Files.create({ name: title + '_text.txt', parents: [folderId], mimeType: 'text/plain' }, blob);
  }, now.getTime() + 60000);
  tempRecord_(meta.id, title + ' (text)', purpose || 'OCR_TEXT', batchId || '', now, expireAt);
  return meta.id || '';
}

/** อ่านข้อความจากไฟล์ OCR ชั่วคราว */
function ocrReadTextFile_(id) {
  if (!id) return '';
  try {
    return String(DriveApp.getFileById(id).getBlob().getDataAsString('UTF-8') || '');
  } catch (e) {
    Log.warn('OCR', 'อ่านไฟล์ข้อความ OCR ไม่ได้ ' + id, (e && e.message) || String(e));
    return '';
  }
}

function ocrDocSignals_(text) {
  var t = String(text || '');
  var inv = 0, call = 0, head = 0;
  try { inv = (t.match(/Invoice\s*No/gi) || []).length; } catch (e1) { inv = 0; }
  try { call = (t.match(/Call\s*No/gi) || []).length; } catch (e2) { call = 0; }
  try { head = (t.match(/Shipment\s*Pick\s*List/gi) || []).length; } catch (e3) { head = 0; }
  var samples = [];
  try {
    var re = /Invoice\s*No\.?\s*[:\-]?\s*([A-Z]{1,3}\s*[0-9OIlSB]{4,10}\s*[\-–—]?\s*[0-9OIlSB]{1,2})/gi;
    var m, n = 0;
    while ((m = re.exec(t)) !== null && n < 25) {
      samples.push(String(m[1] || '').replace(/\s+/g, '').toUpperCase());
      n++;
    }
  } catch (e4) { /* ignore */ }
  return { invoiceCount: inv, callCount: call, headCount: head, invoiceSamples: samples };
}

function ocrOnce_(blob, title, folderId, lang, purpose, batchId, now, expireAt, deadline) {
  var id = withRetry_('สร้างไฟล์ OCR (' + lang + ')', function () {
    return createOcrDoc_(blob, title, folderId, lang);
  }, deadline);
  tempRecord_(id, title, purpose, batchId, now, expireAt);
  var text = ocrNormalizeText_(withRetry_('อ่านข้อความ (' + lang + ')', function () {
    return readDocText_(id);
  }, deadline));
  text = ocrFixConfusables_(text);
  return { id: id, text: text, score: ocrScoreText_(text), lang: lang };
}

/**
 * Entry point สำหรับหน้าเว็บ (google.script.run.uploadAndOcr)
 * @param {string} pin
 * @param {Object} file { name, mime, data (base64 ไม่มี prefix data:), purpose, batchId }
 * @return {Object} { ok, fileName, text, chars, readable, tempDeleted, warnings, ms, langUsed }
 */
function uploadAndOcr(pin, file) {
  return runGuarded_('OCR', pin, false, function () {
    var t0 = Date.now();
    var cfg = getConfig_();
    var deadline = t0 + Number(cfg.SOFT_TIME_LIMIT_SEC || 300) * 1000;

    if (!file || !file.data) throw ocrError_('ไม่พบข้อมูลไฟล์');
    var name = normText_(file.name) || 'upload';
    var mime = String(file.mime || '').toLowerCase();
    if (OCR_ALLOWED_MIME.indexOf(mime) < 0) {
      throw ocrError_('ชนิดไฟล์ไม่รองรับ (' + (mime || 'ไม่ทราบ') + ') — รองรับ JPG, PNG, GIF, PDF');
    }
    var maxBytes = Number(cfg.MAX_FILE_MB || 10) * 1024 * 1024;
    var approx = Math.floor(String(file.data).length * 3 / 4);
    if (approx > maxBytes * 1.02) throw ocrError_('ไฟล์ใหญ่เกิน ' + cfg.MAX_FILE_MB + ' MB');

    var folderId = String(cfg.TEMP_FOLDER_ID || '').trim();
    if (!folderId) throw ocrError_('ยังไม่ได้ตั้ง TEMP_FOLDER_ID — รัน setupTempFolder() จากเมนู OEM Verify ก่อน');

    var purpose = normText_(file.purpose || 'UNSPECIFIED').slice(0, 30);
    var batchId = normText_(file.batchId || '').slice(0, 40);
    var bytes = Utilities.base64Decode(file.data);
    if (bytes.length > maxBytes) throw ocrError_('ไฟล์ใหญ่เกิน ' + cfg.MAX_FILE_MB + ' MB');
    var blob = Utilities.newBlob(bytes, mime, name);

    var now = new Date();
    var expireAt = new Date(now.getTime() + Number(cfg.TEMP_RETENTION_MIN || 60) * 60000);
    var title = 'tmp_' + makeId_('OCR');
    var best = null;
    var extras = []; // id ที่ต้องลบเพิ่ม
    var failure = null;
    var langUsed = '';

    try {
      var primaryLang = String(cfg.OCR_LANGUAGE || 'th').toLowerCase() || 'th';
      if (primaryLang.indexOf('-') > 0) primaryLang = primaryLang.split('-')[0];
      if (primaryLang === 'thai') primaryLang = 'th';
      if (primaryLang === 'eng' || primaryLang === 'english') primaryLang = 'en';

      // PDF ดิจิทัล (เช่น JasperReports): ดึง text layer ก่อนเสมอ — ชัดกว่า OCR ภาพมาก
      if (mime === 'application/pdf' && Date.now() + 15000 < deadline) {
        try {
          var pdfMeta0 = withRetry_('อัปโหลด PDF ต้นทาง', function () {
            return Drive.Files.create(
              { name: title + '_src.pdf', parents: [folderId] },
              blob
            );
          }, deadline);
          tempRecord_(pdfMeta0.id, name + ' (pdf)', purpose, batchId, now, expireAt);
          var copied0 = withRetry_('แปลง PDF เป็นข้อความ', function () {
            return Drive.Files.copy(
              { name: title + '_conv', mimeType: 'application/vnd.google-apps.document', parents: [folderId] },
              pdfMeta0.id
            );
          }, deadline);
          try { deleteDriveFile_(pdfMeta0.id); } catch (eDel0) { /* ignore */ }
          tempRecord_(copied0.id, name + ' (conv)', purpose, batchId, now, expireAt);
          var convText0 = ocrFixConfusables_(ocrNormalizeText_(readDocText_(copied0.id)));
          var convScore0 = ocrScoreText_(convText0);
          // ถ้ามี Invoice / Call No. ให้เชื่อ text layer ทันที
          var looksPick = /Invoice\s*No|Shipment\s*Pick\s*List|Call\s*No/i.test(convText0);
          var sig0 = ocrDocSignals_(convText0);
          if (convScore0 >= 40 || looksPick) {
            best = { id: copied0.id, text: convText0, score: Math.max(convScore0, looksPick ? 120 : convScore0), lang: 'pdf-text', signals: sig0 };
            langUsed = 'pdf-text';
            Log.info('OCR', 'ใช้ text layer ของ PDF', {
              score: best.score, chars: convText0.length, looksPick: looksPick,
              invoices: sig0.invoiceCount, calls: sig0.callCount
            }, name, Date.now() - t0);
            // ไฟล์ PDF หลายหน้า: text layer มักได้ไม่ครบ → บังคับเทียบ OCR ภาพเสมอเมื่อไฟล์ > 50KB
            // (เคสจริง: text layer ได้ 9 ใบจาก 25 ใบ แล้วยังผ่านเงื่อนไข looksPick)
            if (bytes.length > 50000) {
              best._weakPdfText = true;
              Log.warn('OCR', 'PDF ไฟล์ใหญ่ (' + bytes.length + ' bytes) text layer มี Invoice ' + sig0.invoiceCount + ' ใบ — จะเทียบกับ OCR ภาพ', { bytes: bytes.length }, name);
            }
          } else {
            extras.push(copied0.id);
          }
        } catch (ePdfFirst) {
          Log.warn('OCR', 'ดึง text layer PDF ก่อนไม่สำเร็จ — จะใช้ OCR ภาพ', (ePdfFirst && ePdfFirst.message) || String(ePdfFirst), name);
        }
      }

      // OCR ภาพ — เมื่อข้อความยังไม่ดีพอ หรือ text layer อ่าน Invoice ไม่ครบ
      if (!best || best.score < OCR_SCORE_RETRY || best._weakPdfText) {
        var prevBest = best;
        var img = ocrOnce_(blob, title, folderId, primaryLang, purpose, batchId, now, expireAt, deadline);
        img.signals = ocrDocSignals_(img.text);
        var prevInv = (prevBest && prevBest.signals) ? prevBest.signals.invoiceCount : 0;
        var imgInv = img.signals.invoiceCount || 0;
        // สำคัญ: เลือกฝั่งที่มี Invoice มากกว่าเสมอ (ครบหน้าสำคัญกว่าคะแนนรวม)
        var useImg = !prevBest || imgInv > prevInv ||
          (imgInv === prevInv && img.text.length > ((prevBest && prevBest.text) || '').length) ||
          (imgInv === prevInv && img.score > (prevBest.score || 0));
        if (useImg) {
          if (prevBest && prevBest.id) extras.push(prevBest.id);
          best = img;
          langUsed = primaryLang;
        } else {
          extras.push(img.id);
          best = prevBest;
        }
        Log.info('UPLOAD', 'อัปโหลดและแปลง OCR แล้ว', {
          bytes: bytes.length, mime: mime, lang: langUsed, score: best.score, chars: best.text.length,
          invoices: (best.signals && best.signals.invoiceCount) || 0
        }, name, Date.now() - t0);

        // ผ่านสองภาษา: ถ้าคะแนนยังไม่สูงพอ และยังมีเวลา — ลองภาษาสำรองแล้วเลือกที่ดีกว่า
        if (best.score < OCR_SCORE_RETRY && Date.now() + 10000 < deadline) {
          var altLang = primaryLang.indexOf('th') === 0 ? 'en' : 'th';
          try {
            var alt = ocrOnce_(blob, title + '_' + altLang, folderId, altLang, purpose, batchId, now, expireAt, deadline);
            alt.signals = ocrDocSignals_(alt.text);
            var bestInv = (best.signals && best.signals.invoiceCount) || 0;
            var altInv = alt.signals.invoiceCount || 0;
            if (altInv > bestInv || (altInv === bestInv && alt.score > best.score)) {
              extras.push(best.id);
              best = alt;
              langUsed = altLang;
              Log.info('OCR', 'ใช้ผลภาษาสำรอง ' + altLang, { score: best.score, chars: best.text.length, invoices: altInv }, name);
            } else {
              extras.push(alt.id);
            }
          } catch (eAltLang) {
            Log.warn('OCR', 'ลองภาษาสำรองไม่สำเร็จ', (eAltLang && eAltLang.message) || String(eAltLang), name);
          }
        }
      }
    } catch (e) {
      failure = e;
    }

    if (failure) {
      // ลบไฟล์ที่สร้างระหว่างทาง แล้วโยน error
      try {
        if (best && best.id) deleteDriveFile_(best.id);
        for (var xi0 = 0; xi0 < extras.length; xi0++) deleteDriveFile_(extras[xi0]);
      } catch (eClean) { /* ignore */ }
      throw failure;
    }

    var text = (best && best.text) || '';
    var warnings = [];
    var readable = ocrSignificantLen_(text) >= OCR_MIN_CHARS;
    if (!readable) {
      warnings.push('OCR อ่านข้อความได้น้อยมาก — ถ่ายใหม่ให้ชัด/สว่าง หรือใช้ไฟล์ PDF ต้นทาง และตรวจ OCR_LANGUAGE=th ใน Config');
    } else if (best && best.score < 50) {
      warnings.push('คุณภาพ OCR ปานกลาง — ตรวจผลด้วยตา ถ้าคลาดเคลื่อนให้ถ่ายใหม่ในที่สว่าง');
    }

    // บันทึกข้อความลง Drive ก่อนลบ Doc แปลง — ใช้ตอน submit โดยไม่พึ่ง payload จากเบราว์เซอร์
    var textFileId = '';
    try {
      if (text && folderId) {
        textFileId = ocrSaveTextFile_(folderId, title, text, purpose, batchId, now, expireAt) || '';
      }
    } catch (eSaveTxt) {
      Log.warn('OCR', 'บันทึกไฟล์ข้อความไม่สำเร็จ', (eSaveTxt && eSaveTxt.message) || String(eSaveTxt), name);
    }

    // ลบ Doc แปลง OCR (ไม่ลบ textFileId)
    var deleted = true;
    var toDelete = [];
    if (best && best.id) toDelete.push(best.id);
    for (var xi = 0; xi < extras.length; xi++) toDelete.push(extras[xi]);
    for (var di = 0; di < toDelete.length; di++) {
      var okDel = deleteDriveFile_(toDelete[di]);
      if (!okDel) deleted = false;
      var upd = tempUpdate_(toDelete[di], okDel ? 'DELETED' : 'DELETE_FAILED', okDel ? new Date() : '');
      if (!upd) Log.warn('CLEANUP', 'ไม่พบแถว TempFiles ของไฟล์ที่เพิ่งสร้าง', toDelete[di], name);
    }
    if (!deleted) warnings.push('ลบไฟล์ชั่วคราวบน Drive ไม่สำเร็จ — Trigger จะลบให้ภายหลัง');

    var ms = Date.now() - t0;
    var sig = (best && best.signals) ? best.signals : ocrDocSignals_(text);
    Log.info('OCR', readable ? 'OCR สำเร็จ' : 'OCR อ่านได้น้อย', {
      chars: text.length, score: best ? best.score : 0, lang: langUsed,
      invoices: sig.invoiceCount, textFileId: textFileId,
      preview: text.slice(0, OCR_LOG_PREVIEW)
    }, name, ms);
    if (sig.invoiceCount <= 1 && text.length > 500) {
      warnings.push('ในข้อความพบ Invoice ประมาณ ' + sig.invoiceCount + ' ใบ — ถ้า PDF มีหลายหน้า อาจอ่านไม่ครบ (ลองแยกไฟล์ต่อหน้าหรือตรวจหน้าทดสอบ OCR)');
    } else if (sig.invoiceCount >= 2) {
      warnings.push('ตรวจพบสัญญาณ Invoice ~' + sig.invoiceCount + ' ใบ / Call No. ~' + sig.callCount + ' ในข้อความ OCR');
    }

    // ถ้าข้อความยาวมาก ไม่ส่งทั้งก้อนกลับเบราว์เซอร์ (กัน payload ตัด) — ใช้ textFileId ตอน submit
    var textForClient = text;
    if (text.length > 40000) {
      textForClient = text.slice(0, 40000);
      warnings.push('ข้อความยาว ' + text.length + ' ตัวอักษร — ระบบเก็บฉบับเต็มบน Drive แล้ว จะใช้ตอนบันทึกอัตโนมัติ');
    }

    return {
      ok: true,
      fileName: name,
      text: textForClient,
      textFileId: textFileId,
      chars: text.length,
      readable: readable,
      tempDeleted: deleted,
      warnings: warnings,
      ms: ms,
      langUsed: langUsed,
      score: best ? best.score : 0,
      invoiceCount: sig.invoiceCount,
      callCount: sig.callCount,
      invoiceSamples: sig.invoiceSamples || []
    };
  });
}

/** รันครั้งเดียวจาก editor เพื่อขอสิทธิ์ Docs/Drive */
function authorizeScopes() {
  assertEditor_();   // กันเรียกจากเว็บแบบไม่ล็อกอิน (google.script.run เรียกฟังก์ชันสาธารณะได้ทุกตัว)
  DocumentApp.getActiveDocument; // อ้างอิงเพื่อให้ตรวจพบ scope
  DocumentApp.create('tmp_auth_test').getId();
  DriveApp.getRootFolder();
  SpreadsheetApp.getActiveSpreadsheet();
}
