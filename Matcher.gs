/**
 * Matcher.gs
 * บันทึกผล Parse ลงแท็บ PickList / CustomerDocs แล้วเทียบกับ Plan -> เขียน MatchingResult
 *
 *  Layer PLAN_VS_PICKLIST :
 *     บน Shipment Pick List ช่อง Invoice No. เช่น PP242548-2
 *       = Invoice ฐาน PP242548 + InTrip 2  (ตรงกับคอลัมน์ InTrip ในแผน)
 *     จับคู่เป็นคู่ (Invoice ฐาน + InTrip) แล้วเทียบ Article/Qty ภายในคู่นั้น
 *     ผลถูกขยายตาม GroupKey ของ Dashboard (OrderNo|date หรือ Invoice|InTrip)
 *  Layer PLAN_VS_DOC      : ตามลูกค้า
 *     TOYOTA      OrderNo + Dock + PartNorm (Part No. บน Kanban)
 *                 + Article จากช่อง Supplier Part Code บน Kanban (S0917) เทียบ Article ในแผน
 *                 เทียบทั้ง Kanban และ Summary + วัน-เวลา
 *     ISUZU       OrderNo + PartNorm         เทียบ Order Pcs./Delivery Pcs. + Dock + วัน-เวลา
 *     MITSUBISHI  OrderNo + PartNorm ระดับวัน เทียบ Label (TOTAL QTY ต่อใบสั่ง ไม่บวกซ้ำ) และ Summary + Dock + Plant + วันที่
 *
 *  GroupKey ใช้ dashGroupKey_() ของ Dashboard.gs เพื่อให้ Dashboard จับผลเข้ากับรายการส่งได้
 *  สถานะเพิ่มจากรายการใน Prompt: FIELD_MISMATCH (ทะเบียน/Seal/Forwarder/Dock/Plant/Article ไม่ตรง)
 */

var MATCH_PRIORITY = ['PLAN_INCOMPLETE', 'NO_PICKLIST', 'NOT_IN_PLAN', 'INCOMPLETE_DATA', 'QTY_MISMATCH', 'DATETIME_MISMATCH', 'FIELD_MISMATCH'];

// ---------- ตัวช่วยอ่าน/เขียนชีต (optimize: อ่านเฉพาะวันที่ต้องการ) ----------

/**
 * อ่านชีตแล้วกรองตามคอลัมน์วันที่ + เงื่อนไขเพิ่ม (ถ้ามี)
 * dateColName = ชื่อคอลัมน์วันที่ (เช่น 'DueDate', 'CheckDate')
 * date = Date object (เที่ยงคืน) หรือ null = ไม่วัน
 * pred = function(obj) -> boolean (optional)
 * อ่านครั้งเดียวแล้วกรองใน memory — เร็วกว่า filter ทีหลังเมื่อชีตใหญ่
 */
function mtObjectsByDate_(sheetName, dateColName, date, pred, optional) {
  var sh = getSheet_(sheetName, optional), H = HEADERS[sheetName];
  if (!sh || sh.getLastRow() < 2) return [];
  var colIdx = dateColName ? H.indexOf(dateColName) : -1;
  if (dateColName && colIdx < 0) throw new Error('ไม่พบคอลัมน์ "' + dateColName + '" ในแท็บ ' + sheetName);
  var vals = sh.getRange(2, 1, sh.getLastRow() - 1, H.length).getValues();
  var target = (date && colIdx >= 0) ? date.getTime() : null;
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    if (target !== null) {
      var t = dateOnlyTime_(vals[i][colIdx]);
      if (t === null || t !== target) continue;
    }
    var o = {};
    for (var j = 0; j < H.length; j++) o[H[j]] = vals[i][j];
    if (pred && !pred(o)) continue;
    out.push(o);
  }
  return out;
}

/** อ่านทั้งชีต (ใช้ sparingly — เฉพาะเมื่อจำเป็นจริง ๆ) */
function mtObjects_(sheetName, optional) {
  return mtObjectsByDate_(sheetName, null, null, null, optional);
}

function mtSameDay_(v, date) {
  var t = dateOnlyTime_(v);
  return t !== null && t === date.getTime();
}

/**
 * ลบแถวที่ตรงเงื่อนไข — รวบรวมแถวก่อนแล้วลบจากท้าย (ลดจำนวนครั้งที่เรียก Sheets)
 * คืนจำนวนแถวที่ลบ
 */
function mtDeleteRows_(sheetName, pred) {
  var sh = getSheet_(sheetName), H = HEADERS[sheetName];
  if (sh.getLastRow() < 2) return 0;
  var vals = sh.getRange(2, 1, sh.getLastRow() - 1, H.length).getValues();
  var toDelete = []; // 1-based sheet row numbers
  for (var i = 0; i < vals.length; i++) {
    var o = {};
    for (var j = 0; j < H.length; j++) o[H[j]] = vals[i][j];
    if (pred(o)) toDelete.push(i + 2);
  }
  if (!toDelete.length) return 0;
  // ลบจากท้ายไปหน้า และรวมช่วงติดกันเพื่อลด API call
  toDelete.sort(function (a, b) { return b - a; });
  var n = 0, start = toDelete[0], count = 1;
  for (var k = 1; k < toDelete.length; k++) {
    if (toDelete[k] === start - count) {
      count++;
    } else {
      sh.deleteRows(start - count + 1, count);
      n += count;
      start = toDelete[k];
      count = 1;
    }
  }
  sh.deleteRows(start - count + 1, count);
  n += count;
  return n;
}

/** สร้างแถวพร้อมคอลัมน์ตามหัวตาราง (ยังไม่เขียนลงชีต) */
function mtBuildRows_(sheetName, records, stamp) {
  var H = HEADERS[sheetName];
  var base = makeId_(sheetName === SHEET.PICKLIST ? 'PK' : 'DC');
  return records.map(function (rec, i) {
    var o = {};
    Object.keys(rec).forEach(function (k) { o[k] = rec[k]; });
    Object.keys(stamp).forEach(function (k) { o[k] = stamp[k]; });
    o[H[0]] = base + '-' + (i + 1);
    return H.map(function (h) { return o[h] === undefined || o[h] === null ? '' : o[h]; });
  });
}

function mtAppend_(sheetName, records, stamp) {
  var H = HEADERS[sheetName];
  var rows = mtBuildRows_(sheetName, records, stamp);
  if (!rows.length) return 0;
  withLock_(function () { appendRows_(getSheet_(sheetName), rows, H.length, formatRow_(sheetName)); });
  return rows.length;
}

// ---------- Plan ของวัน ----------

function mtPlanRows_(date, customer) {
  var cust = String(customer || '').toUpperCase();
  return mtObjectsByDate_(SHEET.PLAN, 'DueDate', date, function (o) {
    return String(o.RowState) === 'ACTIVE' && String(o.CustomerName).toUpperCase() === cust;
  });
}

/** ลูกค้าที่มีงานในวันนั้น พร้อมจำนวนเที่ยว (ใช้แสดงในขั้นเลือกลูกค้า) */
function mtDayCustomers_(date) {
  var levels = {};
  getCustomers_().forEach(function (c) { levels[c.CustomerName] = c; });
  var by = {};
  mtObjectsByDate_(SHEET.PLAN, 'DueDate', date, function (o) {
    return String(o.RowState) === 'ACTIVE';
  }).forEach(function (o) {
    var c = String(o.CustomerName).toUpperCase(), cu = levels[c];
    var g = by[c] = by[c] || { customer: c, active: !!(cu && cu.Active && cu.Parser), keys: {}, orders: {} };
    g.keys[dashGroupKey_(cu ? cu.CompareLevel : 'TRIP', o)] = 1;
    g.orders[o.OrderNo] = 1;
  });
  return Object.keys(by).sort(function (a, b) {
    var ka = customerSortKey_(a), kb = customerSortKey_(b);
    return ka < kb ? -1 : (ka > kb ? 1 : 0);
  }).map(function (c) {
    return { customer: c, active: by[c].active, trips: Object.keys(by[c].keys).length, orders: Object.keys(by[c].orders).length };
  });
}

// ---------- สร้างแถวผล ----------

function mtStatus_(list) {
  for (var i = 0; i < MATCH_PRIORITY.length; i++) { if (list.some(function (x) { return x.s === MATCH_PRIORITY[i]; })) return MATCH_PRIORITY[i]; }
  return 'PASS';
}

/** list = [{s:สถานะ, r:เหตุผล}] */
function mtRow_(base, list) {
  var st = mtStatus_(list);
  var bad = list.filter(function (x) { return x.s !== 'PASS'; });
  base.Status = st;
  base.Reason = bad.length ? bad.map(function (x) { return x.r; }).join(' · ') : 'ตรงกันทุกรายการ';
  return base;
}

function mtDT_(d, t) {
  var tm = parseTime_(t), dd = d instanceof Date ? d : parseDate_(d);
  return dd && tm ? combineDateTime_(dd, tm) : null;
}

// ---------- Layer 1: Plan vs Pick List ----------

/**
 * Invoice ฐาน: ตัด suffix -N
 * บน Pick List ช่อง Invoice No. = PP242548-2 → ฐาน PP242548 (เลขหลัง '-' = InTrip)
 */
function mtInvBase_(v) {
  var s = String(v == null ? '' : v).toUpperCase().replace(/\s+/g, '').trim();
  if (!s) return '';
  var m = s.match(/^([A-Z]{1,3}[0-9]{4,10})(?:-[0-9]{1,3})?$/);
  return m ? m[1] : s.replace(/-[0-9]{1,3}$/, '');
}

/** InTrip จากแถวแผน: คอลัมน์ InTrip ก่อน ถ้าว่างให้ดึงจาก suffix ของ Invoice */
function mtPlanTrip_(o) {
  var t = String(o && o.InTrip != null ? o.InTrip : '').trim();
  if (t !== '' && t !== '0') return String(Number(t) || t);
  var s = String(o && o.Invoice != null ? o.Invoice : '').toUpperCase().replace(/\s+/g, '');
  var m = s.match(/-([0-9]{1,3})$/);
  return m ? String(Number(m[1])) : '';
}

/** InTrip จากแถว Pick List (Parser แยกจาก Invoice No. แล้ว) */
function mtPickTrip_(p) {
  var t = String(p && p.InTrip != null ? p.InTrip : '').trim();
  if (t !== '' && t !== '0') return String(Number(t) || t);
  var s = String(p && (p.InvoiceRaw || p.Invoice) != null ? (p.InvoiceRaw || p.Invoice) : '').toUpperCase().replace(/\s+/g, '');
  var m = s.match(/-([0-9]{1,3})$/);
  return m ? String(Number(m[1])) : '';
}

/** คีย์จับคู่ Invoice+InTrip เช่น PP242548|2 */
function mtInvTripKey_(invBase, trip) {
  var inv = String(invBase || '').toUpperCase();
  if (!inv) return '';
  var t = String(trip == null ? '' : trip).trim();
  return t === '' ? inv : inv + '|' + t;
}

/**
 * รวมเที่ยวย่อย (InTrip) ของ Invoice เดียวกันที่ "Trip เดียวกัน + ทะเบียนรถเดียวกัน" เป็นกลุ่มเดียว
 * เหตุผล: Pick List ออกใบตามรถ 1 คัน (ต่อท้าย -1, -2 ตามรถ) แต่แผนแตก InTrip ตาม Order (เช่น HONDA 1 คัน ขน 2 Order)
 * คืน [{ keys:[planKey], rows:[plan rows], qty, trip, trips:[InTrip] }] เฉพาะกลุ่มที่มี >= 2 เที่ยวย่อย
 */
function mtPlanClusters_(groups) {
  var by = {}, order = [];
  groups.forEach(function (g) {
    var tripCol = '', trucks = [];
    g.rows.forEach(function (o) {
      var tc = String(o.Trip == null ? '' : o.Trip).trim();
      if (tc && !tripCol) tripCol = tc;
      var tr = normTruck_(o.TruckNorm || o.IDTruck);
      if (tr && trucks.indexOf(tr) < 0) trucks.push(tr);
    });
    if (!tripCol || trucks.length !== 1) return;   // ต้องมี Trip และรถคันเดียวเท่านั้น จึงจะรวม
    var k = tripCol + '|' + trucks[0];
    if (!by[k]) { by[k] = { keys: [], rows: [], qty: 0, trip: tripCol, trips: [] }; order.push(k); }
    by[k].keys.push(g.key);
    by[k].trips.push(g.trip);
    g.rows.forEach(function (o) { by[k].rows.push(o); by[k].qty += Number(o.Qty) || 0; });
  });
  return order.map(function (k) { return by[k]; }).filter(function (c) { return c.keys.length >= 2; });
}

function mtMatchPick_(date, cust, plan, cfg) {
  var out = [];
  var custName = cust.CustomerName;
  var planInvs = {};
  plan.forEach(function (o) { var inv = mtInvBase_(o.Invoice); if (inv) planInvs[inv] = 1; });

  // รับทุกแถว Pick ของวัน — ลูกค้าตรง / Invoice อยู่ในแผน / ยังไม่ระบุลูกค้า
  var picks = mtObjectsByDate_(SHEET.PICKLIST, 'CheckDate', date, function (p) {
    var cn = String(p.CustomerName || '').toUpperCase();
    if (cn === custName) return true;
    var inv = mtInvBase_(p.Invoice);
    if (inv && planInvs[inv]) return true;
    if (!cn && inv) return true;
    return false;
  });

  // กลุ่มแผนตาม Invoice ฐาน + InTrip
  var byKey = {}, keyOrder = [];
  plan.forEach(function (o) {
    var inv = mtInvBase_(o.Invoice);
    if (!inv) return;
    var trip = mtPlanTrip_(o);
    var key = mtInvTripKey_(inv, trip);
    if (!byKey[key]) {
      byKey[key] = { inv: inv, key: key, trip: trip, rows: [] };
      keyOrder.push(key);
    }
    byKey[key].rows.push(o);
  });

  // จัด Pick ตาม Invoice ฐาน — ยุบหลายแถว Article ของหน้าเดียวกันให้เหลือ 1 ตัวแทนต่อหน้าเอกสาร
  // (Parser แตก 1 หน้า เป็นหลายแถวตาม Article แต่ TotalQtyOnDoc / รถ / Seal ร่วมกัน)
  function pageKey_(p) {
    return [
      mtInvBase_(p.Invoice),
      mtPickTrip_(p),
      normTruck_(p.CarNoNorm || p.CarNoRaw || p.CarNo || ''),
      String(p.PageNo || ''),
      String(p.CallNo || ''),
      String(p.InvoiceRaw || p.Invoice || '')
    ].join('|');
  }
  var picksByInv = {};
  var seenPage = {};
  picks.forEach(function (p) {
    var inv = mtInvBase_(p.Invoice);
    if (!inv) return;
    var pk = pageKey_(p);
    if (seenPage[pk]) {
      // รวม Qty แยก Article ไว้ที่ตัวแทน (ใช้ตอน Total ว่าง)
      var rep = seenPage[pk];
      rep._artQty = (rep._artQty || Number(rep.Qty) || 0) + (Number(p.Qty) || 0);
      if (!rep.TotalQtyOnDoc && p.TotalQtyOnDoc) rep.TotalQtyOnDoc = p.TotalQtyOnDoc;
      if (!rep.SealNo && p.SealNo) rep.SealNo = p.SealNo;
      if (!rep.CarNoNorm && p.CarNoNorm) rep.CarNoNorm = p.CarNoNorm;
      return;
    }
    p._artQty = Number(p.Qty) || 0;
    seenPage[pk] = p;
    if (!picksByInv[inv]) picksByInv[inv] = [];
    picksByInv[inv].push(p);
  });

  // รวม plan keys ตาม invoice ฐาน เพื่อจับคู่ 1:1 ภายใน invoice เดียวกัน
  var planByInv = {};
  keyOrder.forEach(function (key) {
    var inv = byKey[key].inv;
    if (!planByInv[inv]) planByInv[inv] = [];
    planByInv[inv].push(key);
  });

  var usedPickIds = {}; // กันใช้หน้า Pick ซ้ำข้ามเที่ยว

  function pickId_(p) {
    return pageKey_(p);
  }

  function scorePair_(planGroup, p) {
    // คะแนนสูง = คู่ที่น่าจะถูก (InTrip > รถ > Seal > ยอด)
    var score = 0;
    var planTrip = planGroup.trip;
    var pickTrip = mtPickTrip_(p);
    if (planTrip !== '' && pickTrip !== '' && planTrip === pickTrip) score += 1000;
    else if (planTrip !== '' && pickTrip !== '' && planTrip !== pickTrip) score -= 500;

    var planTrucks = [];
    var planSeals = [];
    var planQty = 0;
    planGroup.rows.forEach(function (o) {
      planQty += Number(o.Qty) || 0;
      var tr = normTruck_(o.TruckNorm || o.IDTruck);
      if (tr && planTrucks.indexOf(tr) < 0) planTrucks.push(tr);
      var se = normSeal_(o.SealNo);
      if (se && planSeals.indexOf(se) < 0) planSeals.push(se);
    });
    var pt = normTruck_(p.CarNoNorm || p.CarNoRaw || p.CarNo);
    if (pt && planTrucks.some(function (tr) { return truckSame_(tr, pt); })) score += 200;
    var ps = normSeal_(p.SealNo);
    if (ps && planSeals.some(function (s) { return sealSame_(s, ps); })) score += 100;

    var pq = Number(p.TotalQtyOnDoc || p.Qty) || 0;
    if (pq && planQty && pq === planQty) score += 50;
    else if (pq && planQty && Math.abs(pq - planQty) / Math.max(planQty, 1) <= 0.05) score += 20;

    // ปลายทาง
    var dests = [];
    planGroup.rows.forEach(function (o) {
      var d = normText_(o.Destination).toUpperCase();
      if (d && dests.indexOf(d) < 0) dests.push(d);
    });
    if (dests.length && p.Destination && dests.some(function (d) { return destSame_(d, p.Destination); })) score += 30;

    return score;
  }

  // จับคู่แบบ greedy ต่อ invoice: เลือกคู่คะแนนสูงสุดทีละคู่ (ใช้ Pick ได้ครั้งเดียว)
  var assignment = {}; // planKey -> pick row (หรือ null)
  var clusterOf = {};  // planKey -> กลุ่มเที่ยวย่อยที่รวมกันเป็นรถ 1 คัน (ยึด Trip + ทะเบียนรถ)
  Object.keys(planByInv).forEach(function (inv) {
    var planKeys = planByInv[inv];
    var cand = (picksByInv[inv] || []).slice();

    // ยึด Trip + ทะเบียนรถ: ถ้าแผนมีเที่ยวย่อยมากกว่าจำนวนใบ Pick List ให้ลองรวมเที่ยวย่อยที่ Trip/รถเดียวกันเป็นกลุ่มก่อน
    if (cand.length && planKeys.length > cand.length) {
      var cls = mtPlanClusters_(planKeys.map(function (k) { return byKey[k]; }));
      var cpairs = [];
      cls.forEach(function (c) {
        cand.forEach(function (p) { cpairs.push({ cl: c, pick: p, score: scorePair_({ trip: c.trip, rows: c.rows }, p) }); });
      });
      cpairs.sort(function (a, b) { return b.score - a.score; });
      var usedCl = {}, usedPk = {};
      cpairs.forEach(function (pr) {
        var ck = pr.cl.keys.join('&');
        if (pr.score < 200 || usedCl[ck] || usedPk[pickId_(pr.pick)]) return;
        usedCl[ck] = 1; usedPk[pickId_(pr.pick)] = 1; usedPickIds[pickId_(pr.pick)] = 1;
        pr.cl.keys.forEach(function (k) { assignment[k] = pr.pick; clusterOf[k] = pr.cl; });
      });
      planKeys = planKeys.filter(function (k) { return !clusterOf[k]; });
      cand = cand.filter(function (p) { return !usedPk[pickId_(p)]; });
    }
    // สร้างรายการคู่ทั้งหมด
    var pairs = [];
    planKeys.forEach(function (pk) {
      cand.forEach(function (p) {
        pairs.push({ planKey: pk, pick: p, score: scorePair_(byKey[pk], p) });
      });
    });
    pairs.sort(function (a, b) { return b.score - a.score; });
    var usedPlan = {}, usedPick = {};
    pairs.forEach(function (pr) {
      // ต้องมีสัญญาณ InTrip หรือทะเบียน (คะแนน >= 200) — กันยอด Total เท่ากันหลายเที่ยวจับผิด
      if (pr.score < 200) return;
      if (usedPlan[pr.planKey] || usedPick[pickId_(pr.pick)]) return;
      usedPlan[pr.planKey] = 1;
      usedPick[pickId_(pr.pick)] = 1;
      usedPickIds[pickId_(pr.pick)] = 1;
      assignment[pr.planKey] = pr.pick;
    });
    // ถ้าเหลือ plan ที่ยังไม่จับ และเหลือ pick ที่ยังไม่ใช้ เพียง 1 ใบ — จับคู่ให้
    planKeys.forEach(function (pk) {
      if (assignment[pk]) return;
      var left = cand.filter(function (p) { return !usedPick[pickId_(p)]; });
      if (left.length === 1) {
        assignment[pk] = left[0];
        usedPick[pickId_(left[0])] = 1;
        usedPickIds[pickId_(left[0])] = 1;
      }
    });
  });

  var used = {};
  keyOrder.forEach(function (key) {
    var t = byKey[key];
    var inv = t.inv;
    var trip = t.trip;
    var L = [];
    var cl = clusterOf[key] || null;                 // กลุ่มรถคันเดียวกัน (ยึด Trip + ทะเบียนรถ)
    var cmpRows = cl ? cl.rows : t.rows;             // แถวแผนที่ใช้เทียบกับใบ Pick List
    var planQty = 0;
    cmpRows.forEach(function (o) { planQty += Number(o.Qty) || 0; });

    // Plan ไม่สมบูรณ์
    if (t.rows.some(function (o) { return String(o.PlanStatus) === 'INCOMPLETE'; })) {
      var miss = [];
      t.rows.forEach(function (o) {
        String(o.MissingFields || '').split(',').forEach(function (m) {
          m = String(m || '').trim();
          if (!m) return;
          if (custName === 'TOYOTA' && (m === 'Invoice' || m === 'InTrip')) return;
          if (miss.indexOf(m) < 0) miss.push(m);
        });
      });
      if (miss.length) {
        L = [{ s: 'PLAN_INCOMPLETE', r: 'Plan ยังไม่สมบูรณ์ ขาด: ' + miss.join(', ') }];
        mtEmitPickRows_(out, t.rows, cust, inv, planQty, '', L, '');
        return;
      }
    }

    var p0 = assignment[key] || null;
    if (!p0) {
      // ลองหา pick ที่ invoice ตรงแต่ยังไม่ถูกใช้ (กรณี score ต่ำ)
      var leftovers = (picksByInv[inv] || []).filter(function (p) { return !usedPickIds[pickId_(p)]; });
      if (leftovers.length === 1) {
        p0 = leftovers[0];
        usedPickIds[pickId_(p0)] = 1;
      }
    }
    if (!p0) {
      var label = trip !== '' ? (inv + '-' + trip) : inv;
      L = [{ s: 'NO_PICKLIST', r: 'ไม่พบ Invoice ' + label + ' ใน Pick List — ตรวจว่าอัปโหลดครบทุกหน้าและ OCR อ่าน Invoice/เที่ยวได้' }];
      mtEmitPickRows_(out, t.rows, cust, inv, planQty, '', L, '');
      return;
    }
    used[key] = 1;

    // ยอด Pick ของหน้านี้เท่านั้น (ไม่รวมหน้าอื่นของ invoice เดียวกัน)
    var pickQty = Number(p0.TotalQtyOnDoc) || 0;
    if (!pickQty) pickQty = Number(p0._artQty) || Number(p0.Qty) || 0;

    var qtyOk = planQty === pickQty;
    if (!qtyOk) {
      L.push({
        s: 'QTY_MISMATCH',
        r: 'ยอดไม่ตรง (Invoice ' + (cl ? inv + '-' + cl.trips.join(',') : (trip !== '' ? inv + '-' + trip : inv)) + '): แผน ' + planQty + ' · Pick List ' + pickQty
      });
    }
    // ตรวจ Total บนเอกสาร
    var totalDoc = Number(p0.TotalQtyOnDoc);
    if (totalDoc && pickQty && totalDoc !== pickQty) {
      L.push({ s: 'INCOMPLETE_DATA', r: 'อ่าน Pick List ไม่ครบ (ยอดไม่ตรง Total บนเอกสาร)' });
    }

    var up = function (v) { return normText_(v).toUpperCase(); };
    function uniqPlan_(getter) {
      var s = {}, list = [];
      cmpRows.forEach(function (o) {
        var v = getter(o);
        if (v && !s[v]) { s[v] = 1; list.push(v); }
      });
      return list;
    }
    var truckOk = true;
    var sealNote = '';
    if (cfg.CHECK_TRUCK) {
      var trucks = uniqPlan_(function (o) { return normTruck_(o.TruckNorm || o.IDTruck); });
      var pickTruck = normTruck_(p0.CarNoNorm || p0.CarNoRaw || p0.CarNo);
      if (trucks.length === 1) {
        if (!pickTruck) { L.push({ s: 'INCOMPLETE_DATA', r: 'อ่านทะเบียนรถจาก Pick List ไม่ได้' }); truckOk = false; }
        else if (!truckSame_(trucks[0], pickTruck)) {
          L.push({ s: 'FIELD_MISMATCH', r: 'ทะเบียนรถ Plan "' + trucks[0] + '" แต่ Pick List "' + pickTruck + '"' });
          truckOk = false;
        }
      } else if (trucks.length > 1 && pickTruck) {
        var hit = trucks.some(function (tr) { return truckSame_(tr, pickTruck); });
        if (!hit) {
          L.push({ s: 'FIELD_MISMATCH', r: 'ทะเบียนรถ Pick List "' + pickTruck + '" ไม่ตรงกับแผน (' + trucks.join(', ') + ')' });
          truckOk = false;
        }
      }
    }
    if (cfg.CHECK_SEAL) {
      var seals = uniqPlan_(function (o) { return normSeal_(o.SealNo); });
      var pickSeal = normSeal_(p0.SealNo);
      if (seals.length === 1) {
        if (!pickSeal) {
          if (!qtyOk || !truckOk) L.push({ s: 'INCOMPLETE_DATA', r: 'อ่าน Seal No. จาก Pick List ไม่ได้' });
        } else if (!sealSame_(seals[0], pickSeal)) {
          // OCR เพี้ยนบ่อย — ถ้าทะเบียน+ยอดตรงแล้วไม่ fail
          if (qtyOk && truckOk) sealNote = ' · หมายเหตุ Seal OCR ' + seals[0] + '/' + pickSeal;
          else L.push({ s: 'FIELD_MISMATCH', r: 'Seal No. Plan "' + seals[0] + '" แต่ Pick List "' + pickSeal + '"' });
        }
      } else if (seals.length > 1 && pickSeal) {
        var sealHit = seals.some(function (s) { return sealSame_(s, pickSeal); });
        if (!sealHit) {
          if (qtyOk && truckOk) sealNote = ' · หมายเหตุ Seal OCR Pick ' + pickSeal;
          else L.push({ s: 'FIELD_MISMATCH', r: 'Seal No. Pick List "' + pickSeal + '" ไม่ตรงกับแผน (' + seals.join(', ') + ')' });
        }
      }
    }
    if (cfg.CHECK_FORWARDER) {
      var fws = uniqPlan_(function (o) { return up(o.Forwarder); });
      var pickFw = up(p0.Forwarder);
      if (fws.length === 1 && fws[0]) {
        if (!pickFw) L.push({ s: 'INCOMPLETE_DATA', r: 'อ่าน Forwarder จาก Pick List ไม่ได้' });
        else if (!forwarderSame_(fws[0], pickFw)) {
          L.push({ s: 'FIELD_MISMATCH', r: 'Forwarder Plan "' + fws[0] + '" แต่ Pick List "' + pickFw + '"' });
        }
      }
    }
    var dests = uniqPlan_(function (o) { return up(o.Destination); });
    var pickDest = up(p0.Destination);
    if (dests.length === 1 && dests[0] && pickDest && !destSame_(dests[0], pickDest)) {
      L.push({ s: 'FIELD_MISMATCH', r: 'ปลายทาง Plan "' + dests[0] + '" แต่ Pick List "' + pickDest + '"' });
    }

    var invLabel = cl ? (inv + '-' + cl.trips.join(',')) : (trip !== '' ? (inv + '-' + trip) : inv);
    var detail = 'Invoice ' + invLabel + (cl ? ' (รวม ' + cl.keys.length + ' เที่ยวย่อยในรถคันเดียวกัน · Trip ' + cl.trip + ')' : '') + ' · รถ ' + (normTruck_(p0.CarNoNorm || p0.CarNo) || '-') +
      ' · Seal ' + (up(p0.SealNo) || '-') + ' · ' + (up(p0.Forwarder) || '-') + (sealNote || '');
    mtEmitPickRows_(out, t.rows, cust, inv, planQty, pickQty, L, detail, cl ? planQty : null);
  });

  // Pick ที่ไม่ถูกใช้ และไม่อยู่ในแผน
  var seen = {};
  picks.forEach(function (p) {
    var inv = mtInvBase_(p.Invoice);
    if (!inv) return;
    if (usedPickIds[pickId_(p)]) return;
    var trip = mtPickTrip_(p);
    var key = mtInvTripKey_(inv, trip);
    if (seen[key]) return;
    // ถ้าแผนมี invoice นี้แล้ว (ทุก trip ถูกจับหรือ NO_PICKLIST ไปแล้ว) ไม่แจ้ง NOT_IN_PLAN ซ้ำ
    if (planByInv[inv]) return;
    seen[key] = 1;
    var label = trip !== '' ? (inv + '-' + trip) : inv;
    out.push(mtRow_({
      Layer: 'PLAN_VS_PICKLIST', Level: 'TRIP', GroupKey: key, Invoice: inv, InTrip: trip || p.InTrip,
      PlanQty: '', PickQty: p.TotalQtyOnDoc || p.Qty || '', DocQty: '', PlanDateTime: '', DocDateTime: '', TripDetail: ''
    }, [{ s: 'NOT_IN_PLAN', r: 'Invoice ' + label + ' อยู่ใน Pick List แต่ไม่พบใน Plan ของวันนี้' }]));
  });
  return out;
}

/** เขียนผล Pick แยกตาม GroupKey ของ Dashboard (OrderNo|date หรือ Invoice|InTrip) */
function mtEmitPickRows_(out, rows, cust, inv, planQty, pickQty, L, detail, shownPlanQty) {
  var byGk = {};
  rows.forEach(function (o) {
    var gk = dashGroupKey_(cust.CompareLevel, o);
    if (!byGk[gk]) byGk[gk] = { rows: [], qty: 0 };
    byGk[gk].rows.push(o);
    byGk[gk].qty += Number(o.Qty) || 0;
  });
  Object.keys(byGk).forEach(function (gk) {
    var g = byGk[gk], o = g.rows[0];
    out.push(mtRow_({
      Layer: 'PLAN_VS_PICKLIST', Level: cust.CompareLevel || 'TRIP', GroupKey: gk,
      Invoice: inv || o.Invoice, InTrip: o.InTrip, OrderNo: o.OrderNo, OrderKey: o.OrderKey,
      Dock: o.ReceivingDock,
      PlanQty: shownPlanQty != null ? shownPlanQty : g.qty, PickQty: pickQty, DocQty: '',
      PlanDateTime: o.DeliveryDateTime, DocDateTime: '',
      TripDetail: (detail ? detail + ' · ' : '') + 'ยอดแผนกลุ่มนี้ ' + planQty
    }, L.slice()));
  });
}

// ---------- Layer 2: Plan vs เอกสารลูกค้า ----------

/** Dock มาตรฐาน: ตัวพิมพ์ใหญ่ ตัดช่องว่าง และ O→0 (OCR มักอ่าน P0 เป็น PO) */
function mtDock_(v) {
  return String(v == null ? '' : v).toUpperCase().replace(/\s+/g, '').replace(/O/g, '0');
}

/** อ่านการยืนยันเลื่อนวัน (Ack Reasons มี DATE_SHIFT) — key = GroupKey */
function mtDateShiftAcks_(date, customer) {
  var map = {}, cn = String(customer || '').toUpperCase();
  try {
    mtObjectsByDate_(SHEET.ACK, 'CheckDate', date, function (o) {
      return String(o.CustomerName || '').toUpperCase() === cn &&
        String(o.Reasons || '').split(',').indexOf('DATE_SHIFT') >= 0;
    }, true).forEach(function (o) {
      var key = String(o.TripKey || '').replace(/^DS\|/, '');
      if (!key) return;
      var at = o.AckAt instanceof Date ? o.AckAt : null;
      var prev = map[key];
      if (prev && prev.t > (at ? at.getTime() : 0)) return;
      map[key] = { by: String(o.AckBy || ''), at: at ? fmtDateTime_(at) : '', t: at ? at.getTime() : 0, note: String(o.Note || '') };
    });
  } catch (e) { /* ignore */ }
  return map;
}

/**
 * Honda Tax Invoice (Onhand): เลข Order บนใบกำกับภาษีบางใบสั้นกว่าแผน 1 หลัก (เช่น 2701101A00814 vs แผน 2701101A008140)
 * จับคู่แบบ "ขึ้นต้นเหมือนกัน" เฉพาะเมื่อตรงกับ Order ในแผนได้รายการเดียว (planOrders = object ที่ key คือ OrderNo)
 */
function mtAlignOrder_(docOrder, planOrders) {
  var o = String(docOrder == null ? '' : docOrder).trim();
  if (!o || planOrders[o] || o.length < 11) return o;
  var hit = Object.keys(planOrders).filter(function (p) {
    return p.length > o.length && p.length - o.length <= 2 && p.indexOf(o) === 0;
  });
  return hit.length === 1 ? hit[0] : o;
}

function mtMatchDocs_(date, cust, plan, cfg) {
  var out = [], day = cust.CompareLevel === 'ORDER_DAY', useDock = cust.CustomerName === 'TOYOTA';
  var tol = Number(cfg.TIME_TOLERANCE_MIN) || 0;
  var pkey = function (o) { return String(o.OrderNo || '') + (useDock ? '|' + mtDock_(o.ReceivingDock) : '') + '|' + String(o.PartNorm || ''); };
  var dkey = function (d) { return String(d.OrderNo || '') + (useDock ? '|' + mtDock_(d.Dock) : '') + '|' + String(d.PartNorm || ''); };
  var dateShifts = mtDateShiftAcks_(date, cust.CustomerName);

  var P = {}, porder = [];
  plan.forEach(function (o) {
    var k = pkey(o);
    if (!P[k]) { P[k] = { rows: [], qty: 0 }; porder.push(k); }
    P[k].rows.push(o); P[k].qty += Number(o.Qty) || 0;
  });
  var D = {};
  var custName = cust.CustomerName;
  var planOrd = {};
  plan.forEach(function (o) { if (o.OrderNo) planOrd[String(o.OrderNo)] = 1; });
  /**
   * ตัดเอกสารซ้ำ (เฉพาะใบสรุป/ใบส่งของ — ป้าย Kanban/Label นับทุกใบตามจริง)
   *
   * กติกา:
   *  1) แถวหลายบรรทัดในไฟล์เดียวกัน (Part เดียวกัน · Qty เท่ากัน · คนละ DeliveryPlace)
   *     → นับรวมทุกแถว ห้ามตัด
   *  2) อัปโหลดไฟล์คนละชื่อแต่เนื้อหาแถวเหมือนกัน → นับเฉพาะไฟล์แรก
   *  3) ป้าย LABEL/PART_TAG: TOTAL QTY ต่อใบสั่ง ไม่บวกซ้ำ (ถ้าหลายใบยอดไม่เท่า → conflict)
   *  4) SUMMARY / PART_DELIVERY_SUMMARY / DELIVERY_NOTE / KANBAN: บวกจำนวนทุกแถวที่ผ่าน
   */
  var SUMMABLE = { SUMMARY: 1, PART_DELIVERY_SUMMARY: 1, DELIVERY_NOTE: 1, DELIVERY_SLIP: 1, TAX_INVOICE: 1, KANBAN: 1, NISSAN_LABEL: 1 };
  var DEDUPE_TYPES = { SUMMARY: 1, PART_DELIVERY_SUMMARY: 1, DELIVERY_NOTE: 1, DELIVERY_SLIP: 1, TAX_INVOICE: 1 };
  var seenDoc = {}, dupFiles = {};
  mtObjectsByDate_(SHEET.DOCS, 'CheckDate', date, function (d) {
    return String(d.CustomerName).toUpperCase() === custName;
  }).filter(function (d) {
    var t = String(d.DocType || '');
    if (!DEDUPE_TYPES[t]) return true;
    // ลายเซ็นเนื้อหาแถว (ไม่รวม DocID — ใช้จับไฟล์ซ้ำ) แต่แยกหน้าเมื่อมี PageNo
    var sig = [
      t, d.OrderNo, d.OrderKey, d.PartNorm, d.Dock, d.Plant || '',
      fmtDate_(d.DocDate instanceof Date ? d.DocDate : parseDate_(d.DocDate)),
      d.DocTime, d.Qty, d.QtyDelivered, d.BoxCount, d.PageNo || ''
    ].join('|');
    var file = String(d.SourceFile || '');
    if (seenDoc[sig]) {
      if (seenDoc[sig] === file) return true; // แถวซ้ำในไฟล์เดียวกัน → นับ
      dupFiles[file] = true;                   // คนละไฟล์ เนื้อหาเดียวกัน → ข้าม
      return false;
    }
    seenDoc[sig] = file;
    return true;
  }).forEach(function (d) {
    if (d.DocType === 'TAX_INVOICE') d.OrderNo = mtAlignOrder_(d.OrderNo, planOrd);
    var k = dkey(d), g = D[k] = D[k] || {}, s = g[d.DocType] = g[d.DocType] || { qty: 0, del: 0, rows: [], conflict: false };
    var q = Number(d.Qty) || 0;
    if (d.Qty === '' || d.Qty === null || d.Qty === undefined) s.noQty = true;
    if (d.DocType === 'LABEL' || d.DocType === 'PART_TAG') {
      // TOTAL QTY ต่อใบสั่ง — ไม่บวกซ้ำ; ถ้ายอดต่างกันระหว่างป้าย = conflict
      if (s.rows.length && s.qty !== q) s.conflict = true;
      if (!s.rows.length) s.qty = q;
    } else {
      // SUMMARY / PDS / DN / KANBAN: รวมจำนวนทุกแถว (รวมแถว Part ซ้ำคนละ DeliveryPlace)
      s.qty += q;
    }
    s.del += Number(d.QtyDelivered) || 0;
    s.rows.push(d);
  });

  if (Object.keys(dupFiles).length) {
    Log.info('MATCH', 'พบไฟล์เอกสารซ้ำ นับครั้งเดียว: ' + Object.keys(dupFiles).join(', '), null, '', 0);
  }

  // Mitsubishi/Label: เอกสารมี Order แต่ Part ว่าง → map ไป Plan ที่มี Order นั้นเพียงรายการเดียว
  (function () {
    var byOrder = {};
    Object.keys(P).forEach(function (pk) {
      var ord = String(P[pk].rows[0].OrderNo || '');
      if (!ord) return;
      if (!byOrder[ord]) byOrder[ord] = [];
      byOrder[ord].push(pk);
    });
    Object.keys(D).forEach(function (dk) {
      if (P[dk]) return;
      var parts = dk.split('|');
      var ord = parts[0] || '';
      var last = parts[parts.length - 1];
      if (last) return; // มี PartNorm แล้ว
      if (!ord || !byOrder[ord] || byOrder[ord].length !== 1) return;
      var target = byOrder[ord][0];
      if (D[target]) {
        Object.keys(D[dk]).forEach(function (t) {
          if (!D[target][t]) {
            D[target][t] = D[dk][t];
          } else {
            var a = D[target][t], b = D[dk][t];
            a.rows = a.rows.concat(b.rows);
            // รวมจำนวนตามประเภท: summable บวก, LABEL ใช้ค่าที่มีแล้ว
            if (SUMMABLE[t]) {
              a.qty = (Number(a.qty) || 0) + (Number(b.qty) || 0);
              a.del = (Number(a.del) || 0) + (Number(b.del) || 0);
            } else if (!a.qty && b.qty) {
              a.qty = b.qty;
            }
            if (b.conflict) a.conflict = true;
            if (b.noQty) a.noQty = true;
          }
        });
      } else {
        D[target] = D[dk];
      }
      delete D[dk];
    });
  })();

  porder.forEach(function (k) {
    var p = P[k], f = p.rows[0], L = [], g = D[k] || {};
    var base = { Layer: 'PLAN_VS_DOC', Level: cust.CompareLevel, GroupKey: dashGroupKey_(cust.CompareLevel, f), Invoice: f.Invoice, InTrip: f.InTrip,
      OrderNo: f.OrderNo, OrderKey: f.OrderKey, Dock: f.ReceivingDock, PartNo: f.PartNumber, Article: f.Article, PlanQty: p.qty, PickQty: '',
      DocQty: '', PlanDateTime: day ? (f.DeliveryDate || f.DueDate) : f.DeliveryDateTime, DocDateTime: '' };
    if (p.rows.some(function (o) { return String(o.PlanStatus) === 'INCOMPLETE'; })) {
      var miss2 = [];
      p.rows.forEach(function (o) {
        String(o.MissingFields || '').split(',').forEach(function (m) {
          m = String(m || '').trim();
          if (!m) return;
          if (cust.CustomerName === 'TOYOTA' && (m === 'Invoice' || m === 'InTrip')) return;
          if (miss2.indexOf(m) < 0) miss2.push(m);
        });
      });
      if (miss2.length) {
        out.push(mtRow_(base, [{ s: 'PLAN_INCOMPLETE', r: 'Plan ยังไม่สมบูรณ์ ขาด: ' + miss2.join(', ') + ' — เทียบกับเอกสารไม่ได้' }])); return;
      }
    }
    var docQs = [];
    // ISUZU: Order แบบ Random ไม่มี Delivery Note — ใช้ PART TAG แทนได้ (ถ้ามี Delivery Note ใช้ใบส่งของเป็นหลัก)
    var needTypes = cust.DocTypes.map(function (t) {
      return (cust.CustomerName === 'ISUZU' && t === 'DELIVERY_NOTE' && !g.DELIVERY_NOTE && g.PART_TAG) ? 'PART_TAG' : t;
    });
    needTypes.forEach(function (t) {
      var s = g[t];
      if (!s) {
        var tip = t === 'KANBAN' ? 'อัปโหลดป้าย Kanban (KB) ให้ครบทุก Part' : (t === 'SUMMARY' ? 'อัปโหลดใบสรุป PDS ให้ครบ' : 'อัปโหลดเอกสาร ' + t + ' ให้ครบ');
        L.push({ s: 'INCOMPLETE_DATA', r: 'ไม่พบเอกสาร ' + t + ' ของ Part นี้ (Order ' + f.OrderNo + (useDock && f.ReceivingDock ? ' Dock ' + f.ReceivingDock : '') + ') — ' + tip });
        return;
      }
      docQs.push(s.qty);
      if (s.conflict) L.push({ s: 'INCOMPLETE_DATA', r: 'Label หลายใบของ Order เดียวกันระบุ TOTAL QTY ไม่เท่ากัน' });
      if (s.noQty) L.push({ s: 'INCOMPLETE_DATA', r: t + ': อ่านจำนวนจากเอกสารไม่ได้ — ตรวจป้าย/อัปโหลดใหม่ (ไม่นับเป็นจำนวนไม่ตรง)' });
      else if (s.qty !== p.qty) L.push({ s: 'QTY_MISMATCH', r: t + ': ' + s.qty + ' แต่ Plan ' + p.qty });
      if (t === 'DELIVERY_NOTE' && s.del !== s.qty) L.push({ s: 'QTY_MISMATCH', r: 'Delivery Pcs. ' + s.del + ' ไม่เท่ากับ Order Pcs. ' + s.qty });
      var d0 = s.rows[0];
      // Toyota:
      //   Part No. บน Kanban (42652-0KK30-00) = คีย์หลักคู่กับแผน (OrderNo+Dock+Part)
      //   Article No. บน Kanban = ช่อง Supplier Part No/Part Code (S0917) ต้องตรงกับ Article ในแผน
      //   รหัสใหญ่ M142 บนป้ายไม่ใช่ Article ของแผน — Parser ต้องดึง S0917 ไม่ใช่ M142
      // SUMMARY มักไม่มี Article → ข้ามเมื่อฝั่งเอกสารว่าง
      var pd = String(f.Article || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      var dd = String(d0.Article || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (pd.length > 1) pd = pd.charAt(0) + pFixDigits_(pd.slice(1));
      if (dd.length > 1) dd = dd.charAt(0) + pFixDigits_(dd.slice(1));
      if (pd && dd && pd !== dd) {
        // ถ้า OCR ไปจับรหัสใหญ่ M142 แทน S0917 — ไม่ถือว่าไม่ตรง (รหัสคนละชุด)
        var docLooksCustomerCode = /^[A-Z]{1,2}\d{2,4}$/.test(dd) && !/^[SRE]\d{4}$/.test(dd);
        var planLooksSupplier = /^[SRE]\d{4}$/.test(pd);
        if (!(cust.CustomerName === 'TOYOTA' && docLooksCustomerCode && planLooksSupplier)) {
          L.push({ s: 'FIELD_MISMATCH', r: t + ': Article ' + (d0.Article || dd) + ' แต่ Plan ' + (f.Article || pd) });
        }
      }
      // Tax Invoice ของ Honda: ผ่านถ้า Delivery to หรือ Plan Code ตรงกับ Dock ในแผน (แผน Onhand อาจเก็บ Plan Code เป็น Dock)
      var dockOk = mtDock_(d0.Dock) === mtDock_(f.ReceivingDock) || (t === 'TAX_INVOICE' && d0.Plant && mtDock_(d0.Plant) === mtDock_(f.ReceivingDock));
      if (!useDock && d0.Dock && f.ReceivingDock && !dockOk) {
        L.push({ s: 'FIELD_MISMATCH', r: t + ': Dock ' + d0.Dock + ' แต่ Plan ' + f.ReceivingDock });
      }
      if (cust.CustomerName === 'MITSUBISHI' && d0.Plant && f.DeliveryPlace1 && String(d0.Plant).toUpperCase() !== String(f.DeliveryPlace1).toUpperCase()) {
        L.push({ s: 'FIELD_MISMATCH', r: t + ': Plant ' + d0.Plant + ' แต่ Plan ' + f.DeliveryPlace1 });
      }
      // วัน-เวลา — กติกาเดียวกันทุกลูกค้า (รวม CompareTime เช่น Toyota / Isuzu)
      // ผ่านเมื่อ: ตรงวัน/เวลาแผน | ตรง OrgDate (เลื่อนวัน) | มียืนยัน DATE_SHIFT
      (function () {
        var pday = parseDate_(f.DeliveryDate) || parseDate_(f.DueDate);
        var pdue = parseDate_(f.DueDate);
        var orgDay = parseDate_(f.OrgDate);
        var gk = dashGroupKey_(cust.CompareLevel, f);
        var shiftAck = dateShifts[gk] || dateShifts[k] || null;
        var pushShift = function (note) {
          if (!note) return;
          if (!base._dateShiftNotes) base._dateShiftNotes = [];
          if (base._dateShiftNotes.indexOf(note) < 0) base._dateShiftNotes.push(note);
        };

        if (cust.CompareTime && t !== 'TAX_INVOICE') {   // Tax Invoice ไม่มีเวลา — เทียบเฉพาะวัน (ใช้กิ่ง else)
          var dt = mtDT_(d0.DocDate, d0.DocTime);
          var pt = f.DeliveryDateTime instanceof Date ? f.DeliveryDateTime : null;
          if (!pt && pday) pt = mtDT_(pday, f.DeliveryTime);
          if (!dt) {
            L.push({ s: 'INCOMPLETE_DATA', r: t + ': อ่านวัน-เวลาจากเอกสารไม่ได้' });
            return;
          }
          base.DocDateTime = dt;
          var matchPlanTime = !!(pt && Math.abs(dt.getTime() - pt.getTime()) <= tol * 60000);
          var matchPlanDay = !!(pday && fmtDate_(dt) === fmtDate_(pday)) || !!(pdue && fmtDate_(dt) === fmtDate_(pdue));
          var matchOrgDay = !!(orgDay && fmtDate_(dt) === fmtDate_(orgDay));
          var orgPt = null;
          if (orgDay && pt) {
            orgPt = new Date(orgDay.getFullYear(), orgDay.getMonth(), orgDay.getDate(),
              pt.getHours(), pt.getMinutes(), pt.getSeconds());
          } else if (orgDay && f.DeliveryTime) {
            orgPt = mtDT_(orgDay, f.DeliveryTime);
          }
          var matchOrgTime = !!(orgPt && Math.abs(dt.getTime() - orgPt.getTime()) <= tol * 60000);

          if (matchPlanTime || (matchPlanDay && !pt)) {
            /* ตรงแผน */
          } else if (matchOrgTime || matchOrgDay) {
            pushShift('เลื่อนจาก ' + fmtDMY_(orgDay) + ' → แผนส่ง ' + (pday ? fmtDMY_(pday) : fmtDMY_(date)) +
              (matchOrgTime && orgPt ? ' (เวลาเดิม ' + fmtDateTime_(orgPt) + ')' : ''));
          } else if (shiftAck) {
            pushShift('ยืนยันเลื่อนวันแล้ว' + (shiftAck.by ? ' โดย ' + shiftAck.by : '') +
              (shiftAck.at ? ' (' + shiftAck.at + ')' : '') + (shiftAck.note ? ' — ' + shiftAck.note : ''));
          } else {
            L.push({
              s: 'DATETIME_MISMATCH',
              r: t + ': เวลา ' + fmtDateTime_(dt) + ' แต่ Plan ' + (pt ? fmtDateTime_(pt) : (pday ? fmtDMY_(pday) : '-')) +
                (orgDay ? ' (OrgDate ' + fmtDMY_(orgDay) + ')' : '')
            });
          }
        } else {
          var dday = d0.DocDate instanceof Date ? d0.DocDate : parseDate_(d0.DocDate);
          if (!dday) {
            L.push({ s: 'INCOMPLETE_DATA', r: t + ': อ่านวันที่จากเอกสารไม่ได้' });
            return;
          }
          base.DocDateTime = dday;
          var matchPlan = (pday && fmtDate_(dday) === fmtDate_(pday)) || (pdue && fmtDate_(dday) === fmtDate_(pdue));
          var matchOrg = !!(orgDay && fmtDate_(dday) === fmtDate_(orgDay));
          if (matchPlan) {
            /* ปกติ */
          } else if (matchOrg) {
            pushShift('เลื่อนจาก ' + fmtDMY_(orgDay) + ' → แผนส่ง ' + (pday ? fmtDMY_(pday) : fmtDMY_(date)));
          } else if (shiftAck) {
            pushShift('ยืนยันเลื่อนวันแล้ว' + (shiftAck.by ? ' โดย ' + shiftAck.by : '') +
              (shiftAck.at ? ' (' + shiftAck.at + ')' : '') + (shiftAck.note ? ' — ' + shiftAck.note : ''));
          } else if (pday) {
            L.push({
              s: 'DATETIME_MISMATCH',
              r: t + ': วันที่ ' + fmtDMY_(dday) + ' แต่ Plan ' + fmtDMY_(pday) +
                (orgDay ? ' (OrgDate ' + fmtDMY_(orgDay) + ')' : '')
            });
          }
        }
      })();
    });
    base.DocQty = docQs.length ? docQs.join(' / ') : '';
    var shiftBits = (base._dateShiftNotes || []).slice();
    delete base._dateShiftNotes;
    if (day) {
      base.TripDetail = p.rows.length + ' รายการ (รวมทุกเที่ยวของวัน)' +
        (shiftBits.length ? ' · ' + shiftBits.join(' · ') : '');
    } else if (shiftBits.length) {
      base.TripDetail = (base.TripDetail ? base.TripDetail + ' · ' : '') + shiftBits.join(' · ');
    }
    out.push(mtRow_(base, L));
  });
  Object.keys(D).forEach(function (k) {
    if (P[k]) return;
    // PART TAG ของ Order ที่ครบกำหนดคนละวันกับวันที่ตรวจ (เช่น 10/12 ตอนตรวจ 09/12) ไม่ใช่ความผิดปกติ — ข้าม
    var tagOnly = Object.keys(D[k]).every(function (t) { return t === 'PART_TAG'; });
    if (tagOnly) {
      var td = D[k].PART_TAG.rows[0].DocDate;
      td = td instanceof Date ? td : parseDate_(td);
      if (td && fmtDate_(td) !== fmtDate_(date)) return;
    }
    var s = D[k][Object.keys(D[k])[0]], d0 = s.rows[0];
    out.push(mtRow_({ Layer: 'PLAN_VS_DOC', Level: cust.CompareLevel, GroupKey: k, OrderNo: d0.OrderNo, OrderKey: d0.OrderKey, Dock: d0.Dock, PartNo: d0.PartNo, Article: d0.Article, DocQty: s.qty },
      [{ s: 'NOT_IN_PLAN', r: 'พบในเอกสาร (' + Object.keys(D[k]).join(', ') + ') แต่ไม่พบใน Plan ของวันนี้: ' + k }]));
  });
  return out;
}

// ---------- เขียน MatchingResult ----------

function mtWriteResults_(date, cust, rows, runId, layers) {
  var H = HEADERS.MatchingResult, now = new Date(), scanned = {};
  function keep(get) {
    return ['Layer', 'GroupKey', 'OrderNo', 'PartNo', 'Dock', 'PlanQty', 'PickQty', 'DocQty'].map(function (h) {
      var v = get(h); return v === undefined || v === null ? '' : String(v);
    }).join('|');
  }
  withLock_(function () {
    var sh = getSheet_(SHEET.RESULT), I = indexMap_(H);
    if (sh.getLastRow() > 1) {
      var rng = sh.getRange(2, I.IsLatest + 1, sh.getLastRow() - 1, 1), key = sh.getRange(2, 1, sh.getLastRow() - 1, H.length).getValues();
      var flags = rng.getValues();
      key.forEach(function (r, i) {
        if (String(flags[i][0]).toUpperCase() === 'TRUE' && mtSameDay_(r[I.CheckDate], date) && String(r[I.CustomerName]).toUpperCase() === cust.CustomerName && layers.indexOf(r[I.Layer]) >= 0) {
          flags[i][0] = false;
          if (r[I.ScanStatus] === 'SCANNED') scanned[keep(function (h) { return r[I[h]]; })] = true;
        }
      });
      rng.setValues(flags);
    }
    var vals = rows.map(function (o, i) {
      o.ResultID = runId + '-' + (i + 1); o.RunID = runId; o.CheckDate = date; o.CustomerName = cust.CustomerName; o.ScanStatus = o.Status === 'PASS' && scanned[keep(function (h) { return o[h]; })] ? 'SCANNED' : 'PENDING'; o.IsLatest = true; o.CheckedAt = now;
      return H.map(function (h) { return o[h] === undefined || o[h] === null ? '' : o[h]; });
    });
    appendRows_(sh, vals, H.length, formatRow_(SHEET.RESULT));
  });
}

/** เทียบทั้งสองชั้นของลูกค้าหนึ่งรายในวันที่กำหนด แล้วเขียนผล */
function mtRunMatch_(date, custName, runId) {
  var cust = getCustomers_().filter(function (c) { return c.CustomerName === String(custName || '').toUpperCase(); })[0];
  if (!cust) throw ocrError_('ไม่พบลูกค้า "' + custName + '" ในตาราง Config');
  if (!cust.Active) throw ocrError_('ลูกค้า ' + cust.CustomerName + ' ยังไม่เปิดใช้ (Active = FALSE) — เปิดในแท็บ Config ก่อน');
  if (!cust.Parser) throw ocrError_('ลูกค้า ' + cust.CustomerName + ' ยังไม่ได้ระบุ Parser ใน Config');
  var cfg = getConfig_(), plan = mtPlanRows_(date, cust.CustomerName);
  if (!plan.length) {
    throw ocrError_('ไม่พบ Plan ของ ' + cust.CustomerName + ' วันที่ ' + fmtDMY_(date) +
      ' — ตรวจว่า DueDate ตรงกัน และได้นำเข้า Plan แล้ว');
  }
  var rows = mtMatchPick_(date, cust, plan, cfg).concat(mtMatchDocs_(date, cust, plan, cfg));
  mtWriteResults_(date, cust, rows, runId, ['PLAN_VS_PICKLIST', 'PLAN_VS_DOC']);
  var sum = { total: rows.length, pass: 0, fail: 0, doc: { total: 0, pass: 0, fail: 0 }, pick: { total: 0, pass: 0, fail: 0 } };
  rows.forEach(function (r) {
    var ok = r.Status === 'PASS', L = r.Layer === 'PLAN_VS_PICKLIST' ? sum.pick : sum.doc;   // แยกผลชั้นเอกสาร / ชั้น Pick List (หน้าเอกสารจัดส่งแสดงเฉพาะชั้นเอกสารเป็นหลัก)
    if (ok) { sum.pass++; L.pass++; } else { sum.fail++; L.fail++; }
    L.total++;
  });
  Log.info('MATCH', cust.CustomerName + ' ' + fmtDate_(date) + ': ผ่าน ' + sum.pass + ' / ไม่ผ่าน ' + sum.fail, null, '', 0);
  return { summary: sum, rows: rows.slice(0, 800).map(function (r) {
    return {
      layer: r.Layer, key: r.GroupKey, part: r.PartNo || r.Article || '',
      status: r.Status, reason: r.Reason,
      planQty: r.PlanQty, pickQty: r.PickQty, docQty: r.DocQty,
      detail: r.TripDetail || ''
    };
  }) };
}

// ---------- Endpoints ----------

function mtParseFiles_(files, parseFn, sheetName, date, batchId, cfgMax, extra) {
  var res = [];
  var all = files || [];
  var limit = Number(cfgMax) || 80;
  if (all.length > limit) {
    Log.warn('PARSE', 'ไฟล์ ' + all.length + ' ชิ้น เกินเพดาน ' + limit + ' — ประมวลผลเฉพาะ ' + limit + ' ไฟล์แรก (เพิ่ม MAX_FILES_PER_BATCH ใน Config ได้)');
  }
  var list = all.slice(0, limit);
  var ok = [], bad = {};
  list.forEach(function (f) {
    var name = normText_(f.name) || 'file';
    var text = String(f.text || '');
    // ถ้ามี textFileId ให้อ่านฉบับเต็มจาก Drive (กันข้อความถูกตัดตอนส่งจากเบราว์เซอร์)
    if (f.textFileId) {
      try {
        var full = ocrReadTextFile_(f.textFileId);
        if (full && full.length > text.length) text = full;
        else if (!text.trim() && full) text = full;
      } catch (eRd) {
        Log.warn('PARSE', 'อ่าน textFileId ไม่สำเร็จ', (eRd && eRd.message) || String(eRd), name);
      }
    }
    var r;
    if (!text.trim()) {
      res.push({ name: name, status: 'UNREADABLE', count: 0, docType: '', warnings: ['ไม่มีข้อความจาก OCR — ไฟล์อาจเบลอหรือไม่ใช่เอกสาร'] });
      Log.warn('PARSE', 'ข้อความว่าง', null, name);
      return;
    }
    try { r = parseFn(text, name); } catch (e) { r = { ok: false, records: [], warnings: [(e && e.message) || String(e)] }; }
    if (!r || !r.ok) {
      bad[name] = true;
      res.push({ name: name, status: 'UNREADABLE', count: 0, docType: (r && r.docType) || '', warnings: ((r && r.error) ? [r.error] : []).concat((r && r.warnings) || []) });
      Log.warn('PARSE', 'UNREADABLE', { warnings: ((r && r.warnings) || []).slice(0, 2), textHead: text.slice(0, 700) }, name);
      return;
    }
    // ไล่บั๊ก: Pick List ที่มีหน้าซึ่ง "ข้อมูลไม่ครบ/ยอดไม่ตรง Total" -> เก็บวิธีแยกหน้า + ต้นข้อความลง Log (ดูได้ในแท็บ Log)
    try {
      var badPages = {};
      (r.records || []).forEach(function (x) { if (x && x._ok === false) badPages[x.PageNo + '|' + x.CallNo] = 1; });
      var nBad = Object.keys(badPages).length;
      if (r.method && nBad) {
        Log.warn('PARSE_DIAG', 'Pick List ' + nBad + ' หน้ายังตรวจยอดไม่ครบ (วิธีแยกหน้า: ' + r.method + ', รวม ' + r.pages + ' หน้า)',
          { textHead: text.slice(0, 700) }, name);
      }
    } catch (eDiag) { /* ไม่กระทบงานหลัก */ }
    var stamp = { BatchID: batchId || '', CheckDate: date, SourceFile: name, CreatedAt: new Date() };
    Object.keys(extra || {}).forEach(function (k) { stamp[k] = extra[k]; });
    // เก็บไว้ก่อน แล้วลบ/เขียนรวดเดียวตอนท้าย (เร็วกว่าทำทีละไฟล์มาก)
    ok.push({ name: name, rows: mtBuildRows_(sheetName, r.records, stamp) });
    res.push({
      name: name,
      status: 'OK',
      docType: r.docType || '',
      count: r.count || r.records.length,
      warnings: r.warnings || [],
      invoices: r.invoices || [],
      pages: r.pages || ''
    });
  });
  // ไฟล์ที่อ่านไม่ได้ในรอบนี้: ลบแถวเก่าของไฟล์ชื่อเดียวกัน (กันข้อมูลเก่าที่อ่านผิดค้างอยู่ในแท็บ)
  if (Object.keys(bad).length) {
    mtDeleteRows_(sheetName, function (o) { return mtSameDay_(o.CheckDate, date) && bad[String(o.SourceFile)] === true; });
  }
  if (ok.length) {
    var names = {}, allRows = [];
    ok.forEach(function (x) { names[x.name] = true; allRows = allRows.concat(x.rows); });
    // ลบแถวเก่าของไฟล์เหล่านี้ในวันเดียวกัน (กันซ้ำตอนอัปโหลดซ้ำ) แล้วเขียนใหม่ทีเดียว
    mtDeleteRows_(sheetName, function (o) { return mtSameDay_(o.CheckDate, date) && names[String(o.SourceFile)] === true; });
    if (allRows.length) {
      withLock_(function () { appendRows_(getSheet_(sheetName), allRows, HEADERS[sheetName].length, formatRow_(sheetName)); });
    }
  }
  return res;
}

/**
 * ตรวจความครบของเอกสาร Toyota วันนี้: ต้องมีทั้ง Kanban (KB) และ Part Delivery Summary (PDS)
 * คืน { kanbanFiles, summaryFiles, kanbanParts, summaryParts, alerts:[{level,code,message}] }
 */
function mtToyotaDocCoverage_(date, custName) {
  var docs = mtObjectsByDate_(SHEET.DOCS, 'CheckDate', date, function (d) {
    return String(d.CustomerName || '').toUpperCase() === String(custName || '').toUpperCase();
  });
  var kbFiles = {}, pdsFiles = {}, kbParts = {}, pdsParts = {};
  docs.forEach(function (d) {
    var t = String(d.DocType || '').toUpperCase();
    var fn = String(d.SourceFile || '');
    var part = String(d.PartNorm || d.PartNo || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    var order = String(d.OrderNo || '');
    var dock = String(d.Dock || '');
    var key = order + '|' + dock + '|' + part;
    if (t === 'KANBAN') {
      if (fn) kbFiles[fn] = true;
      if (part) kbParts[key] = true;
    } else if (t === 'SUMMARY') {
      if (fn) pdsFiles[fn] = true;
      if (part) pdsParts[key] = true;
    }
  });
  var kbN = Object.keys(kbFiles).length, pdsN = Object.keys(pdsFiles).length;
  var kbP = Object.keys(kbParts).length, pdsP = Object.keys(pdsParts).length;
  var alerts = [];
  if (!docs.length) {
    alerts.push({ level: 'warn', code: 'NO_DOCS', message: 'ยังไม่มีเอกสาร Toyota ของวันนี้ — อัปโหลดทั้ง KB (Kanban) และ PDS (Part Delivery Summary)' });
  } else if (kbN && !pdsN) {
    alerts.push({ level: 'warn', code: 'MISSING_PDS', message: 'พบ Kanban (KB) ' + kbN + ' ไฟล์ แต่ยังไม่มี PDS — ตอนส่งสินค้าต้องมีเอกสารคู่กัน อัปโหลด Part Delivery Summary เพิ่ม' });
  } else if (pdsN && !kbN) {
    alerts.push({ level: 'warn', code: 'MISSING_KB', message: 'พบ PDS ' + pdsN + ' ไฟล์ แต่ยังไม่มี Kanban (KB) — ตอนส่งสินค้าต้องมีเอกสารคู่กัน อัปโหลดป้าย Kanban เพิ่ม' });
  } else if (kbN && pdsN) {
    // ครบระดับไฟล์ — ตรวจว่า Part ฝั่งหนึ่งมีแต่อีกฝั่งไม่มี
    var onlyKb = 0, onlyPds = 0;
    Object.keys(kbParts).forEach(function (k) { if (!pdsParts[k]) onlyKb++; });
    Object.keys(pdsParts).forEach(function (k) { if (!kbParts[k]) onlyPds++; });
    if (onlyKb > 0) {
      alerts.push({ level: 'warn', code: 'PART_NO_PDS', message: 'มี ' + onlyKb + ' Part บน Kanban ที่ยังไม่พบใน PDS — ตรวจว่าอัปโหลด PDS ครบทุก Order/Dock' });
    }
    if (onlyPds > 0) {
      alerts.push({ level: 'warn', code: 'PART_NO_KB', message: 'มี ' + onlyPds + ' Part บน PDS ที่ยังไม่พบใน Kanban — ตรวจว่าอัปโหลดป้าย KB ครบ' });
    }
    if (!onlyKb && !onlyPds) {
      alerts.push({ level: 'ok', code: 'PAIR_OK', message: 'เอกสาร Toyota ครบคู่แล้ว: Kanban ' + kbN + ' ไฟล์ (' + kbP + ' Part) + PDS ' + pdsN + ' ไฟล์ (' + pdsP + ' Part)' });
    }
  } else {
    alerts.push({ level: 'warn', code: 'UNKNOWN_TYPE', message: 'อ่านเอกสารได้แต่ยังไม่ระบุเป็น Kanban หรือ PDS — ตรวจชื่อไฟล์ (KB-… / PDS-…) และความชัดของภาพ' });
  }
  return {
    kanbanFiles: kbN,
    summaryFiles: pdsN,
    kanbanParts: kbP,
    summaryParts: pdsP,
    alerts: alerts
  };
}

/** req: { date:'yyyy-MM-dd', batchId, files:[{name,text}] } — บันทึก Pick List ของวัน แล้วคืนลูกค้าที่มีงานในวันนั้น
 *  files ว่าง = ดึงรายชื่อลูกค้าจาก Plan อย่างเดียว (กรณีอัปโหลดไปแล้ว อยากไปขั้นถัดไป)
 */
function submitPickList(pin, req) {
  return runGuarded_('PICKLIST', pin, true, function () {
    var date = parseDate_(req && req.date);
    if (!date) throw ocrError_('วันที่ไม่ถูกต้อง — เลือกวันที่ใหม่แล้วลองอีกครั้ง');
    var cfg = getConfig_(), customers = getCustomers_();
    var files = [];
    var hasFiles = req && req.files && req.files.length;
    if (hasFiles) {
      files = mtParseFiles_(req.files, function (t) {
        return parsePickListText_(t, { customers: customers });
      }, SHEET.PICKLIST, date, req.batchId || '', Number(cfg.MAX_FILES_PER_BATCH) || 80);
      var okCount = files.filter(function (f) { return f.status === 'OK'; }).length;
      if (!okCount) {
        var hints = [];
        files.forEach(function (f) {
          (f.warnings || []).slice(0, 2).forEach(function (w) { if (hints.indexOf(w) < 0) hints.push(w); });
        });
        var msg = 'อ่าน/แยกข้อมูล Pick List ไม่สำเร็จ';
        if (hints.length) msg += '\n• ' + hints.slice(0, 4).join('\n• ');
        msg += '\n\nแนะนำ: เปิดหน้า «ทดสอบ OCR» อัปโหลดไฟล์เดียวกัน ดูข้อความที่อ่านได้ — ถ้าข้อความว่าง ให้บันทึก PDF เป็นรูป JPG แล้วลองใหม่';
        throw ocrError_(msg);
      }
    } else {
      // ไม่มีไฟล์ใหม่ — ตรวจว่ามี Pick List ของวันนี้แล้ว หรือมี Plan ก็พอให้ไปขั้นเลือกลูกค้า
      var existing = mtObjectsByDate_(SHEET.PICKLIST, 'CheckDate', date);
      if (!existing.length) {
        var planDay = mtObjectsByDate_(SHEET.PLAN, 'DueDate', date, function (o) { return String(o.RowState) === 'ACTIVE'; });
        if (!planDay.length) {
          throw ocrError_('ยังไม่มีไฟล์ Pick List และไม่พบ Plan วันที่ ' + fmtDMY_(date) +
            ' — นำเข้า Plan ก่อน แล้วอัปโหลด Shipment Pick List');
        }
      }
    }
    // สรุป Invoice ที่อยู่ในชีต PickList ของวันนี้ — ช่วยไล่กรณี NO_PICKLIST
    var pickInvs = {};
    mtObjectsByDate_(SHEET.PICKLIST, 'CheckDate', date).forEach(function (p) {
      var inv = mtInvBase_(p.Invoice);
      if (!inv) return;
      var trip = mtPickTrip_(p);
      var k = trip !== '' ? inv + '-' + trip : inv;
      pickInvs[k] = 1;
    });
    var invList = Object.keys(pickInvs).sort();
    if (invList.length && invList.length < 5) {
      Log.warn('PICKLIST', 'Invoice ที่อ่านได้มีน้อย (' + invList.length + ')', { invoices: invList }, '');
    } else {
      Log.info('PICKLIST', 'Invoice ในชีต ' + invList.length + ' ใบ', { invoices: invList.slice(0, 40) }, '');
    }
    return {
      ok: true,
      files: files,
      customers: mtDayCustomers_(date),
      pickInvoices: invList,
      pickCount: invList.length
    };
  });
}

/** req: { date, customer, batchId, files:[{name,text}] } — บันทึกเอกสารลูกค้า แล้วเทียบทันที (files ว่าง = เทียบใหม่จากข้อมูลที่มี) */
function submitDocs(pin, req) {
  return runGuarded_('MATCH', pin, true, function (runId) {
    var date = parseDate_(req && req.date);
    if (!date) throw ocrError_('วันที่ไม่ถูกต้อง — เลือกวันที่ใหม่แล้วลองอีกครั้ง');
    var cust = String(req.customer || '').trim().toUpperCase();
    if (!cust) throw ocrError_('ยังไม่ได้เลือกลูกค้า');
    var cfg = getConfig_();
    var customers = getCustomers_(), dests = getKnownDestinations_(cust);
    var files = [];
    if (req.files && req.files.length) {
      files = mtParseFiles_(req.files, function (t, fileName) {
        return parseCustomerDocText_(cust, t, { customers: customers, knownDestinations: dests, fileName: fileName });
      }, SHEET.DOCS, date, req.batchId || '', Number(cfg.MAX_FILES_PER_BATCH) || 80, { CustomerName: cust });
      var okCount = files.filter(function (f) { return f.status === 'OK'; }).length;
      // ถ้าอัปโหลดมาแต่ไม่มีไฟล์ที่อ่านได้ — ยังอนุญาตให้เทียบจากข้อมูลเดิมที่มีอยู่
      if (!okCount && !mtObjectsByDate_(SHEET.DOCS, 'CheckDate', date, function (d) {
        return String(d.CustomerName).toUpperCase() === cust;
      }).length) {
        throw ocrError_('อ่านเอกสารลูกค้าไม่สำเร็จ และยังไม่มีข้อมูลเดิมของวันนี้ — อัปโหลดใหม่');
      }
    }
    var m = mtRunMatch_(date, cust, runId);
    var coverage = null, alerts = [];
    if (cust === 'TOYOTA') {
      coverage = mtToyotaDocCoverage_(date, cust);
      alerts = coverage.alerts || [];
      // เตือนระดับไฟล์ในรอบอัปโหลดนี้
      if (files.length) {
        var batchKb = 0, batchPds = 0, batchOther = 0;
        files.forEach(function (f) {
          if (f.status !== 'OK') return;
          if (f.docType === 'KANBAN') batchKb++;
          else if (f.docType === 'SUMMARY') batchPds++;
          else batchOther++;
        });
        if (batchKb && !batchPds && coverage.summaryFiles === 0) {
          alerts.unshift({
            level: 'warn',
            code: 'BATCH_KB_ONLY',
            message: 'รอบนี้พบเฉพาะ Kanban (KB) ' + batchKb + ' ไฟล์ — ยังต้องอัปโหลด PDS (Part Delivery Summary) คู่กัน'
          });
        } else if (batchPds && !batchKb && coverage.kanbanFiles === 0) {
          alerts.unshift({
            level: 'warn',
            code: 'BATCH_PDS_ONLY',
            message: 'รอบนี้พบเฉพาะ PDS ' + batchPds + ' ไฟล์ — ยังต้องอัปโหลด Kanban (KB) คู่กัน'
          });
        }
        if (batchOther) {
          alerts.push({
            level: 'warn',
            code: 'BATCH_UNKNOWN',
            message: 'มี ' + batchOther + ' ไฟล์ที่อ่านชนิดเอกสารไม่ชัด — ตรวจว่าเป็น KB หรือ PDS และภาพชัดพอ'
          });
        }
      }
    }
    var pickInvs = {};
    mtObjectsByDate_(SHEET.PICKLIST, 'CheckDate', date).forEach(function (p) {
      var inv = mtInvBase_(p.Invoice);
      if (!inv) return;
      var trip = mtPickTrip_(p);
      pickInvs[trip !== '' ? inv + '-' + trip : inv] = 1;
    });
    return {
      ok: true,
      files: files,
      summary: m.summary,
      rows: m.rows,
      alerts: alerts,
      coverage: coverage,
      pickInvoices: Object.keys(pickInvs).sort(),
      pickCount: Object.keys(pickInvs).length
    };
  });
}