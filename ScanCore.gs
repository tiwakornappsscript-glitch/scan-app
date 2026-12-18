/**
 * ScanCore.gs — ตัวแยกรหัสและตรรกะเช็กลิสต์ (pure functions ไม่แตะ Sheet)
 * รองรับ TOYOTA / MITSUBISHI / ISUZU / NISSAN / HONDA
 * *** บล็อก ScCore นี้ต้องเหมือนกับส่วน ScCore ใน ScanPage.html ทุกตัวอักษร (ฝั่ง Client ใช้ตัดสินทันที, Server ตรวจซ้ำ) ***
 */
var ScCore = (function () {
  function norm(s) { return String(s == null ? '' : s).replace(/[\u00a0\s]+/g, ' ').trim(); }
  function dockNorm(s) { return String(s == null ? '' : s).toUpperCase().replace(/\s+/g, '').replace(/O/g, '0'); }
  function partNorm(s) { return String(s == null ? '' : s).toUpperCase().replace(/[^A-Z0-9]/g, ''); }
  /** '1S YOK1AS6B3808' / '1P1P YOK1AP0A0353' -> '1SYOK1AS6B3808' */
  function keyNorm(s) {
    return String(s == null ? '' : s).toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^(1[A-Z])\1(?=YOK1A)/, '$1');
  }

  /**
   * แยกชนิดรหัสที่สแกน
   * PICKLIST | LABEL | KEY | PDS | MITSU_ORDER | MITSU_PART | MITSU_PDS | ISUZU_DN | ISUZU_ORDER | HONDA_DOC | NISSAN_DN | NISSAN_LABEL | UNKNOWN
   */
  function parse(raw) {
    var s = norm(raw).replace(/\*/g, ''), compact = s.replace(/\s+/g, ''), m;

    // Pick List Call No. (ทุกลูกค้า) 57R0036698
    if ((m = compact.match(/^(\d{2}R\d{7})(?:(\d{4}-\d{3}))?$/i))) {
      return { type: 'PICKLIST', callNo: m[1].toUpperCase(), delivery: m[2] || '' };
    }

    // Toyota Kanban LABEL
    if ((m = s.match(/^([A-Z])([A-Z][0-9O])\s*(\d{10})\s*([0-9A-Z]{12})(\d{4})\/(\d{4})(\d{7})\s*YOK1A/i))) {
      return {
        type: 'LABEL', dock: dockNorm(m[2]), order: m[3], part: m[4].toUpperCase(),
        seq: +m[5], of: +m[6], pack: +m[7]
      };
    }
    // compact Toyota label without spaces
    if ((m = compact.match(/^([A-Z])([A-Z][0-9O])(\d{10})([0-9A-Z]{12})(\d{4})\/(\d{4})(\d{7})YOK1A/i))) {
      return {
        type: 'LABEL', dock: dockNorm(m[2]), order: m[3], part: m[4].toUpperCase(),
        seq: +m[5], of: +m[6], pack: +m[7]
      };
    }

    // Toyota KEY / SKID
    if ((m = s.match(/^20\d{2}((?:1[A-Z]){1,2})\s*(YOK1A[0-9A-Z]{7})(\d{2})$/i))) {
      return { type: 'KEY', orderKey: keyNorm(m[1] + m[2]), skid: +m[3] };
    }
    // Toyota PDS OrderKey
    if ((m = s.match(/^((?:1[A-Z]){1,2})\s*(YOK1A[0-9A-Z]{7})$/i))) {
      return { type: 'PDS', orderKey: keyNorm(m[1] + m[2]) };
    }

    // —— Mitsubishi ——
    // DEL ORDER 91M6D01203
    if (/^\d{2}[A-Z]\d[A-Z]\d{5}$/i.test(compact)) {
      return { type: 'MITSU_ORDER', order: compact.toUpperCase() };
    }
    // Part 40312A020P / 40312A020PX / 40312D020PX
    if (/^\d{5}[A-Z]\d{3}[A-Z]{0,3}$/i.test(compact)) {
      return { type: 'MITSU_PART', part: partNorm(compact) };
    }
    // PDS supplier barcode Y112126082923636
    if (/^Y\d{12,20}$/i.test(compact)) {
      return { type: 'MITSU_PDS', barcode: compact.toUpperCase() };
    }
    // Composite label line: 91M6D01203-001-00390
    if ((m = compact.match(/^(\d{2}[A-Z]\d[A-Z]\d{5})-\d{3}-\d{4,6}$/i))) {
      return { type: 'MITSU_ORDER', order: m[1].toUpperCase() };
    }

    // —— Isuzu ——
    // Delivery Note header T391690001
    if (/^T\d{8,12}$/i.test(compact)) {
      return { type: 'ISUZU_DN', dn: compact.toUpperCase() };
    }
    // Order EDT8399264 / KK68073138
    if (/^(EDT|KK)[0-9A-Z]{6,12}$/i.test(compact)) {
      return { type: 'ISUZU_ORDER', order: compact.toUpperCase() };
    }
    // Part numeric long 7553146440
    if (/^\d{10}$/.test(compact)) {
      return { type: 'ISUZU_PART', part: compact };
    }

    // —— Honda —— (Delivery Sheet ไม่มีบาร์โค้ด: พิมพ์/ยิงเลข Invoice HO… หรือ Order No. 12 หลัก)
    // บาร์โค้ดจริงบน Delivery Sheet: หัวกระดาษ 01+วันที่(8)+00000+Invoice | รายการ 01+Order(12)+จำนวน(7)
    if ((m = compact.match(/^01(\d{8})\d{5}(HO\d{8})$/i))) return { type: 'HONDA_DOC', ref: m[2].toUpperCase() };
    if ((m = compact.match(/^01(\d{12})(\d{7})$/))) return { type: 'HONDA_DOC', ref: m[1], qty: +m[2] };
    if (/^HO\d{8}$/i.test(compact)) return { type: 'HONDA_DOC', ref: compact.toUpperCase() };
    if (/^\d{12}$/.test(compact)) return { type: 'HONDA_DOC', ref: compact };
    if ((m = compact.match(/^(\d{5})-(\d{5})-(\d{2})$/))) return { type: 'HONDA_DOC', ref: m[1] + m[2] + m[3] };

    // —— Nissan ——
    // Delivery Note No. 6WH1016UNI46500 (= Plant+Dock+01+RAN+00)
    if ((m = compact.match(/^(\d[A-Z]{2}\d\d{2})(\d[A-Z]{3}\d{3})(\d{2})$/i))) {
      return { type: 'NISSAN_DN', dn: compact.toUpperCase(), ran: m[2].toUpperCase() };
    }
    // Serial No. บนป้าย S66UNI46501 (S + Plant + RAN + ลำดับ) — รับแบบมีหาง _ _ _ จำนวน
    if ((m = compact.match(/^S(\d)(\d[A-Z]{3}\d{3})(\d{2})(?:_+\d*)?$/i))) {
      return { type: 'NISSAN_LABEL', ran: m[2].toUpperCase(), seq: +m[3] };
    }

    return { type: 'UNKNOWN', raw: s };
  }

  /** นำผลตัดสินที่ "นับ" ไปใส่ acc (ใช้ร่วมกันทั้ง Client และ Server) */
  function apply(p, v, acc) {
    if (v.forOrder) p.forOrder = v.forOrder;
    if (v.asPart) acc.push({ type: 'MITSU_PART', part: v.asPart });
    else acc.push(p);
  }

  function findGroup(trip, p) {
    for (var i = 0; i < trip.groups.length; i++) {
      var g = trip.groups[i];
      if (p.type === 'LABEL' && g.order === p.order && g.dock === p.dock) return g;
      if ((p.type === 'KEY' || p.type === 'PDS') && g.orderKey === p.orderKey) return g;
      if ((p.type === 'MITSU_ORDER' || p.type === 'ISUZU_ORDER') && g.order === p.order) return g;
      if (p.type === 'HONDA_DOC' && (g.order === p.ref || (g.refs && g.refs.indexOf(p.ref) >= 0))) return g;
      if (p.type === 'NISSAN_LABEL' && g.order === p.ran) return g;
      if (p.type === 'NISSAN_DN' && g.orderKey && g.orderKey === p.dn) return g;
      if (p.type === 'MITSU_PART') {
        for (var j = 0; j < g.parts.length; j++) {
          if (g.parts[j].part === p.part) return g;
        }
      }
      if (p.type === 'ISUZU_PART') {
        for (var k = 0; k < g.parts.length; k++) {
          if (g.parts[k].part === p.part || g.parts[k].part.indexOf(p.part) === 0) return g;
        }
      }
    }
    return null;
  }

  function count(acc, fn) {
    var n = 0;
    for (var i = 0; i < acc.length; i++) if (fn(acc[i])) n++;
    return n;
  }

  function keyTotal(acc, orderKey) {
    var t = null;
    for (var i = 0; i < acc.length; i++) {
      if (acc[i].type === 'KEYTOTAL' && acc[i].orderKey === orderKey) t = acc[i].total;
    }
    return t;
  }

  /**
   * ตัดสินการสแกนหนึ่งครั้ง
   * verdict = OK | WARN (นับ) หรือ DUP | OVER | WRONG_TRIP | UNKNOWN | SKIP (ไม่นับ)
   */
  function classify(p, trip, acc) {
    var cust = String(trip.customer || 'TOYOTA').toUpperCase();
    var copies = trip.keyCopies || 2, g;

    if (p.type === 'UNKNOWN') {
      return {
        verdict: 'UNKNOWN',
        msg: 'อ่านชนิดรหัสไม่ได้ — ยิงบาร์โค้ด Order / Part / เอกสารของ ' + cust
      };
    }

    if (p.type === 'PICKLIST') {
      return p.callNo === trip.callNo
        ? { verdict: 'DUP', msg: 'Pick List ใบนี้เปิดเที่ยวอยู่แล้ว' }
        : { verdict: 'WRONG_TRIP', msg: 'Pick List Call No. ' + p.callNo + ' ไม่ใช่เที่ยวนี้ (' + trip.callNo + ')' };
    }

    // ========== TOYOTA ==========
    if (cust === 'TOYOTA') {
      g = findGroup(trip, p);
      if (p.type === 'LABEL') {
        if (!g) return { verdict: 'WRONG_TRIP', msg: 'ป้ายของ Order ' + p.order + ' Dock ' + p.dock + ' ไม่อยู่ในเที่ยวนี้' };
        var part = null, i;
        for (i = 0; i < g.parts.length; i++) if (g.parts[i].part === p.part) part = g.parts[i];
        if (!part) return { verdict: 'WRONG_TRIP', msg: 'Part ' + p.part + ' ไม่อยู่ใน Order ' + g.order + ' Dock ' + g.dock + ' ของเที่ยวนี้' };
        if (p.seq < 1 || p.seq > p.of) return { verdict: 'UNKNOWN', msg: 'ลำดับป้ายไม่ถูกต้อง ' + p.seq + '/' + p.of };
        if (count(acc, function (a) {
          return a.type === 'LABEL' && a.order === p.order && a.dock === p.dock && a.part === p.part && a.seq === p.seq;
        })) {
          return { verdict: 'DUP', msg: 'ป้ายใบนี้สแกนแล้ว (Part ' + p.part + ' ' + p.seq + '/' + p.of + ')' };
        }
        var warn = '';
        if (p.pack) {
          if (part.qty % p.pack !== 0) warn = 'ยอดแผน ' + part.qty + ' หารด้วยแพ็ก ' + p.pack + ' ไม่ลงตัว';
          else if (part.qty / p.pack !== p.of) warn = 'ป้ายระบุ ' + p.of + ' ใบ แต่แผน ' + part.qty + ' ต้องใช้ ' + (part.qty / p.pack) + ' ใบ';
        }
        for (i = 0; i < acc.length && !warn; i++) {
          var a = acc[i];
          if (a.type === 'LABEL' && a.order === p.order && a.dock === p.dock && a.part === p.part && (a.of !== p.of || a.pack !== p.pack)) {
            warn = 'ป้ายของ Part นี้ระบุจำนวนไม่ตรงกับใบก่อนหน้า';
          }
        }
        return warn
          ? { verdict: 'WARN', msg: warn, group: g.order + '|' + g.dock }
          : { verdict: 'OK', msg: 'ป้าย ' + p.part + ' ' + p.seq + '/' + p.of, group: g.order + '|' + g.dock };
      }
      if (p.type === 'KEY') {
        if (trip.skipKey) return { verdict: 'SKIP', msg: 'ใบ SKID ไม่ต้องสแกนสำหรับลูกค้านี้' };
        if (!g) return { verdict: 'WRONG_TRIP', msg: 'ใบ KEY ' + p.orderKey + ' ไม่อยู่ในเที่ยวนี้' };
        var c = count(acc, function (a) { return a.type === 'KEY' && a.orderKey === p.orderKey && a.skid === p.skid; });
        var tot = keyTotal(acc, p.orderKey);
        if (tot !== null && p.skid > tot) return { verdict: 'OVER', msg: 'KEY Skid ' + p.skid + ' เกินจำนวนที่ยืนยัน (' + tot + ')' };
        if (c >= copies) return { verdict: 'OVER', msg: 'KEY Skid ' + p.skid + ' สแกนครบ ' + copies + ' สำเนาแล้ว' };
        return { verdict: 'OK', msg: 'KEY Skid ' + p.skid + ' (สำเนาที่ ' + (c + 1) + '/' + copies + ')', group: g.order + '|' + g.dock };
      }
      if (p.type === 'PDS') {
        if (!g) return { verdict: 'WRONG_TRIP', msg: 'PDS ' + p.orderKey + ' ไม่อยู่ในเที่ยวนี้' };
        if (count(acc, function (a) { return a.type === 'PDS' && a.orderKey === p.orderKey; })) {
          return { verdict: 'DUP', msg: 'PDS ใบนี้สแกนแล้ว' };
        }
        return { verdict: 'OK', msg: 'PDS Order ' + g.order + ' Dock ' + g.dock, group: g.order + '|' + g.dock };
      }
      return { verdict: 'WRONG_TRIP', msg: 'รหัสนี้ไม่ใช่เอกสาร Toyota ของเที่ยวนี้' };
    }

    // ========== MITSUBISHI ==========
    if (cust === 'MITSUBISHI') {
      // ยิง Part → นับ Label ของ Part นั้น (ครั้งเดียว)
      if (p.type === 'MITSU_PART') {
        g = findGroup(trip, p);
        if (!g) return { verdict: 'WRONG_TRIP', msg: 'Part ' + p.part + ' ไม่อยู่ในเที่ยวนี้' };
        if (count(acc, function (a) { return a.type === 'MITSU_PART' && a.part === p.part; })) {
          return { verdict: 'DUP', msg: 'ป้าย Part ' + p.part + ' สแกนแล้ว' };
        }
        return { verdict: 'OK', msg: 'Part Tag ' + p.part, group: g.order + '|' + g.dock };
      }
      // ยิง DEL ORDER → ถ้า order มี part เดียว ถือว่าครบ label ของ order นั้นด้วยก็ได้ แต่หลัก ๆ นับเป็น order-level marker
      // ใช้เป็นทางเลือก: mark ทุก part ของ order ที่ยังไม่สแกนไม่ได้ — ต้องยิง part
      // ยอมรับเป็น PDS ทางเลือกถ้ายังไม่มี PDS
      if (p.type === 'MITSU_ORDER') {
        g = findGroup(trip, p);
        if (!g) return { verdict: 'WRONG_TRIP', msg: 'DEL ORDER ' + p.order + ' ไม่อยู่ในเที่ยวนี้' };
        // ถ้ายังไม่มี PDS ของ order นี้ ให้นับเป็น PDS
        if (!count(acc, function (a) {
          return (a.type === 'MITSU_PDS' || a.type === 'MITSU_ORDER_PDS') && a.order === p.order;
        })) {
          // เก็บเป็น MITSU_ORDER_PDS ใน acc ผ่านการ push แบบพิเศษ — classify คืน type เดิม แต่ summarize ดู MITSU_ORDER ด้วย
          return { verdict: 'OK', msg: 'DEL ORDER / สรุป ' + p.order, group: g.order + '|' + g.dock, asPds: true };
        }
        // มี PDS แล้ว — ถ้า order มี part เดียวและยังไม่สแกน part ให้ถือเป็น label
        if (g.parts.length === 1) {
          var only = g.parts[0].part;
          if (!count(acc, function (a) { return a.type === 'MITSU_PART' && a.part === only; })) {
            return {
              verdict: 'OK',
              msg: 'ป้าย Order ' + p.order + ' (Part ' + only + ')',
              group: g.order + '|' + g.dock,
              asPart: only
            };
          }
        }
        return { verdict: 'DUP', msg: 'Order ' + p.order + ' สแกนไปแล้ว' };
      }
      if (p.type === 'MITSU_PDS') {
        // barcode Y112... ไม่ผูก order — นับเป็น PDS ของทุก group ในเที่ยวที่ยังไม่มี
        var need = [];
        trip.groups.forEach(function (gr) {
          if (!count(acc, function (a) {
            return (a.type === 'MITSU_PDS' || a.type === 'MITSU_ORDER' || a.type === 'MITSU_ORDER_PDS') &&
              (a.order === gr.order || a.type === 'MITSU_PDS');
          })) need.push(gr.order);
        });
        // ถ้าเคยมี MITSU_PDS แล้ว = DUP
        if (count(acc, function (a) { return a.type === 'MITSU_PDS'; })) {
          return { verdict: 'DUP', msg: 'Part Delivery Summary สแกนแล้ว' };
        }
        return { verdict: 'OK', msg: 'Part Delivery Summary', group: trip.groups[0] ? trip.groups[0].order + '|' + trip.groups[0].dock : '' };
      }
      return { verdict: 'WRONG_TRIP', msg: 'รหัสนี้ไม่ใช่เอกสาร Mitsubishi ของเที่ยวนี้ (ยิง Part No. หรือ DEL ORDER หรือบาร์ PDS)' };
    }

    // ========== ISUZU ==========
    if (cust === 'ISUZU') {
      if (p.type === 'ISUZU_ORDER') {
        g = findGroup(trip, p);
        if (!g) return { verdict: 'WRONG_TRIP', msg: 'Order ' + p.order + ' ไม่อยู่ในเที่ยวนี้' };
        if (count(acc, function (a) {
          return (a.type === 'ISUZU_ORDER' || a.type === 'ISUZU_DN') && (a.order === p.order || a.forOrder === p.order);
        })) {
          return { verdict: 'DUP', msg: 'Delivery Note ของ Order ' + p.order + ' สแกนแล้ว' };
        }
        return { verdict: 'OK', msg: 'Delivery Note Order ' + p.order, group: g.order + '|' + g.dock };
      }
      if (p.type === 'ISUZU_DN') {
        // DN number ไม่ผูก order โดยตรง — ถ้าเที่ยวมี order เดียว ถือว่าครบ
        if (trip.groups.length === 1) {
          var go = trip.groups[0].order;
          if (count(acc, function (a) {
            return (a.type === 'ISUZU_ORDER' && a.order === go) ||
              (a.type === 'ISUZU_DN' && a.forOrder === go);
          })) {
            return { verdict: 'DUP', msg: 'Delivery Note สแกนแล้ว' };
          }
          return { verdict: 'OK', msg: 'Delivery Note ' + p.dn, group: go + '|' + trip.groups[0].dock, forOrder: go };
        }
        // หลาย order — ต้องยิง Order No. แทน
        return {
          verdict: 'UNKNOWN',
          msg: 'เที่ยวนี้มีหลาย Order — ยิงบาร์โค้ด Order No. (EDT… / KK…) บนใบส่งสินค้าแทนเลข DN'
        };
      }
      if (p.type === 'ISUZU_PART') {
        g = findGroup(trip, p);
        if (!g) return { verdict: 'WRONG_TRIP', msg: 'Part ' + p.part + ' ไม่อยู่ในเที่ยวนี้' };
        // Part อย่างเดียวไม่พอ ต้องมี DN — แต่ถ้ายังไม่มี DN ของ order นี้ ให้ถือเป็น DN ด้วย
        if (count(acc, function (a) {
          return (a.type === 'ISUZU_ORDER' && a.order === g.order) ||
            (a.type === 'ISUZU_DN' && a.forOrder === g.order);
        })) {
          return { verdict: 'DUP', msg: 'Delivery Note ของ Order ' + g.order + ' สแกนแล้ว' };
        }
        return {
          verdict: 'OK',
          msg: 'Delivery Note (Part ' + p.part + ') Order ' + g.order,
          group: g.order + '|' + g.dock,
          forOrder: g.order
        };
      }
      return { verdict: 'WRONG_TRIP', msg: 'รหัสนี้ไม่ใช่เอกสาร Isuzu ของเที่ยวนี้ (ยิง Order No. หรือเลข Delivery Note)' };
    }

    // ========== HONDA ==========
    if (cust === 'HONDA') {
      if (p.type !== 'HONDA_DOC') return { verdict: 'WRONG_TRIP', msg: 'รหัสนี้ไม่ใช่เอกสาร Honda (ยิง/พิมพ์เลข Invoice HO… หรือ Order No. 12 หลัก บน Delivery Sheet)' };
      g = findGroup(trip, p);
      if (!g) return { verdict: 'WRONG_TRIP', msg: 'เลข ' + p.ref + ' ไม่อยู่ในเที่ยวนี้' };
      if (count(acc, function (a) { return a.type === 'HONDA_DOC' && a.forOrder === g.order; })) {
        return { verdict: 'DUP', msg: 'Delivery Sheet ของ Order ' + g.order + ' สแกนแล้ว' };
      }
      if (p.qty) {
        var pq = 0; g.parts.forEach(function (pt) { pq += Number(pt.qty) || 0; });
        if (pq && pq !== p.qty) return { verdict: 'WARN', msg: 'จำนวนในบาร์โค้ด ' + p.qty + ' ≠ แผน ' + pq, group: g.order + '|' + g.dock, forOrder: g.order };
      }
      return { verdict: 'OK', msg: 'Delivery Sheet Order ' + g.order, group: g.order + '|' + g.dock, forOrder: g.order };
    }

    // ========== NISSAN ==========
    if (cust === 'NISSAN') {
      if (p.type === 'NISSAN_LABEL') {
        g = findGroup(trip, p);
        if (!g) return { verdict: 'WRONG_TRIP', msg: 'ป้าย RAN ' + p.ran + ' ไม่อยู่ในเที่ยวนี้' };
        if (count(acc, function (a) { return a.type === 'NISSAN_LABEL' && a.ran === p.ran && a.seq === p.seq; })) {
          return { verdict: 'DUP', msg: 'ป้ายใบนี้สแกนแล้ว (RAN ' + p.ran + ' ใบที่ ' + p.seq + ')' };
        }
        var expN = 0;
        g.parts.forEach(function (pt) { expN += Number(pt.boxes) || 0; });
        if (expN && p.seq > expN) return { verdict: 'OVER', msg: 'ป้ายใบที่ ' + p.seq + ' เกินจำนวนกล่องตาม Delivery Note (' + expN + ')' };
        return { verdict: 'OK', msg: 'ป้าย RAN ' + p.ran + ' ใบที่ ' + p.seq + (expN ? '/' + expN : ''), group: g.order + '|' + g.dock };
      }
      if (p.type === 'NISSAN_DN') {
        g = findGroup(trip, p);
        if (!g) return { verdict: 'WRONG_TRIP', msg: 'Delivery Note ' + p.dn + ' ไม่อยู่ในเที่ยวนี้' };
        if (count(acc, function (a) { return a.type === 'NISSAN_DN' && a.dn === p.dn; })) {
          return { verdict: 'DUP', msg: 'Delivery Note ' + p.dn + ' สแกนแล้ว' };
        }
        return { verdict: 'OK', msg: 'Delivery Note ' + p.dn, group: g.order + '|' + g.dock };
      }
      return { verdict: 'WRONG_TRIP', msg: 'รหัสนี้ไม่ใช่เอกสาร Nissan (ยิง Serial No. บนป้าย หรือ Delivery Note No.)' };
    }

    return { verdict: 'UNKNOWN', msg: 'ไม่รองรับลูกค้า ' + cust };
  }

  /**
   * สรุปความครบของเที่ยว
   */
  function summarize(trip, acc) {
    var cust = String(trip.customer || 'TOYOTA').toUpperCase();
    var copies = trip.keyCopies || 2;
    var todo = [], groups = [];

    // ---------- TOYOTA ----------
    if (cust === 'TOYOTA') {
      trip.groups.forEach(function (g) {
        var tag = 'Order ' + g.order + ' Dock ' + g.dock;
        var gs = {
          order: g.order, dock: g.dock, orderKey: g.orderKey, keyDisp: g.keyDisp, dest: g.dest,
          labels: [], key: {}, pds: {}
        };
        g.parts.forEach(function (pt) {
          var L = acc.filter(function (a) {
            return a.type === 'LABEL' && a.order === g.order && a.dock === g.dock && a.part === pt.part;
          });
          var pack = L.length ? L[0].pack : 0, of = L.length ? L[0].of : 0;
          var exp = (pack && pt.qty % pack === 0) ? pt.qty / pack : (of || null);
          var seqs = L.map(function (a) { return a.seq; }).sort(function (a, b) { return a - b; });
          var missing = [];
          if (exp) for (var s = 1; s <= exp; s++) if (seqs.indexOf(s) < 0) missing.push(s);
          var row = { part: pt.part, planQty: pt.qty, pack: pack || null, expected: exp, got: seqs.length, missing: missing };
          row.status = !L.length ? 'NONE' : (missing.length ? 'PARTIAL' : 'OK');
          gs.labels.push(row);
          if (!L.length) todo.push(tag + ': ป้าย ' + pt.part + ' ยังไม่ได้ยิง (แผน ' + pt.qty + ')');
          else if (missing.length) todo.push(tag + ': ป้าย ' + pt.part + ' ขาดใบที่ ' + missing.join(', ') + ' (จาก ' + exp + ')');
        });
        if (trip.skipKey) {
          gs.key = { status: 'SKIP' };
        } else {
          var K = {}, ks = acc.filter(function (a) { return a.type === 'KEY' && a.orderKey === g.orderKey; });
          ks.forEach(function (a) { K[a.skid] = (K[a.skid] || 0) + 1; });
          var skids = Object.keys(K).map(Number).sort(function (a, b) { return a - b; });
          var tot = keyTotal(acc, g.orderKey);
          var kmiss = [];
          if (tot) for (var k = 1; k <= tot; k++) if ((K[k] || 0) < copies) kmiss.push(k);
          gs.key = {
            status: !skids.length ? 'NONE' : (tot === null ? 'UNCONFIRMED' : (kmiss.length ? 'PARTIAL' : 'OK'))
          };
          if (!skids.length) todo.push(tag + ': ยังไม่ได้ยิงใบ KEY');
          else if (tot === null) todo.push(tag + ': ยืนยันจำนวน Skid');
          else if (kmiss.length) todo.push(tag + ': KEY ขาด Skid ' + kmiss.join(', '));
        }
        var pc = count(acc, function (a) { return a.type === 'PDS' && a.orderKey === g.orderKey; });
        gs.pds = { got: pc, status: pc ? 'OK' : 'NONE' };
        if (!pc) todo.push(tag + ': ยังไม่ได้ยิง PDS');
        groups.push(gs);
      });
      return { callNo: trip.callNo, customer: cust, groups: groups, todo: todo, complete: todo.length === 0 };
    }

    // ---------- MITSUBISHI ----------
    if (cust === 'MITSUBISHI') {
      var globalPds = count(acc, function (a) { return a.type === 'MITSU_PDS'; }) > 0;
      trip.groups.forEach(function (g) {
        var tag = 'Order ' + g.order + ' Dock ' + g.dock;
        var gs = {
          order: g.order, dock: g.dock, orderKey: '', keyDisp: '', dest: g.dest,
          labels: [], key: { status: 'SKIP' }, pds: {}
        };
        g.parts.forEach(function (pt) {
          var got = count(acc, function (a) {
            return a.type === 'MITSU_PART' && a.part === pt.part;
          }) || count(acc, function (a) {
            // order scan ที่ asPart
            return a.type === 'MITSU_ORDER' && a.order === g.order && g.parts.length === 1;
          });
          // also check synthetic: if MITSU_ORDER with single part was recorded, part counted via classify asPart on client
          var Lgot = count(acc, function (a) { return a.type === 'MITSU_PART' && a.part === pt.part; });
          var row = { part: pt.part, planQty: pt.qty, pack: null, expected: 1, got: Lgot, missing: Lgot ? [] : [1] };
          row.status = Lgot ? 'OK' : 'NONE';
          gs.labels.push(row);
          if (!Lgot) todo.push(tag + ': Part Tag ' + pt.part + ' ยังไม่ได้ยิง');
        });
        var orderPds = globalPds || count(acc, function (a) {
          return (a.type === 'MITSU_ORDER' || a.type === 'MITSU_ORDER_PDS' || a.type === 'MITSU_PDS') &&
            (a.order === g.order || a.type === 'MITSU_PDS');
        }) > 0;
        // MITSU_ORDER counts as PDS for that order
        var hasOrderScan = count(acc, function (a) {
          return a.type === 'MITSU_ORDER' && a.order === g.order;
        }) > 0;
        var pdsOk = globalPds || hasOrderScan;
        gs.pds = { got: pdsOk ? 1 : 0, status: pdsOk ? 'OK' : 'NONE' };
        if (!pdsOk) todo.push(tag + ': ยังไม่ได้ยิง Part Delivery Summary / DEL ORDER');
        groups.push(gs);
      });
      return { callNo: trip.callNo, customer: cust, groups: groups, todo: todo, complete: todo.length === 0 };
    }

    // ---------- ISUZU ----------
    if (cust === 'ISUZU') {
      trip.groups.forEach(function (g) {
        var tag = 'Order ' + g.order + ' Dock ' + g.dock;
        var gs = {
          order: g.order, dock: g.dock, orderKey: '', keyDisp: '', dest: g.dest,
          labels: [], key: { status: 'SKIP' }, pds: {}
        };
        // Isuzu: 1 Delivery Note ต่อ order (ไม่แยก label ทีละ part)
        var dnOk = count(acc, function (a) {
          return (a.type === 'ISUZU_ORDER' && a.order === g.order) ||
            (a.type === 'ISUZU_DN' && (a.forOrder === g.order || trip.groups.length === 1)) ||
            (a.type === 'ISUZU_PART' && a.forOrder === g.order);
        }) > 0;
        g.parts.forEach(function (pt) {
          var row = {
            part: pt.part, planQty: pt.qty, pack: null, expected: 1,
            got: dnOk ? 1 : 0, missing: dnOk ? [] : [1],
            status: dnOk ? 'OK' : 'NONE'
          };
          gs.labels.push(row);
        });
        gs.pds = { got: dnOk ? 1 : 0, status: dnOk ? 'OK' : 'NONE' };
        if (!dnOk) todo.push(tag + ': ยังไม่ได้ยิง Delivery Note (Order ' + g.order + ')');
        groups.push(gs);
      });
      return { callNo: trip.callNo, customer: cust, groups: groups, todo: todo, complete: todo.length === 0 };
    }

    // ---------- HONDA ----------
    if (cust === 'HONDA') {
      trip.groups.forEach(function (g) {
        var tag = 'Order ' + g.order;
        var gs = { order: g.order, dock: g.dock, orderKey: '', keyDisp: '', dest: g.dest, labels: [], key: { status: 'SKIP' }, pds: {} };
        var ok = count(acc, function (a) { return a.type === 'HONDA_DOC' && a.forOrder === g.order; }) > 0;
        g.parts.forEach(function (pt) {
          gs.labels.push({ part: pt.part, planQty: pt.qty, pack: null, expected: 1, got: ok ? 1 : 0, missing: ok ? [] : [1], status: ok ? 'OK' : 'NONE' });
        });
        gs.pds = { got: ok ? 1 : 0, status: ok ? 'OK' : 'NONE' };
        if (!ok) todo.push(tag + ': ยังไม่ได้ยิง/พิมพ์เลข Delivery Sheet (Invoice HO… หรือ Order No.)');
        groups.push(gs);
      });
      return { callNo: trip.callNo, customer: cust, groups: groups, todo: todo, complete: todo.length === 0 };
    }

    // ---------- NISSAN ----------
    if (cust === 'NISSAN') {
      trip.groups.forEach(function (g) {
        var tag = 'RAN ' + g.order;
        var gs = { order: g.order, dock: g.dock, orderKey: g.orderKey || '', keyDisp: g.keyDisp || '', dest: g.dest, labels: [], key: { status: 'SKIP' }, pds: {} };
        var exp = 0, names = [], qty = 0;
        g.parts.forEach(function (pt) { exp += Number(pt.boxes) || 0; names.push(pt.part); qty += pt.qty; });
        var seqs = [];
        acc.forEach(function (a) { if (a.type === 'NISSAN_LABEL' && a.ran === g.order && seqs.indexOf(a.seq) < 0) seqs.push(a.seq); });
        seqs.sort(function (x, y) { return x - y; });
        var missing = [];
        if (exp) for (var s = 1; s <= exp; s++) if (seqs.indexOf(s) < 0) missing.push(s);
        var row = { part: names.join(' + '), planQty: qty, pack: null, expected: exp || null, got: seqs.length, missing: missing };
        row.status = !seqs.length ? 'NONE' : (missing.length ? 'PARTIAL' : 'OK');
        gs.labels.push(row);
        if (!seqs.length) todo.push(tag + ': ยังไม่ได้ยิงป้าย (ต้องมี ' + (exp || '?') + ' ใบ)');
        else if (missing.length) todo.push(tag + ': ป้ายขาดใบที่ ' + missing.join(', ') + ' (จาก ' + exp + ')');
        var dnNeed = !!g.orderKey, dnOk = !dnNeed || count(acc, function (a) { return a.type === 'NISSAN_DN' && a.dn === g.orderKey; }) > 0;
        gs.pds = { got: dnOk ? 1 : 0, status: dnOk ? 'OK' : 'NONE' };
        if (!dnOk) todo.push(tag + ': ยังไม่ได้ยิง Delivery Note No. ' + (g.keyDisp || g.orderKey));
        groups.push(gs);
      });
      return { callNo: trip.callNo, customer: cust, groups: groups, todo: todo, complete: todo.length === 0 };
    }

    return { callNo: trip.callNo, customer: cust, groups: [], todo: ['ไม่รองรับลูกค้า ' + cust], complete: false };
  }

  return {
    parse: parse,
    apply: apply,
    classify: classify,
    summarize: summarize,
    keyNorm: keyNorm,
    dockNorm: dockNorm,
    partNorm: partNorm,
    norm: norm
  };
})();