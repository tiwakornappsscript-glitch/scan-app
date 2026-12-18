/**
 * Code.gs
 * จุดเข้าใช้งาน (Web App), Auth guard, ตัวครอบ endpoint
 */

function onOpen() {
  try {
    SpreadsheetApp.getUi().createMenu('OEM Verify')
      .addItem('1) ตั้งค่าแท็บ (setupSheets)', 'setupSheets')
      .addItem('2) สร้างโฟลเดอร์ Temp (setupTempFolder)', 'setupTempFolder')
      .addItem('3) ติดตั้ง Trigger ลบไฟล์ (installCleanupTrigger)', 'installCleanupTrigger')
      .addItem('4) ตั้งเวลาส่งอีเมลสรุป (installDigestTrigger)', 'installDigestTrigger')
      .addSeparator()
      .addItem('รีเซ็ตรหัส admin (Admin@123)', 'resetAdminPassword')
      .addItem('ตรวจสถานะ Login / Deploy (debugAuthStatus)', 'debugAuthStatus')
      .addSeparator()
      .addItem('รันลบไฟล์ชั่วคราวตอนนี้ (cleanupTempFiles)', 'cleanupTempFiles')
      .addItem('รันทดสอบ Parser (runParserTests)', 'runParserTests')
      .addToUi();
  } catch (e) { /* ไม่เป็นไร */ }
}

/**
 * หน้าเว็บ
 *   .../exec                 -> Login
 *   .../exec?page=plan       -> แผน (นำเข้า Plan)
 *   .../exec?page=picklist   -> Shipment Pick List (อัปโหลดรวม เทียบทุกลูกค้า)
 *   .../exec?page=docs       -> เอกสารจัดส่ง (เลือกลูกค้า อัปโหลดแยกราย)
 *   .../exec?page=scan       -> สแกน (เปิดได้เมื่อเอกสารครบทุกลูกค้า)
 *   .../exec?page=dash       -> สรุปผล (ลิงก์เล็กท้ายเมนู)
 *   .../exec?page=users      -> จัดการผู้ใช้ + ทดสอบ OCR (Admin)
 *   .../exec?page=ocr        -> ทดสอบ OCR (Admin; เข้าผ่านหน้าผู้ใช้)
 *   .../exec?page=check      -> (ลิงก์เก่า) ส่งต่อไปหน้า Pick List
 *
 * ทุกหน้าใช้ createTemplateFromFile เพื่อให้ใส่ <?!= include('Shared') ?> (ธีม+เมนูกลาง) ได้
 */
function doGet(e) {
  var page = (e && e.parameter && e.parameter.page) || 'login';
  var pages = {
    login: { file: 'Login', title: 'Verify OEM — เข้าสู่ระบบ' },
    dash: { file: 'Dashboard', title: 'Verify OEM — Dashboard' },
    plan: { file: 'ImportPlan', title: 'Verify OEM — Shipping Schedule' },
    picklist: { file: 'PickList', title: 'Verify OEM — Shipment Pick List' },
    docs: { file: 'Docs', title: 'Verify OEM — Delivery Document' },
    scan: { file: 'ScanPage', title: 'Verify OEM — Scan Checklist' },
    ocr: { file: 'OcrTest', title: 'Verify OEM — ทดสอบ OCR' },
    users: { file: 'Users', title: 'Verify OEM — User' },
    history: { file: 'History', title: 'Verify OEM — ค้นหาประวัติ' },
    exceptions: { file: 'Exceptions', title: 'Verify OEM — รายการผิดปกติ' },
    logs: { file: 'Logs', title: 'Verify OEM — บันทึกระบบ' },
    help: { file: 'Help', title: 'Verify OEM — วิธีใช้' },
    settings: { file: 'Settings', title: 'Verify OEM — ตั้งค่า' },
    account: { file: 'Account', title: 'Verify OEM — บัญชีของฉัน' }
  };
  pages.check = pages.picklist; // ลิงก์เก่า
  var p = pages[page] || pages.login;
  var embed = false;
  try { embed = String(getConfig_().ALLOW_EMBED || '').toUpperCase() === 'TRUE'; } catch (e) { embed = false; }
  return HtmlService.createTemplateFromFile(p.file).evaluate()
    .setTitle(p.title)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(embed ? HtmlService.XFrameOptionsMode.ALLOWALL : HtmlService.XFrameOptionsMode.DEFAULT);
}

/** include สำหรับ template เท่านั้น — ฟังก์ชันนี้เรียกได้จากเบราว์เซอร์ จึงอนุญาตเฉพาะไฟล์ส่วนกลาง (กันอ่านซอร์สหน้าอื่น) */
var INCLUDE_ALLOWED_ = ['Shared', 'UploadLib'];
function include(filename) {
  if (INCLUDE_ALLOWED_.indexOf(String(filename)) < 0) throw new Error('ไม่อนุญาตให้ include ไฟล์นี้');
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

/** สถานะระบบ — ผู้ที่ไม่ได้ล็อกอินเห็นแค่เวอร์ชัน (ใช้แสดงหน้า Login); รายละเอียดต้องมี token ที่ถูกต้อง */
function checkSetup(token) {
  var sess = null;
  try { sess = authParseToken_(token); } catch (e) { sess = null; }
  if (!sess) return { ok: true, version: APP_VERSION };
  var ss = getSS_();
  var missing = Object.keys(SHEET)
    .map(function (k) { return SHEET[k]; })
    .filter(function (n) { return !ss.getSheetByName(n); });
  var cfg = getConfig_(true);
  var userCount = 0;
  try { userCount = getUsers_().length; } catch (e) { userCount = 0; }
  return {
    ok: missing.length === 0,
    missing: missing,
    authReady: userCount > 0 || missing.indexOf(SHEET.USERS) < 0,
    tempFolderSet: String(cfg.TEMP_FOLDER_ID || '').trim() !== '',
    maxFiles: Number(cfg.MAX_FILES_PER_BATCH) || 80,
    maxFileMb: Number(cfg.MAX_FILE_MB) || 10,
    version: APP_VERSION
  };
}

/**
 * ครอบ endpoint:
 *  - ตรวจ token + สิทธิ์ขั้นต่ำ (minRole)
 *  - ล็อก (ถ้าต้องการ)
 *  - จับ error เป็น { ok:false }
 */
function runGuarded_(step, token, needLock, fn, minRole) {
  var runId = makeId_('RUN');
  Log.begin(runId, '');
  var lock = null;
  var auth = null;
  try {
    auth = requireAuth_(token, minRole || 'USER');
    Log.begin(runId, auth.username);
    if (needLock) {
      lock = LockService.getScriptLock();
      if (!lock.tryLock(30000)) {
        return { ok: false, error: 'ระบบกำลังประมวลผลงานอื่นอยู่ กรุณารอสักครู่แล้วลองใหม่', runId: runId };
      }
    }
    var res = fn.length >= 2 ? fn(runId, auth) : fn(runId);
    res = res || {};
    res.runId = runId;
    if (res.ok === undefined) res.ok = true;
    return res;
  } catch (e) {
    if (e && e.expected) {
      Log.warn(step, e.message);
    } else {
      Log.error(step, (e && e.message) || String(e), (e && e.stack) || '');
    }
    return {
      ok: false,
      error: (e && e.message) || String(e),
      runId: runId,
      auth: !!(e && e.auth)
    };
  } finally {
    if (lock) { try { lock.releaseLock(); } catch (e2) { /* ignore */ } }
    Log.flush();
  }
}