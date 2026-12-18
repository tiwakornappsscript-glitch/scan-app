/**
 * Logger.gs
 * บันทึก Log ลงแท็บ Log แบบ buffer แล้วเขียนครั้งเดียวตอนจบ (flush) เพื่อลดจำนวนครั้งที่เรียก Sheets
 *
 * วิธีใช้:
 *   Log.begin(runId, batchId);
 *   Log.info('IMPORT_PLAN', 'ข้อความ', {รายละเอียด});
 *   ...
 *   Log.flush();   // เรียกใน finally ของทุก entry point
 */
var Log = (function () {
  var buf = [];
  var ctx = { runId: '', batchId: '' };

  function add(level, step, message, detail, fileName, ms) {
    var d = detail;
    if (d !== null && d !== undefined && typeof d !== 'string') {
      try { d = JSON.stringify(d); } catch (e) { d = String(d); }
    }
    d = String(d == null ? '' : d);
    if (d.length > 1000) d = d.slice(0, 1000) + '…';
    buf.push([new Date(), level, ctx.runId || ctx.batchId, step, fileName || '', String(message || ''), d, ms == null ? '' : ms]);
    try { console.log('[' + level + '] ' + step + ' — ' + message); } catch (e) { /* ignore */ }
  }

  return {
    begin: function (runId, batchId) { ctx.runId = runId || ''; ctx.batchId = batchId || ''; buf = []; },
    info: function (step, msg, detail, fileName, ms) { add('INFO', step, msg, detail, fileName, ms); },
    warn: function (step, msg, detail, fileName, ms) { add('WARN', step, msg, detail, fileName, ms); },
    error: function (step, msg, detail, fileName, ms) { add('ERROR', step, msg, detail, fileName, ms); },
    /** เขียน buffer ลงชีต ถ้าล้มเหลวจะไม่ทำให้งานหลักพัง */
    flush: function () {
      if (!buf.length) return;
      try {
        var sh = getSheet_(SHEET.LOG, true);
        if (sh) appendRows_(sh, buf, HEADERS.Log.length, formatRow_(SHEET.LOG));
      } catch (e) {
        try { console.error('Log.flush ล้มเหลว: ' + e.message); } catch (e2) { /* ignore */ }
      }
      buf = [];
    }
  };
})();
