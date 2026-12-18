/**
 * OrderView.gs — ข้อมูล "ตารางรายการ Order" กลาง ใช้ร่วมกันทุกหน้า (อ่านอย่างเดียว)
 */
function ovWorst_(list) {
  if (list.indexOf('FAIL') >= 0) return 'FAIL';
  if (!list.length) return 'NA';
  return list.indexOf('PENDING') >= 0 ? 'PENDING' : 'PASS';
}

function ovBuild_(plan, results, custMap) {
  var latest = results.filter(function (r) { return String(r.IsLatest).toUpperCase() === 'TRUE'; });
  var total = {};
  function tripKey(o) { return [o.CustomerName, o.Invoice || o.OrderNo, o.InTrip].join('|'); }
  plan.forEach(function (o) { total[tripKey(o)] = (total[tripKey(o)] || 0) + (Number(o.Qty) || 0); });

  return plan.map(function (o) {
    var cn = String(o.CustomerName).toUpperCase(), cu = custMap[cn] || {};
    var gk = dashGroupKey_(cu.CompareLevel || 'TRIP', o), part = normPart_(o.PartNumber);
    var mine = latest.filter(function (r) { return String(r.CustomerName).toUpperCase() === cn; });
    var pick = mine.filter(function (r) { return r.Layer === 'PLAN_VS_PICKLIST' && String(r.GroupKey) === String(gk); });
    var doc = mine.filter(function (r) {
      return r.Layer === 'PLAN_VS_DOC' && String(r.OrderNo) === String(o.OrderNo) && (!r.PartNo || normPart_(r.PartNo) === part);
    });
    var states = [], reasons = [];
    function add(rows, name, needed) {
      if (!rows.length) { if (needed) { states.push('PENDING'); reasons.push('รอ ' + name); } return; }
      rows.forEach(function (r) {
        var b = histBucket_(r.Status);
        states.push(b);
        var why = name + ': ' + (r.Reason || r.Status);
        if (b !== 'PASS' && reasons.indexOf(why) < 0) reasons.push(why);
      });
    }
    var note = '';
    doc.forEach(function (r) {
      var m = (String(r.TripDetail || '') + ' · ' + String(r.Reason || '')).match(/(เลื่อนจาก|ยืนยันเลื่อนวันแล้ว)[^·]*/);
      if (m && !note) note = m[0].trim();
    });
    var on = cu.Active && cu.Parser;
    add(pick, 'Pick List', on);
    add(doc, 'เอกสาร', on && cu.DocTypes.length);
    return {
      customer: cn, trip: tripKey(o), time: String(o.DeliveryTime || ''),
      dest: String(o.Destination || ''), invoice: String(o.Invoice || ''), forwarder: String(o.Forwarder || ''),
      orderNo: String(o.OrderNo || ''), orderKey: String(o.OrderKey || ''), part: String(o.PartNumber || ''),
      article: String(o.Article || ''), qty: Number(o.Qty) || 0, total: total[tripKey(o)],
      dock: String(o.ReceivingDock || ''), plant: String(o.DeliveryPlace1 || ''),
      status: ovWorst_(states), reason: reasons.join(' · '), note: note,
      scanned: doc.length > 0 && doc.every(function (r) { return r.ScanStatus === 'SCANNED'; })
    };
  }).sort(function (a, b) {
    var ka = orderSortKey_(a.customer, a.dock || '', a.plant || '', a.dest) + '|' + (a.time || '') + '|' + (a.orderNo || '') + '|' + (a.part || '');
    var kb = orderSortKey_(b.customer, b.dock || '', b.plant || '', b.dest) + '|' + (b.time || '') + '|' + (b.orderNo || '') + '|' + (b.part || '');
    return ka < kb ? -1 : (ka > kb ? 1 : 0);
  });
}

function getOrderList(token, req) {
  return runGuarded_('ORDER_LIST', token, false, function () {
    var date = parseDate_(req && req.date) || parseDate_(fmtDate_(new Date()));
    var plan = mtObjectsByDate_(SHEET.PLAN, 'DueDate', date, function (o) { return String(o.RowState) === 'ACTIVE'; });
    var results = mtObjectsByDate_(SHEET.RESULT, 'CheckDate', date, null, true);
    var custMap = {};
    getCustomers_().forEach(function (c) { custMap[c.CustomerName] = c; });
    return { ok: true, date: fmtDate_(date), rows: ovBuild_(plan, results, custMap) };
  }, 'VIEWER');
}