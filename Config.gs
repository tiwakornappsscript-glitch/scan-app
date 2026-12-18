/**
 * Config.gs
 * Verify OEM Shipment System — ค่าคงที่, โครงสร้างแท็บ, การอ่านค่า Config
 *
 * หมายเหตุ: ทุกไฟล์ .gs ในโปรเจกต์ใช้ global scope ร่วมกัน
 * อย่าให้โค้ดระดับบนสุด (top-level) ของไฟล์หนึ่งเรียกใช้ค่าจากอีกไฟล์ตอนโหลด
 * ให้เรียกผ่านฟังก์ชันเท่านั้น (ลำดับโหลดไฟล์ไม่แน่นอน)
 */

var APP_VERSION = '0.6.16';

/** ชื่อแท็บทั้งหมด */
var SHEET = {
  PLAN: 'Plan',
  PICKLIST: 'PickList',
  DOCS: 'CustomerDocs',
  RESULT: 'MatchingResult',
  CONFIG: 'Config',
  LOG: 'Log',
  TEMP: 'TempFiles',
  SCAN: 'ScanLog',
  USERS: 'Users',
  NOPLAN: 'NoPlan',
  ACK: 'Ack',
  DOCKS: 'DockMaster'
};

/**
 * ลำดับลูกค้ามาตรฐาน (เลขน้อย = แสดงก่อน)
 * ใช้เรียงรายการ Order ทุกหน้า: ลูกค้าก่อน แล้วค่อย Dock/Plant
 */
var CUSTOMER_SORT_ORDER = ['MG', 'AAT', 'HONDA', 'ISUZU', 'NISSAN', 'MITSUBISHI', 'TOYOTA'];

/** หัวคอลัมน์ของแต่ละแท็บ (ลำดับนี้คือลำดับคอลัมน์จริงในชีต) */
var HEADERS = {
  Plan: [
    'PlanRowID', 'CustomerName', 'Destination', 'DueDate', 'DeliveryDateTime',
    'DeliveryDate', 'DeliveryTime', 'OrderNo', 'OrderKey', 'Split',
    'PartNumber', 'PartNorm', 'PartName', 'Article', 'Qty',
    'ReceivingDock', 'DeliveryPlace1', 'DeliveryPlace2', 'Invoice', 'InTrip',
    'Trip', 'IDTruck', 'TruckNorm', 'Forwarder', 'SealNo',
    'Remark', 'OrgDate', 'RowState', 'PlanStatus', 'MissingFields',
    'RowHash', 'SourceFile', 'ImportedAt'
  ],
  PickList: [
    'PickID', 'BatchID', 'CheckDate', 'SourceFile', 'PageNo',
    'CallNo', 'DeliveryPointRaw', 'CustomerName', 'Destination', 'Article',
    'Qty', 'InvoiceRaw', 'Invoice', 'InTrip', 'CarNoRaw',
    'CarNoNorm', 'SealNo', 'Forwarder', 'TotalQtyOnDoc', 'ParseWarnings',
    'CreatedAt'
  ],
  CustomerDocs: [
    'DocID', 'BatchID', 'CheckDate', 'SourceFile', 'PageNo',
    'CustomerName', 'DocType', 'OrderNo', 'OrderKey', 'PartNo',
    'PartNorm', 'Article', 'Dock', 'Plant', 'Destination',
    'DocDate', 'DocTime', 'QtyPerPack', 'LabelCount', 'BoxCount',
    'Qty', 'QtyDelivered', 'BarcodeValue', 'ParseWarnings', 'CreatedAt'
  ],
  MatchingResult: [
    'ResultID', 'RunID', 'CheckDate', 'CustomerName', 'Layer',
    'Level', 'GroupKey', 'Invoice', 'InTrip', 'OrderNo',
    'OrderKey', 'Dock', 'PartNo', 'Article', 'PlanQty',
    'PickQty', 'DocQty', 'PlanDateTime', 'DocDateTime', 'Status',
    'Reason', 'TripDetail', 'ScanStatus', 'IsLatest', 'CheckedAt'
  ],
  Log: ['Timestamp', 'Level', 'RunID', 'Step', 'FileName', 'Message', 'Detail', 'DurationMs'],
  TempFiles: ['DriveFileId', 'FileName', 'Purpose', 'BatchID', 'CreatedAt', 'ExpireAt', 'Status', 'DeletedAt'],
  ScanLog: ['ScanID', 'ScannedAt', 'CheckDate', 'CustomerName', 'GroupKey', 'ScannedValue', 'ExpectedValue', 'Result', 'ScannedBy'],
  Users: ['Username', 'PasswordHash', 'Role', 'DisplayName', 'Active', 'CreatedAt', 'LastLogin'],
  // วันที่ User ยืนยันว่า "ไม่มีแผน" (CustomerName = ALL คือไม่มีแผนทั้งวัน)
  NoPlan: ['CheckDate', 'CustomerName', 'Note', 'MarkedBy', 'MarkedAt'],
  Ack: ['CheckDate', 'CustomerName', 'TripKey', 'Reasons', 'Note', 'AckBy', 'AckAt'],
  /** ลำดับ Dock/Plant สำหรับเรียงรายการ Order — แก้ไขได้ในหน้า Settings */
  DockMaster: ['CustomerName', 'Dock', 'Plant', 'DeliveryPlace', 'SortOrder', 'Active', 'UpdatedAt']
};

/**
 * รูปแบบเซลล์ต่อคอลัมน์
 * text = Plain text (กัน Sheets แปลง 064407 เป็น 64407 หรือแปลงเป็นวันที่เอง)
 * date / datetime = วันที่ / วันที่+เวลา
 * ที่เหลือ = รูปแบบอัตโนมัติ
 */
var FORMATS = {
  Plan: {
    text: ['PlanRowID', 'CustomerName', 'Destination', 'DeliveryTime', 'OrderNo', 'OrderKey',
      'PartNumber', 'PartNorm', 'PartName', 'Article', 'ReceivingDock', 'DeliveryPlace1',
      'DeliveryPlace2', 'Invoice', 'IDTruck', 'TruckNorm', 'Forwarder', 'SealNo', 'Remark',
      'RowState', 'PlanStatus', 'MissingFields', 'RowHash', 'SourceFile'],
    date: ['DueDate', 'DeliveryDate', 'OrgDate'],
    datetime: ['DeliveryDateTime', 'ImportedAt']
  },
  PickList: {
    text: ['PickID', 'BatchID', 'SourceFile', 'CallNo', 'DeliveryPointRaw', 'CustomerName', 'Destination',
      'Article', 'InvoiceRaw', 'Invoice', 'CarNoRaw', 'CarNoNorm', 'SealNo', 'Forwarder', 'ParseWarnings'],
    date: ['CheckDate'],
    datetime: ['CreatedAt']
  },
  CustomerDocs: {
    text: ['DocID', 'BatchID', 'SourceFile', 'CustomerName', 'DocType', 'OrderNo', 'OrderKey', 'PartNo',
      'PartNorm', 'Article', 'Dock', 'Plant', 'Destination', 'DocTime', 'BarcodeValue', 'ParseWarnings'],
    date: ['CheckDate', 'DocDate'],
    datetime: ['CreatedAt']
  },
  MatchingResult: {
    text: ['ResultID', 'RunID', 'CustomerName', 'Layer', 'Level', 'GroupKey', 'Invoice', 'OrderNo', 'OrderKey',
      'Dock', 'PartNo', 'Article', 'Status', 'Reason', 'TripDetail', 'ScanStatus'],
    date: ['CheckDate'],
    datetime: ['PlanDateTime', 'DocDateTime', 'CheckedAt']
  },
  Log: { text: ['RunID', 'Step', 'FileName'], datetime: ['Timestamp'] },
  TempFiles: { text: ['DriveFileId', 'FileName', 'Purpose', 'BatchID'], datetime: ['CreatedAt', 'ExpireAt', 'DeletedAt'] },
  ScanLog: { text: ['ScanID', 'CustomerName', 'GroupKey', 'ScannedValue', 'ExpectedValue', 'ScannedBy'], date: ['CheckDate'], datetime: ['ScannedAt'] },
  Users: { text: ['Username', 'PasswordHash', 'Role', 'DisplayName', 'Active'], datetime: ['CreatedAt', 'LastLogin'] },
  NoPlan: { text: ['CustomerName', 'Note', 'MarkedBy'], date: ['CheckDate'], datetime: ['MarkedAt'] },
  Ack: { text: ['CustomerName', 'TripKey', 'Reasons', 'Note', 'AckBy'], date: ['CheckDate'], datetime: ['AckAt'] },
  DockMaster: {
    text: ['CustomerName', 'Dock', 'Plant', 'DeliveryPlace', 'Active'],
    datetime: ['UpdatedAt']
  }
};

/** รูปแบบ "อัตโนมัติ" ของ Google Sheets */
var FMT_AUTO = '0.###############';

/** ค่าเริ่มต้นของ Config (Key, Value, คำอธิบาย) */
var DEFAULT_CONFIG = [
  ['TEMP_FOLDER_ID', '', 'ID โฟลเดอร์ Drive สำหรับไฟล์ชั่วคราว (ใช้ในขั้น OCR) — ใส่หลังสร้างโฟลเดอร์'],
  ['TIMEZONE', 'Asia/Bangkok', 'เขตเวลา (ต้องตรงกับ timeZone ใน appsscript.json ด้วย)'],
  ['OCR_LANGUAGE', 'th', 'ภาษาหลัก Drive OCR: th (แนะนำ — ระบบจะลอง en สำรองอัตโนมัติถ้าอ่านได้น้อย)'],
  ['TEMP_RETENTION_MIN', '60', 'ลบไฟล์ใน Temp ที่ค้างเกินกี่นาที'],
  ['MAX_FILE_MB', '10', 'ขนาดไฟล์สูงสุดต่อไฟล์ (MB)'],
  ['MAX_FILES_PER_BATCH', '80', 'จำนวนไฟล์สูงสุดต่อการอัปโหลดหนึ่งครั้ง (Kanban หลายใบใช้ค่าสูง)'],
  ['TIME_TOLERANCE_MIN', '15', 'เวลาที่ยอมให้คลาดเคลื่อนได้ (นาที) — แนะนำ 15 สำหรับ Toyota'],
  ['WORKDAYS', '1,2,3,4,5,6', 'วันทำงานของโรงงานสำหรับ Dashboard (1=จันทร์ … 7=อาทิตย์) — วันที่ไม่อยู่ในรายการและไม่มีแผน จะขึ้น "วันหยุด" ไม่ถูกเตือนว่าไม่มีแผน'],
  ['PLAN_OPTIONAL', '', 'ลูกค้าที่ไม่ต้องมีแผนทุกวัน คั่นด้วยจุลภาค เช่น MG,AAT — วันที่ไม่มีแผนจะขึ้น "ไม่บังคับ" ไม่ถูกเตือน (ถ้ามีแผนอัปโหลดก็ตรวจตามปกติ)'],
  ['ALLOW_EMBED', 'FALSE', 'อนุญาตให้เว็บอื่น (เช่น Google Sites) ฝังระบบใน iframe — ปกติ FALSE เพื่อกัน clickjacking; ตั้ง TRUE เฉพาะเมื่อฝังจริง'],
  ['NOTIFY_EMAILS', '', 'อีเมลผู้รับสรุปประจำวัน คั่นด้วยจุลภาค (สูงสุด 10 ราย) — เว้นว่าง = ไม่ส่ง'],
  ['NOTIFY_HOUR', 16, 'ชั่วโมงที่ส่งอีเมลสรุป (0–23) ตามเวลาของโปรเจกต์ Apps Script'],
  ['NOTIFY_ONLY_ISSUES', 'TRUE', 'TRUE = ส่งเฉพาะวันที่มีเรื่องผิดปกติ/ยังไม่มีแผน; FALSE = ส่งทุกวันทำงาน'],
  ['CHECK_TRUCK', 'TRUE', 'ตรวจทะเบียนรถ (Plan vs Pick List)'],
  ['CHECK_SEAL', 'TRUE', 'ตรวจ Seal No. (Plan vs Pick List)'],
  ['CHECK_FORWARDER', 'TRUE', 'ตรวจ Forwarder (Plan vs Pick List)'],
  ['SOFT_TIME_LIMIT_SEC', '300', 'หยุดประมวลผลก่อนครบเวลานี้ (วินาที) เพื่อไม่ชนเพดาน 6 นาทีของ Apps Script'],
  ['LOG_RETENTION_DAYS', '90', 'เก็บ Log ย้อนหลังกี่วัน']
];

var STRING_KEYS = ['TEMP_FOLDER_ID', 'TIMEZONE', 'OCR_LANGUAGE'];

/** ตารางลูกค้า (อยู่ในแท็บ Config คอลัมน์ E:K) */
var CUSTOMER_HEADERS = ['CustomerName', 'Active', 'PickListMatchText', 'Parser', 'CompareLevel', 'CompareTime', 'DocTypes'];

var DEFAULT_CUSTOMERS = [
  // Active + Parser + DocTypes ครบ = เข้า flow เอกสาร/สแกน
  ['TOYOTA', 'TRUE', 'TOYOTA', 'ToyotaParser', 'ORDER_DAY', 'TRUE', 'KANBAN,SUMMARY'],
  ['ISUZU', 'TRUE', 'ISUZU', 'IsuzuParser', 'TRIP', 'TRUE', 'DELIVERY_NOTE'],
  ['MITSUBISHI', 'TRUE', 'MITSUBISHI', 'MitsubishiParser', 'ORDER_DAY', 'FALSE', 'LABEL,PART_DELIVERY_SUMMARY'],
  // NISSAN: มี NissanParser แล้ว — เปิดใช้เมื่อพร้อมทดสอบจริง (ตั้ง Active=TRUE ในชีต Config)
  ['NISSAN', 'FALSE', 'NISSAN', 'NissanParser', 'TRIP', 'TRUE', 'NISSAN_LABEL'],
  // HONDA: ต้องมีคู่ Delivery Sheet (หลายหน้าแยกใบละ Dock/เวลา) + Tax Invoice (ใบกำกับภาษี/Onhand — ไม่มีเวลา)
  ['HONDA', 'TRUE', 'HONDA', 'HondaParser', 'TRIP', 'TRUE', 'DELIVERY_SLIP,TAX_INVOICE'],
  ['MG', 'TRUE', 'MG', '', 'TRIP', 'TRUE', '']
];

/**
 * ค่าเริ่มต้นแท็บ DockMaster — ลำดับตามตาราง Master โรงงาน
 * [CustomerName, Dock, Plant, DeliveryPlace, SortOrder]
 */
var DEFAULT_DOCK_MASTER = [
  ['MG', 'A100', '', 'KHLONGKIO', 10],
  ['AAT', 'KT197', '', 'PLUAKDAENG TTAE', 20],
  ['HONDA', 'R2F06', '', 'AYUTHAYA', 30],
  ['HONDA', 'R2F01', '', 'AYUTHAYA', 31],
  ['HONDA', 'R3F43', '', 'AYUTHAYA', 32],
  ['HONDA', 'R4AF01', '', 'AYUTHAYA', 33],
  ['HONDA', 'R2AF1', '', 'AYUTHAYA', 34],
  ['HONDA', 'R2FNM', '', 'AYUTHAYA', 35],
  ['HONDA', 'R4AF02', '', 'AYUTHAYA', 36],
  ['HONDA', 'R2X01', '', 'AYUTHAYA', 37],
  ['HONDA', 'AAL04', '', 'AYUTHAYA HLAS', 38],
  ['HONDA', 'ANI01', '', 'AYUTHAYA ANI', 39],
  ['HONDA', 'ILN', '', 'TRADING', 40],
  ['HONDA', 'R3F19', '', 'PRACHINBURI', 41],
  ['HONDA', 'R3X24', '', 'PRACHINBURI', 42],
  ['HONDA', 'R4AF03', '', 'PRACHINBURI', 43],
  ['HONDA', 'SKAF03', '', 'PRACHINBURI', 44],
  ['HONDA', 'R3F20', '', 'PRACHINBURI', 45],
  ['HONDA', 'R3AF1', '', 'PRACHINBURI', 46],
  ['HONDA', 'R3FNM', '', 'PRACHINBURI', 47],
  ['HONDA', 'R&D', '', 'Bangkok', 48],
  ['HONDA', 'AAL03', '', 'PRACHINBURI HLAS', 49],
  ['ISUZU', 'SA', '', 'SAMRONG', 50],
  ['ISUZU', 'ST', '', 'SAMRONG', 51],
  ['ISUZU', 'KC', '', 'PLUAKDAENG', 52],
  ['ISUZU', 'KI', 'KI', 'PLUAKDAENG', 53],
  ['ISUZU', 'KJ', 'KJ', 'PLUAKDAENG', 54],
  ['ISUZU', 'KK', 'KK', 'PLUAKDAENG', 55],
  ['ISUZU', 'KT', 'KT', 'PLUAKDAENG', 56],
  ['ISUZU', 'ITA', '', 'SAMRONG ITA', 57],
  ['ISUZU', 'OI', 'OT', 'GATEWAY', 58],
  ['NISSAN', 'PC1', '', 'BANGBO KM21', 60],
  ['NISSAN', 'PC0', '', 'BANGBO KM21', 61],
  ['NISSAN', 'WH0', '', 'BANGBO KM22', 62],
  ['NISSAN', 'WH1', '', 'BANGBO KM22', 63],
  ['NISSAN', 'WJ0', '', 'BANGBO KM22', 64],
  ['NISSAN', 'WJ1', '', 'BANGBO KM22', 65],
  ['NISSAN', 'WK1', '', 'BANGBO KM22', 66],
  ['NISSAN', 'WK0', '1CG5', 'BANGBO KM22', 67],
  ['NISSAN', 'EE', '', 'NISSAN LAEM CHABANG', 68],
  ['NISSAN', 'EK', '', 'BANGBO KM32', 69],
  ['NISSAN', 'IPC', '', 'BANGBO KM32', 70],
  ['MITSUBISHI', 'K3N3', 'G', 'LAEM CHABANG PLANT G', 80],
  ['MITSUBISHI', 'KCN3', 'G', 'LAEM CHABANG PLANT G', 81],
  ['MITSUBISHI', 'L0PB', 'G', 'LAEM CHABANG PLANT G', 82],
  ['MITSUBISHI', 'L0SN', 'G', 'LAEM CHABANG PLANT G', 83],
  ['MITSUBISHI', 'V141', 'D', 'LAEM CHABANG VUTEQ THAI', 84],
  ['MITSUBISHI', 'V141', 'F', 'LAEM CHABANG VUTEQ THAI', 85],
  ['MITSUBISHI', 'V141', 'G', 'LAEM CHABANG VUTEQ THAI', 86],
  ['TOYOTA', 'G6', 'G6', 'GATEWAY 1', 90],
  ['TOYOTA', 'G7', 'G7', 'GATEWAY 1', 91],
  ['TOYOTA', 'C4', 'C4', 'GATEWAY 2', 92],
  ['TOYOTA', 'P0', 'P0', 'BANPHO', 93],
  ['TOYOTA', 'P5', 'P5', 'BANPHO', 94],
  ['TOYOTA', 'S1', 'S1', 'SAMRONG', 95],
  ['TOYOTA', 'S6', 'S6', 'SAMRONG', 96],
  ['TOYOTA', 'T8', 'T8', 'SAMRONG TAW', 97],
  ['TOYOTA', 'TMA', 'TMA', 'TMA', 98],
  ['TOYOTA', 'PY', 'PY', 'BANPHO', 99]
];

// ---------- ตัวช่วยเกี่ยวกับ Spreadsheet ----------

var _ss = null;
var _cfg = null;

/** คืน Spreadsheet ที่สคริปต์นี้ผูกอยู่ (ต้องสร้างสคริปต์จาก Extensions > Apps Script ในไฟล์ Sheets) */
function getSS_() {
  if (!_ss) _ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!_ss) {
    throw new Error('ไม่พบ Spreadsheet — ต้องสร้างสคริปต์จากเมนู Extensions > Apps Script ภายในไฟล์ Google Sheets');
  }
  return _ss;
}

function getSheet_(name, optional) {
  var sh = getSS_().getSheetByName(name);
  if (!sh && !optional) throw new Error('ไม่พบแท็บ "' + name + '" — ให้รัน setupSheets() ก่อน');
  return sh;
}

/** แผนที่ ชื่อหัวคอลัมน์ -> ตำแหน่ง (เริ่มที่ 0) */
function indexMap_(headers) {
  var m = {};
  headers.forEach(function (h, i) { m[h] = i; });
  return m;
}

/** แถวรูปแบบเซลล์ (number format) ของแท็บ ตามลำดับหัวคอลัมน์ */
function formatRow_(sheetName) {
  var headers = HEADERS[sheetName];
  var f = FORMATS[sheetName] || {};
  return headers.map(function (h) {
    if ((f.text || []).indexOf(h) >= 0) return '@';
    if ((f.date || []).indexOf(h) >= 0) return 'dd/mm/yyyy';
    if ((f.datetime || []).indexOf(h) >= 0) return 'dd/mm/yyyy hh:mm';
    return FMT_AUTO;
  });
}

// ---------- Config ----------

function coerceConfig_(key, v) {
  if (STRING_KEYS.indexOf(key) >= 0) return String(v == null ? '' : v).trim();
  if (typeof v === 'boolean' || typeof v === 'number') return v;
  var s = String(v == null ? '' : v).trim();
  var u = s.toUpperCase();
  if (u === 'TRUE') return true;
  if (u === 'FALSE') return false;
  if (s !== '' && !isNaN(Number(s))) return Number(s);
  return s;
}

/** อ่านค่า Config (แคชไว้ตลอดการรันหนึ่งครั้ง) ค่าที่เว้นว่างจะใช้ค่าเริ่มต้น */
function getConfig_(force) {
  if (_cfg && !force) return _cfg;
  var cfg = {};
  DEFAULT_CONFIG.forEach(function (d) { cfg[d[0]] = coerceConfig_(d[0], d[1]); });
  var sh = getSheet_(SHEET.CONFIG, true);
  if (sh && sh.getLastRow() > 1) {
    var vals = sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues();
    vals.forEach(function (r) {
      var k = String(r[0] == null ? '' : r[0]).trim();
      if (!k) return;
      var blank = String(r[1] == null ? '' : r[1]).trim() === '';
      if (blank && STRING_KEYS.indexOf(k) < 0) return; // เว้นว่าง = ใช้ค่าเริ่มต้น
      cfg[k] = coerceConfig_(k, r[1]);
    });
  }
  _cfg = cfg;
  return cfg;
}

/** อ่านตารางลูกค้า */
function getCustomers_() {
  var rows = DEFAULT_CUSTOMERS;
  var sh = getSheet_(SHEET.CONFIG, true);
  if (sh && sh.getLastRow() > 1) {
    var got = sh.getRange(2, 5, sh.getLastRow() - 1, CUSTOMER_HEADERS.length).getValues();
    got = got.filter(function (r) { return String(r[0] == null ? '' : r[0]).trim() !== ''; });
    if (got.length) rows = got;
  }
  return rows.map(function (r) {
    var o = {};
    CUSTOMER_HEADERS.forEach(function (h, i) { o[h] = r[i]; });
    o.CustomerName = String(o.CustomerName).trim().toUpperCase();
    o.Active = coerceConfig_('Active', o.Active) === true;
    o.CompareTime = coerceConfig_('CompareTime', o.CompareTime) === true;
    o.CompareLevel = String(o.CompareLevel || 'TRIP').trim().toUpperCase();
    o.PickListMatchText = String(o.PickListMatchText || o.CustomerName).trim().toUpperCase();
    o.Parser = String(o.Parser || '').trim();
    o.DocTypes = String(o.DocTypes || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    return o;
  });
}