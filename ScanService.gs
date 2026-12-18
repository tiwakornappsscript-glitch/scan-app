/**
 * ScanService.gs
 * ⚠️ DEPRECATED (v0.6.14+) — ไม่ถูกเรียกจาก UI แล้ว
 *
 * หน้า Scan Checklist ใช้ ScanChecklist.gs + ScanCore.gs แทน
 *   (chkOpen / chkRecord / chkConfirmTrip)
 *
 * เก็บไฟล์นี้ไว้เพื่ออ้างอิง logic เก่า (scanLookup / scanConfirm)
 * ห้ามเพิ่ม endpoint ใหม่ที่นี่ — แก้ที่ ScanChecklist.gs
 *
 * เดิม: ค้นหาจากรหัสที่สแกน Barcode / QR / พิมพ์มือ
 * กันซ้ำ: รหัสเดียวกันในวันเดียวกันบันทึกได้ครั้งเดียว (แท็บ ScanLog)
 */

/** รหัสมาตรฐานสำหรับเทียบซ้ำ (ตัวพิมพ์ใหญ่ ตัดช่องว่างและ *) */
function scanNormValue_(raw) {
  return normText_(raw).toUpperCase().replace(/\*/g, '').replace(/\s+/g, '');
}

/**
 * แยกรหัสที่สแกนเป็นชนิดที่เป็นไปได้
 */
function scanParseCode_(raw) {
  var s = normText_(raw).toUpperCase().replace(/\*/g, ' ').replace(/\s+/g, ' ').trim();
  var compact = s.replace(/\s+/g, '');
  var out = {
    raw: s,
    compact: compact,
    orderNo: '',
    orderKey: '',
    invoice: '',
    inTrip: '',
    part: '',
    article: '',
    dock: '',
    kind: '' // article | part | order | orderKey | invoice | composite | unknown
  };
  if (!s) return out;

  // Invoice: PM7879-2 / PI3109-1
  var inv = s.match(/\b([A-Z]{1,3})(\d{4,8})[\-\|](\d{1,2})\b/);
  if (inv) {
    out.invoice = inv[1] + inv[2];
    out.inTrip = String(Number(inv[3]));
  } else {
    var inv2 = s.match(/\b([A-Z]{2}\d{4,8})\b/);
    if (inv2) out.invoice = inv2[1];
  }

  // Order No. 10 หลักขึ้นต้น 20
  var ord = s.match(/\b(20\d{8})\b/);
  if (ord) out.orderNo = ord[1];

  // OrderKey 1P/1S/1G/1T (รองรับ OCR ซ้ำ 1P1P YOK1AP0A0436)
  var key = s.match(/\b(1[PGST])(?:\s*1[PGST])?\s*([A-Z][A-Z0-9]{7,15})\b/);
  if (key) out.orderKey = key[1] + ' ' + key[2];
  else {
    var key2 = compact.match(/(1[PGST])(?:1[PGST])?([A-Z][A-Z0-9]{7,15})/);
    if (key2) out.orderKey = key2[1] + ' ' + key2[2];
  }

  // Part: มีขีด หรือไม่มีขีดทั้งก้อน — ไม่ดึงจากบาร์รวม AP0BL93…
  var part = s.match(/\b(\d{5}-[A-Z0-9]{5}-\d{2})\b/);
  if (part) {
    out.part = part[1];
  } else if (/^42652[A-Z0-9]{5}\d{2}$/.test(compact)) {
    out.part = compact.slice(0, 5) + '-' + compact.slice(5, 10) + '-' + compact.slice(10, 12);
  } else if (/^\d{5}[A-Z0-9]{5}\d{2}$/.test(compact)) {
    out.part = compact.slice(0, 5) + '-' + compact.slice(5, 10) + '-' + compact.slice(10, 12);
  }

  // Article: ชอบ S/R ก่อน (S1824, R7977) แล้วค่อยรหัสอื่น
  var arts = [];
  var am;
  var reArt = /\b([SR]\d{4})\b/g;
  while ((am = reArt.exec(s)) !== null) arts.push(am[1]);
  if (!arts.length) {
    reArt = /\b([A-Z]\d{4})\b/g;
    while ((am = reArt.exec(s)) !== null) arts.push(am[1]);
  }
  if (arts.length) out.article = arts[0];

  // Dock จากบาร์รวม AP0… / AG6… / AS6…
  var dockM = compact.match(/A([GPS][0-9]|T[0-9]|[A-Z]\d{1,2})[A-Z0-9]/i);
  if (dockM) out.dock = dockM[1].toUpperCase();

  // ชนิดหลักของรหัสนี้ (ใช้ทำคำใบ้และเรียงผล)
  if (out.invoice) out.kind = 'invoice';
  else if (out.part && out.orderNo) out.kind = 'order+part';
  else if (out.part) out.kind = 'part';
  else if (out.article && out.orderNo) out.kind = 'order+article';
  else if (out.article) out.kind = 'article';
  else if (out.orderNo) out.kind = 'order';
  else if (out.orderKey) out.kind = 'orderKey';
  else if (out.dock) out.kind = 'composite';
  else out.kind = 'unknown';

  return out;
}

/** ให้คะแนนความตรงของแถวแผนกับรหัสที่ parse แล้ว (สูง = ตรงกว่า) */
function scanScoreHit_(o, parsed) {
  var score = 0;
  var reasons = [];

  if (parsed.invoice && String(o.Invoice || '').toUpperCase() === parsed.invoice) {
    score += 50;
    reasons.push('Invoice');
    if (parsed.inTrip && String(o.InTrip) === parsed.inTrip) {
      score += 20;
      reasons.push('InTrip');
    }
  }

  if (parsed.orderNo && String(o.OrderNo) === parsed.orderNo) {
    score += 40;
    reasons.push('Order');
  }

  if (parsed.orderKey) {
    var ok = normText_(o.OrderKey).toUpperCase().replace(/\s+/g, '');
    var pk = parsed.orderKey.replace(/\s+/g, '');
    if (ok && (ok === pk || ok.indexOf(pk) >= 0 || pk.indexOf(ok) >= 0)) {
      score += 35;
      reasons.push('OrderKey');
    }
  }

  if (parsed.part && normPart_(o.PartNumber) === normPart_(parsed.part)) {
    score += 45;
    reasons.push('Part');
  }

  if (parsed.article && String(o.Article || '').toUpperCase() === parsed.article) {
    score += 40;
    reasons.push('Article');
  }

  if (parsed.dock && String(o.ReceivingDock || '').toUpperCase() === parsed.dock) {
    score += 10;
    reasons.push('Dock');
  }

  // ข้อความเต็มฝังในฟิลด์ (fallback)
  if (score === 0 && parsed.compact && parsed.compact.length >= 6) {
    var blob = [o.OrderNo, o.OrderKey, o.Invoice, o.PartNumber, o.Article, o.Destination, o.ReceivingDock]
      .join(' ').toUpperCase().replace(/\s+/g, '').replace(/\*/g, '');
    if (blob.indexOf(parsed.compact) >= 0) {
      score += 15;
      reasons.push('ข้อความตรง');
    }
  }

  return { score: score, reasons: reasons };
}

/** หาแถวใน ScanLog ที่สแกนรหัสนี้แล้วในวันนั้น */
function scanFindDup_(date, normVal) {
  var sh = getSheet_(SHEET.SCAN, true);
  if (!sh || sh.getLastRow() < 2) return null;
  var idx = indexMap_(HEADERS.ScanLog);
  var last = sh.getLastRow();
  var data = sh.getRange(2, 1, last - 1, HEADERS.ScanLog.length).getValues();
  var day = dateOnlyTime_(date);
  for (var i = 0; i < data.length; i++) {
    var row = data[i];
    var rd = dateOnlyTime_(row[idx.CheckDate]);
    if (rd !== day) continue;
    if (scanNormValue_(row[idx.ScannedValue]) === normVal) {
      return {
        scanId: String(row[idx.ScanID] || ''),
        at: row[idx.ScannedAt],
        result: String(row[idx.Result] || ''),
        groupKey: String(row[idx.GroupKey] || ''),
        customer: String(row[idx.CustomerName] || '')
      };
    }
  }
  return null;
}

/**
 * ค้นหาใน Plan ตามวันที่ + รหัสที่สแกน
 * req: { date:'yyyy-MM-dd', code:string }
 */
function scanLookup(token, req) {
  return runGuarded_('SCAN', token, false, function () {
    var date = parseDate_(req && req.date);
    if (!date) throw new Error('กรุณาเลือกวันที่');
    var code = normText_(req && req.code);
    if (!code) throw new Error('ยังไม่มีรหัสจากสแกน');

    var normVal = scanNormValue_(code);
    var dup = scanFindDup_(date, normVal);
    var parsed = scanParseCode_(code);

    // อ่านแผน DueDate ก่อน ถ้าไม่เจอและมี Order/Part ให้ลอง DeliveryDate วันเดียวกัน
    var plan = mtObjectsByDate_(SHEET.PLAN, 'DueDate', date, function (o) {
      return String(o.RowState || 'ACTIVE') === 'ACTIVE';
    });
    var dateSource = 'DueDate';

    function collectHits(list) {
      var out = [];
      list.forEach(function (o) {
        var sc = scanScoreHit_(o, parsed);
        if (sc.score <= 0) return;
        // ถ้ารหัสมี Order+Part ต้องได้ทั้งคู่ (หรือคะแนนสูงพอ)
        if (parsed.orderNo && parsed.part) {
          if (sc.reasons.indexOf('Order') < 0 || sc.reasons.indexOf('Part') < 0) {
            if (sc.score < 80) return;
          }
        }
        out.push({ row: o, score: sc.score, matchOn: sc.reasons });
      });
      out.sort(function (a, b) { return b.score - a.score; });
      return out;
    }

    var ranked = collectHits(plan);

    // ถ้าไม่เจอและรหัสมีตัวตนชัด — ลอง DeliveryDate
    if (!ranked.length && (parsed.orderNo || parsed.part || parsed.article || parsed.invoice)) {
      try {
        var byDel = mtObjectsByDate_(SHEET.PLAN, 'DeliveryDate', date, function (o) {
          return String(o.RowState || 'ACTIVE') === 'ACTIVE';
        });
        ranked = collectHits(byDel);
        if (ranked.length) dateSource = 'DeliveryDate';
      } catch (eDel) { /* คอลัมน์อาจไม่มี */ }
    }

    var results = [];
    try {
      results = mtObjectsByDate_(SHEET.RESULT, 'CheckDate', date, function (o) {
        return String(o.IsLatest) === 'TRUE' || o.IsLatest === true || String(o.IsLatest) === 'true';
      });
    } catch (eR) { results = []; }

    function statusFor(o) {
      var gkTrip = (o.Invoice || '') + '|' + (o.InTrip || '');
      var found = results.filter(function (r) {
        return String(r.GroupKey) === gkTrip ||
          (String(r.OrderNo) === String(o.OrderNo) && normPart_(r.PartNo) === normPart_(o.PartNumber));
      });
      if (!found.length) return { status: 'PENDING', reason: 'ยังไม่มีการตรวจเอกสารในวันนี้', scanStatus: 'PENDING' };
      var bad = found.filter(function (r) { return r.Status && r.Status !== 'PASS'; });
      var scanSt = found[0].ScanStatus || 'PENDING';
      if (bad.length) return { status: bad[0].Status, reason: bad[0].Reason || '', scanStatus: scanSt };
      return { status: 'PASS', reason: 'ตรวจเอกสารผ่านแล้ว', scanStatus: scanSt };
    }

    var rows = ranked.slice(0, 40).map(function (h) {
      var o = h.row;
      var st = statusFor(o);
      return {
        customer: o.CustomerName,
        destination: o.Destination,
        dock: o.ReceivingDock,
        orderNo: o.OrderNo,
        orderKey: o.OrderKey,
        part: o.PartNumber,
        article: o.Article,
        qty: o.Qty,
        invoice: o.Invoice,
        inTrip: o.InTrip,
        truck: o.IDTruck,
        time: o.DeliveryTime,
        deliveryDate: o.DeliveryDate instanceof Date ? fmtDate_(o.DeliveryDate) : String(o.DeliveryDate || ''),
        score: h.score,
        matchOn: h.matchOn,
        groupKey: (o.Invoice
          ? String(o.Invoice).toUpperCase() + '|' + String(o.InTrip == null ? '' : o.InTrip)
          : (o.OrderNo + '|' + (o.ReceivingDock || '') + '|' + normPart_(o.PartNumber))),
        status: st.status,
        scanStatus: st.scanStatus,
        reason: st.reason
      };
    });

    // คำใบ้เมื่อไม่พบ
    var hint = '';
    if (dup) {
      hint = 'รหัสนี้สแกนไปแล้วในวันนี้' + (dup.at ? ' (' + String(dup.at) + ')' : '') + ' — ห้ามสแกนซ้ำ';
    } else if (!rows.length) {
      var tips = [];
      if (parsed.kind === 'unknown') tips.push('ระบบแยกชนิดรหัสไม่ได้ — ลองยิง Article (S1824) หรือ Part');
      if (parsed.orderNo) tips.push('Order ' + parsed.orderNo + ' อาจไม่มีในแผนวันนี้ (คนละเลขออเดอร์)');
      if (parsed.kind === 'composite') tips.push('บาร์โค้ดรวมให้แค่ Dock — ยิง Article หรือ Part แทน');
      if (!tips.length) tips.push('ไม่พบใน Plan ของวันนี้ — ตรวจวันที่ Due Date หรือรหัส');
      hint = tips.join(' · ');
    }

    return {
      ok: true,
      date: fmtDate_(date),
      dateSource: dateSource,
      code: code,
      parsed: parsed,
      count: rows.length,
      rows: rows,
      duplicate: !!dup,
      duplicateInfo: dup,
      canConfirm: rows.length > 0 && !dup,
      hint: hint
    };
  });
}

/**
 * บันทึกการสแกนลง ScanLog — ถ้าซ้ำจะไม่บันทึก
 * req: { date, code, groupKey?, customer?, expected? }
 */
function scanConfirm(token, req) {
  return runGuarded_('SCAN_CONFIRM', token, true, function () {
    var date = parseDate_(req && req.date);
    if (!date) throw new Error('กรุณาเลือกวันที่');
    var code = normText_(req && req.code);
    if (!code) throw new Error('ยังไม่มีรหัสจากสแกน');

    var normVal = scanNormValue_(code);
    var dup = scanFindDup_(date, normVal);
    if (dup) {
      return {
        ok: false,
        duplicate: true,
        error: 'รหัสนี้สแกนไปแล้วในวันนี้ — ห้ามสแกนซ้ำ',
        duplicateInfo: dup
      };
    }

    // ยืนยันว่ายังหาในแผนเจอ
    var parsed = scanParseCode_(code);
    var plan = mtObjectsByDate_(SHEET.PLAN, 'DueDate', date, function (o) {
      return String(o.RowState || 'ACTIVE') === 'ACTIVE';
    });
    var any = plan.some(function (o) { return scanScoreHit_(o, parsed).score > 0; });
    if (!any) {
      return { ok: false, error: 'ไม่พบรหัสนี้ในแผนวันนี้ — บันทึกไม่ได้' };
    }

    var sh = getSheet_(SHEET.SCAN);
    var now = new Date();
    var scanId = makeId_('SC');
    var customer = normText_(req.customer).toUpperCase();
    var groupKey = normText_(req.groupKey);
    var expected = normText_(req.expected) || code;

    var rec = {};
    HEADERS.ScanLog.forEach(function (h) { rec[h] = ''; });
    rec.ScanID = scanId;
    rec.ScannedAt = now;
    rec.CheckDate = date;
    rec.CustomerName = customer;
    rec.GroupKey = groupKey;
    rec.ScannedValue = code;
    rec.ExpectedValue = expected;
    rec.Result = 'SCANNED';
    try { rec.ScannedBy = Session.getActiveUser().getEmail() || ''; } catch (eU) { rec.ScannedBy = ''; }

    var raced = false;
    withLock_(function () {
      if (scanFindDup_(date, normVal)) { raced = true; return; }
      appendRows_(sh, [HEADERS.ScanLog.map(function (h) {
        return rec[h] === undefined || rec[h] === null ? '' : rec[h];
      })], HEADERS.ScanLog.length, formatRow_(SHEET.SCAN));
    });
    if (raced) {
      return { ok: false, duplicate: true, error: 'รหัสนี้สแกนไปแล้วในวันนี้ — ห้ามสแกนซ้ำ' };
    }

    // อัปเดต ScanStatus ใน MatchingResult ถ้ามี groupKey
    if (groupKey) {
      try {
        var rs = getSheet_(SHEET.RESULT, true);
        if (rs && rs.getLastRow() > 1) {
          var idx = indexMap_(HEADERS.MatchingResult);
          var data = rs.getRange(2, 1, rs.getLastRow() - 1, HEADERS.MatchingResult.length).getValues();
          var changed = false;
          var day = dateOnlyTime_(date);
          for (var i = 0; i < data.length; i++) {
            if (dateOnlyTime_(data[i][idx.CheckDate]) !== day) continue;
            if (String(data[i][idx.IsLatest]) !== 'TRUE' && data[i][idx.IsLatest] !== true) continue;
            if (String(data[i][idx.GroupKey]) === groupKey ||
                (customer && String(data[i][idx.CustomerName]).toUpperCase() === customer &&
                 String(data[i][idx.GroupKey]).indexOf(groupKey) >= 0)) {
              if (idx.ScanStatus >= 0) {
                data[i][idx.ScanStatus] = 'SCANNED';
                changed = true;
              }
            }
          }
          if (changed) rs.getRange(2, 1, data.length, HEADERS.MatchingResult.length).setValues(data);
        }
      } catch (eUp) { /* ไม่บังคับ */ }
    }

    Log.info('SCAN', 'บันทึกสแกน ' + scanNormValue_(code), { customer: customer, groupKey: groupKey });
    return {
      ok: true,
      scanId: scanId,
      message: 'บันทึกการสแกนแล้ว — รหัสนี้ใช้ได้ครั้งเดียวต่อวัน',
      duplicate: false
    };
  });
}
