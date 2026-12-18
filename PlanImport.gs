/**
 * PlanImport.gs
 * นำเข้า Delivery Plan: แปลงข้อมูลดิบ -> แถวมาตรฐาน -> อัปเดตแท็บ Plan ตาม PlanRowID
 *
 * กติกา (ตกลงกันแล้ว):
 *  - PlanRowID มีอยู่และข้อมูลเปลี่ยน (RowHash ต่าง)  -> อัปเดตแถวเดิม
 *  - PlanRowID ไม่มี                               -> เพิ่มแถวใหม่
 *  - ข้อมูลเหมือนเดิมทุกอย่าง                        -> ข้าม (ไม่เขียนซ้ำ)
 *  - PlanRowID หายไปจากไฟล์ใหม่                      -> ทำเครื่องหมาย REMOVED (ไม่ลบ)
 *    โดยพิจารณาเฉพาะแถวที่ DueDate อยู่ใน "ช่วงวันที่ของไฟล์ที่นำเข้า" เท่านั้น
 *    (นำเข้าไฟล์ที่มีแค่ 1 สัปดาห์ จะไม่ไปทำให้ทั้งเดือนกลายเป็น REMOVED)
 *  - ห้ามลบแถวที่ดูซ้ำ: Toyota มีแถวที่ต่างกันที่ DeliveryPlace2 ซึ่งต้องคงไว้ทุกแถว
 */

/** หัวคอลัมน์ในไฟล์ Excel (ผ่าน headerKey_) -> ชื่อฟิลด์ภายใน */
var PLAN_ALIASES = {
  id: ['id'],
  customer: ['customername'],
  destination: ['destination'],
  dueDate: ['duedate'],
  orderNumber: ['ordernumber'],
  split: ['split'],
  partNumber: ['partnumber'],
  partName: ['partname'],
  article: ['article'],
  qty: ['qty'],
  deliveryDate: ['deliverydate'],
  deliveryTime: ['deliverytime'],
  place1: ['deliveryplace1'],
  place2: ['deliveryplace2'],
  dock: ['receivingdock'],
  invoice: ['invoice'],
  forwarder: ['forwarder'],
  seal: ['sealno'],
  truck: ['idtruck'],
  trip: ['trip'],
  inTrip: ['intrip'],
  remark: ['remark1'],
  orgDate: ['orgdate']
};

/** ฟิลด์ที่ต้องมีคอลัมน์ในไฟล์ ไม่งั้นนำเข้าไม่ได้ */
var PLAN_REQUIRED = ['id', 'customer', 'dueDate', 'orderNumber', 'partNumber', 'qty', 'deliveryDate', 'deliveryTime'];

var PLAN_FIELD_LABEL = {
  id: 'ID', customer: 'CustomerName', dueDate: 'DueDate', orderNumber: 'OrderNumber',
  partNumber: 'PartNumber', qty: "Q'ty", deliveryDate: 'DeliveryDate', deliveryTime: 'DeliveryTime'
};

/** ฟิลด์ที่ไม่นำไปคำนวณ hash (ค่าที่ระบบสร้างเองทุกครั้ง) */
function planHashFields_() {
  var skip = ['RowState', 'RowHash', 'SourceFile', 'ImportedAt'];
  return HEADERS.Plan.filter(function (h) { return skip.indexOf(h) < 0; });
}

function hashVal_(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : fmtDateTime_(v);
  return String(v);
}

function planHash_(obj) {
  var s = planHashFields_().map(function (h) { return hashVal_(obj[h]); }).join('\u001f');
  return hash53_(s, 7).toString(16);
}

/** จับคู่หัวคอลัมน์ในไฟล์กับฟิลด์ภายใน */
function mapPlanHeaders_(headers) {
  var keys = headers.map(headerKey_);
  var cols = {};
  Object.keys(PLAN_ALIASES).forEach(function (field) {
    for (var a = 0; a < PLAN_ALIASES[field].length; a++) {
      var i = keys.indexOf(PLAN_ALIASES[field][a]);
      if (i >= 0) { cols[field] = i; return; }
    }
  });
  var missing = PLAN_REQUIRED.filter(function (f) { return cols[f] === undefined; })
    .map(function (f) { return PLAN_FIELD_LABEL[f]; });
  var optionalMissing = Object.keys(PLAN_ALIASES)
    .filter(function (f) { return cols[f] === undefined && PLAN_REQUIRED.indexOf(f) < 0; })
    .map(function (f) { return PLAN_ALIASES[f][0]; });
  return { cols: cols, missing: missing, optionalMissing: optionalMissing };
}

/**
 * แปลงข้อมูลดิบ 1 แถว (v = ฟิลด์ -> ข้อความ) เป็นแถวของแท็บ Plan
 * custMap = แผนที่ CustomerName -> แถว Config (ส่งมาจาก buildPlanRecords_ เพื่อไม่ต้องอ่านชีตทุกแถว)
 * คืน { rec } หรือ { error }
 */
function makePlanRecord_(v, stamp, sourceFile, custMap) {
  var id = normId_(v.id);
  if (!id) return { error: 'ไม่มีค่า ID' };
  var customer = normText_(v.customer).toUpperCase();
  if (!customer) return { error: 'ไม่มี CustomerName' };
  var dueDate = parseDate_(v.dueDate);
  if (!dueDate) return { error: 'อ่าน DueDate ไม่ได้: "' + normText_(v.dueDate) + '"' };

  var delDate = parseDate_(v.deliveryDate);
  var delTime = parseTime_(v.deliveryTime);
  var delDT = (delDate && delTime) ? combineDateTime_(delDate, delTime) : null;

  var ord = splitOrderKey_(customer, v.orderNumber);
  var qty = parseQty_(v.qty);
  var invoice = normText_(v.invoice).toUpperCase().replace(/\s+/g, '');
  var inTrip = toNumOrStr_(v.inTrip);
  // ถ้า Invoice เป็น PP242544-2 และ InTrip ว่าง → แยกฐานกับเที่ยว
  if (invoice) {
    var im = invoice.match(/^([A-Z]{1,3}\d{4,10})-(\d{1,3})$/);
    if (im) {
      invoice = im[1];
      if (inTrip === '' || inTrip === '0') inTrip = String(Number(im[2]));
    }
  }
  var truckRaw = normText_(v.truck);
  var truckNorm = normTruck_(v.truck);
  var forwarder = normText_(v.forwarder).toUpperCase();
  var seal = normId_(v.seal);
  var partNumber = normText_(v.partNumber);

  // ข้อมูลที่ขาด -> Plan ยังไม่สมบูรณ์
  // นับเฉพาะฟิลด์ที่ Matcher ใช้จริงตามประเภทลูกค้า
  // TOYOTA:
  //   - แผน ↔ เอกสารลูกค้า: OrderNo + Dock + Part
  //   - แผน ↔ Pick List: Invoice + InTrip (มีในแผนจริง เช่น PP242547 / 1)
  // ISUZU/HONDA/MG: Invoice + InTrip กับ Pick List
  var miss = [];
  if (!ord.orderNo) miss.push('OrderNo');
  if (!partNumber) miss.push('PartNumber');
  if (qty === null) miss.push('Qty');
  if (!delDate) miss.push('DeliveryDate');
  // DeliveryTime จำเป็นเฉพาะลูกค้าที่เทียบเวลา (CompareTime = TRUE)
  var needTime = true;
  if (custMap && custMap[customer] && custMap[customer].CompareTime === false) needTime = false;
  if (needTime && !delTime) miss.push('DeliveryTime');
  if (!normText_(v.article)) miss.push('Article');
  if (customer === 'TOYOTA') {
    // Toyota: Dock จำเป็นสำหรับจับคู่เอกสาร; Invoice/InTrip ใช้กับ Pick List (ไม่บังคับถ้าแผนว่าง)
    if (!normText_(v.dock)) miss.push('ReceivingDock');
  } else {
    // ลูกค้าที่ใช้ Pick List ระดับเที่ยว (Invoice + InTrip)
    if (!invoice) miss.push('Invoice');
    if (inTrip === '') miss.push('InTrip');
  }

  var obj = {
    PlanRowID: id,
    CustomerName: customer,
    Destination: normText_(v.destination).toUpperCase(),
    DueDate: dueDate,
    DeliveryDateTime: delDT || '',
    DeliveryDate: delDate || '',
    DeliveryTime: delTime ? fmtHM_(delTime) : '',
    OrderNo: ord.orderNo,
    OrderKey: ord.orderKey,
    Split: toNumOrStr_(v.split),
    PartNumber: partNumber,
    PartNorm: normPart_(v.partNumber),
    PartName: normText_(v.partName),
    Article: normText_(v.article).toUpperCase(),
    Qty: qty === null ? '' : qty,
    ReceivingDock: normText_(v.dock).toUpperCase(),
    DeliveryPlace1: normText_(v.place1),
    DeliveryPlace2: normText_(v.place2),
    Invoice: String(invoice || "").toUpperCase(),
    InTrip: inTrip,
    Trip: toNumOrStr_(v.trip),
    IDTruck: truckRaw,
    TruckNorm: truckNorm,
    Forwarder: forwarder,
    SealNo: seal,
    Remark: String(v.remark == null ? '' : v.remark).replace(/\s*[\r\n]+\s*/g, ' / ').replace(/\s+/g, ' ').trim(),
    OrgDate: parseDate_(v.orgDate) || '',
    PlanStatus: miss.length ? 'INCOMPLETE' : 'OK',
    MissingFields: miss.join(','),
    RowState: 'ACTIVE',
    SourceFile: sourceFile || '',
    ImportedAt: stamp
  };
  obj.RowHash = planHash_(obj);

  var row = HEADERS.Plan.map(function (h) { return obj[h] === undefined ? '' : obj[h]; });
  return { rec: { id: id, customer: customer, dueDate: dueDate, obj: obj, row: row, hash: obj.RowHash, miss: miss } };
}

/**
 * แปลง payload ที่ส่งมาจากเบราว์เซอร์ { headers:[], rows:[[]], rowNos:[], fileName }
 * คืน { records, skipped, duplicates, duplicateSamples, missingHeaders, optionalMissing }
 */
function buildPlanRecords_(payload, now) {
  var stamp = now || new Date();
  var headers = (payload && payload.headers) || [];
  var rows = (payload && payload.rows) || [];
  var rowNos = (payload && payload.rowNos) || [];
  var map = mapPlanHeaders_(headers);
  var out = {
    records: [], skipped: [], duplicates: 0, duplicateSamples: [],
    missingHeaders: map.missing, optionalMissing: map.optionalMissing
  };
  if (map.missing.length) return out;

  // โหลดตารางลูกค้าครั้งเดียว (อย่าเรียกในลูปแถว — จะช้ามากเมื่อมีพันแถว)
  var custMap = {};
  try {
    getCustomers_().forEach(function (c) { custMap[c.CustomerName] = c; });
  } catch (eMap) { /* ใช้ค่าเริ่มต้น CompareTime = true */ }

  var seenAt = {};
  rows.forEach(function (r, i) {
    var v = {};
    Object.keys(map.cols).forEach(function (f) { v[f] = r[map.cols[f]]; });
    var allBlank = Object.keys(v).every(function (f) { return normText_(v[f]) === ''; });
    if (allBlank) return; // แถวว่าง ข้ามเงียบๆ

    var res = makePlanRecord_(v, stamp, payload.fileName, custMap);
    var rowNo = rowNos[i] || (i + 2);
    if (res.error) { out.skipped.push({ row: rowNo, reason: res.error }); return; }

    var rec = res.rec;
    if (seenAt[rec.id] !== undefined) {
      out.duplicates++;
      if (out.duplicateSamples.length < 10) out.duplicateSamples.push(rec.id);
      out.records[seenAt[rec.id]] = rec; // ID ซ้ำในไฟล์เดียวกัน: ใช้แถวหลังสุด
    } else {
      seenAt[rec.id] = out.records.length;
      out.records.push(rec);
    }
  });
  planFixHondaTrips_(out.records);
  return out;
}

/** เวลา (ms) ของวันที่เที่ยงคืน จากค่าในชีต (Date หรือข้อความ) หรือ null */
function dateOnlyTime_(v) {
  var d = parseDate_(v);
  return d ? d.getTime() : null;
}

/** ฟิลด์ที่ต่างกันระหว่างแถวเดิมในชีตกับแถวใหม่ (ไม่รวมฟิลด์ที่ระบบสร้างเอง) */
function diffPlanRows_(oldRow, newRow, idx) {
  var diffs = [];
  planHashFields_().forEach(function (h) {
    var a = hashVal_(oldRow[idx[h]]);
    var b = hashVal_(newRow[idx[h]]);
    if (a !== b) diffs.push({ field: h, from: a, to: b });
  });
  return diffs;
}

/**
 * ตัวทำงานหลัก: dryRun = true จะคำนวณผลทั้งหมดแต่ไม่เขียนลงชีต
 */
var PLAN_MAX_ROWS_ = 20000;   // เพดานแถวต่อการนำเข้าหนึ่งครั้ง (กันไฟล์ผิดตัว/ข้อมูลล้นเวลาประมวลผล)

function doImportPlan_(payload, dryRun) {
  var now = new Date();
  if (!payload || !Array.isArray(payload.rows) || !Array.isArray(payload.headers)) {
    return { ok: false, error: 'ข้อมูลที่ส่งมาไม่ถูกต้อง (ไม่พบหัวคอลัมน์/แถวข้อมูล) — เลือกไฟล์ Plan ใหม่' };
  }
  if (payload.rows.length > PLAN_MAX_ROWS_) {
    return { ok: false, error: 'ไฟล์มี ' + payload.rows.length + ' แถว เกินเพดาน ' + PLAN_MAX_ROWS_ + ' แถวต่อครั้ง — แบ่งไฟล์แล้วนำเข้าทีละส่วน' };
  }
  var built = buildPlanRecords_(payload, now);
  var totalRows = ((payload && payload.rows) || []).length;

  if (built.missingHeaders.length) {
    return { ok: false, error: 'ไฟล์ขาดคอลัมน์ที่จำเป็น: ' + built.missingHeaders.join(', ') };
  }
  if (!built.records.length) {
    return { ok: false, error: 'ไม่พบแถวข้อมูลที่นำเข้าได้' + (built.skipped.length ? ' (ถูกข้าม ' + built.skipped.length + ' แถว เช่น: ' + built.skipped[0].reason + ')' : '') };
  }

  var sh = getSheet_(SHEET.PLAN);
  var N = HEADERS.Plan.length;
  var IDX = indexMap_(HEADERS.Plan);

  // ตรวจหัวคอลัมน์ของแท็บ Plan ก่อนแตะข้อมูล
  var head = sh.getRange(1, 1, 1, N).getValues()[0].map(String);
  if (!HEADERS.Plan.every(function (h, i) { return head[i] === h; })) {
    return { ok: false, error: 'หัวคอลัมน์ในแท็บ Plan ไม่ตรงกับที่ระบบคาดไว้ — รัน setupSheets() หรือตรวจหัวคอลัมน์' };
  }

  var last = sh.getLastRow();
  var data = last > 1 ? sh.getRange(2, 1, last - 1, N).getValues() : [];
  var pos = {};
  data.forEach(function (row, i) { pos[String(row[IDX.PlanRowID]).trim()] = i; });

  var minT = Infinity, maxT = -Infinity;
  built.records.forEach(function (r) {
    var t = r.dueDate.getTime();
    if (t < minT) minT = t;
    if (t > maxT) maxT = t;
  });

  var stats = { inserted: 0, updated: 0, unchanged: 0, reactivated: 0, removed: 0 };
  var inserts = [];
  var incoming = {};
  var dirty = false;
  var samples = { updated: [], removed: [], reactivated: [] };

  built.records.forEach(function (rec) {
    incoming[rec.id] = true;
    var i = pos[rec.id];
    if (i === undefined) { inserts.push(rec.row); stats.inserted++; return; }

    var old = data[i];
    var oldHash = String(old[IDX.RowHash]);
    var oldState = String(old[IDX.RowState]);
    if (oldHash === rec.hash && oldState === 'ACTIVE') { stats.unchanged++; return; }

    var diffs = diffPlanRows_(old, rec.row, IDX);
    data[i] = rec.row;
    dirty = true;
    if (oldState === 'REMOVED') {
      stats.reactivated++;
      if (samples.reactivated.length < 15) samples.reactivated.push({ id: rec.id, customer: rec.customer, order: rec.obj.OrderNo });
    } else {
      stats.updated++;
      if (samples.updated.length < 15) samples.updated.push({ id: rec.id, customer: rec.customer, order: rec.obj.OrderNo, changes: diffs.slice(0, 4) });
    }
  });

  // แถวที่หายจากไฟล์ใหม่ และ DueDate อยู่ในช่วงของไฟล์ -> REMOVED
  data.forEach(function (row) {
    var id = String(row[IDX.PlanRowID]).trim();
    if (incoming[id]) return;
    if (String(row[IDX.RowState]) !== 'ACTIVE') return;
    var t = dateOnlyTime_(row[IDX.DueDate]);
    if (t === null || t < minT || t > maxT) return;
    row[IDX.RowState] = 'REMOVED';
    stats.removed++;
    dirty = true;
    if (samples.removed.length < 15) {
      samples.removed.push({ id: id, customer: String(row[IDX.CustomerName]), order: String(row[IDX.OrderNo]) });
    }
  });

  if (!dryRun) {
    if (dirty) sh.getRange(2, 1, data.length, N).setValues(data);
    appendRows_(sh, inserts, N, formatRow_(SHEET.PLAN));
    SpreadsheetApp.flush();
  }

  // สรุปตามลูกค้าและฟิลด์ที่ขาด
  var byCustomer = {};
  var missingCounts = {};
  var incomplete = 0;
  built.records.forEach(function (r) {
    var c = byCustomer[r.customer] || (byCustomer[r.customer] = { rows: 0, incomplete: 0 });
    c.rows++;
    if (r.miss.length) {
      c.incomplete++;
      incomplete++;
      r.miss.forEach(function (m) { missingCounts[m] = (missingCounts[m] || 0) + 1; });
    }
  });

  return {
    ok: true,
    dryRun: !!dryRun,
    fileName: (payload && payload.fileName) || '',
    receivedRows: totalRows,
    validRows: built.records.length,
    skippedCount: built.skipped.length,
    skipped: built.skipped.slice(0, 15),
    duplicates: built.duplicates,
    duplicateSamples: built.duplicateSamples,
    optionalMissing: built.optionalMissing,
    dueFrom: fmtDMY_(new Date(minT)),
    dueTo: fmtDMY_(new Date(maxT)),
    stats: stats,
    incomplete: incomplete,
    missingCounts: missingCounts,
    byCustomer: byCustomer,
    samples: samples
  };
}

/**
 * Entry point สำหรับหน้าเว็บ (google.script.run.importPlan)
 * @param {string} pin     ACCESS_PIN
 * @param {Object} payload { fileName, headers, rows, rowNos }
 * @param {boolean} dryRun true = ตรวจสอบอย่างเดียว ไม่บันทึก
 */
function importPlan(pin, payload, dryRun) {
  return runGuarded_('IMPORT_PLAN', pin, true, function () {
    var t0 = Date.now();
    var res = doImportPlan_(payload, !!dryRun);
    var ms = Date.now() - t0;
    if (res.ok) {
      Log.info('IMPORT_PLAN', (dryRun ? 'ตรวจสอบ (ไม่บันทึก) ' : 'นำเข้า ') + 'สำเร็จ', { stats: res.stats, valid: res.validRows, skipped: res.skippedCount, incomplete: res.incomplete }, res.fileName, ms);
    } else {
      Log.warn('IMPORT_PLAN', res.error, null, (payload && payload.fileName) || '', ms);
    }
    return res;
  });
}

/** สถิติแท็บ Plan สำหรับตรวจหลังนำเข้า */
function getPlanStats(pin) {
  return runGuarded_('PLAN_STATS', pin, false, function () {
    var sh = getSheet_(SHEET.PLAN);
    var N = HEADERS.Plan.length;
    var IDX = indexMap_(HEADERS.Plan);
    var last = sh.getLastRow();
    var data = last > 1 ? sh.getRange(2, 1, last - 1, N).getValues() : [];
    var out = { ok: true, total: data.length, active: 0, removed: 0, incomplete: 0, byCustomer: {}, from: '', to: '' };
    var minT = Infinity, maxT = -Infinity;
    data.forEach(function (row) {
      var active = String(row[IDX.RowState]) === 'ACTIVE';
      if (active) out.active++; else out.removed++;
      var c = String(row[IDX.CustomerName]);
      out.byCustomer[c] = (out.byCustomer[c] || 0) + 1;
      if (active && String(row[IDX.PlanStatus]) === 'INCOMPLETE') out.incomplete++;
      var t = dateOnlyTime_(row[IDX.DueDate]);
      if (t !== null) { if (t < minT) minT = t; if (t > maxT) maxT = t; }
    });
    if (minT !== Infinity) { out.from = fmtDMY_(new Date(minT)); out.to = fmtDMY_(new Date(maxT)); }
    return out;
  });
}

/**
 * HONDA: ไฟล์แผนใส่ InTrip เรียงทีละแถว (1,2,3,4) แต่ Pick List นับทีละคันรถ (PS4454-1, -2)
 * จึงนับ InTrip ใหม่ตาม Seal + ทะเบียน ภายใน DueDate + Invoice เดียวกัน
 */
function planFixHondaTrips_(records) {
  var groups = {};
  records.forEach(function (r) {
    var o = r.obj;
    if (r.customer !== 'HONDA' || !o.Invoice) return;
    var k = r.dueDate.getTime() + '|' + o.Invoice;
    (groups[k] = groups[k] || []).push(r);
  });
  Object.keys(groups).forEach(function (k) {
    var list = groups[k];
    function load(r) { var o = r.obj; return o.SealNo || o.TruckNorm ? o.SealNo + '|' + o.TruckNorm : ''; }
    if (!list.every(load)) return;   // ข้อมูลรถ/Seal ไม่ครบ: คงค่าเดิมจากไฟล์
    var first = {};
    list.forEach(function (r) {
      var key = load(r), t = Number(r.obj.InTrip) || 0;
      if (first[key] === undefined || t < first[key]) first[key] = t;
    });
    var order = Object.keys(first).sort(function (a, b) { return first[a] - first[b]; });
    list.forEach(function (r) {
      r.obj.InTrip = order.indexOf(load(r)) + 1;
      r.obj.RowHash = r.hash = planHash_(r.obj);
      r.row[HEADERS.Plan.indexOf('InTrip')] = r.obj.InTrip;
      r.row[HEADERS.Plan.indexOf('RowHash')] = r.hash;
    });
  });
}

/** รันครั้งเดียวจาก Apps Script Editor: แก้ InTrip ของ HONDA ที่อยู่ในแท็บ Plan แล้ว */
function repairHondaTrips() {
  assertEditor_();
  var sh = getSheet_(SHEET.PLAN), H = HEADERS.Plan, I = indexMap_(H), last = sh.getLastRow();
  var data = last > 1 ? sh.getRange(2, 1, last - 1, H.length).getValues() : [];
  var records = [], source = [];
  data.forEach(function (row, i) {
    var due = dateOnlyTime_(row[I.DueDate]);
    if (String(row[I.CustomerName]).toUpperCase() !== 'HONDA' || String(row[I.RowState]) !== 'ACTIVE' || due === null) return;
    var obj = {};
    H.forEach(function (h) { obj[h] = row[I[h]]; });
    records.push({ customer: 'HONDA', dueDate: new Date(due), obj: obj, row: row.slice() });
    source.push(i);
  });
  planFixHondaTrips_(records);
  var changed = 0;
  records.forEach(function (r, n) {
    var i = source[n], value = r.row[I.InTrip];
    if (String(data[i][I.InTrip]) === String(value)) return;
    sh.getRange(i + 2, I.InTrip + 1).setValue(value);   // เปลี่ยนเฉพาะช่อง InTrip
    changed++;
  });
  console.log('repairHondaTrips: แก้ ' + changed + ' แถว จาก HONDA ' + records.length + ' แถว');
  return changed;
}