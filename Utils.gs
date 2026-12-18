/**
 * Utils.gs
 * ฟังก์ชันช่วย: วันที่/เวลา, normalize ข้อความ, hash, เขียนแถวลงชีต
 *
 * วันที่ทั้งหมดใช้ getter แบบ local (getFullYear/getMonth/...)
 * ซึ่ง Apps Script ตีความตาม timeZone ใน appsscript.json (ตั้งเป็น Asia/Bangkok)
 */

/** Error ที่คาดไว้ (validation) — Log เป็น warn ไม่ใช่ error */
function expectedError_(msg) {
  var e = new Error(msg);
  e.expected = true;
  return e;
}

function pad2_(n) { return (n < 10 ? '0' : '') + n; }

/** 'yyyy-MM-dd' */
function fmtDate_(d) {
  if (!(d instanceof Date) || isNaN(d.getTime())) return '';
  return d.getFullYear() + '-' + pad2_(d.getMonth() + 1) + '-' + pad2_(d.getDate());
}
function fmtDMY_(d) {
  if (!(d instanceof Date) || isNaN(d.getTime())) return '';
  return pad2_(d.getDate()) + '/' + pad2_(d.getMonth() + 1) + '/' + d.getFullYear();
}
/** 'yyyy-MM-dd HH:mm' */
function fmtDateTime_(d) {
  return fmtDate_(d) + ' ' + pad2_(d.getHours()) + ':' + pad2_(d.getMinutes());
}
/** 'HH:mm' จากอ็อบเจ็กต์ {h, m} */
function fmtHM_(t) { return pad2_(t.h) + ':' + pad2_(t.m); }

/** ทำความสะอาดข้อความ: ตัดช่องว่างซ้ำ/หัวท้าย แปลง non-breaking space */
function normText_(v) {
  return String(v == null ? '' : v).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

/** ID: ข้อความ ตัด '.0' ท้าย (กรณี Excel ส่งเป็นตัวเลข) */
function normId_(v) {
  return normText_(v).replace(/\.0+$/, '');
}

/** ทะเบียนรถ: ตัวพิมพ์ใหญ่ ตัดส่วนต่อท้าย (1) (2) ตัดช่องว่าง แปลงขีดแบบยูนิโค้ดเป็น '-' */
function normTruck_(v) {
  return normText_(v).toUpperCase()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\(\s*\d+\s*\)/g, '')
    .replace(/\s+/g, '')
    .trim();
}

/**
 * เทียบทะเบียนแบบยืดหยุ่น
 * 70-5228 ≈ 70-5228B ≈ 70-5228(1) · ตัดตัวอักษรท้ายที่เป็น suffix เอกสาร
 * ห้ามให้ "70" ไป match "70-5104" (สั้นเกินไป)
 */
function truckSame_(a, b) {
  var x = normTruck_(a), y = normTruck_(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // ตัด suffix ตัวอักษรท้าย (A/B จากเอกสาร) แล้วเทียบฐาน
  var xb = x.replace(/[A-Z]+$/g, ''), yb = y.replace(/[A-Z]+$/g, '');
  if (xb && yb && xb.length >= 5 && yb.length >= 5 && xb === yb) return true;
  // ฝั่งหนึ่งเป็นคำนำหน้าของอีกฝั่ง — ต้องยาวพอและส่วนต่างสั้น
  var lo = x.length <= y.length ? x : y, hi = x.length <= y.length ? y : x;
  if (lo.length >= 6 && hi.indexOf(lo) === 0 && (hi.length - lo.length) <= 2) return true;
  return false;
}

/** Seal: ตัวพิมพ์ใหญ่ เหลือ A-Z0-9 — ถ้าเป็นตัวเลขล้วน ตัด 0 นำหน้าตอนเทียบ */
function normSeal_(v) {
  return normText_(v).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function sealSame_(a, b) {
  var x = normSeal_(a), y = normSeal_(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // 064082 ≈ 64082 (Excel ตัด 0 นำหน้า)
  if (/^\d+$/.test(x) && /^\d+$/.test(y) && String(Number(x)) === String(Number(y))) return true;
  // OCR ตัดท้าย 1 ตัว (06408 vs 064085) — ยอมเฉพาะส่วนต่าง ≤ 1 ตัว และฐานยาว ≥ 5
  // (เดิมยอม prefix อย่างเดียวทำให้ 06408 ไป match ทั้ง 064080 และ 064082)
  if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
    var lo = x.length <= y.length ? x : y, hi = x.length <= y.length ? y : x;
    if (lo.length >= 5 && hi.indexOf(lo) === 0 && (hi.length - lo.length) <= 1) return true;
  }
  return false;
}

/**
 * เทียบปลายทางแบบยืดหยุ่น (เอกสารจากระบบภายนอกมักย่อ/ตัดคำ)
 * ตัวอย่างที่ถือว่าตรง: GATEWAY ≈ GATEWAY 1 · TAW ≈ SAMRONG TAW · BANPHO ≈ BANPHO
 */
function destSame_(a, b) {
  var x = normText_(a).toUpperCase();
  var y = normText_(b).toUpperCase();
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.indexOf(y) >= 0 || y.indexOf(x) >= 0) return true;
  // เทียบทีละคำที่ยาวพอ (≥3) — มีคำร่วมกันอย่างน้อยหนึ่งคำถือว่าใกล้เคียง
  var tx = x.split(/[\s\/\-_,]+/).filter(function (t) { return t.length >= 3; });
  var ty = y.split(/[\s\/\-_,]+/).filter(function (t) { return t.length >= 3; });
  for (var i = 0; i < tx.length; i++) {
    for (var j = 0; j < ty.length; j++) {
      if (tx[i] === ty[j] || tx[i].indexOf(ty[j]) >= 0 || ty[j].indexOf(tx[i]) >= 0) return true;
    }
  }
  return false;
}

/** Forwarder: TPT ≈ TPT ASIA · CEVA ≈ CTEVA (สะกดสลับในแผน) */
function forwarderSame_(a, b) {
  var x = normText_(a).toUpperCase().replace(/[^A-Z0-9]/g, '');
  var y = normText_(b).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.indexOf(y) >= 0 || y.indexOf(x) >= 0) return true;
  // CTEVA / CEVA
  if ((x === 'CTEVA' || x === 'CEVA') && (y === 'CTEVA' || y === 'CEVA')) return true;
  return false;
}

/** Part Number สำหรับเทียบ: เหลือเฉพาะ A-Z 0-9 เช่น '42751-T00 -P060-M1' -> '42751T00P060M1' */
function normPart_(v) {
  return normText_(v).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** คีย์ของหัวคอลัมน์ไฟล์ Excel: ตัวพิมพ์เล็ก เหลือเฉพาะ a-z 0-9 ("Q'ty" -> "qty", "Invoice." -> "invoice") */
function headerKey_(h) {
  return String(h == null ? '' : h).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** ตัวเลขล้วน -> Number, อื่นๆ -> ข้อความ, ว่าง -> '' */
function toNumOrStr_(v) {
  var s = normText_(v);
  if (s === '') return '';
  return /^\d+$/.test(s) ? Number(s) : s;
}

/** จำนวน: ตัดคอมมา/ช่องว่าง คืน Number หรือ null ถ้าอ่านไม่ได้ */
function parseQty_(v) {
  if (typeof v === 'number') return isFinite(v) ? v : null;
  var s = normText_(v).replace(/,/g, '').replace(/\s/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}

/**
 * แปลงวันที่เป็น Date (เที่ยงคืน local) หรือ null
 * รับ: Date, 'dd/mm/yyyy' (หรือ - .), 'yyyy-mm-dd', ปี 2 หลัก (+2000), ปี พ.ศ. (>2400 ลบ 543)
 * หมายเหตุ: รูปแบบ x/y/yyyy ตีความเป็นวัน/เดือน/ปี เสมอ (ตามไฟล์ Plan)
 */
function parseDate_(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) {
    return isNaN(v.getTime()) ? null : new Date(v.getFullYear(), v.getMonth(), v.getDate());
  }
  var s = String(v).trim();
  var d, mo, y;
  var m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})(?:[ T].*)?$/);
  if (m) {
    d = +m[1]; mo = +m[2]; y = +m[3];
  } else {
    m = s.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})(?:[ T].*)?$/);
    if (!m) return null;
    y = +m[1]; mo = +m[2]; d = +m[3];
  }
  if (y < 100) y += 2000;
  if (y > 2400) y -= 543;
  var dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return dt;
}

/**
 * แปลงเวลาเป็น {h, m} หรือ null (ตัดวินาที)
 * รับ 'HH:mm', 'HH:mm:ss', 'H.mm', มี AM/PM ได้, ตัวเลขเศษส่วนของวัน, Date
 */
function parseTime_(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : { h: v.getHours(), m: v.getMinutes() };
  if (typeof v === 'number') {
    if (v >= 0 && v < 1) {
      var mins = Math.round(v * 1440);
      return { h: Math.floor(mins / 60) % 24, m: mins % 60 };
    }
    return null;
  }
  var s = String(v).trim().toUpperCase();
  var m = s.match(/^(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?\s*(AM|PM)?$/);
  if (!m) return null;
  var h = +m[1], mi = +m[2];
  if (m[4] === 'PM' && h < 12) h += 12;
  if (m[4] === 'AM' && h === 12) h = 0;
  if (h > 23 || mi > 59) return null;
  return { h: h, m: mi };
}

/** รวม Date (วัน) + {h,m} เป็น Date เดียว */
function combineDateTime_(date, t) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), t.h, t.m);
}

/**
 * แยก OrderNumber ของ Plan เป็น OrderNo + OrderKey
 * Toyota: 'บรรทัด1 = Order, บรรทัด2 = Key' เช่น '2026092101\n1P YOK1AP5B2696'
 * ลูกค้าอื่น: ใช้ทั้งช่องเป็น OrderNo
 */
function splitOrderKey_(customer, raw) {
  var s = String(raw == null ? '' : raw).replace(/\u00a0/g, ' ');
  var lines = s.split(/\r?\n/).map(normText_).filter(function (x) { return x !== ''; });
  if (lines.length >= 2) return { orderNo: lines[0], orderKey: lines.slice(1).join(' ') };
  var one = lines[0] || '';
  if (customer === 'TOYOTA') {
    var m = one.match(/^(\d{10})\s+(\S.*)$/);
    if (m) return { orderNo: m[1], orderKey: m[2] };
  }
  if (customer === 'NISSAN') {
    // "6WH1016UNI46500 6UNI465" = เลขใบส่ง + RAN No -> คีย์เทียบคือ RAN (ป้าย Label มีแต่ RAN)
    var n = one.match(/^([0-9A-Z]{10,20})\s+([0-9A-Z]{6,8})$/);
    if (n) return { orderNo: n[2], orderKey: n[1] };
  }
  return { orderNo: one, orderKey: '' };
}

/** แฮช 53 บิต (cyrb53) สำหรับตรวจว่าแถวเปลี่ยนหรือไม่ — ไม่ใช้เพื่อความปลอดภัย */
function hash53_(str, seed) {
  var h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (var i = 0, ch; i < str.length; i++) {
    ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** รหัสที่อ่านง่าย เช่น RUN-20261007-142530-AB12 */
function makeId_(prefix) {
  var d = new Date();
  return prefix + '-' + d.getFullYear() + pad2_(d.getMonth() + 1) + pad2_(d.getDate()) + '-' +
    pad2_(d.getHours()) + pad2_(d.getMinutes()) + pad2_(d.getSeconds()) + '-' +
    Math.random().toString(36).slice(2, 6).toUpperCase();
}


/**
 * ลำดับลูกค้า (เลขน้อย = แสดงก่อน) ตาม CUSTOMER_SORT_ORDER
 */
function customerSortKey_(customer) {
  var cn = String(customer || '').toUpperCase().trim();
  var list = (typeof CUSTOMER_SORT_ORDER !== 'undefined' && CUSTOMER_SORT_ORDER) ? CUSTOMER_SORT_ORDER : [];
  var i = list.indexOf(cn);
  if (i >= 0) return pad3_(i) + '|' + cn;
  return '999|' + cn;
}

function pad3_(n) {
  n = Number(n) || 0;
  return n < 10 ? '00' + n : (n < 100 ? '0' + n : String(n));
}

var _dockMasterCache = null;

/** โหลด DockMaster จากชีต (ถ้าว่าง seed จาก DEFAULT_DOCK_MASTER) */
function getDockMaster_(force) {
  if (_dockMasterCache && !force) return _dockMasterCache;
  var rows = [], sh = getSheet_(SHEET.DOCKS, true);
  if (sh && sh.getLastRow() >= 2) {
    var H = HEADERS.DockMaster, vals = sh.getRange(2, 1, sh.getLastRow() - 1, H.length).getValues();
    vals.forEach(function (r) {
      var o = {};
      H.forEach(function (h, i) { o[h] = r[i]; });
      o.CustomerName = String(o.CustomerName || '').trim().toUpperCase();
      o.Dock = String(o.Dock || '').trim().toUpperCase().replace(/\s+/g, '');
      o.Plant = String(o.Plant || '').trim().toUpperCase().replace(/\s+/g, '');
      o.DeliveryPlace = String(o.DeliveryPlace || '').trim();
      o.SortOrder = Number(o.SortOrder) || 9999;
      o.Active = String(o.Active).toUpperCase() !== 'FALSE';
      if (o.CustomerName && o.Dock) rows.push(o);
    });
  }
  if (!rows.length && typeof DEFAULT_DOCK_MASTER !== 'undefined') {
    rows = DEFAULT_DOCK_MASTER.map(function (r) {
      return {
        CustomerName: String(r[0]).toUpperCase(),
        Dock: String(r[1]).toUpperCase().replace(/\s+/g, ''),
        Plant: String(r[2] || '').toUpperCase().replace(/\s+/g, ''),
        DeliveryPlace: String(r[3] || ''),
        SortOrder: Number(r[4]) || 9999,
        Active: true
      };
    });
  }
  rows.sort(function (a, b) { return a.SortOrder - b.SortOrder; });
  _dockMasterCache = rows;
  return rows;
}

/** seed แท็บ DockMaster ถ้ายังว่าง */
function ensureDockMasterSheet_() {
  var sh = getSheet_(SHEET.DOCKS, true);
  if (!sh) sh = getSS_().insertSheet(SHEET.DOCKS);
  var H = HEADERS.DockMaster;
  if (sh.getLastRow() < 1 || !sh.getRange(1, 1).getValue()) {
    if (sh.getMaxColumns() < H.length) sh.insertColumnsAfter(sh.getMaxColumns(), H.length - sh.getMaxColumns());
    sh.getRange(1, 1, 1, H.length).setValues([H]);
    sh.getRange(1, 1, 1, H.length).setFontWeight('bold').setBackground('#1f4e79').setFontColor('#ffffff');
    sh.setFrozenRows(1);
  }
  if (sh.getLastRow() < 2 && typeof DEFAULT_DOCK_MASTER !== 'undefined') {
    var now = new Date();
    var vals = DEFAULT_DOCK_MASTER.map(function (r) {
      return [r[0], r[1], r[2], r[3], r[4], 'TRUE', now];
    });
    sh.getRange(2, 1, vals.length, H.length).setValues(vals);
  }
  _dockMasterCache = null;
  return sh;
}

function dockMasterSortKey_(customer, dock, plant) {
  var cn = String(customer || '').toUpperCase().trim();
  var dk = String(dock || '').toUpperCase().replace(/\s+/g, '');
  var pl = String(plant || '').toUpperCase().replace(/\s+/g, '');
  var list = getDockMaster_();
  var best = null;
  for (var i = 0; i < list.length; i++) {
    var o = list[i];
    if (!o.Active || o.CustomerName !== cn) continue;
    if (o.Dock !== dk) continue;
    if (o.Plant && pl && o.Plant !== pl) continue;
    if (o.Plant && !pl) {
      if (!best || o.SortOrder < best.SortOrder) best = o;
      continue;
    }
    if (!o.Plant || o.Plant === pl) { best = o; break; }
  }
  if (best) return pad3_(best.SortOrder) + '|' + dk + '|' + (pl || best.Plant || '');
  return '9999|' + dk + '|' + pl;
}

function orderSortKey_(customer, dock, plant, dest) {
  return customerSortKey_(customer) + '|' + dockMasterSortKey_(customer, dock, plant || '') + '|' +
    String(dest || '').toUpperCase();
}

function findUnknownDocks_(planRows) {
  var list = getDockMaster_(), known = {};
  list.forEach(function (o) {
    if (!o.Active) return;
    known[o.CustomerName + '|' + o.Dock + '|' + (o.Plant || '')] = 1;
    known[o.CustomerName + '|' + o.Dock + '|'] = 1;
  });
  var seen = {}, out = [];
  (planRows || []).forEach(function (o) {
    if (String(o.RowState || 'ACTIVE') !== 'ACTIVE' && o.RowState) return;
    var cn = String(o.CustomerName || '').toUpperCase().trim();
    var dk = String(o.ReceivingDock || o.Dock || '').toUpperCase().replace(/\s+/g, '');
    var pl = String(o.DeliveryPlace1 || o.Plant || '').toUpperCase().replace(/\s+/g, '');
    if (!cn || !dk) return;
    var kFull = cn + '|' + dk + '|' + pl;
    var kDock = cn + '|' + dk + '|';
    if (known[kFull] || known[kDock]) return;
    var hasDock = list.some(function (x) { return x.Active && x.CustomerName === cn && x.Dock === dk; });
    if (hasDock && !pl) return;
    if (hasDock && pl) {
      var plantOk = list.some(function (x) {
        return x.Active && x.CustomerName === cn && x.Dock === dk && (!x.Plant || x.Plant === pl);
      });
      if (plantOk) return;
    }
    if (seen[kFull]) return;
    seen[kFull] = 1;
    out.push({ customer: cn, dock: dk, plant: pl, deliveryPlace: String(o.Destination || o.DeliveryPlace1 || '') });
  });
  return out;
}

function plantGroupKey_(customer, dest, dock) {
  var cn = String(customer || '').toUpperCase().trim();
  var d = String(dest || '').toUpperCase().trim();
  var k = String(dock || '').toUpperCase().replace(/\s+/g, '');
  var list = getDockMaster_().filter(function (o) {
    return o.Active && o.CustomerName === cn && o.Dock === k;
  });
  if (list.length) {
    var place = list[0].DeliveryPlace || d || k;
    return pad3_(list[0].SortOrder) + '|' + String(place).toUpperCase();
  }
  if (cn === 'TOYOTA') {
    if (/GATEWAY/.test(d) || k === 'G6' || k === 'G7' || k === 'C4') return '1|GATEWAY';
    if (/BANPHO/.test(d) || k === 'P0' || k === 'P5' || k === 'PY') return '2|BANPHO';
    if (/\bTAW\b/.test(d) || /SAMRONG\s*TAW/.test(d) || k === 'T8') return '4|SAMRONG_TAW';
    if (/SAMRONG/.test(d) || k === 'S6' || k === 'S1') return '3|SAMRONG';
    return '9|' + (d || k || 'OTHER');
  }
  if (cn === 'ISUZU') {
    if (/PLUAKDAENG|PLUAK/.test(d) || k === 'KC' || k === 'KI' || k === 'KJ' || k === 'KK' || k === 'KT') return '1|PLUAKDAENG';
    if (/SAMRONG/.test(d) || k === 'SA' || k === 'ST' || k === 'ITA') return '2|SAMRONG';
    if (/GATEWAY/.test(d) || k === 'OI') return '3|GATEWAY';
    return '9|' + (d || k || 'OTHER');
  }
  return '5|' + (d || k || 'OTHER');
}

function plantSortKey_(customer, dest, dock) {
  return orderSortKey_(customer, dock, '', dest);
}

function plantDisplayName_(customer, dest, dock) {
  var cn = String(customer || '').toUpperCase().trim();
  var d = String(dest || '').toUpperCase().trim();
  var k = String(dock || '').toUpperCase().replace(/\s+/g, '');
  var hit = getDockMaster_().filter(function (o) {
    return o.Active && o.CustomerName === cn && o.Dock === k;
  })[0];
  if (hit && hit.DeliveryPlace) return hit.DeliveryPlace;
  if (cn === 'TOYOTA') {
    if (/GATEWAY/.test(d) || k === 'G6' || k === 'G7' || k === 'C4') return 'Gateway';
    if (/BANPHO/.test(d) || k === 'P0' || k === 'P5' || k === 'PY') return 'Banpho';
    if (/\bTAW\b/.test(d) || /SAMRONG\s*TAW/.test(d) || k === 'T8') return 'Samrong (TAW)';
    if (/SAMRONG/.test(d) || k === 'S6' || k === 'S1') return 'Samrong';
  }
  if (cn === 'ISUZU') {
    if (/PLUAKDAENG|PLUAK/.test(d) || k === 'KC') return 'PLUAKDAENG';
    if (/SAMRONG/.test(d) || k === 'SA') return 'SAMRONG';
  }
  return String(dest || dock || '—').trim() || '—';
}

// ---------- เขียนแถวลงชีต ----------

/** ให้ชีตมีแถวอย่างน้อย needed แถว (Sheets ไม่ขยายแถวให้อัตโนมัติเมื่อใช้ setValues) */
function ensureRows_(sheet, needed) {
  var max = sheet.getMaxRows();
  if (needed > max) sheet.insertRowsAfter(max, needed - max);
}

/**
 * เพิ่มหลายแถวท้ายชีตในครั้งเดียว
 * fmtRow (ถ้ามี) จะถูกตั้งเป็น number format ก่อนเขียนค่า — จำเป็นสำหรับคอลัมน์ Plain text
 * เพราะถ้าเขียนก่อนตั้งรูปแบบ Sheets จะแปลง '064407' เป็นตัวเลข 64407
 * คืนเลขแถวแรกที่เขียน
 */
/**
 * กัน formula injection: ข้อความจากไฟล์/การสแกนที่ขึ้นต้นด้วย = + @ (หรือ - ตามด้วยตัวอักษร) จะถูกตีเป็นสูตรโดย setValues
 * (เช่น =IMPORTXML(...) ส่งข้อมูลออกนอกระบบ) — เติม ' นำหน้าให้เก็บเป็นข้อความธรรมดา
 */
function safeCell_(v) {
  if (typeof v !== 'string' || !v) return v;
  return /^(?:[=+@]|-[^\d.\s])/.test(v) ? "'" + v : v;
}

function appendRows_(sheet, rows, ncols, fmtRow) {
  if (!rows.length) return 0;
  rows = rows.map(function (r) { return r.map(safeCell_); });
  var start = sheet.getLastRow() + 1;
  ensureRows_(sheet, start + rows.length - 1);
  var rng = sheet.getRange(start, 1, rows.length, ncols);
  if (fmtRow) rng.setNumberFormats(rows.map(function () { return fmtRow; }));
  rng.setValues(rows);
  return start;
}