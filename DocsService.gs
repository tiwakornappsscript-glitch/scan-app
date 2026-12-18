/**
 * DocsService.gs
 * หน้าเอกสารจัดส่ง (เลือกลูกค้า -> อัปโหลดแยกราย) + ประตูเข้าหน้าสแกน + บอร์ดสแกนแยกลูกค้า/Order
 *
 *  - อัปโหลด/ตรวจใช้ submitDocs เดิมใน Matcher.gs (ไม่แก้ Matcher.gs)
 *  - คีย์ความครบ = Order | Dock (เฉพาะ Toyota) | PartNorm — ตรงกับ mtMatchDocs_
 *  - ข้าม: MG (กำหนดตายตัว) + Active=FALSE / ไม่มี Parser / ไม่มี DocTypes
 *  - ประตูสแกน: ทุกลูกค้าที่มีงานในแผนวันนั้น (ที่ไม่ถูกข้าม) เอกสารครบทุกรายการ + มี Pick List ของวัน
 *  - Toyota/Isuzu: แยกบอร์ดสแกนตาม Plant (plantGroupKey) ไม่ให้ Dock ข้าม Plant
 */
var DS_SKIP = {
  MG: 'ข้ามตามที่กำหนด (ไม่ตรวจเอกสารจัดส่ง)'
};
var DS_SCAN_REQUIRE_PASS = false;     // true = ทุกรายการต้อง "ผ่าน" ก่อนสแกน
var DS_SCAN_REQUIRE_PICKLIST = true;  // ต้องมี Pick List ของวันก่อนสแกน
var DS_DOC_LABEL = {
  KANBAN: 'Kanban (KB)', SUMMARY: 'PDS', DELIVERY_NOTE: 'Delivery Note',
  LABEL: 'Part Tag', NISSAN_LABEL: 'Part Tag', DELIVERY_SLIP: 'Delivery Sheet', TAX_INVOICE: 'Tax Invoice',
  PART_DELIVERY_SUMMARY: 'Part Delivery Summary'
};

function dsSkipReason_(cn, cu) {
  if (DS_SKIP[cn]) return DS_SKIP[cn];
  if (!cu) return 'ไม่พบลูกค้านี้ในตารางลูกค้าของ Config';
  if (!cu.Active) return 'ยังไม่เปิดใช้ใน Config (Active = FALSE)';
  if (!cu.Parser) return 'ยังไม่มี Parser ใน Config';
  if (!cu.DocTypes || !cu.DocTypes.length) return 'ยังไม่ได้กำหนด DocTypes ใน Config';
  return '';
}
function dsPartN_(v) { return String(v == null ? '' : v).toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function dsIsLatest_(v) { return v === true || String(v).toUpperCase() === 'TRUE'; }
function dsKey_(cn, order, dock, part) {
  return String(order || '') + (cn === 'TOYOTA' ? '|' + mtDock_(dock) : '') + '|' + String(part || '');
}

/** อ่านข้อมูลของวันครั้งเดียว แล้วสรุปความครบของเอกสารรายลูกค้า */
function dsBuild_(date, onlyCust) {
  var only = String(onlyCust || '').toUpperCase();
  var mine = function (v) { return !only || String(v || '').toUpperCase() === only; };
  var custMap = {};
  getCustomers_().forEach(function (c) { custMap[c.CustomerName] = c; });

  var plan = mtObjectsByDate_(SHEET.PLAN, 'DueDate', date, function (o) {
    return String(o.RowState) === 'ACTIVE' && mine(o.CustomerName);
  }) || [];
  var docs = mtObjectsByDate_(SHEET.DOCS, 'CheckDate', date, function (d) { return mine(d.CustomerName); }, true) || [];
  var results = mtObjectsByDate_(SHEET.RESULT, 'CheckDate', date, function (r) {
    return dsIsLatest_(r.IsLatest) && String(r.Layer) === 'PLAN_VS_DOC' && mine(r.CustomerName);
  }, true) || [];
  var picks = mtObjectsByDate_(SHEET.PICKLIST, 'CheckDate', date, function () { return true; }, true) || [];

  // 1) รายการที่ต้องมีเอกสาร จากแผน
  var by = {}, names = [];
  plan.forEach(function (o) {
    var cn = String(o.CustomerName || '').toUpperCase(), b = by[cn];
    if (!b) { b = by[cn] = { items: {}, alt: {}, keys: [], orders: {}, files: {}, extra: {}, plants: {} }; names.push(cn); }
    var k = dsKey_(cn, o.OrderNo, o.ReceivingDock, o.PartNorm), it = b.items[k];
    if (!it) {
      it = b.items[k] = {
        key: k, orderNo: String(o.OrderNo || ''), orderKey: String(o.OrderKey || ''),
        dock: String(o.ReceivingDock || ''), part: String(o.PartNumber || ''),
        article: String(o.Article || ''), dest: String(o.Destination || ''),
        qty: 0, invoices: {}, have: {}, status: '', reason: '', result: '', resultReason: '', scan: ''
      };
      b.keys.push(k);
      b.alt[dsKey_(cn, o.OrderNo, o.ReceivingDock, dsPartN_(o.PartNumber))] = it;
    }
    it.qty += Number(o.Qty) || 0;
    var plk = String(o.Destination || '') + '|' + mtDock_(o.ReceivingDock);
    if (!b.plants[plk]) {
      b.plants[plk] = {
        dest: String(o.Destination || ''), dock: String(o.ReceivingDock || ''), place: String(o.DeliveryPlace1 || ''),
        name: plantDisplayName_(cn, o.Destination || '', o.ReceivingDock || '')
      };
    }
    var inv = mtInvBase_(o.Invoice);
    if (inv) {
      var t = mtPlanTrip_(o); t = (t == null ? '' : String(t));
      it.invoices[mtInvTripKey_(inv, t)] = inv + (t !== '' ? '-' + t : '');
    }
    b.orders[it.orderNo || '-'] = 1;
  });

  // 2) เอกสารที่อัปโหลดแล้ว
  docs.forEach(function (d) {
    var cn = String(d.CustomerName || '').toUpperCase(), b = by[cn];
    if (!b) return;
    if (d.SourceFile) b.files[String(d.SourceFile)] = 1;
    if (String(d.DocType).toUpperCase() === 'TAX_INVOICE') d.OrderNo = mtAlignOrder_(d.OrderNo, b.orders);   // Honda Onhand: Order บนใบกำกับภาษีสั้นกว่าแผน 1 หลัก
    var k = dsKey_(cn, d.OrderNo, d.Dock, d.PartNorm), it = b.items[k];
    if (it) it.have[String(d.DocType || '').toUpperCase()] = 1;
    else {
      // เอกสารที่ไม่พบในแผน (เก็บรายละเอียดไว้ให้ผู้ใช้ระบุ Plant ที่จะจับคู่)
      var ex = b.extra[k];
      if (!ex) {
        ex = b.extra[k] = {
          orderNo: String(d.OrderNo || ''), dock: String(d.Dock || ''), partNorm: String(d.PartNorm || ''),
          part: String(d.PartNo || d.PartNorm || ''), dest: String(d.Destination || ''), plant: String(d.Plant || ''),
          types: {}, files: {}, qty: 0, hasOther: false, tagOtherDay: false
        };
      }
      var dty = String(d.DocType || '').toUpperCase();
      ex.types[dty] = 1;
      if (d.SourceFile) ex.files[String(d.SourceFile)] = 1;
      ex.qty = Math.max(ex.qty, Number(d.Qty) || 0);
      if (dty !== 'PART_TAG') ex.hasOther = true;
      else {
        var dd = d.DocDate instanceof Date ? d.DocDate : parseDate_(d.DocDate);
        if (dd && fmtDate_(dd) !== fmtDate_(date)) ex.tagOtherDay = true;
      }
    }
  });

  // 3) ผลตรวจล่าสุดชั้น PLAN_VS_DOC (ไม่ผ่านมาก่อนผ่าน)
  results.forEach(function (r) {
    var cn = String(r.CustomerName || '').toUpperCase(), b = by[cn];
    if (!b) return;
    var it = b.alt[dsKey_(cn, r.OrderNo, r.Dock, dsPartN_(r.PartNo))];
    if (!it) return;
    var st = String(r.Status || '');
    if (!it.result || it.result === 'PASS') { it.result = st; it.resultReason = String(r.Reason || ''); }
    if (r.ScanStatus) it.scan = String(r.ScanStatus);
  });

  // 4) Pick List ของวัน (Invoice-เที่ยว -> Call No.)
  var callBy = {}, pickCount = 0;
  picks.forEach(function (p) {
    var inv = mtInvBase_(p.Invoice);
    if (!inv) return;
    pickCount++;
    var t = p.InTrip == null ? '' : String(p.InTrip);
    var key = mtInvTripKey_(inv, t);
    if (!callBy[key]) callBy[key] = {};
    var c = String(p.CallNo || '').trim().toUpperCase();
    if (c) callBy[key][c] = 1;
  });

  // 5) สรุปรายลูกค้า
  var summaries = names.sort(function (a, b) {
    var ka = customerSortKey_(a), kb = customerSortKey_(b);
    return ka < kb ? -1 : (ka > kb ? 1 : 0);
  }).map(function (cn) {
    var b = by[cn], cu = custMap[cn], skip = dsSkipReason_(cn, cu);
    var docTypes = (cu && cu.DocTypes || []).map(function (t) {
      var u = String(t).toUpperCase();
      return { code: u, label: DS_DOC_LABEL[u] || u };
    });
    var need = 0, ok = 0, partial = 0, fail = 0, scanned = 0;
    var notInPlan = Object.keys(b.extra).filter(function (xk) {
      var x = b.extra[xk]; return !(!x.hasOther && x.tagOtherDay);   // PART TAG ของวันอื่นล้วน ๆ ไม่ถือว่าผิดปกติ (กฎเดียวกับ mtMatchDocs_)
    }).length;
    if (!skip) {
      b.keys.forEach(function (k) {
        var it = b.items[k];
        need++;
        var haveN = 0;
        docTypes.forEach(function (dt) {
          // ISUZU: Order แบบ Random ไม่มี Delivery Note — PART TAG ใช้แทนได้ (กฎเดียวกับ mtMatchDocs_ ใน Matcher.gs)
          if (it.have[dt.code] || (cn === 'ISUZU' && dt.code === 'DELIVERY_NOTE' && it.have.PART_TAG)) haveN++;
        });
        var all = docTypes.length > 0 && haveN === docTypes.length;
        var some = haveN > 0;
        if (all) {
          if (it.result && it.result !== 'PASS' && it.result !== '') {
            fail++;
            it.status = it.result;
            it.reason = it.resultReason || it.result;
          } else {
            ok++;
            it.status = it.result === 'PASS' ? 'PASS' : 'READY';
          }
        } else if (some) {
          partial++;
          it.status = 'PARTIAL';
          it.reason = 'เอกสารยังไม่ครบ';
        } else {
          it.status = 'MISSING';
          it.reason = 'ยังไม่มีเอกสาร';
        }
        if (it.scan === 'SCANNED') scanned++;
      });
    }
    var complete = !skip && need > 0 && ok + fail === need && (!DS_SCAN_REQUIRE_PASS || fail === 0);
    return {
      customer: cn, skipped: !!skip, skipReason: skip,
      docTypes: docTypes, need: need, ok: ok, partial: partial, fail: fail,
      scanned: scanned, notInPlan: notInPlan, files: Object.keys(b.files).length,
      complete: complete, orders: Object.keys(b.orders).length
    };
  });

  // 6) ประตูสแกน
  var active = summaries.filter(function (s) { return !s.skipped; });
  var messages = [];
  if (!active.length) messages.push('ไม่มีลูกค้าที่ต้องตรวจเอกสารในวันนี้');
  active.forEach(function (s) {
    if (!s.need) messages.push(s.customer + ': ไม่มีรายการในแผน');
    else if (s.partial || (s.ok + s.fail < s.need)) messages.push(s.customer + ': เอกสารยังไม่ครบ (' + (s.ok + s.fail) + '/' + s.need + ')');
    else if (DS_SCAN_REQUIRE_PASS && s.fail) messages.push(s.customer + ': ผลเทียบเอกสารยังไม่ผ่าน ' + s.fail + ' รายการ');
  });
  if (DS_SCAN_REQUIRE_PICKLIST && pickCount < 1) messages.push('ยังไม่มี Shipment Pick List ของวันนี้');
  var gate = {
    ready: messages.length === 0 && active.length > 0,
    messages: messages,
    message: messages.length ? messages.join(' · ') : 'เอกสารครบทุกลูกค้าแล้ว พร้อมสแกน',
    pickCount: pickCount
  };

  return { by: by, summaries: summaries, gate: gate, callBy: callBy };
}

function dsCachePut_(date, g) {
  try {
    CacheService.getScriptCache().put('scanGate_' + fmtDate_(date), JSON.stringify(g), 120);
  } catch (e) { /* ignore */ }
}

function dsGate_(date, fresh) {
  if (!fresh) {
    try {
      var raw = CacheService.getScriptCache().get('scanGate_' + fmtDate_(date));
      if (raw) return JSON.parse(raw);
    } catch (e) { /* ignore */ }
  }
  var B = dsBuild_(date);
  dsCachePut_(date, B.gate);
  return B.gate;
}

/** ภาพรวมเอกสารทั้งวัน (การ์ดลูกค้า) */
function getDocsOverview(token, req) {
  return runGuarded_('DOCS_OVERVIEW', token, false, function () {
    var date = parseDate_(req && req.date);
    if (!date) throw expectedError_('กรุณาเลือกวันที่');
    var B = dsBuild_(date);
    dsCachePut_(date, B.gate);
    return { ok: true, date: fmtDate_(date), customers: B.summaries, gate: B.gate };
  });
}

/** รายละเอียดเอกสารของลูกค้าหนึ่งราย */
function getDocsCustomer(token, req) {
  return runGuarded_('DOCS_CUST', token, false, function () {
    var date = parseDate_(req && req.date);
    if (!date) throw expectedError_('กรุณาเลือกวันที่');
    var cn = String(req && req.customer || '').toUpperCase();
    if (!cn) throw expectedError_('ยังไม่ได้เลือกลูกค้า');
    var B = dsBuild_(date, cn);
    var s = null;
    B.summaries.forEach(function (x) { if (x.customer === cn) s = x; });
    if (!s) throw expectedError_('ไม่พบแผนของ ' + cn + ' วันที่ ' + fmtDMY_(date));
    var b = B.by[cn] || { keys: [], items: {} };
    var items = b.keys.map(function (k) {
      var it = b.items[k];
      return {
        key: it.key, orderNo: it.orderNo, orderKey: it.orderKey, dock: it.dock, part: it.part,
        article: it.article, dest: it.dest, qty: it.qty, status: it.status, reason: it.reason,
        result: it.result, resultReason: it.resultReason, scan: it.scan,
        have: Object.keys(it.have), invoices: Object.keys(it.invoices).map(function (x) { return it.invoices[x]; })
      };
    }).sort(function (a, c) {
      var ka = orderSortKey_(cn, a.dock, '', a.dest) + '|' + String(a.orderNo || '') + '|' + String(a.part || '');
      var kb = orderSortKey_(cn, c.dock, '', c.dest) + '|' + String(c.orderNo || '') + '|' + String(c.part || '');
      return ka < kb ? -1 : (ka > kb ? 1 : 0);
    });
    var alerts = [];
    if (cn === 'TOYOTA' && !s.skipped) {
      try { alerts = (mtToyotaDocCoverage_(date, cn).alerts || []).slice(); } catch (e) { }
    }
    try {
      var planForCust = mtObjectsByDate_(SHEET.PLAN, 'DueDate', date, function (o) {
        return String(o.RowState) === 'ACTIVE' && String(o.CustomerName).toUpperCase() === cn;
      });
      findUnknownDocks_(planForCust).forEach(function (u) {
        alerts.push({
          level: 'warn', code: 'UNKNOWN_DOCK',
          message: 'พบ Dock/Plant ที่ยังไม่มีใน Setting: ' + u.customer + ' · Dock ' + u.dock +
            (u.plant ? ' · Plant ' + u.plant : '') +
            ' — ไปที่ Settings → Dock/Plant เพื่อเพิ่มลำดับการแสดง'
        });
      });
    } catch (eU) { /* ignore */ }
    var unmatched = Object.keys(b.extra || {}).map(function (xk) { return b.extra[xk]; }).filter(function (x) {
      return !(!x.hasOther && x.tagOtherDay);
    }).map(function (x) {
      return { orderNo: x.orderNo, dock: x.dock, partNorm: x.partNorm, part: x.part, dest: x.dest, plant: x.plant, qty: x.qty,
        types: Object.keys(x.types), files: Object.keys(x.files).slice(0, 3) };
    }).sort(function (a, c) {
      var ka = a.orderNo + '|' + a.dock + '|' + a.partNorm, kb = c.orderNo + '|' + c.dock + '|' + c.partNorm;
      return ka < kb ? -1 : (ka > kb ? 1 : 0);
    }).slice(0, 300);
    var plantChoices = Object.keys(b.plants || {}).map(function (pk) { return b.plants[pk]; }).sort(function (a, c) {
      var ka = plantSortKey_(cn, a.dest, a.dock) + '|' + a.dock, kb = plantSortKey_(cn, c.dest, c.dock) + '|' + c.dock;
      return ka < kb ? -1 : (ka > kb ? 1 : 0);
    });
    return { ok: true, date: fmtDate_(date), customer: s, items: items, alerts: alerts, unmatched: unmatched, plantChoices: plantChoices };
  });
}

/** สถานะประตูสแกน (สด) */
function scanGate(token, req) {
  return runGuarded_('SCAN_GATE', token, false, function () {
    var date = parseDate_(req && req.date);
    if (!date) throw expectedError_('กรุณาเลือกวันที่');
    return { ok: true, gate: dsGate_(date, true) };
  });
}

/** บอร์ดสแกน: ลูกค้า -> Order -> Pick List (Invoice/Call No.) + เอกสารที่ต้องสแกน + ความคืบหน้า */
function getScanBoard(token, req) {
  return runGuarded_('SCAN_BOARD', token, false, function () {
    var date = parseDate_(req && req.date);
    if (!date) throw expectedError_('กรุณาเลือกวันที่');
    var B = dsBuild_(date);
    dsCachePut_(date, B.gate);
    var customers = B.summaries.map(function (s) {
      if (s.skipped) return { customer: s.customer, skipped: true, skipReason: s.skipReason, orders: [] };
      var b = B.by[s.customer], byO = {}, ok = [];
      var cnU = String(s.customer || '').toUpperCase();
      // Toyota/Isuzu: OrderNo ซ้ำข้าม Plant — แยกด้วย plantGroupKey + orderNo
      var splitByPlant = (cnU === 'TOYOTA' || cnU === 'ISUZU');
      b.keys.forEach(function (k) {
        var it = b.items[k];
        var pg = plantGroupKey_(s.customer, it.dest || '', it.dock || '');
        var key = splitByPlant ? (pg + '|' + (it.orderNo || '-')) : (it.orderNo || '-');
        var o = byO[key];
        if (!o) {
          o = byO[key] = {
            orderNo: it.orderNo,
            orderKey: it.orderKey || '',
            docks: {},
            inv: {},
            parts: 0,
            qty: 0,
            scanned: 0,
            dest: it.dest || '',
            dock: it.dock || '',
            plantKey: pg,
            plant: plantDisplayName_(s.customer, it.dest || '', it.dock || '')
          };
          ok.push(key);
        }
        if (it.dock) o.docks[String(it.dock).toUpperCase().replace(/\s+/g, '')] = 1;
        if (it.dest && !o.dest) o.dest = it.dest;
        if (it.dock && !o.dock) o.dock = it.dock;
        if (!o.orderKey && it.orderKey) o.orderKey = it.orderKey;
        Object.keys(it.invoices).forEach(function (x) { o.inv[x] = it.invoices[x]; });
        o.parts++;
        o.qty += it.qty;
        if (it.scan === 'SCANNED') o.scanned++;
      });
      var docs = s.docTypes.map(function (t) { return t.label; });
      var orders = ok.map(function (key) {
        var o = byO[key];
        var dest = o.dest || '';
        var dock0 = o.dock || Object.keys(o.docks)[0] || '';
        return {
          orderNo: o.orderNo,
          orderKey: o.orderKey,
          docks: Object.keys(o.docks).sort().join(', '),
          dest: dest,
          plant: o.plant || plantDisplayName_(s.customer, dest, dock0),
          plantKey: o.plantKey || plantGroupKey_(s.customer, dest, dock0),
          picks: Object.keys(o.inv).sort().map(function (x) {
            return { invoice: o.inv[x], callNos: Object.keys(B.callBy[x] || {}).filter(String) };
          }),
          parts: o.parts,
          qty: o.qty,
          scanned: o.scanned
        };
      });
      orders.sort(function (a, b) {
        var ka = (a.plantKey || '') + '|' + String(a.orderNo || '');
        var kb = (b.plantKey || '') + '|' + String(b.orderNo || '');
        return ka < kb ? -1 : (ka > kb ? 1 : 0);
      });
      return {
        customer: s.customer,
        skipped: false,
        docs: docs,
        groupByPlant: true,
        note: s.customer === 'TOYOTA' ? 'ไม่ต้องสแกนใบ SKID' : '',
        orders: orders
      };
    });
    return { ok: true, date: fmtDate_(date), gate: B.gate, customers: customers };
  });
}


/**
 * ระบุ Plant ให้เอกสารที่ไม่พบในแผน (เอกสารที่ลูกค้าออกรวม Plant ของเรากับ Plant สาขาอื่น) แล้วเทียบใหม่
 * req: { date, customer, assignments:[{orderNo, dock, partNorm, newDock, newDest, newPlace, newOrderNo}] }
 *  - orderNo/dock/partNorm = ค่าเดิมของเอกสารในชีต CustomerDocs (ใช้หาแถว)
 *  - newDock/newDest/newPlace/newOrderNo = ค่าที่จะเขียนทับ (Plant ของเราที่ผู้ใช้เลือก/กรอกเอง) — ค่าว่าง = ไม่แก้ช่องนั้น
 * ข้อควรรู้: ถ้าอัปโหลดไฟล์เดิมซ้ำ ระบบอ่านใหม่และค่าที่ระบุไว้จะถูกแทนที่ — ต้องระบุอีกครั้ง
 */
function assignDocPlant(token, req) {
  return runGuarded_('DOCS_ASSIGN_PLANT', token, true, function (runId, auth) {
    req = req || {};
    var date = parseDate_(req.date);
    if (!date) throw expectedError_('กรุณาเลือกวันที่');
    var cn = String(req.customer || '').trim().toUpperCase();
    if (!cn) throw expectedError_('ยังไม่ได้เลือกลูกค้า');
    var clip = function (v, n) { return String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, n); };
    var map = {}, cnt = 0;
    (Array.isArray(req.assignments) ? req.assignments : []).slice(0, 300).forEach(function (a) {
      if (!a) return;
      var na = { dock: clip(a.newDock, 20), dest: clip(a.newDest, 60), place: clip(a.newPlace, 60), order: clip(a.newOrderNo, 40) };
      if (!na.dock && !na.dest && !na.order) return;
      map[String(a.orderNo || '') + '|' + mtDock_(a.dock) + '|' + String(a.partNorm || '')] = na;
      cnt++;
    });
    if (!cnt) throw expectedError_('ยังไม่ได้ระบุ Plant / Dock / Order ให้รายการใด');

    var sh = getSheet_(SHEET.DOCS), H = HEADERS.CustomerDocs, I = indexMap_(H), n = H.length, last = sh.getLastRow();
    if (last < 2) throw expectedError_('ไม่พบเอกสารของวันนี้');
    var data = sh.getRange(2, 1, last - 1, n).getValues(), day = date.getTime(), changed = 0;
    data.forEach(function (r) {
      if (dateOnlyTime_(r[I.CheckDate]) !== day) return;
      if (String(r[I.CustomerName]).toUpperCase() !== cn) return;
      var a = map[String(r[I.OrderNo] || '') + '|' + mtDock_(r[I.Dock]) + '|' + String(r[I.PartNorm] || '')];
      if (!a) return;
      var was = 'Order ' + r[I.OrderNo] + ' Dock ' + r[I.Dock] + ' ปลายทาง ' + r[I.Destination];
      if (a.dock) r[I.Dock] = a.dock;
      if (a.dest) r[I.Destination] = a.dest;
      if (a.place && cn === 'MITSUBISHI') r[I.Plant] = a.place;
      if (a.order) r[I.OrderNo] = a.order;
      var w = String(r[I.ParseWarnings] || '');
      r[I.ParseWarnings] = (w ? w + ' | ' : '') + 'PLANT_OVERRIDE โดย ' + ((auth && auth.username) || '') + ' (เดิม: ' + was + ')';
      changed++;
    });
    if (!changed) throw expectedError_('ไม่พบเอกสารที่ตรงกับรายการที่เลือก (อาจถูกอัปโหลดใหม่ไปแล้ว) — รีเฟรชแล้วลองอีกครั้ง');
    ['Dock', 'Plant', 'Destination', 'OrderNo', 'ParseWarnings'].forEach(function (h) {
      var c = I[h];
      sh.getRange(2, c + 1, data.length, 1).setValues(data.map(function (r) { return [String(r[c] == null ? '' : r[c])]; }));
    });
    Log.info('DOCS', cn + ' ' + fmtDate_(date) + ': ระบุ Plant ให้เอกสาร ' + changed + ' แถว โดย ' + ((auth && auth.username) || ''));
    var m = mtRunMatch_(date, cn, runId);
    try { dashCacheClear_(date); } catch (e1) { /* ignore */ }
    try { CacheService.getScriptCache().remove('scanGate_' + fmtDate_(date)); } catch (e2) { /* ignore */ }
    return { ok: true, updated: changed, summary: m.summary, rows: m.rows, fromAssign: true };
  });
}

/** ยืนยันเลื่อนวัน (เฉพาะ DATETIME_MISMATCH) — ไม่ต้องผ่านหัวหน้า */
function confirmDateShift(token, req) {
  return runGuarded_('DOCS_DATE_SHIFT', token, true, function (runId, auth) {
    req = req || {};
    var date = parseDate_(req.date);
    if (!date) throw expectedError_('กรุณาเลือกวันที่');
    var cn = String(req.customer || '').trim().toUpperCase();
    var gk = String(req.groupKey || '').trim();
    if (!cn) throw expectedError_('ยังไม่ได้เลือกลูกค้า');
    if (!gk) throw expectedError_('ไม่พบรายการที่ต้องการยืนยันเลื่อนวัน');
    var latest = mtObjectsByDate_(SHEET.RESULT, 'CheckDate', date, function (o) {
      return String(o.IsLatest) === 'TRUE' || o.IsLatest === true || String(o.IsLatest) === 'true';
    }).filter(function (o) {
      return String(o.CustomerName || '').toUpperCase() === cn && String(o.Layer) === 'PLAN_VS_DOC' && String(o.GroupKey) === gk;
    });
    if (!latest.length) throw expectedError_('ไม่พบผลตรวจของรายการนี้ — กดตรวจใหม่แล้วลองอีกครั้ง');
    var st = String(latest[0].Status || '');
    if (st === 'PASS') return { ok: true, already: true, message: 'รายการนี้ผ่านอยู่แล้ว' };
    if (st !== 'DATETIME_MISMATCH') {
      throw expectedError_('ยืนยันเลื่อนวันได้เฉพาะกรณีวันที่ไม่ตรงเท่านั้น (สถานะ: ' + st + ')');
    }
    var note = String(req.note || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200);
    var evidence = String(req.evidence || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120);
    var fullNote = note + (evidence ? (note ? ' | ' : '') + 'หลักฐาน: ' + evidence : '');
    if (!fullNote) throw expectedError_('กรุณาระบุเหตุผลการเลื่อน หรือหลักฐานจากลูกค้า');
    var sh = getSheet_(SHEET.ACK), H = HEADERS.Ack, now = new Date();
    var rec = {};
    H.forEach(function (h) { rec[h] = ''; });
    rec.CheckDate = date; rec.CustomerName = cn; rec.TripKey = 'DS|' + gk;   // prefix กันชนกับ Ack ของหน้ารายการผิดปกติ
    rec.Reasons = 'DATE_SHIFT'; rec.Note = fullNote;
    rec.AckBy = (auth && (auth.username || auth.displayName)) || ''; rec.AckAt = now;
    appendRows_(sh, [H.map(function (h) { return rec[h] == null ? '' : rec[h]; })], H.length, formatRow_(SHEET.ACK));
    Log.info('DOCS', cn + ' ' + fmtDate_(date) + ': ยืนยันเลื่อนวัน ' + gk + ' โดย ' + rec.AckBy);
    var m = mtRunMatch_(date, cn, runId);
    try { dashCacheClear_(date); } catch (e1) {}
    try { CacheService.getScriptCache().remove('scanGate_' + fmtDate_(date)); } catch (e2) {}
    return { ok: true, message: 'ยืนยันเลื่อนวันแล้ว — ระบบตรวจใหม่ให้แล้ว', summary: m.summary, rows: m.rows };
  });
}