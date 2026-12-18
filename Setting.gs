/**
 * Settings.gs
 * หน้าตั้งค่าระบบสำหรับ ADMIN: แก้ค่า Config ที่ปลอดภัยผ่านเว็บ พร้อมตรวจค่าก่อนบันทึก (ทั้งชุด — ผิดข้อเดียวไม่บันทึกอะไรเลย)
 * ไม่เปิดให้แก้: TEMP_FOLDER_ID, TIMEZONE, OCR_LANGUAGE, SOFT_TIME_LIMIT_SEC (กระทบการทำงานระดับระบบ ให้แก้ในชีตเอง)
 */
var SET_SCHEMA_ = [
  { key: 'WORKDAYS', label: 'วันทำงานของโรงงาน', type: 'days', group: 'Dashboard', help: 'วันที่ไม่ติ๊กจะไม่ถูกนับว่า "ขาดแผน" (จันทร์=1 … อาทิตย์=7)' },
  { key: 'PLAN_OPTIONAL', label: 'ลูกค้าที่ไม่ต้องมีแผนทุกวัน', type: 'customers', group: 'Dashboard', help: 'เลือกลูกค้าที่ไม่มีแผนได้โดยไม่ถือว่าผิดปกติ' },
  { key: 'TIME_TOLERANCE_MIN', label: 'เวลาที่ยอมคลาดเคลื่อน (นาที)', type: 'int', min: 0, max: 120, group: 'การเทียบข้อมูล', help: 'แนะนำ 15 สำหรับ Toyota' },
  { key: 'CHECK_TRUCK', label: 'ตรวจทะเบียนรถ', type: 'bool', group: 'การเทียบข้อมูล', help: 'Plan เทียบ Pick List' },
  { key: 'CHECK_SEAL', label: 'ตรวจ Seal No.', type: 'bool', group: 'การเทียบข้อมูล', help: 'Plan เทียบ Pick List' },
  { key: 'CHECK_FORWARDER', label: 'ตรวจ Forwarder', type: 'bool', group: 'การเทียบข้อมูล', help: 'Plan เทียบ Pick List' },
  { key: 'MAX_FILE_MB', label: 'ขนาดไฟล์สูงสุดต่อไฟล์ (MB)', type: 'int', min: 1, max: 50, group: 'การอัปโหลด', help: '' },
  { key: 'MAX_FILES_PER_BATCH', label: 'จำนวนไฟล์สูงสุดต่อครั้ง', type: 'int', min: 1, max: 200, group: 'การอัปโหลด', help: 'Kanban หลายใบใช้ค่าสูง' },
  { key: 'TEMP_RETENTION_MIN', label: 'ลบไฟล์ชั่วคราวที่ค้างเกิน (นาที)', type: 'int', min: 5, max: 1440, group: 'การอัปโหลด', help: '' },
  { key: 'LOG_RETENTION_DAYS', label: 'เก็บ Log ย้อนหลัง (วัน)', type: 'int', min: 7, max: 3650, group: 'ระบบ', help: '' },
  { key: 'ALLOW_EMBED', label: 'อนุญาตให้ฝังในเว็บอื่น (iframe)', type: 'bool', group: 'ระบบ', help: 'ปกติปิดไว้เพื่อกัน clickjacking — เปิดเฉพาะเมื่อฝังใน Google Sites ฯลฯ' },
  { key: 'NOTIFY_EMAILS', label: 'อีเมลผู้รับสรุปประจำวัน', type: 'emails', group: 'อีเมลสรุป', help: 'คั่นด้วยจุลภาค สูงสุด 10 ราย — เว้นว่าง = ปิดการส่ง (บันทึกแล้วระบบตั้งเวลาให้อัตโนมัติ)' },
  { key: 'NOTIFY_HOUR', label: 'ส่งตอนกี่โมง (0–23)', type: 'int', min: 0, max: 23, group: 'อีเมลสรุป', help: 'ส่งเฉพาะวันทำงาน' },
  { key: 'NOTIFY_ONLY_ISSUES', label: 'ส่งเฉพาะวันที่มีเรื่องผิดปกติ', type: 'bool', group: 'อีเมลสรุป', help: 'ปิด = ส่งทุกวันทำงานแม้เรียบร้อย' }
];

function setSchemaOf_(key) {
  for (var i = 0; i < SET_SCHEMA_.length; i++) if (SET_SCHEMA_[i].key === key) return SET_SCHEMA_[i];
  return null;
}

/**
 * ตรวจ + แปลงค่า -> { ok:true, value:<ค่าที่จะเขียนลงชีต>, text:<ข้อความสำหรับแสดง> } | { ok:false, error }
 * customerNames: รายชื่อลูกค้าที่มีอยู่ (ใช้ตรวจ PLAN_OPTIONAL)
 */
function setValidate_(spec, raw, customerNames) {
  var label = spec.label;
  if (spec.type === 'bool') {
    var u = String(raw).trim().toUpperCase();
    if (raw === true || u === 'TRUE') return { ok: true, value: 'TRUE', text: 'TRUE' };
    if (raw === false || u === 'FALSE') return { ok: true, value: 'FALSE', text: 'FALSE' };
    return { ok: false, error: label + ': ต้องเป็นเปิด/ปิด' };
  }
  if (spec.type === 'int') {
    var s = String(raw).trim();
    if (!/^\d{1,6}$/.test(s)) return { ok: false, error: label + ': ต้องเป็นจำนวนเต็มไม่ติดลบ' };
    var n = Number(s);
    if (n < spec.min || n > spec.max) return { ok: false, error: label + ': ต้องอยู่ระหว่าง ' + spec.min + ' – ' + spec.max };
    return { ok: true, value: n, text: String(n) };
  }
  if (spec.type === 'days') {
    var parts = (Array.isArray(raw) ? raw : String(raw).split(',')).map(function (x) { return String(x).trim(); }).filter(Boolean);
    var seen = {}, out = [];
    for (var i = 0; i < parts.length; i++) {
      if (!/^[1-7]$/.test(parts[i])) return { ok: false, error: label + ': วันต้องเป็น 1–7' };
      if (!seen[parts[i]]) { seen[parts[i]] = 1; out.push(Number(parts[i])); }
    }
    if (!out.length) return { ok: false, error: label + ': ต้องเลือกอย่างน้อย 1 วัน' };
    out.sort(function (a, b) { return a - b; });
    return { ok: true, value: out.join(','), text: out.join(',') };
  }
  if (spec.type === 'customers') {
    var names = (Array.isArray(raw) ? raw : String(raw).split(',')).map(function (x) { return String(x).trim().toUpperCase(); }).filter(Boolean);
    var uniq = [];
    for (var j = 0; j < names.length; j++) {
      if (customerNames.indexOf(names[j]) < 0) return { ok: false, error: label + ': ไม่พบลูกค้า "' + names[j] + '" ในตารางลูกค้า' };
      if (uniq.indexOf(names[j]) < 0) uniq.push(names[j]);
    }
    return { ok: true, value: uniq.join(','), text: uniq.join(',') };
  }
  if (spec.type === 'emails') {
    var em = notEmails_(raw);
    if (!em.ok) return { ok: false, error: label + ': ' + em.error };
    return { ok: true, value: em.list.join(', '), text: em.list.join(', ') };
  }
  return { ok: false, error: label + ': ชนิดค่าไม่รองรับ' };
}

/** ตรวจทั้งชุด — คืน {errors:[], changes:[{key,value,old,spec}]} (เฉพาะค่าที่เปลี่ยนจริง) */
function setPlan_(values, current, customerNames) {
  var errors = [], changes = [];
  Object.keys(values || {}).forEach(function (k) {
    var spec = setSchemaOf_(k);
    if (!spec) { errors.push('ไม่อนุญาตให้แก้ค่า "' + k + '" ผ่านหน้าเว็บ'); return; }
    var v = setValidate_(spec, values[k], customerNames);
    if (!v.ok) { errors.push(v.error); return; }
    var cv = current[k], old = cv === true ? 'TRUE' : cv === false ? 'FALSE' : (cv === undefined || cv === null ? '' : String(cv));
    if (spec.type === 'bool') old = old.toUpperCase();
    if (String(v.value) !== old) changes.push({ key: k, value: v.value, old: old, spec: spec });
  });
  return { errors: errors, changes: changes };
}

function getSettings(token) {
  return runGuarded_('SETTINGS', token, false, function () {
    var cfg = getConfig_(true), customers = getCustomers_();
    return {
      ok: true,
      items: SET_SCHEMA_.map(function (s) {
        var v = cfg[s.key];
        return { key: s.key, label: s.label, type: s.type, group: s.group, help: s.help, min: s.min, max: s.max,
          value: v === true ? 'TRUE' : v === false ? 'FALSE' : String(v === undefined || v === null ? '' : v) };
      }),
      customers: customers.map(function (c) { return { name: c.CustomerName, active: c.Active, level: c.CompareLevel, parser: c.Parser, docTypes: c.DocTypes.join(',') }; }),
      digest: (function () { try { return notStatus_(); } catch (e) { return { scheduled: false, hour: null, recipients: 0 }; } })(),
      readonly: ['TEMP_FOLDER_ID', 'TIMEZONE', 'OCR_LANGUAGE', 'SOFT_TIME_LIMIT_SEC'].map(function (k) {
        var v = cfg[k]; return { key: k, value: String(v === undefined || v === null ? '' : v) };
      })
    };
  }, 'ADMIN');
}

/** req: { values:{KEY:value}, customers:{NAME:true/false} } */
function saveSettings(token, req) {
  return runGuarded_('SETTINGS_SAVE', token, true, function (runId, auth) {
    req = req || {};
    var cfg = getConfig_(true), customers = getCustomers_();
    var names = customers.map(function (c) { return c.CustomerName; });
    var plan = setPlan_(req.values || {}, cfg, names);
    // สถานะ Active ของลูกค้า
    var custChanges = [];
    Object.keys(req.customers || {}).forEach(function (n) {
      var nm = String(n).toUpperCase();
      var c = customers.filter(function (x) { return x.CustomerName === nm; })[0];
      if (!c) { plan.errors.push('ไม่พบลูกค้า "' + n + '"'); return; }
      var want = req.customers[n] === true || String(req.customers[n]).toUpperCase() === 'TRUE';
      if (want !== c.Active) custChanges.push({ name: nm, active: want });
    });
    if (plan.errors.length) return { ok: false, error: plan.errors.join('\n'), errors: plan.errors };
    if (!plan.changes.length && !custChanges.length) return { ok: true, changed: [], message: 'ไม่มีการเปลี่ยนแปลง' };

    var sh = getSheet_(SHEET.CONFIG);
    var last = sh.getLastRow();
    var keys = last > 1 ? sh.getRange(2, 1, last - 1, 1).getValues() : [];
    var rowOf = {};
    keys.forEach(function (r, i) { var k = String(r[0] == null ? '' : r[0]).trim(); if (k && !rowOf[k]) rowOf[k] = i + 2; });
    var desc = {}; DEFAULT_CONFIG.forEach(function (d) { desc[d[0]] = d[2]; });

    plan.changes.forEach(function (c) {
      var row = rowOf[c.key];
      if (!row) {   // ยังไม่มีแถวนี้ — ต่อท้ายตาราง Key/Value
        var next = 2; keys.forEach(function (r, i) { if (String(r[0] == null ? '' : r[0]).trim()) next = i + 3; });
        row = next; rowOf[c.key] = row; while (keys.length < row - 1) keys.push(['']); keys[row - 2] = [c.key];   // จำแถวที่เพิ่ม กันหลายคีย์ใหม่ในครั้งเดียวเขียนทับกัน
        sh.getRange(row, 1).setValue(c.key); sh.getRange(row, 3).setValue(desc[c.key] || '');
      }
      var cell = sh.getRange(row, 2);
      if (c.spec.type === 'days' || c.spec.type === 'customers' || c.spec.type === 'emails') cell.setNumberFormat('@');   // กัน "1,2,3" ถูกตีเป็นตัวเลข
      cell.setValue(c.value);
      Log.info('SETTINGS', c.key + ': "' + c.old + '" → "' + c.value + '" โดย ' + ((auth && auth.username) || ''));
    });

    if (custChanges.length) {
      var got = last > 1 ? sh.getRange(2, 5, last - 1, CUSTOMER_HEADERS.length).getValues() : [];
      var activeCol = CUSTOMER_HEADERS.indexOf('Active') + 5;
      custChanges.forEach(function (cc) {
        var idx = -1;
        got.forEach(function (r, i) { if (idx < 0 && String(r[0] == null ? '' : r[0]).trim().toUpperCase() === cc.name) idx = i; });
        if (idx < 0) throw expectedError_('ยังไม่มีตารางลูกค้าในแท็บ Config — รัน setupSheets() ก่อน');
        sh.getRange(idx + 2, activeCol).setValue(cc.active ? 'TRUE' : 'FALSE');
        Log.info('SETTINGS', 'ลูกค้า ' + cc.name + ' Active → ' + (cc.active ? 'TRUE' : 'FALSE') + ' โดย ' + ((auth && auth.username) || ''));
      });
    }
    getConfig_(true);   // ล้างแคช Config ในรอบนี้
    var res = { ok: true, changed: plan.changes.map(function (c) { return c.key; }).concat(custChanges.map(function (c) { return 'ลูกค้า:' + c.name; })) };
    var needSched = plan.changes.some(function (c) { return c.key === 'NOTIFY_EMAILS' || c.key === 'NOTIFY_HOUR'; });
    if (needSched) {   // ตั้ง/ลบ Trigger อีเมลสรุปให้ตรงกับค่าใหม่ (ถ้าไม่ได้สิทธิ์ ค่ายังถูกบันทึก แต่แจ้งเตือน)
      try { res.schedule = notApplySchedule_(); Log.info('SETTINGS', 'ตั้งเวลาอีเมลสรุป: ' + (res.schedule.scheduled ? res.schedule.hour + ':00' : 'ปิด')); }
      catch (e) { res.scheduleError = 'บันทึกค่าแล้ว แต่ตั้งเวลาส่งอัตโนมัติไม่สำเร็จ — เปิดชีตแล้วรันเมนู "ตั้งเวลาส่งอีเมลสรุป" (' + (e && e.message) + ')'; Log.warn('SETTINGS', res.scheduleError); }
    }
    return res;
  }, 'ADMIN');
}

/** รายการ Dock/Plant ทั้งหมด (เรียงตาม SortOrder) */
function getDockMaster(token) {
  return runGuarded_('DOCK_MASTER', token, false, function () {
    try { ensureDockMasterSheet_(); } catch (e) { /* ignore */ }
    var rows = getDockMaster_(true).map(function (o) {
      return {
        customer: o.CustomerName, dock: o.Dock, plant: o.Plant || '',
        place: o.DeliveryPlace || '', sort: o.SortOrder, active: o.Active
      };
    });
    return { ok: true, rows: rows, customerOrder: CUSTOMER_SORT_ORDER || [] };
  }, 'VIEWER');
}

/**
 * เพิ่ม/แก้ไข Dock ใน DockMaster
 * req: { customer, dock, plant?, place?, sort?, active? }
 */
function saveDockMaster(token, req) {
  return runGuarded_('DOCK_MASTER_SAVE', token, true, function (runId, auth) {
    req = req || {};
    var cn = String(req.customer || '').trim().toUpperCase();
    var dk = String(req.dock || '').trim().toUpperCase().replace(/\s+/g, '');
    var pl = String(req.plant || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!cn) throw expectedError_('กรุณาระบุลูกค้า');
    if (!dk) throw expectedError_('กรุณาระบุ Dock');
    var place = String(req.place || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
    var sort = req.sort != null && req.sort !== '' ? Number(req.sort) : null;
    var active = req.active === false || String(req.active).toUpperCase() === 'FALSE' ? false : true;

    var sh = ensureDockMasterSheet_();
    var H = HEADERS.DockMaster, I = indexMap_(H), last = sh.getLastRow(), now = new Date();
    var data = last > 1 ? sh.getRange(2, 1, last - 1, H.length).getValues() : [];
    var hit = -1;
    data.forEach(function (r, i) {
      if (hit >= 0) return;
      if (String(r[I.CustomerName] || '').toUpperCase() === cn &&
          String(r[I.Dock] || '').toUpperCase().replace(/\s+/g, '') === dk &&
          String(r[I.Plant] || '').toUpperCase().replace(/\s+/g, '') === pl) hit = i;
    });
    if (sort == null || isNaN(sort)) {
      var maxS = 0;
      data.forEach(function (r) {
        if (String(r[I.CustomerName] || '').toUpperCase() === cn) {
          var s = Number(r[I.SortOrder]) || 0;
          if (s > maxS) maxS = s;
        }
      });
      sort = maxS ? maxS + 1 : 500;
    }
    if (hit >= 0) {
      data[hit][I.DeliveryPlace] = place || data[hit][I.DeliveryPlace];
      data[hit][I.SortOrder] = sort;
      data[hit][I.Active] = active ? 'TRUE' : 'FALSE';
      data[hit][I.UpdatedAt] = now;
      sh.getRange(hit + 2, 1, 1, H.length).setValues([data[hit]]);
    } else {
      var rec = [cn, dk, pl, place, sort, active ? 'TRUE' : 'FALSE', now];
      appendRows_(sh, [rec], H.length, formatRow_(SHEET.DOCKS));
    }
    _dockMasterCache = null;
    Log.info('SETTINGS', 'DockMaster ' + cn + ' ' + dk + (pl ? '/' + pl : '') + ' sort=' + sort + ' โดย ' + ((auth && auth.username) || ''));
    return getDockMaster(token);
  }, 'ADMIN');
}
