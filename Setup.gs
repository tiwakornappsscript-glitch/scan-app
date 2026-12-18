/**
 * Setup.gs
 * setupSheets(): สร้างแท็บ/หัวคอลัมน์/รูปแบบเซลล์/ค่า Config เริ่มต้น
 *
 * ปลอดภัยที่จะรันซ้ำ:
 *  - ไม่ลบหรือเขียนทับข้อมูลที่มีอยู่
 *  - ถ้าหัวคอลัมน์ของแท็บที่มีอยู่ไม่ตรง จะแจ้งเตือนแต่ไม่แก้ให้เอง
 *  - Config: เพิ่มเฉพาะ Key ที่ยังไม่มี ไม่แตะค่าที่คุณตั้งไว้
 */

function setupSheets() {
  assertEditor_();   // กันเรียกจากเว็บแบบไม่ล็อกอิน (google.script.run เรียกฟังก์ชันสาธารณะได้ทุกตัว)
  var ss = getSS_();
  var report = [];

  Object.keys(SHEET).forEach(function (k) {
    var name = SHEET[k];
    var sh = ss.getSheetByName(name);
    var created = false;
    if (!sh) { sh = ss.insertSheet(name); created = true; }

    if (name === SHEET.CONFIG) {
      report.push(name + ': ' + setupConfigSheet_(sh));
      return;
    }

    var status = ensureHeaders_(sh, HEADERS[name]);
    applySheetFormats_(sh, name);
    report.push(name + ': ' + (created ? 'สร้างแท็บใหม่, ' : '') + status);
  });

  removeDefaultSheet_(ss);

  try { ensureDefaultAdmin_(); report.push('Users: พร้อม (admin / Admin@123 ถ้ายังไม่มีผู้ใช้)'); } catch (e) {
    report.push('Users: ' + ((e && e.message) || e));
  }

  var msg = report.join('\n') +
    '\n\nขั้นต่อไป:\n1) ตั้ง TEMP_FOLDER_ID ในแท็บ Config\n2) เปิดหน้าเว็บ → เข้าสู่ระบบ admin / Admin@123\n3) ไปเมนูผู้ใช้ แล้วเปลี่ยนรหัสผ่านทันที';
  Log.begin(makeId_('SETUP'), '');
  Log.info('SETUP', 'setupSheets เสร็จ', report);
  Log.flush();
  try { SpreadsheetApp.getUi().alert('setupSheets', msg, SpreadsheetApp.getUi().ButtonSet.OK); } catch (e) { /* รันนอกหน้าชีต */ }
  return msg;
}

/** เขียนหัวคอลัมน์ถ้าแถวแรกว่าง; ถ้ามีอยู่แล้วตรวจว่าตรงหรือไม่ */
function ensureHeaders_(sh, headers) {
  var n = headers.length;
  if (sh.getMaxColumns() < n) sh.insertColumnsAfter(sh.getMaxColumns(), n - sh.getMaxColumns());

  var cur = sh.getLastRow() >= 1 ? sh.getRange(1, 1, 1, n).getValues()[0].map(String) : [];
  var empty = cur.length === 0 || cur.every(function (v) { return v === ''; });
  var status;
  if (empty) {
    sh.getRange(1, 1, 1, n).setValues([headers]);
    status = 'สร้างหัวคอลัมน์ ' + n + ' คอลัมน์';
  } else if (headers.every(function (h, i) { return cur[i] === h; })) {
    status = 'หัวคอลัมน์ถูกต้อง';
  } else {
    return 'WARN: หัวคอลัมน์ไม่ตรงกับที่ระบบคาดไว้ — ไม่ได้แก้ให้ (ตรวจหรือเปลี่ยนชื่อแท็บเดิมก่อน)';
  }
  styleHeader_(sh, n);
  return status;
}

function styleHeader_(sh, n) {
  sh.getRange(1, 1, 1, n).setFontWeight('bold').setBackground('#1f4e79').setFontColor('#ffffff');
  sh.setFrozenRows(1);
}

/** ตั้ง number format ให้ทุกแถวที่มีอยู่ (แถวที่เพิ่มภายหลังจะถูกตั้งตอนเขียน) */
function applySheetFormats_(sh, name) {
  var fmt = formatRow_(name);
  var rows = sh.getMaxRows() - 1;
  if (rows < 1) return;
  var all = [];
  for (var i = 0; i < rows; i++) all.push(fmt);
  sh.getRange(2, 1, rows, fmt.length).setNumberFormats(all);
}

/** แท็บ Config: A:C = Key/Value/Description, E:K = ตารางลูกค้า */
function setupConfigSheet_(sh) {
  var notes = [];
  if (sh.getMaxColumns() < 11) sh.insertColumnsAfter(sh.getMaxColumns(), 11 - sh.getMaxColumns());

  // คอลัมน์ Value และตารางลูกค้าเป็น Plain text กัน Sheets แปลงเลข PIN/ID ผิด
  var maxRows = sh.getMaxRows();
  sh.getRange(1, 2, maxRows, 1).setNumberFormat('@');
  sh.getRange(1, 5, maxRows, 7).setNumberFormat('@');

  // Key / Value
  if (String(sh.getRange(1, 1).getValue()) === '') {
    sh.getRange(1, 1, 1, 3).setValues([['Key', 'Value', 'Description']]);
    styleHeader_(sh, 3);
  }
  var existing = {};
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().forEach(function (r) {
      var k = String(r[0]).trim();
      if (k) existing[k] = true;
    });
  }
  var toAdd = DEFAULT_CONFIG.filter(function (d) { return !existing[d[0]]; });
  if (toAdd.length) {
    // หาแถวว่างแถวแรกใต้ Key ล่าสุด (ดูเฉพาะคอลัมน์ A เพราะตารางลูกค้าอยู่คอลัมน์ E:K)
    var lastKeyRow = 1;
    var colA = sh.getRange(1, 1, maxRows, 1).getValues();
    for (var i = 0; i < colA.length; i++) { if (String(colA[i][0]).trim() !== '') lastKeyRow = i + 1; }
    ensureRows_(sh, lastKeyRow + toAdd.length);
    sh.getRange(lastKeyRow + 1, 1, toAdd.length, 3).setValues(toAdd.map(function (d) { return [d[0], d[1], d[2]]; }));
    notes.push('เพิ่ม ' + toAdd.length + ' Key');
  } else {
    notes.push('Key ครบแล้ว');
  }

  // อัปเกรดค่า Config เก่าที่ทำให้ระบบทำงานผิด / แคบเกินไป
  try {
    var keyRows = sh.getRange(2, 1, Math.max(sh.getLastRow() - 1, 1), 3).getValues();
    for (var ki = 0; ki < keyRows.length; ki++) {
      var kName = String(keyRows[ki][0]).trim();
      var kVal = String(keyRows[ki][1] || '').trim();
      if (kName === 'OCR_LANGUAGE') {
        var curLang = kVal.toLowerCase();
        if (!curLang || curLang === 'en' || curLang === 'eng' || curLang === 'english') {
          sh.getRange(ki + 2, 2).setValue('th');
          sh.getRange(ki + 2, 3).setValue('ภาษา Drive OCR: th = ไทย+อังกฤษ (แนะนำ) · en = อังกฤษอย่างเดียว');
          notes.push('ตั้ง OCR_LANGUAGE=th');
        }
      }
      if (kName === 'MAX_FILES_PER_BATCH') {
        var nFiles = Number(kVal);
        if (!nFiles || nFiles < 40) {
          sh.getRange(ki + 2, 2).setValue('80');
          sh.getRange(ki + 2, 3).setValue('จำนวนไฟล์สูงสุดต่อการอัปโหลดหนึ่งครั้ง (Kanban หลายใบใช้ค่าสูง)');
          notes.push('ตั้ง MAX_FILES_PER_BATCH=80');
        }
      }
      if (kName === 'TIME_TOLERANCE_MIN') {
        // 0 นาทีเข้มเกินไปสำหรับ Toyota (เวลาถึงบนป้ายกับแผนมักคลาดเล็กน้อย)
        if (kVal === '0' || kVal === '') {
          sh.getRange(ki + 2, 2).setValue('15');
          sh.getRange(ki + 2, 3).setValue('เวลาที่ยอมให้คลาดเคลื่อนได้ (นาที) — แนะนำ 15 สำหรับ Toyota');
          notes.push('ตั้ง TIME_TOLERANCE_MIN=15');
        }
      }
    }
  } catch (eLang) { /* ignore */ }

  // ตารางลูกค้า
  if (String(sh.getRange(1, 5).getValue()) === '') {
    sh.getRange(1, 5, 1, CUSTOMER_HEADERS.length).setValues([CUSTOMER_HEADERS]);
    sh.getRange(1, 5, 1, CUSTOMER_HEADERS.length).setFontWeight('bold').setBackground('#1f4e79').setFontColor('#ffffff');
  }
  if (String(sh.getRange(2, 5).getValue()) === '') {
    sh.getRange(2, 5, DEFAULT_CUSTOMERS.length, CUSTOMER_HEADERS.length).setValues(DEFAULT_CUSTOMERS);
    notes.push('ใส่ตารางลูกค้าเริ่มต้น');
  } else {
    // มีตารางอยู่แล้ว — เติมเฉพาะลูกค้าที่ยังไม่มี (ไม่เขียนทับค่า Active/Parser ที่ตั้งไว้)
    var existingNames = {};
    var lastCust = sh.getLastRow();
    if (lastCust >= 2) {
      sh.getRange(2, 5, lastCust - 1, 1).getValues().forEach(function (r) {
        var n = String(r[0] || '').trim().toUpperCase();
        if (n) existingNames[n] = true;
      });
    }
    var missing = DEFAULT_CUSTOMERS.filter(function (d) {
      return !existingNames[String(d[0]).trim().toUpperCase()];
    });
    if (missing.length) {
      var startRow = lastCust + 1;
      ensureRows_(sh, startRow + missing.length - 1);
      sh.getRange(startRow, 5, missing.length, CUSTOMER_HEADERS.length).setValues(missing);
      notes.push('เพิ่มลูกค้าใหม่ ' + missing.length + ' ราย (' + missing.map(function (d) { return d[0]; }).join(', ') + ')');
    }
  }
  return notes.join(', ');
}

/** ลบชีตเปล่าที่ Google สร้างให้ตอนสร้างไฟล์ (Sheet1 / ชีต1) */
function removeDefaultSheet_(ss) {
  ['Sheet1', 'ชีต1'].forEach(function (n) {
    var sh = ss.getSheetByName(n);
    if (sh && sh.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(sh);
  });
}
