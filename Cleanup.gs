/**
 * Cleanup.gs
 * ตาข่ายสำรองลบไฟล์ชั่วคราว + งานดูแลระบบ (โฟลเดอร์ Temp, Trigger, ตัด Log เก่า)
 *
 * cleanupTempFiles() ถูกเรียกโดย Time-driven Trigger ทุก 30 นาที (ติดตั้งด้วย installCleanupTrigger)
 *  A) ลบไฟล์ใน TempFiles ที่ Status = UPLOADED / OCR_DONE / DELETE_FAILED และเลย ExpireAt
 *  B) ลบไฟล์ "กำพร้า" ในโฟลเดอร์ Temp ที่อายุเกิน TEMP_RETENTION_MIN + 5 นาที (เช่น สคริปต์ล้มก่อนบันทึก TempFiles)
 *     => โฟลเดอร์ Temp ต้องใช้เก็บไฟล์ชั่วคราวของระบบนี้เท่านั้น ห้ามเก็บไฟล์อื่น
 *  C) ตัดแถวเก่าของแท็บ Log (LOG_RETENTION_DAYS) และแถว TempFiles ที่ DELETED นานแล้ว
 */

var CLEANUP_PENDING = ['UPLOADED', 'OCR_DONE', 'DELETE_FAILED'];
var CLEANUP_GRACE_MIN = 5;
var CLEANUP_MAX_ORPHANS = 200;

function uiAlert_(title, msg) {
  try { SpreadsheetApp.getUi().alert(title, msg, SpreadsheetApp.getUi().ButtonSet.OK); } catch (e) { /* รันนอกหน้าชีต */ }
}

/** เขียนค่า Config ตาม Key (คอลัมน์ A -> B) */
function setConfigValue_(key, value) {
  var sh = getSheet_(SHEET.CONFIG);
  var last = sh.getLastRow();
  var colA = last >= 2 ? sh.getRange(2, 1, last - 1, 1).getValues() : [];
  for (var i = 0; i < colA.length; i++) {
    if (String(colA[i][0]).trim() === key) {
      var cell = sh.getRange(i + 2, 2);
      cell.setNumberFormat('@');
      cell.setValues([[String(value)]]);
      _cfg = null; // บังคับอ่าน Config ใหม่
      return;
    }
  }
  throw new Error('ไม่พบ Key "' + key + '" ในแท็บ Config — รัน setupSheets() ก่อน');
}

/** สร้างโฟลเดอร์ Temp (ถ้ายังไม่มี) แล้วใส่ ID ลง Config.TEMP_FOLDER_ID */
function setupTempFolder() {
  assertEditor_();   // กันเรียกจากเว็บแบบไม่ล็อกอิน (google.script.run เรียกฟังก์ชันสาธารณะได้ทุกตัว)
  var id = String(getConfig_(true).TEMP_FOLDER_ID || '').trim();
  var msg = '';
  if (id) {
    try {
      msg = 'ใช้โฟลเดอร์เดิม: ' + DriveApp.getFolderById(id).getName() + '\nID: ' + id;
    } catch (e) {
      msg = 'TEMP_FOLDER_ID เดิมเปิดไม่ได้ (' + id + ') — สร้างโฟลเดอร์ใหม่แทน\n';
      id = '';
    }
  }
  if (!id) {
    var folder = DriveApp.createFolder('OEM_Verify_Temp');
    id = folder.getId();
    setConfigValue_('TEMP_FOLDER_ID', id);
    msg += 'สร้างโฟลเดอร์ OEM_Verify_Temp ใน My Drive แล้ว\nID: ' + id + '\n(ใส่ใน Config.TEMP_FOLDER_ID ให้แล้ว — ห้ามเก็บไฟล์อื่นในโฟลเดอร์นี้)';
  }
  uiAlert_('setupTempFolder', msg);
  return msg;
}

/** ติดตั้ง Trigger ทุก 30 นาที (รันซ้ำได้ ไม่สร้างซ้ำ) */
function installCleanupTrigger() {
  assertEditor_();   // กันเรียกจากเว็บแบบไม่ล็อกอิน (google.script.run เรียกฟังก์ชันสาธารณะได้ทุกตัว)
  var removed = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'cleanupTempFiles') { ScriptApp.deleteTrigger(t); removed++; }
  });
  ScriptApp.newTrigger('cleanupTempFiles').timeBased().everyMinutes(30).create();
  var msg = 'ติดตั้ง Trigger cleanupTempFiles ทุก 30 นาทีแล้ว' + (removed ? ' (แทนที่ของเดิม ' + removed + ' ตัว)' : '');
  uiAlert_('installCleanupTrigger', msg);
  return msg;
}

function toMs_(v) {
  if (v instanceof Date) return v.getTime();
  var t = Date.parse(String(v));
  return isNaN(t) ? NaN : t;
}

/** ตัดแถวเก่าที่อยู่ต้นชีต (ชีตเรียงตามเวลาเขียน) คืนจำนวนแถวที่ตัด */
function trimOldRows_(sh, tsCol, cutoffMs, statusCol, okStatuses) {
  var last = sh.getLastRow();
  if (last < 2) return 0;
  var ts = sh.getRange(2, tsCol, last - 1, 1).getValues();
  var st = statusCol ? sh.getRange(2, statusCol, last - 1, 1).getValues() : null;
  var k = 0;
  while (k < ts.length) {
    var t = toMs_(ts[k][0]);
    if (isNaN(t) || t >= cutoffMs) break;
    if (st && okStatuses.indexOf(String(st[k][0])) < 0) break;
    k++;
  }
  if (k > 0 && k < sh.getMaxRows() - 1) sh.deleteRows(2, k); else k = 0;
  return k;
}

/** ตัวทำงานของ Trigger (ไม่ต้องใช้ PIN) */
function cleanupTempFiles() {
  // ฟังก์ชันนี้ต้องให้ Trigger เรียกได้ จึงเรียกจากเบราว์เซอร์ได้ด้วย — กันเรียกถี่ (เปลืองโควตา Drive) ด้วยการเว้น 60 วินาที
  try {
    var gate = CacheService.getScriptCache();
    if (gate.get('cleanup|last')) return { skipped: true, reason: 'เพิ่งทำความสะอาดไปไม่เกิน 60 วินาที' };
    gate.put('cleanup|last', '1', 60);
  } catch (eGate) { /* แคชใช้ไม่ได้ก็ทำงานต่อ */ }
  var t0 = Date.now();
  Log.begin(makeId_('CLN'), '');
  var out = { deleted: 0, failed: 0, orphans: 0, tempTrimmed: 0, logTrimmed: 0 };
  try {
    var cfg = getConfig_(true);
    var deadline = t0 + Number(cfg.SOFT_TIME_LIMIT_SEC || 300) * 1000;
    var retentionMs = Number(cfg.TEMP_RETENTION_MIN || 60) * 60000;
    var folderId = String(cfg.TEMP_FOLDER_ID || '').trim();

    withLock_(function () {
      var sh = getSheet_(SHEET.TEMP);
      var N = HEADERS.TempFiles.length;
      var last = sh.getLastRow();
      var rows = last > 1 ? sh.getRange(2, 1, last - 1, N).getValues() : [];
      var now = Date.now();

      // A) ไฟล์ที่เลยกำหนดแต่ยังไม่ถูกลบ
      var dirty = false;
      for (var i = 0; i < rows.length; i++) {
        if (Date.now() > deadline) { Log.warn('CLEANUP', 'ใกล้หมดเวลา หยุดลบรอบนี้ (จะทำต่อรอบหน้า)'); break; }
        var r = rows[i];
        if (CLEANUP_PENDING.indexOf(String(r[6])) < 0) continue;
        var exp = toMs_(r[5]);
        if (!isNaN(exp) && exp > now) continue;
        if (deleteDriveFile_(String(r[0]))) {
          r[6] = 'DELETED'; r[7] = new Date(); out.deleted++;
        } else {
          r[6] = 'DELETE_FAILED'; out.failed++;
        }
        dirty = true;
      }
      if (dirty) sh.getRange(2, 1, rows.length, N).setValues(rows);

      // B) ไฟล์กำพร้าในโฟลเดอร์ Temp
      if (folderId && Date.now() < deadline) {
        try {
          var files = DriveApp.getFolderById(folderId).getFiles();
          var limit = now - retentionMs - CLEANUP_GRACE_MIN * 60000;
          var seen = 0;
          while (files.hasNext() && seen < CLEANUP_MAX_ORPHANS && Date.now() < deadline) {
            var f = files.next(); seen++;
            if (f.getDateCreated().getTime() < limit) {
              if (deleteDriveFile_(f.getId())) {
                out.orphans++;
                Log.warn('CLEANUP', 'ลบไฟล์กำพร้าในโฟลเดอร์ Temp', f.getName());
              } else out.failed++;
            }
          }
        } catch (eF) {
          Log.error('CLEANUP', 'ตรวจโฟลเดอร์ Temp ไม่ได้ (TEMP_FOLDER_ID ถูกต้องหรือไม่?)', (eF && eF.message) || String(eF));
        }
      }

      // C) ตัดแถวเก่า
      var cutoff = now - Number(cfg.LOG_RETENTION_DAYS || 90) * 86400000;
      out.tempTrimmed = trimOldRows_(sh, 5, cutoff, 7, ['DELETED']);
      var logSh = getSheet_(SHEET.LOG, true);
      if (logSh) out.logTrimmed = trimOldRows_(logSh, 1, cutoff, null, null);
    }, 20000);

    Log.info('CLEANUP', 'เสร็จ', out, '', Date.now() - t0);
  } catch (e) {
    Log.error('CLEANUP', (e && e.message) || String(e), (e && e.stack) || '');
    out.error = (e && e.message) || String(e);
  } finally {
    Log.flush();
  }
  return out;
}