/**
 * PickListAll.gs
 * อัปโหลด Shipment Pick List รวมครั้งเดียว แล้วเทียบกับแผนของ "ทุกลูกค้า" ที่มีงานในวันนั้น
 *
 *  - ใช้ mtParseFiles_ / parsePickListText_ / mtMatchPick_ ของเดิมใน Matcher.gs / Parsers.gs (ไม่แก้ของเดิม)
 *  - เขียนผลเฉพาะชั้น PLAN_VS_PICKLIST ลง MatchingResult (ไม่แตะผลชั้นเอกสารลูกค้า)
 *  - ลูกค้าที่ยังไม่เปิดใช้ใน Config (Active = FALSE) หรือยังไม่มี Parser (เช่น HONDA, MG) -> ข้าม แสดงเป็น skipped
 *  - ผลจัดกลุ่ม: ลูกค้า -> Order -> เที่ยว/Invoice
 */

/** เทียบเฉพาะชั้น Plan vs Pick List ของลูกค้าหนึ่งราย แล้วเขียนผล */
function mtRunPickOnly_(date, cust, runId, planAll, noWrite) {
  var cfg = getConfig_();
  var plan = (planAll || mtPlanRows_(date, cust.CustomerName));
  if (planAll) {
    plan = planAll.filter(function (o) { return String(o.CustomerName).toUpperCase() === cust.CustomerName; });
  }
  if (!plan.length) return { plan: [], rows: [] };
  var rows = mtMatchPick_(date, cust, plan, cfg);
  if (!noWrite) mtWriteResults_(date, cust, rows, runId + '-' + cust.CustomerName, ['PLAN_VS_PICKLIST']);   // noWrite = เปิดดูอย่างเดียว ไม่เขียนผล
  return { plan: plan, rows: rows };
}

/** ข้อมูลตัวช่วยแสดงผล: คีย์เที่ยวจากแผน -> ปลายทาง/ทะเบียน/Seal/Forwarder/Dock */
function plInfoFromPlan_(cust, plan) {
  var by = {};
  plan.forEach(function (o) {
    var gk = dashGroupKey_(cust.CompareLevel, o);
    var g = by[gk] = by[gk] || { dest: '', truck: '', seal: '', forwarder: '', dock: '', invoice: '', inTrip: '', orderNo: '', orderKey: '', time: '' };
    if (o.Destination && !g.dest) g.dest = String(o.Destination);
    if (o.IDTruck && !g.truck) g.truck = String(o.IDTruck);
    if (o.SealNo && !g.seal) g.seal = String(o.SealNo);
    if (o.Forwarder && !g.forwarder) g.forwarder = String(o.Forwarder);
    if (o.ReceivingDock && !g.dock) g.dock = String(o.ReceivingDock);
    if (o.Invoice && !g.invoice) g.invoice = String(o.Invoice);
    if (o.InTrip !== '' && o.InTrip != null && !g.inTrip) g.inTrip = String(o.InTrip);
    if (o.OrderNo && !g.orderNo) g.orderNo = String(o.OrderNo);
    if (o.OrderKey && !g.orderKey) g.orderKey = String(o.OrderKey);
    if (o.DeliveryTime && (!g.time || String(o.DeliveryTime) < g.time)) g.time = String(o.DeliveryTime);
  });
  return by;
}

/** ข้อมูลจาก Pick List ของวัน: Invoice+Trip -> ทะเบียน/Seal/Forwarder */
function plPickInfo_(date) {
  var by = {};
  mtObjectsByDate_(SHEET.PICKLIST, 'CheckDate', date).forEach(function (p) {
    var inv = mtInvBase_(p.Invoice);
    if (!inv) return;
    var k = mtInvTripKey_(inv, mtPickTrip_(p));
    var g = by[k] = by[k] || { truck: '', seal: '', forwarder: '' };
    var tr = String(p.CarNoNorm || p.CarNoRaw || '');
    if (tr && !g.truck) g.truck = tr;
    if (p.SealNo && !g.seal) g.seal = String(p.SealNo);
    if (p.Forwarder && !g.forwarder) g.forwarder = String(p.Forwarder);
  });
  return by;
}

/**
 * req: { date:'yyyy-MM-dd', batchId, files:[{name,text,textFileId}] }
 *  files ว่าง = เทียบใหม่จาก Pick List ที่บันทึกไว้แล้วของวันนั้น
 */
function plCompute_(runId, req, noWrite) {
    var date = parseDate_(req && req.date);
    if (!date) throw ocrError_('วันที่ไม่ถูกต้อง — เลือกวันที่ใหม่แล้วลองอีกครั้ง');
    var cfg = getConfig_(), customers = getCustomers_();
    if (noWrite && !mtObjectsByDate_(SHEET.PICKLIST, 'CheckDate', date).length) {
      return { ok: true, empty: true, date: fmtDate_(date), message: 'ยังไม่มี Pick List ของวันที่ ' + fmtDMY_(date) };
    }

    // 1) อ่านและบันทึก Pick List (ถ้ามีไฟล์ใหม่)
    var files = [];
    if (req.files && req.files.length) {
      files = mtParseFiles_(req.files, function (t) {
        return parsePickListText_(t, { customers: customers });
      }, SHEET.PICKLIST, date, req.batchId || '', Number(cfg.MAX_FILES_PER_BATCH) || 80);
      var okCount = files.filter(function (f) { return f.status === 'OK'; }).length;
      if (!okCount && !mtObjectsByDate_(SHEET.PICKLIST, 'CheckDate', date).length) {
        var hints = [];
        files.forEach(function (f) { (f.warnings || []).slice(0, 2).forEach(function (w) { if (hints.indexOf(w) < 0) hints.push(w); }); });
        throw ocrError_('อ่าน/แยกข้อมูล Pick List ไม่สำเร็จ' + (hints.length ? '\n• ' + hints.slice(0, 4).join('\n• ') : ''));
      }
    } else if (!mtObjectsByDate_(SHEET.PICKLIST, 'CheckDate', date).length) {
      throw ocrError_('ยังไม่มี Pick List ของวันที่ ' + fmtDMY_(date) + ' — อัปโหลดไฟล์ก่อน');
    }

    // 2) แผนของวัน (อ่านครั้งเดียว) แล้วแยกตามลูกค้า
    var planAll = mtObjectsByDate_(SHEET.PLAN, 'DueDate', date, function (o) { return String(o.RowState) === 'ACTIVE'; });
    if (!planAll.length && noWrite) {
      return { ok: true, empty: true, date: fmtDate_(date), message: 'มี Pick List แล้ว แต่ไม่พบ Plan วันที่ ' + fmtDMY_(date) + ' — นำเข้าแผนก่อนจึงจะเทียบได้' };
    }
    if (!planAll.length) {
      throw ocrError_('ไม่พบ Plan วันที่ ' + fmtDMY_(date) + ' — ตรวจว่า DueDate ตรงกัน และนำเข้าแผนแล้ว');
    }
    var custMap = {};
    customers.forEach(function (c) { custMap[c.CustomerName] = c; });
    var planBy = {}, order = [];
    planAll.forEach(function (o) {
      var c = String(o.CustomerName).toUpperCase();
      if (!planBy[c]) { planBy[c] = []; order.push(c); }
      planBy[c].push(o);
    });
    order.sort();

    var pickInfo = plPickInfo_(date);
    var out = [];
    var tot = { customers: 0, skipped: 0, trips: 0, pass: 0, fail: 0 };

    order.forEach(function (cn) {
      var cu = custMap[cn];
      var plan = planBy[cn];
      var orderSet = {};
      plan.forEach(function (o) { orderSet[String(o.OrderNo || '-')] = 1; });
      var block = { customer: cn, planRows: plan.length, orderCount: Object.keys(orderSet).length, skipped: false, skipReason: '', summary: { total: 0, pass: 0, fail: 0 }, orders: [], plants: [] };

      if (!cu || !cu.Active || !cu.Parser) {
        block.skipped = true;
        block.skipReason = !cu ? 'ไม่พบลูกค้านี้ในตารางลูกค้าของ Config'
          : (!cu.Active ? 'ยังไม่เปิดใช้ใน Config (Active = FALSE)' : 'ยังไม่มี Parser ใน Config');
        tot.skipped++;
        out.push(block);
        return;
      }

      var info = plInfoFromPlan_(cu, plan);
      var res;
      try {
        res = mtRunPickOnly_(date, cu, runId, plan, noWrite);
      } catch (eC) {
        block.skipped = true;
        block.skipReason = 'เทียบไม่สำเร็จ: ' + ((eC && eC.message) || String(eC));
        Log.error('PICKLIST_ALL', cn + ' เทียบไม่สำเร็จ', (eC && eC.stack) || '');
        tot.skipped++;
        out.push(block);
        return;
      }
      tot.customers++;

      var byOrder = {}, ordKeys = [];
      res.rows.forEach(function (r) {
        var inf = info[r.GroupKey] || {};
        var orderNo = String(r.OrderNo || inf.orderNo || '');
        var okey = orderNo || '(ไม่อยู่ในแผน)';
        if (!byOrder[okey]) { byOrder[okey] = { orderNo: orderNo, orderKey: String(r.OrderKey || inf.orderKey || ''), rows: [] }; ordKeys.push(okey); }
        var invBase = mtInvBase_(r.Invoice || inf.invoice);
        var trip = r.InTrip !== '' && r.InTrip != null ? String(r.InTrip) : String(inf.inTrip || '');
        var pk = pickInfo[mtInvTripKey_(invBase, trip)] || {};
        var pass = r.Status === 'PASS';
        var dest = inf.dest || '';
        var dock = String(r.Dock || inf.dock || '');
        block.summary.total++;
        if (pass) block.summary.pass++; else block.summary.fail++;
        byOrder[okey].rows.push({
          key: r.GroupKey,
          invoice: invBase,
          inTrip: trip,
          dock: dock,
          dest: dest,
          plant: plantDisplayName_(cn, dest, dock),
          plantKey: plantSortKey_(cn, dest, dock),
          time: inf.time || '',
          truck: inf.truck || '', pickTruck: pk.truck || '',
          seal: inf.seal || '', pickSeal: pk.seal || '',
          forwarder: inf.forwarder || '', pickForwarder: pk.forwarder || '',
          planQty: r.PlanQty, pickQty: r.PickQty,
          status: r.Status, reason: r.Reason || '', detail: r.TripDetail || ''
        });
      });

      // เรียง Order ตาม Plant แล้วตาม Invoice
      ordKeys.sort(function (a, b) {
        var ra = byOrder[a].rows[0] || {};
        var rb = byOrder[b].rows[0] || {};
        var ka = (ra.plantKey || '') + '|' + String(ra.invoice || a);
        var kb = (rb.plantKey || '') + '|' + String(rb.invoice || b);
        return ka < kb ? -1 : (ka > kb ? 1 : 0);
      });
      ordKeys.forEach(function (k) {
        byOrder[k].rows.sort(function (a, b) {
          var ka = (a.plantKey || '') + '|' + String(a.invoice || '');
          var kb = (b.plantKey || '') + '|' + String(b.invoice || '');
          return ka < kb ? -1 : (ka > kb ? 1 : 0);
        });
        block.orders.push(byOrder[k]);
      });

      // จัดกลุ่มตาม Plant สำหรับ UI
      var byPlant = {}, plantKeys = [];
      block.orders.forEach(function (ord) {
        (ord.rows || []).forEach(function (r) {
          var pk = r.plantKey || '9|—';
          if (!byPlant[pk]) {
            byPlant[pk] = { plant: r.plant || '—', plantKey: pk, orders: {} };
            plantKeys.push(pk);
          }
          var okey = ord.orderNo || '(ไม่อยู่ในแผน)';
          if (!byPlant[pk].orders[okey]) {
            byPlant[pk].orders[okey] = { orderNo: ord.orderNo, orderKey: ord.orderKey, rows: [] };
          }
          byPlant[pk].orders[okey].rows.push(r);
        });
      });
      plantKeys.sort();
      block.plants = plantKeys.map(function (pk) {
        var pl = byPlant[pk];
        var oks = Object.keys(pl.orders).sort(function (a, b) {
          var ia = String((pl.orders[a].rows[0] || {}).invoice || a);
          var ib = String((pl.orders[b].rows[0] || {}).invoice || b);
          return ia < ib ? -1 : (ia > ib ? 1 : 0);
        });
        return {
          plant: pl.plant,
          plantKey: pk,
          orders: oks.map(function (k) { return pl.orders[k]; })
        };
      });

      tot.trips += block.summary.total; tot.pass += block.summary.pass; tot.fail += block.summary.fail;
      out.push(block);
    });

    // 3) Pick List ที่ Invoice ไม่อยู่ในแผนของวันเลย (ไม่ว่าลูกค้าไหน)
    var planInv = {};
    planAll.forEach(function (o) { var i = mtInvBase_(o.Invoice); if (i) planInv[i] = 1; });
    var orphan = {};
    mtObjectsByDate_(SHEET.PICKLIST, 'CheckDate', date).forEach(function (p) {
      var inv = mtInvBase_(p.Invoice);
      if (!inv || planInv[inv]) return;
      var t = mtPickTrip_(p), k = t !== '' ? inv + '-' + t : inv;
      if (!orphan[k]) orphan[k] = { invoice: k, customer: String(p.CustomerName || ''), dest: String(p.Destination || ''), qty: p.TotalQtyOnDoc || p.Qty || '' };
    });

    Log.info('PICKLIST_ALL', fmtDate_(date) + ': เทียบ ' + tot.customers + ' ลูกค้า, ข้าม ' + tot.skipped + ', ผ่าน ' + tot.pass + ' / ไม่ผ่าน ' + tot.fail);
    return {
      ok: true,
      date: fmtDate_(date),
      files: files,
      totals: tot,
      customers: out,
      notInPlan: Object.keys(orphan).sort().map(function (k) { return orphan[k]; }),
      stored: !!noWrite
    };
}

/** อัปโหลด/เทียบใหม่ (เขียนผลลง MatchingResult) */
function submitPickListAll(token, req) {
  return runGuarded_('PICKLIST_ALL', token, true, function (runId) { return plCompute_(runId, req, false); });
}

/** เปิดดูรายการของวันที่เลือกจากข้อมูลที่บันทึกไว้ (อ่านอย่างเดียว ไม่เขียนชีต) — ไม่มีข้อมูล = {empty:true} */
function getPickListDay(token, req) {
  return runGuarded_('PICKLIST_VIEW', token, false, function (runId) { return plCompute_(runId, req, true); });
}