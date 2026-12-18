/**
 * Parsers.gs
 * แยก (parse) ข้อความที่ Drive OCR อ่านได้ ให้เป็นแถวข้อมูลตามหัวคอลัมน์ของแท็บ PickList / CustomerDocs
 *
 * หลักการ (ตาม Prompt v3):
 *  - ใช้ "คีย์เวิร์ด + Regex" ไม่ใช้ตำแหน่งบรรทัด และพยายามไม่พึ่งลำดับข้อความของ OCR
 *  - แก้ตัวอักษรที่ OCR สับสน (O/0, I/1, S/5, B/8) เฉพาะช่องที่ "ควรเป็นตัวเลข"
 *  - ไม่เดาค่า: ถ้าอ่านไม่ได้ให้ปล่อยว่างและใส่ ParseWarnings (Matcher จะตัดสินเป็น INCOMPLETE_DATA)
 *  - ตรวจไขว้ภายในเอกสารเอง (ยอดรวมแถว = Total, จำนวนป้าย = n ใน "k/n", ฯลฯ) เพื่อจับกรณีอ่านไม่ครบ
 *
 * รูปแบบผลลัพธ์ของทุก Parser:
 *   { ok, parser, docType, records:[{...ตามหัวคอลัมน์...}], warnings:[string], count, error? }
 *   records ยังไม่มี ID/BatchID/CheckDate/SourceFile/CreatedAt — ตัวบันทึกลงชีต (ขั้น Matcher) เติมให้
 *
 * เพิ่มลูกค้าใหม่: เขียน Parser object (name, parse) แล้วเพิ่มในฟังก์ชัน getParserRegistry_()
 *                 จากนั้นใส่ชื่อ Parser ในตารางลูกค้าของแท็บ Config
 */

// ---------- ตัวช่วยร่วม ----------

/** ข้อความกลางสำหรับ Parser: ขึ้นบรรทัดแบบเดียว, ขีดยูนิโค้ด -> '-', ตัด nbsp */
function pText_(text) {
  return String(text == null ? '' : text).replace(/\r\n?/g, '\n')
    .replace(/[\u00a0\u200b\ufeff]/g, ' ')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\uFF08/g, '(').replace(/\uFF09/g, ')').replace(/\uFF1A/g, ':');
}

/**
 * รวมตัวอักษรที่ OCR แยกด้วยช่องว่าง (เช่น "D E L I V E R Y S H E E T" → "DELIVERY SHEET")
 * ใช้กับ PDF text layer ที่แยก glyph เป็นช่อง ๆ
 */
function pUnspaceLetters_(text) {
  var s = String(text == null ? '' : text);
  // กลุ่มตัวอักษรเดี่ยวคั่นด้วยช่องว่าง ≥ 2 ตัว → ยุบช่องว่างในกลุ่ม
  s = s.replace(/(^|[^A-Za-z0-9])([A-Za-z](?:[ \t]+[A-Za-z]){2,})(?=[^A-Za-z0-9]|$)/g, function (_, pre, grp) {
    return pre + grp.replace(/[ \t]+/g, '');
  });
  // ตัวเลขเดี่ยวคั่นช่องว่างยาว ๆ เช่น 2 0 2 6 4 → 20264 (เฉพาะกลุ่ม ≥ 4 ตัว)
  s = s.replace(/(^|[^A-Za-z0-9])(\d(?:[ \t]+\d){3,})(?=[^A-Za-z0-9]|$)/g, function (_, pre, grp) {
    return pre + grp.replace(/[ \t]+/g, '');
  });
  return s;
}



/** แยกเป็นบรรทัด (ตัดช่องว่างซ้ำ, ทิ้งบรรทัดว่าง) */
function pLines_(text) {
  return pText_(text).split('\n').map(normText_).filter(function (l) { return l !== ''; });
}

/** แก้ตัวอักษรที่ OCR มักอ่านสลับกับตัวเลข — ใช้เฉพาะช่องที่ควรเป็นตัวเลข */
function pFixDigits_(s) {
  return String(s).replace(/[Oo]/g, '0').replace(/[Il|]/g, '1').replace(/S/g, '5').replace(/B/g, '8');
}

/** คืน match ทุกตัวของ regex (ไม่ผูกกับ lastIndex ของ regex เดิม) */
function pAll_(re, s) {
  var flags = re.flags.indexOf('g') >= 0 ? re.flags : re.flags + 'g';
  var g = new RegExp(re.source, flags), out = [], m;
  while ((m = g.exec(s)) !== null) {
    out.push(m);
    if (m[0] === '') g.lastIndex++;
  }
  return out;
}

function pUniq_(arr) {
  var seen = {}, out = [];
  arr.forEach(function (v) { if (!seen[v]) { seen[v] = true; out.push(v); } });
  return out;
}

/**
 * ปรับรายการค่าที่อ่านได้ให้มีความยาว n (เท่าจำนวนป้าย/แถว)
 * - ครบ n -> ใช้ตามลำดับ; ค่าทุกตัวเหมือนกัน -> ใช้ค่านั้นกับทุกแถว; ไม่งั้นเติมว่างและเตือน
 */
function pAlign_(values, n, label, w) {
  if (values.length === n) return values.slice();
  var u = pUniq_(values);
  if (u.length === 1) { var all = []; for (var i = 0; i < n; i++) all.push(u[0]); return all; }
  if (values.length > 0 || n > 0) {
    w.push(label + ': อ่านได้ ' + values.length + ' ค่า แต่พบ ' + n + ' รายการ — ตรวจเอกสาร/ภาพ');
  }
  var out = [];
  for (var j = 0; j < n; j++) out.push(values[j] !== undefined ? values[j] : '');
  return out;
}

/** หา "dd/mm/yyyy hh:mm" ทั้งหมดในข้อความ (ปีมี 4 หลัก) */
function pDateTimes_(s) {
  var out = [];
  pAll_(/(\d{1,2})\s*\/\s*(\d{1,2})\s*\/\s*(\d{4})\s+(\d{1,2})\s*:\s*(\d{2})/, s).forEach(function (m) {
    var d = parseDate_(m[1] + '/' + m[2] + '/' + m[3]);
    if (d && +m[4] < 24 && +m[5] < 60) out.push({ date: d, time: pad2_(+m[4]) + ':' + m[5] });
  });
  return out;
}

function pFmtDT_(x) { return fmtDate_(x.date) + ' ' + x.time; }

/** จับ PartNumber ของ Toyota: NNNNN-NANNN-NN (ยอมให้ O/I/S/B ปนในช่องตัวเลข) */
function pToyotaPartRe_() { return /[0-9OIlSB]{5}\s*-\s*[0-9A-Z]{5}\s*-\s*[0-9OIlSB]{2}(?![0-9A-Z])/; }

function pNormToyotaPart_(s) {
  var p = String(s).replace(/\s+/g, '').toUpperCase().split('-');
  if (p.length < 3) return normPart_(s);
  // ช่วงกลางมักขึ้นต้นด้วยตัวเลข (0KK30) — OCR อาจอ่าน 0 เป็น O
  var mid = String(p[1] || '').replace(/^O(?=[A-Z0-9])/, '0');
  return pFixDigits_(p[0]) + '-' + mid + '-' + pFixDigits_(p[2]);
}

/** Order No. ของ Toyota (YYYYMMDDNN) — เส้นขีดเส้นใต้กลางเลขทำให้ OCR มีช่องว่าง/ตัวอักษรแทรกได้ */
function pToyotaOrders_(s) {
  var out = [];
  // Order แยกส่งอาจมีรหัสต่อท้าย 2 ตัว (ตัวอักษร+เลข) เช่น 2026121003B0 — ต้องเก็บไว้ให้ตรงกับ Plan
  pAll_(/20\d{2}(?:[ _]?[0-9OIlSB]){6}([A-Z][0-9O])?(?![0-9])/, s).forEach(function (m) {
    var raw = m[0].replace(/[ _]/g, '');
    var d = pFixDigits_(raw.slice(0, 10));
    var suf = m[1] ? (m[1].charAt(0) + m[1].charAt(1).replace(/O/g, '0')) : '';
    var mo = +d.slice(4, 6), dy = +d.slice(6, 8);
    if (/^\d{10}$/.test(d) && mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) out.push(d + suf);
  });
  return out;
}

var P_STOP_WORDS = ['TOTAL', 'TIRE', 'PAGE', 'SUPPLIER', 'CONVEYANCE', 'ORDER', 'DOCK', 'CODE', 'BOX', 'SKID',
  'PACKAGE', 'STORE', 'ARRIVAL', 'QUANTITY', 'PART', 'NOTE', 'SEQ', 'LOADING'];

/** ปลายทาง: ใช้รายชื่อที่รู้จักจาก Plan ก่อน (ยืดหยุ่น GATEWAY≈GATEWAY 1) ไม่มีค่อยเดาจากบรรทัดตัวพิมพ์ใหญ่ */
function pFindDestination_(text, known, w) {
  var up = text.toUpperCase();
  var list = (known || []).slice().sort(function (a, b) { return String(b).length - String(a).length; });
  // 1) ชื่อเต็มจาก Plan ปรากฏในข้อความ
  for (var i = 0; i < list.length; i++) {
    var d = String(list[i]).trim().toUpperCase();
    if (d && up.indexOf(d) >= 0) return d;
  }
  // 2) คำสำคัญจาก Plan ปรากฏในข้อความ (เช่น GATEWAY จาก GATEWAY 1, TAW จาก SAMRONG TAW)
  for (var j = 0; j < list.length; j++) {
    var full = String(list[j]).trim().toUpperCase();
    var parts = full.split(/[\s\/\-_,]+/).filter(function (t) { return t.length >= 3; });
    for (var k = 0; k < parts.length; k++) {
      if (up.indexOf(parts[k]) >= 0) return full; // คืนชื่อตาม Plan เพื่อให้จับคู่ได้
    }
  }
  // 3) เดาจากบรรทัดตัวพิมพ์ใหญ่
  var cand = pLines_(text).filter(function (l) { return /^[A-Z]{3,15}( [A-Z0-9]{1,15})?$/.test(l) && P_STOP_WORDS.indexOf(l) < 0; });
  if (cand.length) {
    w.push('เดาปลายทางจากข้อความ (' + cand[0] + ') เพราะไม่พบในรายชื่อปลายทางของ Plan');
    return cand[0];
  }
  w.push('ไม่พบปลายทาง');
  return '';
}

function pResult_(parser, docType, records, warnings, extra) {
  var r = { ok: records.length > 0, parser: parser, docType: docType, records: records, warnings: warnings, count: records.length };
  if (!r.ok) r.error = 'อ่านเอกสารไม่ได้ — ไม่พบข้อมูลที่ใช้เทียบ (ภาพอาจเบลอ/มืด หรือไม่ใช่เอกสารชนิดนี้)';
  if (extra) Object.keys(extra).forEach(function (k) { r[k] = extra[k]; });
  return r;
}

/** แยกข้อความเป็นหน้า ๆ ตามคำหัวเรื่อง; ข้อความก่อนหัวเรื่องแรกรวมไว้กับหน้าแรก */
function pSplitBy_(text, re, startFirstAtZero) {
  var idx = pAll_(re, text).map(function (m) { return m.index; });
  if (idx.length <= 1) return [text];
  var cuts = idx.slice();
  if (startFirstAtZero) cuts[0] = 0;
  var out = [];
  for (var i = 0; i < cuts.length; i++) out.push(text.slice(cuts[i], i + 1 < cuts.length ? cuts[i + 1] : text.length));
  return out;
}

// =====================================================================
// Shipment Pick List (รูปแบบเดียวทุกลูกค้า)
// =====================================================================

/** จับลูกค้าจาก Delivery Point ด้วย PickListMatchText (ตัดอักขระที่ไม่ใช่ A-Z0-9 ก่อนเทียบ) */
function pickMatchCustomer_(raw, customers) {
  var s = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  var list = (customers || []).slice().sort(function (a, b) { return b.PickListMatchText.length - a.PickListMatchText.length; });
  for (var i = 0; i < list.length; i++) {
    var key = list[i].PickListMatchText.replace(/[^A-Z0-9]/g, '');
    if (key && s.indexOf(key) >= 0) return list[i];
  }
  return null;
}

/**
 * สำรอง: เดาลูกค้าจาก Final Destination เมื่อ OCR อ่าน Delivery Point ไม่ชัด
 * ใช้เฉพาะปลายทางที่ผูกกับ OEM ชัดเจนในโรงงานนี้
 */
function pickCustomerFromDest_(dest, customers) {
  var d = String(dest || '').toUpperCase();
  if (!d) return null;
  var rules = [
    { re: /GATEWAY|SAMRONG|BANPHO|\bTAW\b|BANGBO|BANGPO/, name: 'TOYOTA' },
    { re: /PRACHIN/, name: 'HONDA' },
    { re: /VUTEQ|MITSUBISHI|LAEM\s*CHABANG/, name: 'MITSUBISHI' },
    { re: /\bISUZU\b/, name: 'ISUZU' },
    { re: /\bNISSAN\b/, name: 'NISSAN' },
    { re: /\bMG\b/, name: 'MG' }
  ];
  for (var i = 0; i < rules.length; i++) {
    if (!rules[i].re.test(d)) continue;
    var found = (customers || []).filter(function (c) { return c.CustomerName === rules[i].name; })[0];
    if (found) return found;
  }
  return null;
}

/** อ่านหนึ่งแถวรายการสินค้า -> { art, qty } หรือ null */
function pickNormArt_(s) {
  var art = String(s || '').toUpperCase().replace(/\s+/g, '');
  // รองรับทั้ง S0917 และ R7977 (ตัวอักษร 1 + ตัวเลข 3–5)
  if (/^[A-Z][0-9OIlSB]{3,5}$/.test(art)) {
    return art.charAt(0) + pFixDigits_(art.slice(1));
  }
  return art;
}

function pickParseRow_(txt, w, seq) {
  // รองรับ S_ART.S2047 / S ART:S2047 / S_ART:S2047 จาก Summary of cargo
  var am = txt.match(/S\s*_?\s*ART\s*[:;.\s]\s*([A-Z][0-9OIlSB]{3,6})/i);
  var art = '';
  if (am) {
    art = pickNormArt_(am[1]);
  } else {
    // คอลัมน์ Artno ในตาราง: R7977 / S0917 (หลีกเลี่ยงรหัสยางเช่น 215/60R17)
    var a2 = txt.match(/(?:^|\s)([A-Z][0-9OIlSB]{3,5})(?=\s+\d{1,3}\s+\d{1,6}\b)/);
    if (!a2) a2 = txt.match(/\b([A-Z]\d{4})\b/);
    if (a2) art = pickNormArt_(a2[1]);
  }
  if (!art) { w.push('แถว ' + seq + ': ไม่พบ Artno'); return null; }

  // จำนวนจากคอลัมน์ Qty: ตัวเลขสองตัวหลัง Artno คือ Grade แล้วตามด้วย Qty
  var qty = null;
  var at = txt.toUpperCase().indexOf(art);
  if (at >= 0) {
    var m = txt.slice(at + art.length).match(/^\s*(\d{1,3})\s+(\d{1,6})\b/);
    if (m) qty = Number(m[2]);
  }
  // ตรวจไขว้กับคอลัมน์ Rack (เช่น 1x90 = 90) ก่อนถึงส่วน Summary of cargo
  var head = /S\s*_?\s*ART/i.test(txt) ? txt.slice(0, txt.search(/S\s*_?\s*ART/i)) : txt;
  var rack = 0, hasRack = false;
  pAll_(/\b(\d{1,3})\s*[xX\u00d7]\s*(\d{1,5})\b/, head).forEach(function (r) { rack += Number(r[1]) * Number(r[2]); hasRack = true; });
  if (qty === null && hasRack) qty = rack;
  if (qty !== null && hasRack && rack !== qty) w.push('แถว ' + seq + ' (' + art + '): Qty ' + qty + ' ไม่ตรงกับ Rack ' + rack);
  if (qty === null) { w.push('แถว ' + seq + ' (' + art + '): อ่านจำนวนไม่ได้'); return null; }
  return { art: art, qty: qty };
}

function pickParsePage_(chunk, pageNo, customers, warnings, known) {
  var w = [], loose = [];
  var lines = pLines_(chunk), flat = lines.join('\n');
  var h = { pageNo: pageNo, callNo: '', dpRaw: '', dest: '', customer: '', invoiceRaw: '', invoice: '', inTrip: '',
    carRaw: '', carNorm: '', seal: '', forwarder: '', total: '' };

  var pg = flat.match(/Page\s*[:\-]?\s*(\d+)\s*\/\s*(\d+)/i);
  if (pg) h.pageNo = Number(pg[1]);
  h.callNo = (flat.match(/Call\s*No\.?\s*[:\-]?\s*([A-Z0-9]{6,14})/i) || [])[1] || '';

  lines.forEach(function (l) {
    var dp = l.match(/Delivery\s*Point\s*[:\-]?\s*(.*)$/i);
    if (dp && !h.dpRaw) h.dpRaw = normText_(dp[1].split(/\bFinal\b/i)[0]);
    var ds = l.match(/Destination\s*[:\-]?\s*(.+)$/i);
    if (ds && !h.dest) {
      var dv = normText_(ds[1]).toUpperCase()
        .replace(/\bSEQ\b.*$/i, '')
        .replace(/\bArtno\b.*$/i, '')
        .trim();
      h.dest = dv;
    }
    var fw = l.match(/Forwarder[ \t]*[:\-]?[ \t]*(?:\(\s*[0-9A-Z]+\s*\)[ \t]*)?([A-Za-z0-9].*)$/i);
    if (fw && !h.forwarder) h.forwarder = normText_(fw[1].replace(/\b(M3|Seal\s*No|Container|Invoice|KG)\b.*$/i, '')).toUpperCase();
  });
  // สำรอง: OCR เรียงข้อความสลับ (ป้ายกับค่าอยู่คนละบรรทัด) -> จับจากรูปแบบของค่าเอง
  if (!h.dpRaw) {
    var dpm = flat.match(/\(\s*\d{4}\s*-\s*\d{3}\s*\)\s*[A-Z]{2,6}\s*\([^)\n]*\)/);
    if (dpm) { h.dpRaw = normText_(dpm[0]); loose.push('Delivery Point'); }
  }
  if (!h.forwarder) {
    var fwm = flat.match(/\(\s*\d{5}\s*\)\s*([A-Z][A-Z ]*?)\s*(?:\n|$)/);
    if (fwm) { h.forwarder = normText_(fwm[1]).toUpperCase(); loose.push('Forwarder'); }
  }
  if (!h.dpRaw) w.push('ไม่พบ Delivery Point');
  if (!h.dest) {
    var w2 = [];
    h.dest = pFindDestination_(flat, known, w2);
    if (h.dest) loose.push('Destination');
    if (!h.dest) w.push('ไม่พบ Final Destination');
    else if (w2.length) w.push('ไม่พบป้าย Final Destination — ' + w2[0]);
  }
  // ลูกค้า: จาก Delivery Point ก่อน ถ้าไม่ได้ให้เดาจากปลายทาง
  var cust = pickMatchCustomer_(h.dpRaw, customers);
  if (!cust && h.dest) {
    cust = pickCustomerFromDest_(h.dest, customers);
    if (cust) loose.push('Customer(from Dest)');
  }
  if (cust) {
    h.customer = cust.CustomerName;
    if (!cust.Active) w.push('ลูกค้า ' + cust.CustomerName + ' ยังไม่เปิดใช้ (Active = FALSE)');
  } else if (h.dpRaw) {
    w.push('Delivery Point "' + h.dpRaw + '" ไม่ตรงกับลูกค้าใดในตาราง Config (PickListMatchText)');
  } else {
    w.push('ระบุลูกค้าจากเอกสารไม่ได้ — ตรวจ Delivery Point / Final Destination');
  }

  // Invoice: PP242544-3 -> ฐาน PP242544 / InTrip 3
  // รองรับเว้นวรรค OCR, ขีดหาย, และ prefix 3 ตัว (PPP)
  var inv = flat.match(/Invoice\s*No\.?\s*[:\-]?\s*([A-Z]{1,3})\s*([0-9OIlSB]{4,8})\s*[\-–—]?\s*([0-9OIlSB]{1,2})(?![0-9A-Z])/i);
  if (!inv) {
    // สำรอง: ไม่มีคำว่า Invoice No. แต่มีรหัส PP/PI/PM/PT/PS + ขีด + เที่ยว
    inv = flat.match(/\b((?:PP|PI|PM|PT|PS)[A-Z]?)\s*([0-9OIlSB]{4,8})\s*[\-–—]\s*([0-9OIlSB]{1,2})(?![0-9A-Z])/i);
    if (inv) loose.push('Invoice');
  }
  if (!inv) {
    // สำรอง: ขีดหาย เช่น PP242544 3 (เลขท้าย 1 หลักเป็น InTrip)
    inv = flat.match(/\b((?:PP|PI|PM|PT|PS))\s*([0-9OIlSB]{5,8})\s+([0-9OIlSB])(?![0-9A-Z])/i);
    if (inv) loose.push('Invoice(no-hyphen)');
  }
  if (inv) {
    var invPrefix = inv[1].toUpperCase().replace(/\s+/g, '');
    // PPP242544 → PP242544 (OCR ซ้ำตัวนำ)
    if (invPrefix.length === 3 && invPrefix.charAt(0) === invPrefix.charAt(1)) {
      invPrefix = invPrefix.slice(1);
    }
    h.invoice = invPrefix + pFixDigits_(inv[2]);
    h.inTrip = Number(pFixDigits_(inv[3]));
    h.invoiceRaw = normText_(invPrefix + inv[2] + '-' + inv[3]);
  } else {
    w.push('ไม่พบ Invoice No. (รูปแบบ XX123456-1)');
  }

  // Car No.: 70-4923 / 70-5228A / 71-0771 (1)
  var car = flat.match(/Car\s*No\.?\s*[:\-]?\s*([0-9A-Z\u0E00-\u0E7F]{1,4}\s*-\s*[0-9OIl]{1,4}[A-Z]?(?:\s*\(\s*\d+\s*\))?)/i);
  if (!car) {
    // สำรอง (OCR เรียงสลับ): ทะเบียนมักเป็นบรรทัดของตัวเอง เช่น 70-4923 / 70-5228A / 71-0771 (1)
    for (var ci = 0; ci < lines.length && !car; ci++) {
      car = lines[ci].match(/^(\d{2}\s*-\s*\d{3,4}[A-Z]?(?:\s*\(\s*\d+\s*\))?)$/);
    }
    // สำรองสุดท้าย: ติดกับข้อความอื่นในบรรทัดเดียว — ห้ามข้ามบรรทัด/ติดตัวอักษรนำหน้า
    // (กันจับ "90 1x90 / - / 150" จากคอลัมน์ Qty เป็นทะเบียนผิด)
    if (!car) car = flat.match(/(?<![0-9A-Za-z\-])(\d{2}[ \t]*-[ \t]*\d{3,4}(?:[A-Z](?![A-Za-z]))?(?:[ \t]*\([ \t]*\d+[ \t]*\))?)(?![0-9\-])/);
    if (car) loose.push('Car No.');
  }
  if (car) {
    h.carRaw = normText_(car[1]);
    h.carNorm = normTruck_(h.carRaw.replace(/-\s*([0-9OIl]+)([A-Z]?)/, function (a, d, sfx) { return '-' + pFixDigits_(d) + (sfx || ''); }));
  } else {
    w.push('ไม่พบ Car No.');
  }

  // Seal No.: 064082 — ยาว 5–8 หลัก (ตัด 4 หลักสั้นเกิน เช่น 0640 จาก OCR ขาด)
  var seal = flat.match(/Seal\s*No\.?\s*[:\-]?\s*((?=[0-9A-Z]*\d)[0-9A-Z]{5,8})(?![0-9A-Z])/i);
  if (!seal) {
    for (var si = 0; si < lines.length; si++) {
      if (!/Seal\s*No/i.test(lines[si])) continue;
      var sm = lines[si].match(/Seal\s*No\.?\s*[:\-]?\s*((?=[0-9A-Z]*\d)[0-9A-Z]{5,8})(?![0-9A-Z])/i);
      if (!sm && si + 1 < lines.length) sm = lines[si + 1].match(/^\s*((?=[0-9A-Z]*\d)[0-9A-Z]{5,8})(?![0-9A-Z])/);
      if (sm) { seal = sm; break; }
    }
  }
  if (!seal) {
    // สำรอง: ค่า Seal อยู่คนละบรรทัดกับป้าย (เช่น "Car No." / "064082" / "Invoice No." / "Seal No.")
    // Seal ของโรงงานนี้ขึ้นต้นด้วย 0 ยาว 5–8 หลัก และอยู่บรรทัดของตัวเอง
    for (var qi = 0; qi < lines.length && !seal; qi++) {
      var qm = lines[qi].match(/^(0\d{4,7})$/);
      if (qm) { seal = qm; loose.push('Seal No.'); }
    }
  }
  if (seal) {
    h.seal = seal[1].toUpperCase();
    if (/^[0-9OIl]{5,}$/.test(h.seal)) h.seal = h.seal.replace(/O/g, '0').replace(/[Il]/g, '1');
    // Seal ยาวเกินปกติ (เช่น 0640912) — เก็บค่าตามที่พิมพ์บนเอกสาร ไม่ตัดทิ้งเงียบ ๆ แล้วเตือนให้ตรวจ
    if (/^\d{7,}$/.test(h.seal)) w.push('Seal No. บนเอกสารยาว ' + h.seal.length + ' หลัก (' + h.seal + ') — ตรวจกับของจริง');
  } else {
    w.push('ไม่พบ Seal No.');
  }
  if (!h.forwarder) w.push('ไม่พบ Forwarder');

  // ตารางรายการ: ตั้งแต่บรรทัดหัวตาราง (Artno) ถึงบรรทัด Total / ส่วนท้ายเอกสาร
  var hdr = -1, end = lines.length;
  for (var i = 0; i < lines.length; i++) { if (/\bArtno\b/i.test(lines[i])) { hdr = i; break; } }
  if (hdr < 0) w.push('ไม่พบหัวตาราง (Artno) — อ่านรายการสินค้าไม่ได้');
  for (var j = hdr + 1; j < lines.length && hdr >= 0; j++) {
    var t = lines[j].match(/^Total\b[\s:|]*([\d,]+)/i);
    if (t) { h.total = Number(t[1].replace(/,/g, '')); end = j; break; }
    if (/^(Remark|Booking|Forwarder|Car\s*No|Seal|Invoice|M3)\b/i.test(lines[j])) { end = j; break; }
  }
  if (h.total === '' && hdr >= 0) {
    var t2 = flat.match(/Total[ \t:|]*([\d,]+)/i);
    if (t2) h.total = Number(t2[1].replace(/,/g, ''));
  }

  var rows = [];
  if (hdr >= 0) {
    var blocks = [], expected = 1;
    for (var k = hdr + 1; k < end; k++) {
      var sm = lines[k].match(/^(\d{1,2})(?:\s+\S|$)/);
      if (sm && Number(sm[1]) === expected) { blocks.push(lines[k]); expected++; }
      else if (blocks.length) blocks[blocks.length - 1] += ' ' + lines[k];
    }
    blocks.forEach(function (b, bi) {
      var r = pickParseRow_(b, w, bi + 1);
      if (r) rows.push(r);
    });
    // สำรอง: OCR อ่านเป็นคอลัมน์ (ไม่เป็นแถว) -> จับคู่ S_ART / Artno กับ Rack ตามลำดับ
    if (!rows.length) {
      var region = lines.slice(hdr + 1, end).join('\n');
      if (!/S\s*_?\s*ART/i.test(region) && !/\b[A-Z]\d{4}\b/.test(region)) region = flat;
      var arts = pAll_(/S\s*_?\s*ART\s*[:;]\s*([A-Z][0-9OIlSB]{3,5})/i, region).map(function (m) { return pickNormArt_(m[1]); });
      if (!arts.length) {
        // หา Artno แบบ R7977/S0917 ที่อยู่ใกล้ตัวเลข Qty (กันรหัสยาง 215/60R17)
        arts = pUniq_(pAll_(/(?:^|[\s|])([A-Z][0-9OIlSB]{4})(?=\s+\d{1,3}\s+\d{1,6}\b)/g, region).map(function (m) { return pickNormArt_(m[1]); }));
      }
      var racks = pAll_(/\b(\d{1,3})\s*[xX\u00d7]\s*(\d{1,5})\b/, region).map(function (m) { return Number(m[1]) * Number(m[2]); });
      if (arts.length && arts.length === racks.length) {
        arts.forEach(function (a, ai) { rows.push({ art: a, qty: racks[ai] }); });
        w = w.filter(function (x) { return !/^แถว \d+/.test(x); });
        w.push('อ่านตารางแบบสำรอง (จับคู่ Artno กับ Rack ตามลำดับ) — ตรวจยอดกับเอกสาร');
      } else if (arts.length && !racks.length) {
        // มี Artno แต่ไม่มี Rack — ลองดึง Qty จากตัวเลขหลัง Artno
        arts.forEach(function (a) {
          var re = new RegExp(a + '\\s+(\\d{1,3})\\s+(\\d{1,6})\\b', 'i');
          var mq = region.match(re);
          if (mq) rows.push({ art: a, qty: Number(mq[2]) });
        });
        if (rows.length) w.push('อ่านจำนวนจากคอลัมน์ Qty (ไม่พบ Rack) — ตรวจยอดกับเอกสาร');
      }
    }
  }
  if (!rows.length) w.push('ไม่พบรายการสินค้า');

  // รวมตาม Article (บรรทัด Serial/Rack ไม่นับ)
  var byArt = {}, order = [];
  rows.forEach(function (r) {
    if (!(r.art in byArt)) { byArt[r.art] = 0; order.push(r.art); }
    byArt[r.art] += r.qty;
  });
  var sum = order.reduce(function (a, k2) { return a + byArt[k2]; }, 0);
  if (h.total === '') {
    // OCR เรียงสลับ: ยอดรวมจริงมักอยู่บรรทัดถัดจาก "-------Wrapping-------" (ส่วนเลขหลัง Total คือรหัส OD ห้ามใช้)
    for (var wi = 0; wi < lines.length - 1; wi++) {
      if (/^-{2,}\s*Wrapping\s*-{2,}$/i.test(lines[wi]) && /^[\d,]+$/.test(lines[wi + 1])) {
        h.total = Number(lines[wi + 1].replace(/,/g, ''));
        break;
      }
    }
  }
  if (h.total === '' && rows.length && lines.some(function (l) { return /^Total$/i.test(l); }) &&
      lines.some(function (l) { return l.replace(/,/g, '') === String(sum); })) {
    h.total = sum; // OCR แยกคำ Total กับตัวเลขคนละบรรทัด แต่พบเลขที่ตรงกับผลรวมแถว
  }
  if (h.total === '') w.push('ไม่พบยอด Total ท้ายตาราง — ตรวจความครบถ้วนไม่ได้');
  else if (rows.length && sum !== h.total) w.push('ยอดรวมแถวที่อ่านได้ ' + sum + ' ไม่ตรงกับ Total บนเอกสาร ' + h.total + ' (อ่านไม่ครบ?)');

  // ข้อมูลครบและยอดรวมแถว = Total บนเอกสาร -> ไม่ต้องเตือนเรื่องวิธีอ่านแบบสำรอง (ลดคำเตือนที่ไม่จำเป็น)
  var verified = rows.length && h.total !== '' && sum === h.total && h.invoice && h.carNorm && h.seal &&
    h.forwarder && h.customer && h.dest;
  if (verified) w = w.filter(function (x) { return !/^อ่านตารางแบบสำรอง/.test(x); });
  else if (loose.length) w.push('OCR เรียงข้อความสลับ — อ่านแบบสำรอง: ' + loose.join(', '));
  w.forEach(function (x) { warnings.push('หน้า ' + h.pageNo + ': ' + x); });
  var wText = w.join(' | ');
  return order.map(function (a) {
    return {
      PageNo: h.pageNo, CallNo: h.callNo, DeliveryPointRaw: h.dpRaw, CustomerName: h.customer, Destination: h.dest,
      Article: a, Qty: byArt[a], InvoiceRaw: h.invoiceRaw, Invoice: h.invoice, InTrip: h.inTrip,
      CarNoRaw: h.carRaw, CarNoNorm: h.carNorm, SealNo: h.seal, Forwarder: h.forwarder,
      TotalQtyOnDoc: h.total, ParseWarnings: wText,
      _ok: !!verified // ข้อมูลครบและยอดรวมแถว = Total บนเอกสาร (ใช้เลือกวิธีแยกหน้า ไม่ถูกเขียนลงชีต)
    };
  });
}


/** ยุบแถวซ้ำระดับ Invoice+InTrip+Article (หน้าต่าง Invoice อาจทับกัน) เก็บตัวที่ข้อมูลครบกว่า */
function pickDedupeByInvoice_(records) {
  var map = {}, order = [];
  (records || []).forEach(function (r) {
    var inv = String(r.Invoice || '').toUpperCase();
    var trip = (r.InTrip !== '' && r.InTrip != null) ? String(r.InTrip) : '';
    var art = String(r.Article || '').toUpperCase();
    var k = inv + '|' + trip + '|' + art;
    if (!inv) {
      order.push(r);
      return;
    }
    if (!map[k]) {
      map[k] = r;
      order.push(k);
      return;
    }
    var cur = map[k];
    var score = function (x) {
      return (x.TotalQtyOnDoc ? 10 : 0) + (x.CarNoNorm || x.CarNoRaw ? 5 : 0) +
        (x.SealNo ? 3 : 0) + ((Number(x.Qty) || 0) > 0 ? 1 : 0);
    };
    if (score(r) > score(cur)) map[k] = r;
  });
  return order.map(function (x) { return typeof x === 'string' ? map[x] : x; }).filter(Boolean);
}

var PickListParser = {
  name: 'PickListParser',
  detect: function (text) {
    return /Shipment\s*Pick\s*List/i.test(text) || (/Delivery\s*Point/i.test(text) && /\bArtno\b/i.test(text));
  },
  /** ctx: { customers } — ไม่ส่งมาจะอ่านจาก Config */
  parse: function (text, ctx) {
    ctx = ctx || {};
    var customers = ctx.customers || getCustomers_();
    var known = ctx.knownDestinations;
    if (!known) { try { known = getKnownDestinations_(''); } catch (e) { known = []; } }
    var warnings = [], records = [];
    var t = pText_(text);

    // ---- แยกหน้า: ลองหลายวิธีแล้วเลือกวิธีที่ "ทุกก้อนมี Call No. 1 ตัวพอดี" ----
    // (เดิมใช้ Invoice-window เป็นหลัก ซึ่งพังเมื่อ OCR เรียงข้อความสลับ: ป้าย Invoice No. แยกจากค่า
    //  ทำให้เจอแค่ไม่กี่ใบ และหน้าติดกันปนกัน เช่น ทะเบียน/Seal ของใบก่อนหน้าไปอยู่ใบถัดไป)
    var cnt = function (c, re) { return (c.match(re) || []).length; };
    var callLabelRe = /Call\s*No\b/gi;
    var callTotal = cnt(t, callLabelRe);
    var lhRe = /^[ \t]*Yokohama\s+Tire\b/im;
    var callRe = /Call\s*No\.?\s*[:\-]?\s*[0-9][0-9A-Z]{5,13}/i;
    var headRe = /Shipment\s*Pick\s*List/i;
    var invRe = /Invoice\s*No\.?\s*[:\-]?\s*[A-Z]{1,3}\s*[0-9OIlSB]{4,10}\s*[\-–—]?\s*[0-9OIlSB]{1,2}(?![0-9A-Z])/i;
    var cands = [];
    if (pAll_(lhRe, t).length >= 2) cands.push({ name: 'letterhead', chunks: pSplitBy_(t, lhRe, true) });
    if (pAll_(callRe, t).length >= 2) cands.push({ name: 'call-no', chunks: pSplitBy_(t, callRe, false) });
    var invHits = pAll_(invRe, t);
    if (invHits.length >= 1) {
      var wins = [];
      for (var j = 0; j < invHits.length; j++) {
        var invStart = invHits[j].index;
        var invLen = String(invHits[j][0] || '').length;
        var from = Math.max(0, invStart - 2800);
        if (j > 0) {
          var prevEnd = invHits[j - 1].index + String(invHits[j - 1][0] || '').length;
          if (from < prevEnd) from = prevEnd;
        }
        wins.push(t.slice(from, Math.min(t.length, invStart + invLen + 40)));
      }
      cands.push({ name: 'invoice-window', chunks: wins });
    }
    if (pAll_(headRe, t).length >= 2) cands.push({ name: 'head', chunks: pSplitBy_(t, headRe, false) });
    cands.push({ name: 'whole', chunks: [t] });

    // ก้อนที่ระบบหน้าเว็บใส่เครื่องหมายหน้าไว้ให้ (<<<PAGE>>>) เชื่อถือได้ที่สุด
    if (/^[ \t]*<<<PAGE>>>[ \t]*$/m.test(t)) {
      var mk = t.split(/^[ \t]*<<<PAGE>>>[ \t]*$/m).filter(function (c) { return c.trim() !== ''; });
      if (mk.length) cands.unshift({ name: 'marker', chunks: mk, forced: true });
    }

    // แยกหน้าด้วยวิธีใดก็ได้ แล้ว "อ่านจริง" ทุกวิธี เลือกวิธีที่อ่านหน้าได้ครบ+ยอดตรง Total มากที่สุด
    // (ไม่เดาจากรูปแบบข้อความ เพราะลำดับข้อความของ Drive/pdf แต่ละแบบต่างกัน)
    var runChunks = function (chunks, warn) {
      var out = [];
      chunks.forEach(function (chunk, i) {
        if (chunks.length > 1 && !/Delivery\s*Point|Artno|Invoice|Car\s*No/i.test(chunk)) return;
        out = out.concat(pickParsePage_(chunk, i + 1, customers, warn, known));
      });
      return out;
    };
    var best = null;
    cands.forEach(function (c, ci) {
      var tmpW = [];
      c.recs = runChunks(c.chunks, tmpW);
      c.warns = tmpW;
      var okPages = {}, invs = {};
      c.recs.forEach(function (r) {
        var k = r.PageNo + '|' + r.CallNo;
        if (r._ok) okPages[k] = 1;
        if (r.Invoice) invs[r.Invoice + '-' + r.InTrip] = 1;
      });
      var good = c.chunks.filter(function (ch) {
        return cnt(ch, /Call\s*No\b/gi) === 1 && cnt(ch, /Seal\s*No\b/gi) <= 1 && cnt(ch, /Invoice\s*No\b/gi) <= 1;
      }).length;
      c.score = (c.forced ? 1e6 : 0) + Object.keys(okPages).length * 1000 + Object.keys(invs).length * 10 + good -
        Math.abs(c.chunks.length - Math.max(callTotal, 1)) - ci * 0.01;
      if (!best || c.score > best.score) best = c;
    });
    var pages = best.chunks;
    var method = best.name;
    records = best.recs;
    best.warns.forEach(function (x) { warnings.push(x); });

    // ยุบแถวซ้ำ (Invoice+InTrip เดียวกัน) — เก็บตัวที่มี TotalQty / รถครบกว่า
    records = pickDedupeByInvoice_(records);
    // สรุป invoice ที่อ่านได้ ใส่ใน meta ช่วยไล่ bug
    var invSeen = {};
    records.forEach(function (r) {
      if (r.Invoice) invSeen[String(r.Invoice) + (r.InTrip !== '' && r.InTrip != null ? '-' + r.InTrip : '')] = 1;
    });
    return pResult_(this.name, 'PICKLIST', records, warnings, {
      pages: pages.length,
      method: method,
      invoices: Object.keys(invSeen).sort()
    });
  }
};

// =====================================================================
// Toyota (Kanban + Summary)
// =====================================================================

function toyotaDetect_(text) {
  var k = 0;
  if (/ARRIVAL\s*DATE/i.test(text)) k++;
  if (/BOX\s*SEQ/i.test(text)) k++;
  if (/DOCK\s*CODE/i.test(text)) k++;
  if (/QUANTITY\s*\/?\s*PACK/i.test(text)) k++;
  if (k >= 2) return 'KANBAN';
  // รองรับ 1P / 1S / 1T / 1G (GATEWAY)
  if (/\b1[PGST]\s*[A-Z0-9]{8,16}\b/i.test(text) && pAll_(pToyotaPartRe_(), text).length) return 'SUMMARY';
  if (/\*(1[PGST])[A-Z0-9]*\s*[A-Z0-9]{8,16}\*/i.test(text) && pAll_(pToyotaPartRe_(), text).length) return 'SUMMARY';
  if (pAll_(pToyotaPartRe_(), text).length && /\bTOTAL\s+\d+/i.test(text)) return 'SUMMARY';
  return null;
}

/** Kanban: หนึ่งป้ายต่อหนึ่งกล่อง — รวมเป็นแถวต่อ Order+Dock+Part (LabelCount x QtyPerPack) */
function toyotaKanbanLegacy_(text, ctx) {
  var w = [], flat = pText_(text);
  var parts = pAll_(pToyotaPartRe_(), flat).map(function (m) { return pNormToyotaPart_(m[0]); });
  var n = parts.length;
  if (!n) return pResult_('ToyotaParser', 'KANBAN', [], w);

  // วัน-เวลาถึง
  var arr = pAll_(/ARRIVAL\s*DATE\s*&?\s*TIME\s*[:\-]?[\s\S]{0,40}?(\d{1,2}\s*\/\s*\d{1,2}\s*\/\s*\d{4})\s+(\d{1,2}\s*:\s*\d{2})/i, flat)
    .map(function (m) { return parseDate_(m[1].replace(/\s/g, '')) ? m[1].replace(/\s/g, '') + ' ' + m[2].replace(/\s/g, '') : ''; })
    .filter(Boolean);
  if (!arr.length) arr = pDateTimes_(flat).map(pFmtDT_).map(function (s) { var p = s.split(' '), d = p[0].split('-'); return d[2] + '/' + d[1] + '/' + d[0] + ' ' + p[1]; });
  arr = pAlign_(arr, n, 'Arrival Date & Time', w);

  var orders = pAlign_(pToyotaOrders_(flat), n, 'Order No.', w);

  var docks = pAll_(/DOCK\s*CODE[\s\S]{0,15}?\b([A-Z][0-9O]\d{0,1})\b/i, flat).map(function (m) {
    return m[1].toUpperCase().replace(/O/g, '0'); // OCR มักอ่าน P0 เป็น PO
  });
  if (docks.length !== n && pUniq_(docks).length !== 1) {
    var lone = pLines_(flat).filter(function (l) { return /^[A-Z][0-9O]\d{0,1}$/.test(l); })
      .map(function (l) { return l.toUpperCase().replace(/O/g, '0'); });
    if (lone.length === n) docks = lone;
  }
  docks = pAlign_(docks, n, 'Dock Code', w);

  var qpp = pAll_(/QUANTITY\s*\/?\s*PACK[\s\S]{0,30}?\b(\d{1,3})\b/i, flat).map(function (m) { return Number(m[1]); });
  qpp = pAlign_(qpp, n, 'Quantity/Pack', w);

  // Article No. บน Kanban = ช่อง Supplier Part No/Part Code (S0917)
  // ตรงกับคอลัมน์ Article ในแผน / รหัสใหญ่ M142 เป็นคนละชุด ห้ามใช้แทน
  function normArtTok_(a) {
    a = String(a || '').toUpperCase();
    return a.charAt(0) + pFixDigits_(a.slice(1));
  }
  var arts = pAll_(/Supplier\s*Part\s*No\.?\s*\/?\s*Part\s*Code\s*[:\-]?\s*([A-Z][0-9OIlSB]{3,5})\b/i, flat)
    .map(function (m) { return normArtTok_(m[1]); });
  // บาร์โค้ด *S0917* บนป้าย — แหล่งสำรองที่เสถียรเมื่อ OCR ข้ามป้ายช่องข้อความ
  if (arts.length !== n) {
    var star = pAll_(/\*\s*([SRE][0-9OIlSB]{4})\s*\*/i, flat).map(function (m) { return normArtTok_(m[1]); });
    if (star.length === n) arts = star;
    else if (star.length > arts.length) arts = star;
  }
  if (arts.length !== n) {
    // สำรอง: รหัส S/R/E + ตัวเลข 4 หลัก (ไม่เอา M142/B160)
    var a2 = pAll_(/\b([SRE][0-9OIlSB]{4})\b/i, flat).map(function (m) { return normArtTok_(m[1]); });
    // ตัดซ้ำติดกันจาก OCR บรรทัดซ้ำ
    var a2u = [];
    a2.forEach(function (a) { if (!a2u.length || a2u[a2u.length - 1] !== a) a2u.push(a); });
    if (a2u.length === n) arts = a2u;
    else if (a2.length === n) arts = a2;
  }
  arts = pAlign_(arts, n, 'Article No. (Supplier Part Code)', w);

  // "k / n" บนป้าย = ป้ายที่ k จาก n ใบของ Part นั้น (ใช้ตรวจว่าครบ และตัดป้ายซ้ำ)
  var tagOf = pAll_(/(?<![\d\/])(\d{1,3})\s*\/\s*(\d{1,3})(?![\d\/])/, flat).map(function (m) { return { k: +m[1], n: +m[2] }; });
  var haveTag = tagOf.length === n;

  var dest = pFindDestination_(flat, ctx && ctx.knownDestinations, w);

  var groups = {}, gorder = [], seenTag = {};
  for (var i = 0; i < n; i++) {
    if (haveTag) {
      var tk = orders[i] + '|' + parts[i] + '|' + tagOf[i].k + '/' + tagOf[i].n;
      if (seenTag[tk]) { w.push('ป้ายซ้ำ (' + parts[i] + ' ' + tagOf[i].k + '/' + tagOf[i].n + ') — นับครั้งเดียว'); continue; }
      seenTag[tk] = true;
    }
    var key = orders[i] + '|' + docks[i] + '|' + parts[i];
    var g = groups[key];
    if (!g) {
      var dt = arr[i] ? arr[i].split(' ') : ['', ''];
      g = groups[key] = { order: orders[i], dock: docks[i], part: parts[i], art: arts[i], qpp: qpp[i], labels: 0,
        date: dt[0] ? parseDate_(dt[0]) : null, time: dt[1] || '', denoms: [] };
      gorder.push(key);
    } else {
      if (qpp[i] !== g.qpp) w.push('Part ' + parts[i] + ': Quantity/Pack ไม่เท่ากันระหว่างป้าย (' + g.qpp + ' กับ ' + qpp[i] + ')');
      if (arts[i] && g.art && arts[i] !== g.art) w.push('Part ' + parts[i] + ': Supplier Part Code ไม่เท่ากันระหว่างป้าย (' + g.art + ' กับ ' + arts[i] + ')');
      if (!g.art) g.art = arts[i];
    }
    g.labels++;
    if (haveTag) g.denoms.push(tagOf[i].n);
  }

  var records = gorder.map(function (key) {
    var g = groups[key];
    if (g.denoms.length && pUniq_(g.denoms).length === 1 && g.denoms[0] !== g.labels) {
      w.push('Part ' + g.part + ': บนป้ายระบุทั้งหมด ' + g.denoms[0] + ' ใบ แต่อ่านได้ ' + g.labels + ' ใบ (ป้ายหาย/อ่านไม่ครบ?)');
    }
    return {
      DocType: 'KANBAN', OrderNo: g.order, OrderKey: '', PartNo: g.part, PartNorm: normPart_(g.part), Article: g.art,
      Dock: g.dock, Plant: '', Destination: dest, DocDate: g.date, DocTime: g.time, QtyPerPack: g.qpp,
      LabelCount: g.labels, BoxCount: '', Qty: (Number(g.qpp) ? g.labels * Number(g.qpp) : ''), QtyDelivered: '', BarcodeValue: '',
      ParseWarnings: ''
    };
  });
  var wt = w.join(' | ');
  records.forEach(function (r) { r.ParseWarnings = wt; });
  return pResult_('ToyotaParser', 'KANBAN', records, w, { tags: n });
}

// ---------------------------------------------------------------------
// Kanban (ใช้บาร์โค้ดบนป้ายเป็นแหล่งหลัก — ไม่พึ่งลำดับข้อความที่ Drive สลับ)
//   *AP0BL93090101 010001 *  =  A + Dock(P0) + รหัสป้าย(BL93) + MMDDNN(090101) + MROS(01) + ลำดับป้ายของ Part(0001)
//   ป้าย T8:  *AT8B350090101 - 0001 *  (ไม่มี MROS)
// ป้ายหนึ่งใบ = บาร์โค้ดหนึ่งค่า → LabelCount = จำนวนบาร์โค้ดที่ไม่ซ้ำ ต่อ Order+Dock+Part
// ---------------------------------------------------------------------

function pKbTokens_(flat) {
  var out = [], seen = {}, total = 0;
  pAll_(/(?<![A-Z0-9])A([A-Z][0-9O])([A-Z0-9]{4})(\d{6})([A-Z][0-9])?\s*(?:-|(\d{2}))\s*(\d{4})(?![0-9])/, flat).forEach(function (m) {
    var mo = +m[3].slice(0, 2), dy = +m[3].slice(2, 4);
    if (mo < 1 || mo > 12 || dy < 1 || dy > 31) return;
    total++;
    var dock = m[1].toUpperCase().replace(/O/g, '0');
    var t = { pos: m.index, dock: dock, code: m[2], mmddnn: m[3], suf: m[4] || '', mros: m[5] || '', seq: +m[6] };
    t.serial = [dock, t.code, t.mmddnn, t.suf, t.mros, t.seq].join('|');
    if (seen[t.serial]) return;   // ข้อความซ้ำ (Drive อ่านซ้ำ) ไม่นับเป็นป้ายใหม่
    seen[t.serial] = true;
    out.push(t);
  });
  out.total = total;   // จำนวนบาร์โค้ดที่พบก่อนตัดซ้ำ
  return out;
}

function pKbParts_(flat) {
  var out = [];
  pAll_(/(?<![0-9A-Z])([0-9OIlSB]{5})\s*-\s*([0-9A-Z]{5})\s*-\s*([0-9OIlSB]{2})(?![0-9A-Z])|(?<![0-9A-Z])(\d{5})([0-9A-Z]{5})(\d{2})(?![0-9A-Z])/, flat).forEach(function (m) {
    var s = m[1] ? m[0] : (m[4] + '-' + m[5] + '-' + m[6]);
    out.push({ pos: m.index, part: pNormToyotaPart_(s) });
  });
  return out;
}

/** ค่าที่ใกล้ตำแหน่ง pos ที่สุดในรายการ (ภายใน win ตัวอักษร) */
function pNearest_(list, pos, win) {
  var best = null, bd = Infinity;
  list.forEach(function (x) { var d = Math.abs(x.pos - pos); if (d <= win && d < bd) { bd = d; best = x; } });
  return best;
}

/** โหวตค่าที่พบบ่อยสุด: คืน { v, n, total } */
function pVote_(vals) {
  var c = {}, total = 0, best = '', bn = 0;
  vals.forEach(function (v) { if (v === '' || v == null) return; c[v] = (c[v] || 0) + 1; total++; });
  Object.keys(c).forEach(function (k) { if (c[k] > bn) { bn = c[k]; best = k; } });
  return { v: best, n: bn, total: total };
}

function toyotaKanban_(text, ctx) {
  var w = [], flat = pText_(text);
  var tokens = pKbTokens_(flat);
  if (!tokens.length) {
    // ไม่พบบาร์โค้ดป้ายเลย (เช่น OCR ภาพอ่านบาร์โค้ดไม่ได้) → ใช้วิธีเดิม แต่ Dock/จำนวนอาจไม่ครบ
    var lr = toyotaKanbanLegacy_(text, ctx);
    lr.warnings.unshift('ไม่พบบาร์โค้ดบนป้าย Kanban — ใช้การอ่านจากข้อความ (Dock/จำนวนอาจไม่แม่น ควรอัปโหลดไฟล์ PDF ต้นฉบับ)');
    lr.records.forEach(function (r) { r.ParseWarnings = lr.warnings.join(' | '); });
    return lr;
  }

  var parts = pKbParts_(flat);
  var qpps = pAll_(/QUANTITY\s*\/?\s*PACK\s*(?:ORDER\s*NO\.?\s*)?(\d{1,3})(?!\d)/i, flat).map(function (m) { return { pos: m.index, v: Number(m[1]) }; });
  // ข้อความเรียงตามหน้ากระดาษ (อ่านด้วย pdf.js): หัวข้อ QUANTITY/PACK อยู่คนละบรรทัดกับตัวเลข
  //   "QUANTITY/PACK ORDER NO." / "SKID NO. BOX SEQ." / "20 2026090101 SS - L01" -> จำนวนต่อแพ็กคือเลขที่อยู่หน้าเลข Order 10 หลัก
  pAll_(/(?<![0-9])(\d{1,3})[ \t]+(20\d{8})(?![0-9])/, flat).forEach(function (m) {
    var near = qpps.some(function (q) { return Math.abs(q.pos - m.index) < 90; });
    if (!near) qpps.push({ pos: m.index, v: Number(m[1]) });
  });
  qpps.sort(function (a, b) { return a.pos - b.pos; });
  var arrs = pAll_(/ARRIVAL\s*DATE\s*&?\s*TIME\s*[:\-]?\s*(\d{1,2}\s*\/\s*\d{1,2}\s*\/\s*\d{4})\s+(\d{1,2}\s*:\s*\d{2})/i, flat).map(function (m) {
    var d = parseDate_(m[1].replace(/\s/g, ''));
    return d ? { pos: m.index, v: fmtDate_(d) + ' ' + m[2].replace(/\s/g, '') } : null;
  }).filter(Boolean);
  var arts = pAll_(/(?<![A-Z0-9*])([SRE][0-9]{4})(?![0-9A-Z*])/, flat).map(function (m) { return { pos: m.index, v: m[1] }; });
  var ordYear = (pToyotaOrders_(flat)[0] || '').slice(0, 4) || (arrs[0] ? arrs[0].v.slice(0, 4) : '');
  var dest = pFindDestination_(flat, ctx && ctx.knownDestinations, w);

  // OrderKey จากใบ KEY (ตัด 20xx หน้า และเลข Skid 2 หลักท้าย) — ผูกด้วย Dock; ใช้เมื่อไฟล์นี้มี Key เดียวต่อ Dock เท่านั้น
  var keysByDock = {};
  pAll_(/KEY\s*:?\s*20\d{2}\s*(1[PGST])\s*([A-Z0-9]{8,16}?)(\d{2})(?![A-Z0-9])/, flat).forEach(function (m) {
    var dk = m[2].slice(5, 7).toUpperCase().replace(/O/g, '0');
    var k = m[1].toUpperCase() + ' ' + m[2].toUpperCase();
    (keysByDock[dk] = keysByDock[dk] || {})[k] = true;
  });

  // ผูกป้ายแต่ละใบ (บาร์โค้ด) กับ Part / จำนวนต่อแพ็ก / เวลาถึง ที่อยู่ใกล้ที่สุด
  // จำนวนค่า Quantity/Pack เท่ากับจำนวนป้าย (และไม่มีป้ายซ้ำ) → จับคู่ตามลำดับป้าย แม่นกว่าระยะใกล้ในไฟล์ที่มี Part 20 และ 30 ปนกัน
  var qByIndex = qpps.length === tokens.length && tokens.total === tokens.length;
  var labels = tokens.map(function (t, i) {
    var score = {}, near = null, nd = Infinity;
    parts.forEach(function (p) {
      var d = Math.abs(p.pos - t.pos);
      if (d > 320) return;
      score[p.part] = (score[p.part] || 0) + 1 / (1 + d);
      if (d < nd) { nd = d; near = p.part; }
    });
    var best = near, bs = -1;
    Object.keys(score).forEach(function (k) { if (score[k] > bs) { bs = score[k]; best = k; } });
    var q = qByIndex ? qpps[i] : pNearest_(qpps, t.pos, 450), a = pNearest_(arrs, t.pos, 600), ar = pNearest_(arts, t.pos, 350);
    return { t: t, part: best || '', qpp: q ? q.v : '', arr: a ? a.v : '', art: ar ? ar.v : '' };
  });

  var groups = {}, order = [];
  labels.forEach(function (L) {
    var order6 = ordYear + L.t.mmddnn + (L.t.suf || '');
    if (!L.part) { w.push('ป้าย ' + L.t.dock + ' ' + L.t.code + ' (' + order6 + ' #' + L.t.seq + '): หา Part No. ที่ตรงกันไม่ได้'); return; }
    var key = order6 + '|' + L.t.dock + '|' + L.part;
    var g = groups[key];
    if (!g) { g = groups[key] = { order: order6, dock: L.t.dock, part: L.part, code: L.t.code, labels: [] }; order.push(key); }
    g.labels.push(L);
  });

  // ตรวจความสอดคล้อง: รหัสป้าย (BL93/M142) ต้องชี้ Part เดียวต่อ Dock
  var codeMap = {};
  order.forEach(function (k) { var g = groups[k], ck = g.dock + '|' + g.code; (codeMap[ck] = codeMap[ck] || {})[g.part] = 1; });
  Object.keys(codeMap).forEach(function (ck) {
    var ps = Object.keys(codeMap[ck]);
    if (ps.length > 1) w.push('รหัสป้าย ' + ck.replace('|', ' ') + ' ถูกผูกกับหลาย Part (' + ps.join(', ') + ') — ตรวจเอกสาร');
  });

  var records = order.map(function (k) {
    var g = groups[k];
    var qv = pVote_(g.labels.map(function (L) { return L.qpp; }));
    var qpp = qv.v === '' ? '' : Number(qv.v);
    if (qv.total && qv.n < qv.total) w.push('Part ' + g.part + ': Quantity/Pack อ่านได้ไม่ตรงกันระหว่างป้าย — ใช้ค่าที่พบมากสุด ' + qv.v);
    if (qpp === '') w.push('Part ' + g.part + ' (Dock ' + g.dock + '): อ่าน Quantity/Pack ไม่ได้ — ยังคำนวณจำนวนไม่ได้');
    var av = pVote_(g.labels.map(function (L) { return L.arr; }));
    var dd = av.v ? av.v.split(' ') : ['', ''];
    var ar = pVote_(g.labels.map(function (L) { return L.art; }));
    var article = (ar.total && ar.n / g.labels.length >= 0.6) ? ar.v : '';
    var seqs = g.labels.map(function (L) { return L.t.seq; }).sort(function (a, b) { return a - b; });
    if (seqs[seqs.length - 1] !== g.labels.length) w.push('Part ' + g.part + ' (Dock ' + g.dock + '): ป้ายลำดับสูงสุด ' + seqs[seqs.length - 1] + ' แต่อ่านได้ ' + g.labels.length + ' ใบ (ป้ายหาย/อ่านไม่ครบ?)');
    var kd = keysByDock[g.dock], kk = kd ? Object.keys(kd) : [];
    return {
      DocType: 'KANBAN', OrderNo: g.order, OrderKey: kk.length === 1 ? kk[0] : '', PartNo: g.part, PartNorm: normPart_(g.part), Article: article,
      Dock: g.dock, Plant: '', Destination: dest, DocDate: dd[0] ? parseDate_(dd[0]) : null, DocTime: dd[1] || '', QtyPerPack: qpp,
      LabelCount: g.labels.length, BoxCount: '', Qty: qpp === '' ? '' : g.labels.length * qpp, QtyDelivered: '', BarcodeValue: '', ParseWarnings: ''
    };
  });

  // Part ที่ปรากฏในข้อความแต่ไม่มีบาร์โค้ดป้าย
  var have = {};
  order.forEach(function (k) { have[groups[k].part] = true; });
  pUniq_(parts.map(function (p) { return p.part; })).forEach(function (pt) {
    if (!have[pt]) w.push('พบ Part ' + pt + ' ในข้อความ แต่ไม่พบบาร์โค้ดป้ายของ Part นี้ (นับจำนวนไม่ได้)');
  });

  var wt = w.join(' | ');
  records.forEach(function (r) { r.ParseWarnings = wt; });
  return pResult_('ToyotaParser', 'KANBAN', records, w, { tags: tokens.length });
}

/** Summary: แถวต่อ Part (ซ้ำ Part ได้เมื่อต่างจุดส่ง) — Qty = Total Qty ต่อ Part */
function toyotaSummary_(text, ctx) {
  var w = [], flat = pText_(text);
  var pm = pAll_(pToyotaPartRe_(), flat);
  if (!pm.length) return pResult_('ToyotaParser', 'SUMMARY', [], w);

  // รองรับ OCR เพี้ยน เช่น *1G1G YOK1AG6A2559* / 1G YOK1AG6A2559 / 1SYOK1AS6B3950
  var keyM = flat.match(/\b(1[PGST])\s*([A-Z0-9]{8,16})\b/i) ||
             flat.match(/(?:^|[^A-Z0-9])(1[PGST])\s*([A-Z0-9]{8,16})(?:[^A-Z0-9]|$)/i) ||
             flat.match(/\*(1[PGST])[A-Z0-9]*\s*([A-Z0-9]{8,16})\*/i);
  var orderKey = '';
  if (keyM) {
    orderKey = keyM[1].toUpperCase() + ' ' + keyM[2].toUpperCase();
  } else {
    // สำรอง: หา pattern 1P/1S/1G/1T ตามด้วยตัวอักษรยาว
    var loose = flat.match(/(1[PGST])\s*([A-Z]{3,6}[0-9A-Z]{4,12})/i);
    if (loose) orderKey = loose[1].toUpperCase() + ' ' + loose[2].toUpperCase();
  }
  if (!orderKey) w.push('ไม่พบ Key (1P/1S/1G/1T ...)');

  var ords = pToyotaOrders_(flat), order = ords[0] || '';
  if (!order) w.push('ไม่พบ Order No.');
  else if (pUniq_(ords).length > 1) w.push('พบ Order No. มากกว่าหนึ่งค่า (' + pUniq_(ords).join(', ') + ') — ใช้ค่าแรก');

  var dm = flat.match(/20\d{2}(?:[ _]?[0-9OIlSB]){6}(?:[A-Z][0-9O])?\s+\d+\s*\/\s*\d+\s+([A-Z][0-9O]\d{0,1})\b/);
  var dock = dm ? dm[1].toUpperCase().replace(/O/g, '0') : '';
  if (!dock) {
    // ใกล้ Order No. มักมี Dock อยู่ท้ายบรรทัดเดียวกัน (เช่น 2026100201  1/1  G6)
    var ol = pLines_(flat).filter(function (l) { return pToyotaOrders_(l).length; })[0] || '';
    var d2 = ol.match(/\b([A-Z][0-9O]\d{0,1})\s*$/);
    dock = d2 ? d2[1].toUpperCase().replace(/O/g, '0') : '';
  }
  if (!dock) {
    // สำรอง: หา Dock Code เดี่ยว ๆ ที่พบบ่อย (G6 P0 P5 S6 T8 ฯลฯ)
    var d3 = flat.match(/\b([GPS][0-9O]|T[0-9O]|[A-Z][0-9O]\d{0,1})\b/);
    if (d3 && /[A-Z][0-9O]\d{0,1}/.test(d3[1])) dock = d3[1].toUpperCase().replace(/O/g, '0');
  }
  if (!dock) w.push('ไม่พบ Dock');

  // วัน-เวลาถึง: ค่าที่ซ้ำกับตัวย่อ dd/mm/yy hh:mm ถือเป็นเวลาถึง (อีกค่าคือวันพิมพ์)
  var dts = pDateTimes_(flat), arrival = dts[0] || null;
  var short = pAll_(/(\d{1,2})\/(\d{1,2})\/(\d{2})(?!\d)\s+(\d{1,2}):(\d{2})/, flat).map(function (m) {
    return fmtDate_(new Date(2000 + +m[3], +m[2] - 1, +m[1])) + ' ' + pad2_(+m[4]) + ':' + m[5];
  });
  var hit = dts.filter(function (x) { return short.indexOf(pFmtDT_(x)) >= 0; })[0];
  if (hit) arrival = hit;
  else if (dts.length > 1) w.push('พบวัน-เวลามากกว่าหนึ่งค่า ยืนยันเวลาถึงไม่ได้ — ใช้ค่าแรก (' + pFmtDT_(dts[0]) + ')');
  if (!arrival) w.push('ไม่พบวัน-เวลาถึง');

  var dest = pFindDestination_(flat, ctx && ctx.knownDestinations, w);

  // แถวรายการ
  var totalIdx = flat.search(/\bTOTAL\b\s*\d/);
  var rows = [], bad = false;
  pm.forEach(function (m, i) {
    var from = m.index + m[0].length;
    var to = i + 1 < pm.length ? pm[i + 1].index : (totalIdx > from ? totalIdx : flat.length);
    var seg = flat.slice(from, to).replace(/\b[A-Z]{1,3}\.[A-Z]{1,2}\s*-\s*\d+\b/g, ' ');
    var ints = seg.split(/\s+/).filter(function (t) { return /^\d{1,6}$/.test(t); }).map(Number);
    if (ints.length >= 3) { var t3 = ints.slice(-3); rows.push({ part: pNormToyotaPart_(m[0]), qpp: t3[0], boxes: t3[1], total: t3[2] }); }
    else { rows.push(null); bad = true; }
  });
  if (bad) {
    // สำรอง: OCR อ่านเป็นคอลัมน์ — ลองจัดกลุ่มตัวเลขแบบคอลัมน์ แล้วแบบแถว เลือกแบบที่ qpp x boxes = total ทุกแถว
    var lastP = pm[pm.length - 1], tail = flat.slice(lastP.index + lastP[0].length, totalIdx > lastP.index ? totalIdx : flat.length)
      .replace(/\b[A-Z]{1,3}\.[A-Z]{1,2}\s*-\s*\d+\b/g, ' ');
    var all = tail.split(/\s+/).filter(function (t) { return /^\d{1,6}$/.test(t); }).map(Number);
    var n = pm.length, picked = null;
    if (all.length === 3 * n) {
      var colWise = [], rowWise = [], i2;
      for (i2 = 0; i2 < n; i2++) {
        colWise.push({ qpp: all[i2], boxes: all[n + i2], total: all[2 * n + i2] });
        rowWise.push({ qpp: all[3 * i2], boxes: all[3 * i2 + 1], total: all[3 * i2 + 2] });
      }
      var okf = function (L) { return L.every(function (r) { return r.qpp * r.boxes === r.total; }); };
      picked = okf(colWise) ? colWise : (okf(rowWise) ? rowWise : null);
    }
    if (picked) {
      rows = picked.map(function (r, i3) { return { part: pNormToyotaPart_(pm[i3][0]), qpp: r.qpp, boxes: r.boxes, total: r.total }; });
      w.push('อ่านตารางแบบสำรอง (จัดกลุ่มตัวเลขตามคอลัมน์) — ตรวจยอดกับเอกสาร');
    } else {
      w.push('อ่านตัวเลข Qty/Pack, จำนวนกล่อง, Total Qty ของบางแถวไม่ได้');
      rows = rows.filter(Boolean);
    }
  }

  var sumBoxes = rows.reduce(function (a, r) { return a + r.boxes; }, 0);
  var tm = flat.match(/\bTOTAL\s+(\d+)\b/i);
  if (tm && rows.length && Number(tm[1]) !== sumBoxes) w.push('TOTAL บนเอกสาร ' + tm[1] + ' ไม่ตรงกับผลรวมกล่องที่อ่านได้ ' + sumBoxes + ' (อ่านไม่ครบ?)');
  if (!tm) w.push('ไม่พบ TOTAL ท้ายเอกสาร');
  rows.forEach(function (r) {
    if (r.qpp * r.boxes !== r.total) w.push('Part ' + r.part + ': ' + r.qpp + ' x ' + r.boxes + ' ไม่เท่ากับ Total Qty ' + r.total);
  });

  var wt = w.join(' | ');
  var records = rows.map(function (r) {
    return {
      DocType: 'SUMMARY', OrderNo: order, OrderKey: orderKey, PartNo: r.part, PartNorm: normPart_(r.part), Article: '',
      Dock: dock, Plant: '', Destination: dest, DocDate: arrival ? arrival.date : null, DocTime: arrival ? arrival.time : '',
      QtyPerPack: r.qpp, LabelCount: '', BoxCount: r.boxes, Qty: r.total, QtyDelivered: '', BarcodeValue: '', ParseWarnings: wt
    };
  });
  return pResult_('ToyotaParser', 'SUMMARY', records, w);
}

/**
 * PDS หนึ่งไฟล์อาจมีหลายใบ (เช่น PDS-P5: ใบ Dock P0 และใบ Dock P5 ในไฟล์เดียว)
 * แต่ละใบจบด้วยบรรทัด "TOTAL n" → แยกเป็นช่วง แล้วอ่านทีละใบ (Key / Dock / เวลา ของแต่ละใบจึงไม่ปนกัน)
 */
function toyotaSummaryMulti_(text, ctx) {
  var flat = pText_(text), chunks = [], start = 0;
  pAll_(/\bTOTAL\s+\d+/i, flat).forEach(function (m) {
    var e = m.index + m[0].length;
    chunks.push(flat.slice(start, e));
    start = e;
  });
  if (start < flat.length) chunks.push(flat.slice(start));
  chunks = chunks.filter(function (c) { return pAll_(pToyotaPartRe_(), c).length > 0; });
  if (chunks.length <= 1) return toyotaSummary_(text, ctx);
  var records = [], warnings = [];
  chunks.forEach(function (c, i) {
    var r = toyotaSummary_(c, ctx);
    records = records.concat(r.records);
    r.warnings.forEach(function (x) { warnings.push('ใบที่ ' + (i + 1) + ': ' + x); });
  });
  return pResult_('ToyotaParser', 'SUMMARY', records, warnings, { sections: chunks.length });
}

var ToyotaParser = {
  name: 'ToyotaParser',
  detect: toyotaDetect_,
  parse: function (text, ctx) {
    var flat = pText_(text);
    var t = toyotaDetect_(flat);
    // ชื่อไฟล์ KB- / PDS- ช่วยเมื่อ OCR คลุมเครือ
    var fn = String(ctx && ctx.fileName || '').toUpperCase();
    if (fn) {
      if (/(^|[^A-Z])KB[-_\s]|KANBAN/.test(fn) && t !== 'SUMMARY') t = 'KANBAN';
      else if (/(^|[^A-Z])PDS[-_\s]|PART\s*DELIVERY/.test(fn) && t !== 'KANBAN') t = 'SUMMARY';
    }
    if (t === 'KANBAN') return toyotaKanban_(text, ctx);
    if (t === 'SUMMARY') return toyotaSummaryMulti_(text, ctx);
    return pResult_(this.name, '', [], ['ไม่พบรูปแบบ Kanban (KB) หรือ Part Delivery Summary (PDS) ของ Toyota']);
  }
};

// =====================================================================
// Isuzu (Delivery Note)
// =====================================================================

function isuzuParsePage_(chunk, warnings, pageLabel) {
  var w = [], lines = pLines_(chunk), flat = lines.join('\n');

  var dd = flat.match(/ue\s*Date\s*[:\-]?\s*(\d{1,2}\s*\/\s*\d{1,2}\s*\/\s*\d{4})/i);
  var date = dd ? parseDate_(dd[1].replace(/\s/g, '')) : null;
  if (!date) w.push('ไม่พบ Due Date');
  var ht = flat.match(/ue\s*Time\s*[:\-]?\s*(\d{1,2})\s*[:.]\s*(\d{2})/i);
  var headTime = ht ? pad2_(+ht[1]) + ':' + ht[2] : '';
  var dk = flat.match(/\bDock\b\s*[:\-]?\s*([A-Z0-9]{1,4})\b/i);
  var dock = dk && ['DUE', 'ITEM', 'PART', 'ORD'].indexOf(dk[1].toUpperCase()) < 0 ? dk[1].toUpperCase() : '';
  if (!dock) { var dk2 = flat.match(/\b([A-Z0-9]{1,4})\s+DIRECT\s*DELIVERY\b/i); if (dk2 && ['DUE', 'ITEM', 'PART', 'ORD'].indexOf(dk2[1].toUpperCase()) < 0) dock = dk2[1].toUpperCase(); }
  if (!dock) w.push('ไม่พบ Dock');
  var plant = (flat.match(/Plant\s*[:\-]?\s*([A-Z0-9]{3,10})\b/i) || [])[1] || '';
  var bar = (flat.match(/\bT\d{9}\b/) || [])[0] || '';

  // ---- ตัดเฉพาะส่วนตารางรายการ (หลังหัวคอลัมน์ Receive (Pcs.) จนถึงบรรทัดรวม) ----
  // ข้อความอาจมาแบบทั้งแถวอยู่บรรทัดเดียว หรือแบบแต่ละช่องคนละบรรทัด (Drive) -> อ่านเป็นลำดับโทเคนทั้งสองแบบ
  // ช่อง Remark (เช่น "PRQR STICKER 7553146440 = 75 PCS.") อยู่ก่อนหัวตาราง จึงไม่ถูกเข้าใจผิดเป็น Part
  var rcv = pAll_(/Receive\s*\(?\s*Pcs\.?\s*\)?/i, flat), start = 0;
  if (rcv.length) start = rcv[rcv.length - 1].index + rcv[rcv.length - 1][0].length;
  else { var po = flat.search(/Order\s*No/i); if (po >= 0) start = po; }
  var region = flat.slice(start);
  var te = region.search(/รวมทั้งหมด|\bTotal\b/);
  if (te >= 0) region = region.slice(0, te);

  function tokensOf_(s) {
    return s.split(/\s+/).filter(function (t) { return t !== '' && t.indexOf('*') < 0; }); // ตัดบาร์โค้ด *ORDER*
  }
  var ORD_RE = /^([A-Z]{2,5})([0-9OIlSB]{5,9})$/;   // รองรับเลข Order แบบ Random เช่น EFTDT04525 (ตัวอักษร 5 + เลข 5) นอกเหนือจาก EDTD225789
  function orderIdx_(tk) {
    var a = [];
    tk.forEach(function (t, i) {
      var m = t.match(ORD_RE);
      if (m && /[0-9]/.test(m[2]) && !/^[A-Z]+$/.test(t)) a.push(i);
    });
    return a;
  }
  var tk = tokensOf_(region), oi = orderIdx_(tk);
  if (!oi.length) { tk = tokensOf_(flat.replace(/^.*Remark.*$/gim, '')); oi = orderIdx_(tk); }

  var isPart = function (t) { return /^\d{10}$/.test(t || ''); };
  var meta = oi.map(function (o, k) {
    var nextO = k + 1 < oi.length ? oi[k + 1] : tk.length, part = '', pIdx = -1, before = false;
    if (isPart(tk[o - 1]) && (k === 0 || o - 1 > oi[k - 1])) { part = tk[o - 1]; pIdx = o - 1; before = true; }
    else {
      for (var j = o + 1; j < nextO; j++) if (isPart(tk[j])) { part = tk[j]; pIdx = j; break; }
    }
    return { o: o, nextO: nextO, part: part, pIdx: pIdx, before: before };
  });

  var rows = [];
  meta.forEach(function (m, k) {
    var m2 = ORD_RE.exec(tk[m.o]), order = m2[1] + pFixDigits_(m2[2]);
    var end = m.nextO;
    if (k + 1 < meta.length && meta[k + 1].before) end = meta[k + 1].pIdx;
    var seg = tk.slice(m.o + 1, end).filter(function (t, i) { return !(m.pIdx > m.o && m.o + 1 + i === m.pIdx); });
    var ti = -1;
    seg.forEach(function (t, i) { if (ti < 0 && /^\d{1,2}[:.]\d{2}$/.test(t)) ti = i; });
    var time = '';
    if (ti >= 0) { var tp = seg[ti].split(/[:.]/); time = pad2_(+tp[0]) + ':' + tp[1]; }
    var ints = seg.slice(ti >= 0 ? ti + 1 : 0).filter(function (t) { return /^\d{1,6}$/.test(t); }).map(Number);
    rows.push({ order: order, part: m.part, time: time, ints: ints });
  });

  var tot = flat.match(/\bTotal\b\s+(\d+)\s+(\d+)\s+(\d+)/i);
  var records = [], seen = {};
  rows.forEach(function (r) {
    var key = r.order + '|' + r.part;
    if (seen[key]) return; seen[key] = 1;
    var rw = [];
    var packQty = '', ord = '', del = '';
    if (r.ints.length >= 3) { packQty = r.ints[0]; ord = r.ints[1]; del = r.ints[2]; }
    else if (rows.length === 1 && tot) { packQty = Number(tot[1]); ord = Number(tot[2]); del = Number(tot[3]); rw.push('ใช้ตัวเลขจากบรรทัดรวม (Total) เพราะอ่านแถวไม่ครบ'); }
    else rw.push('อ่านจำนวน Order/Delivery Pcs. ของแถวนี้ไม่ได้');
    if (!r.part) rw.push('ไม่พบ Part No.');
    var time = r.time || headTime;
    if (!time) rw.push('ไม่พบ Due Time');
    else if (headTime && r.time && headTime !== r.time) rw.push('Due Time หัวเอกสาร ' + headTime + ' ไม่ตรงกับในแถว ' + r.time);
    if (ord !== '' && del !== '' && ord !== del) rw.push('Order Pcs. ' + ord + ' ไม่เท่ากับ Delivery Pcs. ' + del);
    rw.forEach(function (x) { w.push(r.order + ': ' + x); });
    records.push({
      DocType: 'DELIVERY_NOTE', OrderNo: r.order, OrderKey: '', PartNo: r.part, PartNorm: normPart_(r.part), Article: '',
      Dock: dock, Plant: plant, Destination: '', DocDate: date, DocTime: time, QtyPerPack: '', LabelCount: '',
      BoxCount: packQty, Qty: ord, QtyDelivered: del, BarcodeValue: bar, ParseWarnings: ''
    });
  });
  if (!records.length) w.push('ไม่พบรายการสินค้าในตาราง (ดูหัวคอลัมน์ Part No. / Order No.) — ภาพอาจเบลอหรือไม่ใช่ Delivery Note');

  // ตรวจไขว้กับบรรทัดรวม
  if (tot && records.length) {
    var so = records.reduce(function (a, r) { return a + (Number(r.Qty) || 0); }, 0);
    if (so !== Number(tot[2])) w.push('ผลรวม Order Pcs. ที่อ่านได้ ' + so + ' ไม่ตรงกับ Total ' + tot[2] + ' (อ่านไม่ครบ?)');
  }
  var wt = w.join(' | ');
  records.forEach(function (r) { r.ParseWarnings = wt; });
  w.forEach(function (x) { warnings.push((pageLabel ? pageLabel + ': ' : '') + x); });
  return records;
}

// ---------- Isuzu PART TAG (Random / ปกติ) ----------
// ป้าย PART TAG ใช้แทน Delivery Note ได้สำหรับ Order แบบ Random (เช่น EFTDT04525) — 1 ป้ายต่อ 1 กล่อง/Order
// Order Qty = จำนวนทั้ง Order (ป้ายหลายใบของ Order เดียวกันระบุเท่ากัน ไม่ต้องบวกซ้ำ)

function isuzuTagFields_(chunk) {
  var c = chunk.replace(/Filename\s*:\s*\S+/gi, ' ');
  var om = pAll_(/\b([A-Z]{2,5}\d{5,8})\b/, c);
  var pm = pAll_(/\*(\d{10})\*/, c);
  var c2 = c.replace(/PART\s*TAG\s*(?:\(RANDOM\))?\s*\d{2}\/\d{2}\/\d{2}/gi, ' ');
  var dm = pAll_(/\b(\d{2})\/(\d{2})\/(\d{2})\b/, c2);
  // ข้อความบางแบบไม่มีวันที่พิมพ์ติดกับคำว่า PART TAG → ได้วันที่ 2 เท่าของจำนวน Order: ตัดวันที่พิมพ์ (ค่าที่เก่าที่สุด) ออก เหลือ Due-Date
  if (dm.length && dm.length === om.length * 2) {
    var key = function (m) { return m[3] + m[2] + m[1]; };
    var minK = dm.map(key).sort()[0];
    var rest = dm.filter(function (m) { return key(m) !== minK; });
    if (rest.length === om.length) dm = rest;
  }
  var tm = pAll_(/\b(\d{1,2}):(\d{2})\b/, c2);
  var qm = c.match(/Order\s*Qty[^\d]{0,40}?\b(\d{1,6})\b/i);
  return { orders: om, parts: pm, dates: dm, times: tm, qty: qm ? Number(qm[1]) : '' };
}

function isuzuTagRecord_(order, part, dm, tm, qty, dock) {
  var date = dm ? parseDate_(dm[1] + '/' + dm[2] + '/20' + dm[3]) : null;
  var time = tm ? pad2_(+tm[1]) + ':' + tm[2] : '';
  return {
    DocType: 'PART_TAG', OrderNo: order, OrderKey: '', PartNo: part, PartNorm: normPart_(part), Article: '', Dock: dock || '', Plant: '',
    Destination: '', DocDate: date, DocTime: time, QtyPerPack: '', LabelCount: 1, BoxCount: '', Qty: qty, QtyDelivered: qty,
    BarcodeValue: '', ParseWarnings: ''
  };
}

function isuzuPartTags_(text, w) {
  var t = pText_(text);
  var dock = (t.match(/YOKOHAMA\s+TIRE\s+SALES\s+([A-Z]{2})\b/) || [])[1] || '';
  var chunks = pSplitBy_(t, /PART\s*TAG/i, false).filter(function (c) { return /Order\s*No/i.test(c) || /\*\d{10}\*/.test(c); });
  var recs = [], clean = chunks.length > 0;
  chunks.forEach(function (c) {
    var f = isuzuTagFields_(c);
    if (f.orders.length !== 1 || f.parts.length !== 1 || f.dates.length !== 1 || f.times.length !== 1 || f.qty === '') { clean = false; return; }
    recs.push(isuzuTagRecord_(f.orders[0][1], f.parts[0][1], f.dates[0], f.times[0], f.qty, dock));
  });
  if (clean && recs.length) return recs;
  // ป้ายสองคอลัมน์ข้อความสลับกัน: ไม่เดาจับคู่ (ลำดับ Order/Part/เวลาไม่รับประกันตรงกัน → เสี่ยงได้ข้อมูลผิดแบบเงียบ ๆ)
  if (recs.length) w.push('PART TAG: อ่านได้บางใบ (' + recs.length + ' จาก ' + chunks.length + ') — ตรวจภาพ/อัปโหลดใหม่');
  else w.push('PART TAG: อ่าน Order/Part/จำนวน/วัน-เวลา ไม่ครบ หรือข้อความของป้ายสองคอลัมน์สลับกัน — ไม่เดาข้อมูล ให้ใช้ Delivery Note หรือสแกนป้ายใหม่ทีละใบ');
  return recs;
}

var IsuzuParser = {
  name: 'IsuzuParser',
  detect: function (text) { return /DELIVERY\s*NOTE/i.test(text) || (!/PART\s*TAG/i.test(text) && /Due\s*Date/i.test(text) && /Order\s*No/i.test(text)); },
  parse: function (text) {
    var warnings = [], records = [];
    // ป้าย PART TAG (ไม่มีคำว่า DELIVERY NOTE): อ่านเป็นเอกสารชนิด PART_TAG (ใช้แทน Delivery Note ของ Order แบบ Random ได้)
    if (!/DELIVERY\s*NOTE/i.test(text) && /PART\s*TAG/i.test(text)) {
      var tw = [], tr = isuzuPartTags_(text, tw);
      return pResult_(this.name, 'PART_TAG', tr, tw);
    }
    var pages = pSplitBy_(pText_(text), /DELIVERY\s*NOTE/i, true);
    pages.forEach(function (chunk, i) {
      records = records.concat(isuzuParsePage_(chunk, warnings, pages.length > 1 ? 'ใบที่ ' + (i + 1) : ''));
    });
    return pResult_(this.name, 'DELIVERY_NOTE', records, warnings);
  }
};

// =====================================================================
// Mitsubishi (Label + Part Delivery Summary)
// =====================================================================

/**
 * DEL ORDER ของ Mitsubishi:
 *  - แบบเก่าขึ้นต้นตัวเลข: 91M6D01203
 *  - แบบใหม่ขึ้นต้นตัวอักษร: C2M6D43961 / C2M6F43996
 */
function mitsuFixOrder_(s) {
  s = String(s || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (s.length < 8 || s.length > 12) return s;
  if (s.length === 10) {
    var chars = s.split('');
    [1, 3, 5, 6, 7, 8, 9].forEach(function (i) { chars[i] = pFixDigits_(chars[i]); });
    if (/^\d/.test(chars[0])) chars[0] = pFixDigits_(chars[0]);
    s = chars.join('');
  }
  return s;
}

/** Part No. Mitsubishi: 40312A020P, 40312A020PX, 4250D369XV
 * บังคับมีตัวอักษรท้ายอย่างน้อย 1 ตัว เพื่อไม่ให้จับ 00210Y112 (qty+vendor) ผิด
 */
function mitsuPartRe_() {
  return /\b(\d{4,6}\s*[A-Z]\s*\d{2,4}\s*[A-Z]{1,4})\b/g;
}
/** ทำความสะอาด + ตรวจว่าเป็น Part จริง (ไม่ใช่ qty+Y112) */
function mitsuCleanPart_(s) {
  var p = String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!p) return '';
  // ต้องเป็นรูปแบบหลัก+ตัวอักษร+หลัก+ตัวอักษรท้าย และไม่ขึ้นต้นด้วย 0
  if (!/^\d{4,6}[A-Z]\d{2,4}[A-Z]{1,4}$/.test(p)) return '';
  if (/^0/.test(p)) return '';
  if (/Y\d{3}$/.test(p) && !/[A-XZ]/.test(p.replace(/Y\d{3}$/, ''))) return '';
  return p;
}

function mitsuExtractOrder_(chunk) {
  var om = chunk.match(/\b([0-9A-Z]{8,12})\s*[-–—]\s*(\d{2,3})\s*[-–—]\s*(\d{3,6})\b/);
  if (om) return { order: mitsuFixOrder_(om[1]), qty: Number(om[3]), raw: om[0] };
  om = chunk.match(/\b([0-9A-Z]{8,12})[-–—](\d{2,3})[-–—](\d{3,6})\b/);
  if (om) return { order: mitsuFixOrder_(om[1]), qty: Number(om[3]), raw: om[0] };
  var o2 = chunk.match(/DEL\.?\s*ORDER\s*[:\-]?\s*([0-9A-Z]{8,12})\b/i);
  if (o2) return { order: mitsuFixOrder_(o2[1]), qty: null, raw: o2[1] };
  var o3 = chunk.match(/\*\s*([0-9A-Z]{8,12})\s*\*/);
  if (o3) return { order: mitsuFixOrder_(o3[1]), qty: null, raw: o3[1] };
  var o4 = chunk.match(/\b([A-Z0-9]\d[A-Z]\d[A-Z]\d{5})\b/);
  if (o4) return { order: mitsuFixOrder_(o4[1]), qty: null, raw: o4[1] };
  return null;
}

function mitsuPlantFromOrder_(order) {
  order = String(order || '');
  if (/^[0-9A-Z]{4}[A-Z]\d{5}$/.test(order)) return order.charAt(4);
  return '';
}

function mitsuLabel_(chunk, w, idx) {
  var lw = [];
  var ex = mitsuExtractOrder_(chunk);
  var order = ex ? ex.order : '';
  var qtyOnOrder = ex && ex.qty != null ? ex.qty : null;
  if (!order) lw.push('ไม่พบ DEL ORDER');

  var pnRaw = (chunk.match(mitsuPartRe_()) || [])[0] || '';
  var pn = mitsuCleanPart_(pnRaw);
  if (!pn) {
    // fallback: ตัวอักษร+ตัวเลขยาวติดกันใกล้ DEL ORDER
    var near = chunk.match(/([0-9]{4,6}[A-Z0-9]{3,8})/);
    if (near) pn = mitsuCleanPart_(near[1]);
  }
  if (!pn) lw.push('ไม่พบ Part No.');

  var dm = chunk.match(/\b(\d{1,2}\s*\/\s*\d{1,2}\s*\/\s*\d{4})\b/);
  var date = dm ? parseDate_(dm[1].replace(/\s/g, '')) : null;
  if (!date) lw.push('ไม่พบ ORIGINAL DATE');

  var flw = (chunk.match(/FLW[\s\S]{0,80}?\b([A-Z]\d{3})\b/) || [])[1] || '';
  if (!flw) flw = (chunk.match(/\b(V\d{3})\b/) || [])[1] || '';
  if (!flw) {
    var vendor = (chunk.match(/VENDOR[\s\S]{0,15}?\b([A-Z]\d{3})\b/) || [])[1];
    var cands = pAll_(/\b[A-Z]\d{3}\b/, chunk).map(function (m) { return m[0]; }).filter(function (c) { return c !== vendor; });
    if (cands.length === 1) flw = cands[0];
  }
  if (!flw) lw.push('ไม่พบ FLW (Dock)');

  var plant = (chunk.match(/PLANT[\s\S]{0,40}?\b([A-Z])\b(?!\s*\/)/) || [])[1] || '';
  if (!plant) plant = mitsuPlantFromOrder_(order);
  if (!plant) lw.push('ไม่พบ PLANT');

  var qtyM = chunk.match(/TOTAL\s*QTY\.?([\s\S]{0,120})/);
  var qs = qtyM ? pAll_(/\b\d{1,6}\b/, qtyM[1]).map(function (m) { return Number(m[0]); }) : [];
  var total = qs.length ? qs[0] : (qtyOnOrder !== null ? qtyOnOrder : '');
  var del = qs.length > 1 ? qs[1] : total;
  if (total === '') lw.push('ไม่พบ TOTAL QTY');
  if (qtyOnOrder !== null && total !== '' && qtyOnOrder !== total) lw.push('TOTAL QTY ' + total + ' ไม่ตรงกับยอดท้ายเลข DEL ORDER ' + qtyOnOrder);

  lw.forEach(function (x) { w.push('ป้ายที่ ' + idx + (order ? ' (' + order + ')' : '') + ': ' + x); });
  return {
    DocType: 'LABEL', OrderNo: order, OrderKey: '', PartNo: pn, PartNorm: normPart_(pn), Article: '', Dock: flw, Plant: plant,
    Destination: '', DocDate: date, DocTime: '', QtyPerPack: '', LabelCount: 1, BoxCount: '', Qty: total, QtyDelivered: del,
    BarcodeValue: '', ParseWarnings: lw.join(' | ')
  };
}

function mitsuLabelsGlobal_(t, w) {
  var oms = pAll_(/\b([0-9A-Z]{8,12})\s*[-–—]\s*(\d{2,3})\s*[-–—]\s*(\d{3,6})\b/, t);
  if (!oms.length) oms = pAll_(/\b([0-9A-Z]{8,12})[-–—](\d{2,3})[-–—](\d{3,6})\b/, t);
  var pms = pAll_(mitsuPartRe_(), t).map(function (m) {
    return { raw: m[0], part: mitsuCleanPart_(m[0]), index: m.index };
  }).filter(function (x) {
    return !!x.part && x.part.length >= 7;
  });
  // ตัด Part ที่ซ้ำตำแหน่งใกล้กัน (OCR อ่านซ้ำ)
  var seenP = {}, pms2 = [];
  pms.forEach(function (x) {
    if (seenP[x.part]) return;
    seenP[x.part] = 1;
    pms2.push(x);
  });
  pms = pms2;
  var n = oms.length;
  if (!n) return null;

  // จับคู่: ถ้าจำนวนเท่ากันใช้ลำดับ; ถ้าไม่เท่า จับ Part ใกล้ตำแหน่ง Order ที่สุด
  var pairs = [];
  if (pms.length === n) {
    for (var i = 0; i < n; i++) pairs.push({ om: oms[i], part: pms[i].part });
  } else if (pms.length > 0) {
    var used = {};
    for (var i = 0; i < n; i++) {
      var oi = oms[i].index;
      var best = -1, bestDist = 1e15;
      for (var j = 0; j < pms.length; j++) {
        if (used[j]) continue;
        // ป้ายจริง: Part อยู่เหนือ Order → ชอบตำแหน่งก่อน Order, ระยะใกล้
        var d = pms[j].index <= oi ? (oi - pms[j].index) : (pms[j].index - oi + 5000);
        if (d < bestDist) { bestDist = d; best = j; }
      }
      if (best >= 0) {
        used[best] = 1;
        pairs.push({ om: oms[i], part: pms[best].part });
      } else {
        pairs.push({ om: oms[i], part: '' });
      }
    }
  } else {
    return null;
  }

  var dates = pAll_(/\b(\d{1,2}\s*\/\s*\d{1,2}\s*\/\s*\d{4})\b/, t).map(function (m) { return m[1].replace(/\s/g, ''); });
  var flws = pAll_(/\bV\d{3}\b/, t).map(function (m) { return m[0]; });
  dates = pAlign_(dates, pairs.length, 'ORIGINAL DATE', w);
  flws = pAlign_(flws, pairs.length, 'FLW (Dock)', w);
  var out = [];
  for (var i = 0; i < pairs.length; i++) {
    var order = mitsuFixOrder_(pairs[i].om[1]), qty = Number(pairs[i].om[3]), part = pairs[i].part;
    var date = dates[i] ? parseDate_(dates[i]) : null;
    var lw = [];
    if (!date) lw.push('ไม่พบ ORIGINAL DATE');
    if (!flws[i]) lw.push('ไม่พบ FLW (Dock)');
    if (!part) lw.push('ไม่พบ Part No.');
    lw.forEach(function (x) { w.push('ป้ายที่ ' + (i + 1) + ' (' + order + '): ' + x); });
    var pl = mitsuPlantFromOrder_(order);
    out.push({
      DocType: 'LABEL', OrderNo: order, OrderKey: '', PartNo: part, PartNorm: normPart_(part), Article: '', Dock: flws[i] || '', Plant: pl,
      Destination: '', DocDate: date, DocTime: '', QtyPerPack: '', LabelCount: 1, BoxCount: '', Qty: qty, QtyDelivered: qty,
      BarcodeValue: '', ParseWarnings: lw.join(' | ')
    });
  }
  return out.length ? out : null;
}

function mitsuSummary_(text) {
  var w = [], flat = pText_(text);
  var dm = flat.match(/ORIGINAL\s*DEL\.?\s*DATE[\s\S]{0,120}?(\d{1,2}\s*\/\s*\d{1,2}\s*\/\s*\d{4})/i) ||
    flat.match(/(\d{1,2}\s*\/\s*\d{1,2}\s*\/\s*\d{4})/);
  var date = dm ? parseDate_(dm[1].replace(/\s/g, '')) : null;
  if (!date) w.push('ไม่พบ ORIGINAL DEL. DATE');
  var barcode = (flat.match(/\*\s*(Y[0-9A-Z]{10,20})\s*\*/) || [])[1] || '';

  var pm = pAll_(mitsuPartRe_(), flat);
  var totIdx = flat.search(/^\s*TOTAL\s+\d/m);
  var rows = [];
  pm.forEach(function (m, i) {
    var from = m.index + m[0].length;
    var to = i + 1 < pm.length ? pm[i + 1].index : (totIdx > from ? totIdx : flat.length);
    var seg = flat.slice(from, to);
    var om = seg.match(/\*\s*([0-9A-Z]{8,12})\s*\*/) ||
      seg.match(/\b([A-Z0-9]\d[A-Z]\d[A-Z]\d{5})\b/) ||
      seg.match(/\b(\d{2}[A-Z]\d[A-Z]\d{5})\b/);
    var fm = seg.match(/\b([A-Z]\d{3})\s+(\d{1,4})\s+(\d{1,4})\s+(\d{1,6})\b/);
    var r = { part: mitsuCleanPart_(m[0]), order: om ? mitsuFixOrder_(om[1]) : '', fp: '', qpp: '', boxes: '', total: '' };
    if (fm) { r.fp = fm[1]; r.qpp = Number(fm[2]); r.boxes = Number(fm[3]); r.total = Number(fm[4]); }
    else w.push('Part ' + m[0] + ': อ่าน FP / Qty/Pack / จำนวนกล่อง / Total Qty ไม่ได้');
    if (!r.order) w.push('Part ' + m[0] + ': ไม่พบ Delivery Order No.');
    if (fm && r.qpp * r.boxes < r.total - r.qpp) w.push('Part ' + m[0] + ': Qty/Pack x กล่อง น้อยกว่า Total Qty มากผิดปกติ');
    rows.push(r);
  });

  var tm = flat.match(/^\s*TOTAL\s+(\d+)\s+(\d+)\s*$/m);
  if (!tm) w.push('ไม่พบบรรทัด TOTAL ท้ายตาราง');
  else if (rows.length) {
    var sq = rows.reduce(function (a, r) { return a + (Number(r.total) || 0); }, 0);
    var sb = rows.reduce(function (a, r) { return a + (Number(r.boxes) || 0); }, 0);
    if (sq !== Number(tm[2])) w.push('ผลรวม Total Qty ที่อ่านได้ ' + sq + ' ไม่ตรงกับ TOTAL ' + tm[2] + ' (อ่านไม่ครบ?)');
    if (sb !== Number(tm[1])) w.push('ผลรวมจำนวนกล่องที่อ่านได้ ' + sb + ' ไม่ตรงกับ TOTAL ' + tm[1]);
  }
  var wt = w.join(' | ');
  var records = rows.map(function (r) {
    return {
      DocType: 'PART_DELIVERY_SUMMARY', OrderNo: r.order, OrderKey: '', PartNo: r.part, PartNorm: normPart_(r.part), Article: '',
      Dock: r.fp, Plant: '', Destination: '', DocDate: date, DocTime: '', QtyPerPack: r.qpp, LabelCount: '', BoxCount: r.boxes,
      Qty: r.total, QtyDelivered: '', BarcodeValue: barcode, ParseWarnings: wt
    };
  });
  return pResult_('MitsubishiParser', 'PART_DELIVERY_SUMMARY', records, w);
}

var MitsubishiParser = {
  name: 'MitsubishiParser',
  detect: function (text) {
    if (/PART\s*DELIVERY\s*SUMMARY/i.test(text)) return 'PART_DELIVERY_SUMMARY';
    if (/DEL\.?\s*ORDER/i.test(text) || (/ORIGINAL\s*DATE/i.test(text) && /FLW/i.test(text))) return 'LABEL';
    if (/\b[0-9A-Z]{8,12}\s*[-–—]\s*\d{2,3}\s*[-–—]\s*\d{3,6}\b/.test(text) && /YOKOHAMA|MITSUBISHI|V\d{3}/i.test(text)) return 'LABEL';
    return null;
  },
  parse: function (text) {
    var t = pText_(text), type = this.detect(t);
    if (type === 'PART_DELIVERY_SUMMARY') return mitsuSummary_(t);
    if (type !== 'LABEL') return pResult_(this.name, '', [], ['ไม่พบรูปแบบ Label หรือ Part Delivery Summary ของ Mitsubishi']);
    var w = [];
    var records = mitsuLabelsGlobal_(t, w);
    if (!records || !records.length) {
      records = [];
      var chunks = pSplitBy_(t, /MITSUBISHI\s+MOTORS/i, false);
      if (chunks.length <= 1) chunks = pSplitBy_(t, mitsuPartRe_(), true);
      chunks.forEach(function (c) {
        if (!/DEL\.?\s*ORDER|ORIGINAL\s*DATE|FLW|[-–—]\d{2,3}[-–—]\d{3,6}/i.test(c) && !mitsuExtractOrder_(c)) return;
        records.push(mitsuLabel_(c, w, records.length + 1));
      });
    }
    records = records.filter(function (r) { return r.OrderNo || r.PartNo; });
    if (!records.length) w.push('อ่านป้าย Mitsubishi ไม่ได้ — ลองอัปโหลดไฟล์ใหม่หรือถ่ายภาพให้คมชัดขึ้น');
    return pResult_(this.name, 'LABEL', records, w, { labels: records.length });
  }
};

// Nissan (Delivery Note + Label)
//   Delivery Note : 1 หน้ามี 2 สำเนาเรียงข้างกัน -> ตัดแถวซ้ำด้วย RAN|Part
//   Label         : 1 ใบต่อ 1 กล่อง; จำนวนต่อ Part = SNP x จำนวนป้ายที่พบ
//   OrderNo       : = RAN No (เช่น 6UNI465) ทั้ง Delivery Note และ Label; OrderKey = Delivery Note No
//                   (Plan: splitOrderKey_ แยก "6WH1016UNI46500 6UNI465" เป็น OrderNo=RAN, OrderKey=เลขใบส่ง)
// =====================================================================

function nisDateTime_(s) {
  var m = String(s || '').match(/(\d{2})\/(\d{2})\/(\d{2})[ \t]+(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return { date: '20' + m[1] + '-' + m[2] + '-' + m[3], time: ('0' + m[4]).slice(-2) + ':' + m[5] };
}

function nisCommon_(t) {
  var dm = t.match(/Delivery\s*date\s*:?\s*(\d{2}\/\d{2}\/\d{2}[ \t]+\d{1,2}:\d{2})/i), dt = dm ? nisDateTime_(dm[1]) : null;
  if (!dt) { var all = pAll_(/\d{2}\/\d{2}\/\d{2}[ \t]+\d{1,2}:\d{2}/, t); if (all.length) dt = nisDateTime_(all[all.length - 1][0]); }
  var dk = t.match(/\b(WH\d)\b/);
  return { dt: dt, dock: dk ? dk[1] : '' };
}

function nissanDeliveryNote_(t) {
  var w = [], recs = [], c = nisCommon_(t);
  var bar = t.match(/\*([0-9A-Z]{10,20})\*/);
  var dnm = t.match(/Delivery\s*Note\s*No\.?\s*:?\s*([0-9A-Z]{10,20})\b/i);
  var dn = bar ? bar[1] : (dnm ? dnm[1] : '');
  if (!dn) w.push('ไม่พบ Delivery Note No.');
  var dep = t.match(/Depot\s*:?\s*([A-Z0-9]{2})\b/), depot = dep ? dep[1] : '';
  var seen = {};
  pAll_(/([0-9A-Z]{5}-[0-9A-Z]{5})\s+([0-9A-Z]{4,6})\s+([0-9A-Z]{6,8})\s+([A-Z]{1,3})\s+(\d+)\s+(\d+)\s+(\d+)/, t).forEach(function (m) {
    var part = m[1], ran = m[3], qty = Number(m[5]), snp = Number(m[6]), box = Number(m[7]), k = ran + '|' + part;
    if (seen[k]) return; seen[k] = 1;
    if (snp && qty !== snp * box) w.push(ran + ': QTY ' + qty + ' ไม่เท่ากับ SNP ' + snp + ' x BOX ' + box);
    recs.push({
      DocType: 'DELIVERY_NOTE', OrderNo: ran, OrderKey: dn, PartNo: part, PartNorm: normPart_(part), Article: '',
      Dock: c.dock, Plant: '', Destination: depot, DocDate: c.dt ? c.dt.date : null, DocTime: c.dt ? c.dt.time : '',
      QtyPerPack: snp, LabelCount: '', BoxCount: box, Qty: qty, QtyDelivered: qty, BarcodeValue: dn, ParseWarnings: ''
    });
  });
  if (!recs.length) w.push('ไม่พบรายการสินค้าในตาราง (Parts Number / RAN No / QTY)');
  if (!c.dt) w.push('ไม่พบ Delivery date');
  var bt = t.match(/Box\s*Total\s*:?\s*(\d+)/i) || t.match(/\bWH\d\s*\n?\s*(\d{1,3})\s*\n/);
  if (bt && recs.length) {
    var sb = recs.reduce(function (a, r) { return a + r.BoxCount; }, 0);
    if (Number(bt[1]) !== sb) w.push('Box Total ' + bt[1] + ' ไม่เท่ากับผลรวมกล่อง ' + sb);
  }
  return pResult_('NissanParser', 'DELIVERY_NOTE', recs, w);
}

function nissanLabels_(t) {
  var w = [], c = nisCommon_(t), starts = pAll_(/\*P[0-9A-Z]+_*\*/, t).map(function (m) { return m.index; });
  var groups = {}, order = [];
  starts.forEach(function (st, i) {
    var ch = t.slice(st, i + 1 < starts.length ? starts[i + 1] : t.length);
    var pb = ch.match(/^\*P([0-9A-Z]+?)_*\*/), pn = ch.match(/\b([0-9A-Z]{5}-[0-9A-Z]{5})\b/);
    var snp = ch.match(/\*Q_*(\d+)_*\*/), ser = ch.match(/\b(\d)-([0-9A-Z]{7})-(\d{2})\b/);
    var lq = ch.match(/(?:^|[^\d\/])(\d{1,3})\/\s*(\d{1,3})\b(?!\/)/);
    var dt = nisDateTime_(ch) || c.dt, dk = ch.match(/\b(WH\d)\b/);
    if (!ser) { w.push('ป้ายที่ ' + (i + 1) + ': อ่าน Serial No. ไม่ได้'); return; }
    var ran = ser[2], part = pn ? pn[1] : '', norm = pb ? pb[1] : normPart_(part), k = ran + '|' + norm;
    var g = groups[k];
    if (!g) { g = groups[k] = { ran: ran, part: part, norm: norm, snp: snp ? Number(snp[1]) : '', seq: {}, total: lq ? Number(lq[2]) : '', dt: dt, dock: dk ? dk[1] : c.dock }; order.push(k); }
    if (g.seq[ser[3]]) { w.push(ran + ': Serial ' + ser[0] + ' ซ้ำ (สแกนซ้ำหรือป้ายซ้ำ)'); return; }
    g.seq[ser[3]] = 1;
    if (snp && g.snp !== '' && Number(snp[1]) !== g.snp) w.push(ran + ': SNP ในป้ายไม่เท่ากัน (' + g.snp + ' / ' + snp[1] + ')');
  });
  var recs = order.map(function (k) {
    var g = groups[k], n = Object.keys(g.seq).length;
    if (g.total !== '' && n !== g.total) w.push(g.ran + ' ' + g.part + ': พบป้าย ' + n + ' ใบ แต่ระบุทั้งหมด ' + g.total + ' ใบ');
    if (g.snp === '') w.push(g.ran + ' ' + g.part + ': อ่าน SNP ไม่ได้');
    return {
      DocType: 'NISSAN_LABEL', OrderNo: g.ran, OrderKey: g.ran, PartNo: g.part, PartNorm: g.norm, Article: '',
      Dock: g.dock, Plant: '', Destination: '', DocDate: g.dt ? g.dt.date : null, DocTime: g.dt ? g.dt.time : '',
      QtyPerPack: g.snp, LabelCount: n, BoxCount: n, Qty: g.snp === '' ? '' : g.snp * n, QtyDelivered: '', BarcodeValue: '', ParseWarnings: ''
    };
  });
  if (!recs.length) w.push('ไม่พบป้าย Label (Part Number / Serial No.)');
  return pResult_('NissanParser', 'NISSAN_LABEL', recs, w);
}

var NissanParser = {
  name: 'NissanParser',
  detect: function (text) { return /Delivery\s*Note\s*No/i.test(text) || /Serial\s*No\s*\(S\)/i.test(text); },
  parse: function (text) {
    var t = pText_(text);
    if (!/RAN\s*No/i.test(t) && (/Serial\s*No\s*\(S\)/i.test(t) || /\*Q_*\d+_*\*/.test(t))) return nissanLabels_(t);
    return nissanDeliveryNote_(t);
  }
};

// =====================================================================
// Honda (Delivery Sheet / DeliverySlip)
//   คีย์เทียบ = Order No. + Part No.
//   Dock = "Delivery to" ต่อใบ (ห้ามปนหลายหน้า)
//   Plant = Plan Code
//   ไฟล์หลายหน้า = หลายใบ DELIVERY SHEET แยก parse คนละใบ
//   รองรับ OCR ที่แยกตัวอักษร "D E L I V E R Y S H E E T" และ Order แบบ 20264-70005-39
// =====================================================================

function hondaDate_(s) {
  var m = String(s || '').match(/(\d{2})\/(\d{2})\/(\d{4})/);
  return m ? m[3] + '-' + m[2] + '-' + m[1] : null;
}

/** เตรียมข้อความ Honda: รวมตัวอักษรแยกช่อง + แก้ T0→To */
function hondaNormText_(text) {
  var s = pUnspaceLetters_(pText_(text));
  // Delivery T0 / Loc T0 (OCR อ่าน o เป็น 0)
  s = s.replace(/Delivery\s*T[0O]\s*:/gi, 'Delivery To :');
  s = s.replace(/Loc\s*T[0O]\s*:/gi, 'Loc To :');
  s = s.replace(/\bT[0O]\s*:/g, 'To :');
  return s;
}

/** แยกข้อความเป็นใบ DELIVERY SHEET ละชิ้น */
function hondaSplitSheets_(text) {
  var flat = hondaNormText_(text);
  var chunks = [], re = /DELIVERY\s*SHEET/gi, m, idxs = [];
  while ((m = re.exec(flat)) !== null) idxs.push(m.index);
  if (!idxs.length) {
    // หัวถูก OCR เพี้ยนมาก — ลองแยกด้วย Invoice No. HO…
    var invs = [];
    re = /\bHO\d{8}\b/g;
    while ((m = re.exec(flat)) !== null) invs.push(m.index);
    if (invs.length > 1) {
      for (var i = 0; i < invs.length; i++) {
        var from = i === 0 ? 0 : invs[i];
        var to = i + 1 < invs.length ? invs[i + 1] : flat.length;
        chunks.push(flat.slice(from, to));
      }
      return chunks.filter(function (c) { return /\d{10,}|Order/i.test(c); });
    }
    return [flat];
  }
  for (var j = 0; j < idxs.length; j++) {
    chunks.push(flat.slice(idxs[j], j + 1 < idxs.length ? idxs[j + 1] : flat.length));
  }
  return chunks.filter(function (c) { return /Order\s*No\.|Part\s*No\.|\d{10,}/i.test(c); });
}

function hondaParseSheet_(chunk, sheetIdx, wAll) {
  var flat = chunk.replace(/\s+/g, ' ');
  var w = [], recs = [];
  var inv = (flat.match(/\b(HO\d{8})\b/) || flat.match(/Invoice\s*No\.?\s*:?\s*([A-Z0-9]{6,14})/i) || [])[1] || '';
  // หัวใบ = ส่วนก่อนตารางรายการ (OCR มักอ่านค่าขึ้นมาก่อนป้ายชื่อช่อง จึงหาแบบติดป้ายอย่างเดียวไม่พอ)
  var head = flat.split(/No\.\s*Order\s*No\./i)[0];
  // Dock ต้องมีตัวเลขเสมอ (กันหยิบคำว่า "Plan"); ถ้าค่าไม่ติดป้าย ใช้รหัส R+เลข ตัวแรกในหัวใบ (Delivery to อยู่ก่อน Plan Code)
  var dockM = head.match(/Delivery\s*t[o0]\s*:?\s*((?=[A-Z]*\d)[A-Z0-9]{4,8})\b/i) || head.match(/\b(R\d[A-Z0-9]{2,4})\b/);
  var dock = dockM ? String(dockM[1]).toUpperCase() : '';
  var plM = flat.match(/Plan\s*Code\s*:?\s*([A-Z]{2,6}\d{1,3})\b/i);
  var plant = plM ? String(plM[1]).toUpperCase() : '';
  var od = flat.match(/Ord\.?\s*Date\s*:?\s*(\d{2}\/\d{2}\/\d{4})/i);
  var dates = pAll_(/\d{2}\/\d{2}\/\d{4}/, flat);
  var date = hondaDate_(od ? od[1] : (dates.length ? dates[0][0] : ''));
  var tm = flat.match(/Time\s*:?\s*(\d{1,2}:\d{2})/i);
  if (!tm) {   // ค่าไม่ติดป้าย: ใช้เมื่อหัวใบมีเวลาเพียงค่าเดียว
    var times = pUniq_(head.match(/\b\d{1,2}:\d{2}\b/g) || []);
    if (times.length === 1) tm = [times[0], times[0]];
  }
  var time = tm ? ('0' + tm[1]).slice(-5) : '';
  var tag = 'ใบที่ ' + (sheetIdx + 1);
  if (!inv) w.push(tag + ': ไม่พบ Invoice No.');
  if (!dock) w.push(tag + ': ไม่พบ Delivery to (Dock)');
  if (!date) w.push(tag + ': ไม่พบ Ord. Date');
  if (!time) w.push(tag + ': ไม่พบ Time');

  var hdrRe = /\b(?:No\.|Order\s*No\.|Part\s*No\.|Part\s*Name|Color|Assort|Quantity)\b/gi;
  // Order อาจมีขีดจาก OCR (20264-70005-39) หรือมีตัวอักษรปน (2701101A008140)
  var rowRe = /(?:^|\s)(\d{1,3})\s+(\d[\dA-Z-]{9,21})\s+([0-9A-Z]{5}\s*-\s*[0-9A-Z]{3}(?:\s*-\s*[0-9A-Z]{2,6}){1,3})\s+(.*?)(?=\s+\d{1,3}\s+\d[\dA-Z-]{9,21}\s+[0-9A-Z]{5}\s*-|\s+CHECKER|\s+DEPARTMENT|\s*$)/g;
  var m, seen = {};
  while ((m = rowRe.exec(flat)) !== null) {
    var part = String(m[3]).replace(/\s*-\s*/g, '-').replace(/\s+/g, '').trim().replace(/-$/, '');
    var tail = String(m[4]).replace(hdrRe, ' ').replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
    var nums = tail.match(/\b(\d{1,6})\b/g) || [];
    var qty = nums.length ? Number(nums[nums.length - 1]) : null;
    var ord = String(m[2]).replace(/-/g, '');
    var k = ord + '|' + part;
    if (ord.length < 10 || ord.length > 14) continue;
    if (qty === null || !(qty > 0)) { w.push(tag + ' ' + ord + ': อ่านจำนวน (Quantity) ไม่ได้'); continue; }
    if (seen[k]) { w.push(tag + ' ' + ord + ': พบรายการซ้ำ ' + part); continue; }
    seen[k] = 1;
    recs.push({
      DocType: 'DELIVERY_SLIP', OrderNo: ord, OrderKey: inv, PartNo: part, PartNorm: normPart_(part), Article: '',
      Dock: dock, Plant: plant, Destination: '', DocDate: date, DocTime: time, QtyPerPack: '', LabelCount: '', BoxCount: '',
      Qty: qty, QtyDelivered: qty, BarcodeValue: inv, ParseWarnings: ''
    });
  }
  if (!recs.length) w.push(tag + ': ไม่พบรายการสินค้าในตาราง');
  w.forEach(function (x) { wAll.push(x); });
  return recs;
}

/** ใบกำกับภาษี Honda (Tax Invoice / Onhand): ไม่มีหัว DELIVERY SHEET แต่มีบรรทัด "Plan Code : x , Delivery to : y , Loc to : z" */
function hondaIsInvoice_(s) {
  return !/DELIVERY\s*SHEET/i.test(s) && /\bHO\d{8}\b/.test(s) &&
    /Plan\s*Code\s*:\s*[A-Z0-9]+\s*,\s*Delivery\s*t[o0]\s*:/i.test(s);
}

/**
 * อ่าน Tax Invoice ของ Honda (1 ไฟล์ = 1+ ใบ แยกด้วยบรรทัด "yyyy/MM/dd HOxxxxxxxx")
 *   Dock  = Delivery to, Plant = Plan Code (ใบนี้ไม่มีเวลา -> DocTime ว่าง)
 *   Order อาจสั้นกว่าแผน 1 หลัก — Matcher จับคู่แบบขึ้นต้นเหมือนกัน (mtAlignOrder_)
 */
function hondaParseInvoices_(norm, wAll) {
  var flat = norm.replace(/\s+/g, ' ');
  var idxs = [], re = /\d{4}\/\d{2}\/\d{2}\s+HO\d{8}\b/g, m, chunks = [];
  while ((m = re.exec(flat)) !== null) idxs.push(m.index);
  if (!idxs.length) chunks = [flat];
  else idxs.forEach(function (st, i) { chunks.push(flat.slice(st, i + 1 < idxs.length ? idxs[i + 1] : flat.length)); });

  var recs = [];
  chunks.forEach(function (c, i) {
    var tag = 'Tax Invoice ใบที่ ' + (i + 1), w = [];
    var inv = (c.match(/\b(HO\d{8})\b/) || [])[1] || '';
    var dm = c.match(/(\d{4})\/(\d{2})\/(\d{2})\s+HO\d{8}/);
    var date = dm ? dm[1] + '-' + dm[2] + '-' + dm[3] : null;
    var pm = c.match(/Plan\s*Code\s*:\s*([A-Z0-9]+)\s*,\s*Delivery\s*t[o0]\s*:\s*([A-Z0-9]+)/i);
    var plant = pm ? String(pm[1]).toUpperCase() : '', dock = pm ? String(pm[2]).toUpperCase() : '';
    if (!inv) w.push(tag + ': ไม่พบเลข Invoice');
    if (!date) w.push(tag + ': ไม่พบวันที่');
    if (!dock) w.push(tag + ': ไม่พบ Delivery to (Dock)');

    var rowRe = /(?:^|\s)(\d{1,3})\s+(\d[\dA-Z-]{9,21})\s+([0-9A-Z]{5}\s*-\s*[0-9A-Z]{3}(?:\s*-\s*[0-9A-Z]{2,6}){1,3})\s+(.*?)(?=\s+\d{1,3}\s+\d[\dA-Z-]{9,21}\s+[0-9A-Z]{5}\s*-|\s+\(\s*[A-Z]|\s+Plan\s*Code|\s*$)/g;
    var seen = {}, got = 0, r;
    while ((r = rowRe.exec(c)) !== null) {
      var ord = String(r[2]).replace(/-/g, '');
      var part = String(r[3]).replace(/\s*-\s*/g, '-').replace(/\s+/g, '').replace(/-$/, '');
      var tail = String(r[4]);
      var qm = tail.match(/(?:^|\s)(\d{1,6})\s+\d[\d,]*\.\d{2}\s+\d[\d,]*\.\d{2}\s+\d[\d,]*\.\d{2}/);
      var am = tail.match(/(?:^|\s)([A-Z]\d{4})(?=\s)/);
      var qty = qm ? Number(qm[1]) : null;
      if (ord.length < 10 || ord.length > 14) continue;
      if (!(qty > 0)) { w.push(tag + ' ' + ord + ': อ่านจำนวนไม่ได้'); continue; }
      var k = ord + '|' + part;
      if (seen[k]) { w.push(tag + ' ' + ord + ': พบรายการซ้ำ ' + part); continue; }
      seen[k] = 1; got++;
      recs.push({
        DocType: 'TAX_INVOICE', OrderNo: ord, OrderKey: inv, PartNo: part, PartNorm: normPart_(part), Article: am ? am[1] : '',
        Dock: dock, Plant: plant, Destination: '', DocDate: date, DocTime: '', QtyPerPack: '', LabelCount: '', BoxCount: '',
        Qty: qty, QtyDelivered: qty, BarcodeValue: '', ParseWarnings: ''
      });
    }
    if (!got) w.push(tag + ': ไม่พบรายการสินค้า');
    w.forEach(function (x) { wAll.push(x); });
  });
  return { recs: recs, sheets: chunks.length };
}

var HondaParser = {
  name: 'HondaParser',
  detect: function (text) {
    var s = hondaNormText_(text);
    if (hondaIsInvoice_(s)) return 'TAX_INVOICE';
    if (/DELIVERY\s*SHEET/i.test(s) && /Delivery\s*t[o0]|Plan\s*Code/i.test(s)) return 'DELIVERY_SLIP';
    // หัวถูกแยกตัวอักษรจนยุบไม่หมด แต่มี HO + Part ยาง Honda
    if (/\bHO\d{8}\b/.test(s) && /42751\s*-?\s*T/i.test(s) && /Plan\s*Code|Delivery\s*t[o0]/i.test(s)) return 'DELIVERY_SLIP';
    return null;
  },
  parse: function (text) {
    var raw = String(text || '');
    var normInv = hondaNormText_(raw);
    if (hondaIsInvoice_(normInv)) {
      var wi = [], ri = hondaParseInvoices_(normInv, wi);
      if (!ri.recs.length) wi.push('ไม่พบรายการสินค้าใน Tax Invoice (Order / Part / Quantity)');
      return pResult_(this.name, 'TAX_INVOICE', ri.recs, wi, { sheets: ri.sheets });
    }
    if (/ใบกำกับภาษี|TAX\s*INVOICE|ON\s*HAND|Onhand/i.test(raw) && !/DELIVERY\s*SHEET/i.test(hondaNormText_(raw))) {
      return pResult_(this.name, '', [], ['ไม่ใช่ Delivery Sheet (พบลักษณะใบกำกับภาษี/On-hand) — อัปโหลดไฟล์ DELIVERY SHEET']);
    }
    var norm = hondaNormText_(raw);
    if (!/DELIVERY\s*SHEET/i.test(norm) && !/\bHO\d{8}\b/.test(norm)) {
      return pResult_(this.name, '', [], ['ไม่พบหัวเอกสาร DELIVERY SHEET (OCR อาจแยกตัวอักษร — ลองอัปโหลดใหม่หรือใช้ไฟล์จากระบบ Honda)']);
    }
    var w = [], recs = [];
    hondaSplitSheets_(norm).forEach(function (chunk, i) {
      recs = recs.concat(hondaParseSheet_(chunk, i, w));
    });
    if (!recs.length) w.push('ไม่พบรายการสินค้าในตาราง (No. / Order No. / Part No. / Quantity)');
    return pResult_(this.name, 'DELIVERY_SLIP', recs, w, { sheets: hondaSplitSheets_(norm).length });
  }
};

// =====================================================================
// Registry + จุดเรียกใช้
// =====================================================================

/** ชื่อ Parser ในตารางลูกค้า (Config) -> ตัวจริง; เพิ่มลูกค้าใหม่ให้เพิ่มบรรทัดที่นี่ */
function getParserRegistry_() {
  return {
    PickListParser: PickListParser,
    ToyotaParser: ToyotaParser,
    IsuzuParser: IsuzuParser,
    MitsubishiParser: MitsubishiParser,
    NissanParser: NissanParser,
    HondaParser: HondaParser
  };
}

function getParser_(name) {
  var p = getParserRegistry_()[String(name || '').trim()];
  if (!p) throw new Error('ไม่พบ Parser "' + name + '" — ตรวจคอลัมน์ Parser ในตารางลูกค้า (Config) และ getParserRegistry_()');
  return p;
}

/** รายชื่อปลายทางที่รู้จักของลูกค้าจากแท็บ Plan (อ่านเฉพาะคอลัมน์ CustomerName, Destination) */
function getKnownDestinations_(customerName) {
  var sh = getSheet_(SHEET.PLAN, true);
  if (!sh || sh.getLastRow() < 2) return [];
  var ci = HEADERS.Plan.indexOf('CustomerName') + 1, di = HEADERS.Plan.indexOf('Destination') + 1;
  var c = sh.getRange(2, ci, sh.getLastRow() - 1, 1).getValues();
  var d = sh.getRange(2, di, sh.getLastRow() - 1, 1).getValues();
  var seen = {}, out = [], want = String(customerName || '').toUpperCase();
  for (var i = 0; i < c.length; i++) {
    if (want && String(c[i][0]).toUpperCase() !== want) continue;
    var v = String(d[i][0]).trim();
    if (v && !seen[v.toUpperCase()]) { seen[v.toUpperCase()] = true; out.push(v); }
  }
  return out;
}

/** Parse Shipment Pick List (ctx: { customers }) */
function parsePickListText_(text, ctx) {
  return PickListParser.parse(text, ctx);
}

/**
 * Parse เอกสารลูกค้า ตามตารางลูกค้าใน Config
 * ตรวจเพิ่มว่าชนิดเอกสารที่อ่านได้อยู่ใน DocTypes ของลูกค้านั้น
 */
function parseCustomerDocText_(customerName, text, ctx) {
  ctx = ctx || {};
  var customers = ctx.customers || getCustomers_();
  var want = String(customerName || '').trim().toUpperCase();
  var cust = customers.filter(function (c) { return c.CustomerName === want; })[0];
  if (!cust) throw new Error('ไม่พบลูกค้า "' + customerName + '" ในตาราง Config');
  if (!cust.Active) throw new Error('ลูกค้า ' + want + ' ยังไม่เปิดใช้ (Active = FALSE)');
  if (!cust.Parser) throw new Error('ลูกค้า ' + want + ' ยังไม่ได้ระบุ Parser ใน Config');
  var c2 = {
    customers: customers,
    knownDestinations: ctx.knownDestinations,
    fileName: ctx.fileName || ''
  };
  if (!c2.knownDestinations) { try { c2.knownDestinations = getKnownDestinations_(want); } catch (e) { c2.knownDestinations = []; } }
  var res = getParser_(cust.Parser).parse(text, c2);
  res.customer = want;
  // ชื่อไฟล์ KB- / PDS- ช่วยยืนยันชนิดเอกสาร Toyota
  var fn = String(ctx.fileName || '').toUpperCase();
  if (want === 'TOYOTA' && fn) {
    var looksKb = /(^|[^A-Z])KB[-_\s]|KANBAN/.test(fn);
    var looksPds = /(^|[^A-Z])PDS[-_\s]|PART\s*DELIVERY|SUMMARY/.test(fn);
    if (looksKb && res.docType && res.docType !== 'KANBAN') {
      res.warnings.push('ชื่อไฟล์บ่งชี้ว่าเป็น Kanban (KB) แต่ระบบอ่านเป็น ' + res.docType + ' — ตรวจภาพ/ข้อความ');
    }
    if (looksPds && res.docType && res.docType !== 'SUMMARY') {
      res.warnings.push('ชื่อไฟล์บ่งชี้ว่าเป็น PDS แต่ระบบอ่านเป็น ' + res.docType + ' — ตรวจภาพ/ข้อความ');
    }
    if (res.ok && looksKb) res.docTypeHint = 'KANBAN';
    if (res.ok && looksPds) res.docTypeHint = 'SUMMARY';
  }
  if (res.ok && cust.DocTypes.length && cust.DocTypes.indexOf(res.docType) < 0 && !(want === 'ISUZU' && res.docType === 'PART_TAG')) {
    res.warnings.push('ชนิดเอกสารที่อ่านได้ (' + res.docType + ') ไม่อยู่ในรายการของ ' + want + ' (' + cust.DocTypes.join(', ') + ') — เลือกลูกค้าถูกหรือไม่?');
  }
  return res;
}

/**
 * Entry point สำหรับหน้าเว็บ (google.script.run.parseText) — ใช้ทดสอบ Parser กับข้อความ OCR จริง
 * @param {string} pin
 * @param {Object} req { kind:'PICKLIST'|'DOC', customer, text, fileName }
 */
function parseText(pin, req) {
  return runGuarded_('PARSE', pin, false, function () {
    var t0 = Date.now();
    if (!req || !String(req.text || '').trim()) throw ocrError_('ไม่พบข้อความ');
    var res = req.kind === 'PICKLIST'
      ? parsePickListText_(req.text)
      : parseCustomerDocText_(req.customer, req.text);
    var name = normText_(req.fileName || '');
    Log.info('PARSE', (res.ok ? 'อ่านได้ ' + res.count + ' แถว' : 'อ่านไม่ได้') + ' [' + res.parser + '/' + res.docType + ']',
      { warnings: res.warnings.slice(0, 5) }, name, Date.now() - t0);
    if (!res.ok) res.warnings.unshift(res.error);
    return res;
  });
}