/**
 * Auth.gs
 * ระบบ Login + สิทธิ์ (ADMIN / USER / VIEWER)
 * แทน ACCESS_PIN เดิม — เก็บผู้ใช้ในแท็บ Users
 *
 * สิทธิ์:
 *   VIEWER — ดูรายงานสรุปเท่านั้น
 *   USER   — นำเข้าแผน / ตรวจเอกสาร / สแกน / OCR
 *   ADMIN  — ทุกอย่าง + จัดการผู้ใช้
 */

var ROLE_LEVEL_ = { VIEWER: 1, USER: 2, ADMIN: 3 };
var AUTH_TOKEN_HOURS_ = 12;

/**
 * ฟังก์ชันสำหรับผู้ดูแลเท่านั้น (รีเซ็ตรหัส, ตั้งค่าระบบ ฯลฯ)
 * ข้อควรระวัง: Web App นี้เปิดแบบ ANYONE_ANONYMOUS และฟังก์ชันระดับบนสุดที่ชื่อไม่ลงท้ายด้วย _ ถูกเรียกจาก
 * เบราว์เซอร์ได้ทั้งหมด — จึงต้องตรวจว่าผู้เรียกคือเจ้าของ/ผู้แก้ไขสเปรดชีตที่เปิดจาก Editor หรือเมนู
 * (ผู้ใช้เว็บแบบไม่ล็อกอินจะมีอีเมลว่าง จึงถูกปฏิเสธ)
 */
function assertEditor_() {
  var me = '', eff = '';
  try { me = String(Session.getActiveUser().getEmail() || '').toLowerCase(); } catch (e) { me = ''; }
  try { eff = String(Session.getEffectiveUser().getEmail() || '').toLowerCase(); } catch (e2) { eff = ''; }
  var ok = !!me && me === eff;
  if (!ok && me) {
    try {
      var ss = getSS_(), list = [];
      try { var ow = ss.getOwner(); if (ow) list.push(String(ow.getEmail()).toLowerCase()); } catch (e3) { /* ไม่มีสิทธิ์อ่านเจ้าของ */ }
      ss.getEditors().forEach(function (u) { list.push(String(u.getEmail()).toLowerCase()); });
      ok = list.indexOf(me) >= 0;
    } catch (e4) { ok = false; }
  }
  if (!ok) throw new Error('ฟังก์ชันนี้รันได้เฉพาะเจ้าของ/ผู้แก้ไขไฟล์ จาก Editor หรือเมนู OEM Verify เท่านั้น');
}

var LOGIN_MAX_FAIL_ = 5;        // ใส่รหัสผิดได้กี่ครั้งต่อชื่อผู้ใช้
var LOGIN_LOCK_SEC_ = 900;      // ล็อก 15 นาที (หน่วงในแคช)

function authLockKey_(username) { return 'loginfail|' + String(username || '').toLowerCase().trim().slice(0, 64); }
function authFailCount_(username) {
  try { return Number(CacheService.getScriptCache().get(authLockKey_(username))) || 0; } catch (e) { return 0; }
}
function authFailBump_(username) {
  try { CacheService.getScriptCache().put(authLockKey_(username), String(authFailCount_(username) + 1), LOGIN_LOCK_SEC_); } catch (e) { /* ไม่บังคับ */ }
}
function authFailClear_(username) {
  try { CacheService.getScriptCache().remove(authLockKey_(username)); } catch (e) { /* ไม่บังคับ */ }
}

function roleAtLeast_(role, minRole) {
  var a = ROLE_LEVEL_[String(role || '').toUpperCase()] || 0;
  var b = ROLE_LEVEL_[String(minRole || 'USER').toUpperCase()] || 99;
  return a >= b;
}

function authSalt_() {
  var p = PropertiesService.getScriptProperties();
  var s = p.getProperty('AUTH_SALT');
  if (!s) {
    s = Utilities.getUuid().replace(/-/g, '');
    p.setProperty('AUTH_SALT', s);
  }
  return s;
}

function authHashLegacy_(username, password) {
  var raw = String(username || '').toLowerCase().trim() + '|' + String(password || '') + '|' + authSalt_();
  var dig = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, raw, Utilities.Charset.UTF_8);
  return dig.map(function (b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? '0' + v : v;
  }).join('');
}

var AUTH_ITER_ = 200;   // จำนวนรอบ SHA-256 (ปรับสมดุลความเร็วของ Apps Script กับความทนต่อการเดา)

function authHex_(dig) {
  return dig.map(function (b) { var v = (b < 0 ? b + 256 : b).toString(16); return v.length === 1 ? '0' + v : v; }).join('');
}

/** แฮชรุ่นใหม่ v2$<salt ต่อผู้ใช้>$<แฮชวนหลายรอบ> — salt สุ่มใหม่ทุกครั้งที่ตั้งรหัสผ่าน */
function authHashV2_(username, password, salt) {
  salt = salt || Utilities.getUuid().replace(/-/g, '').slice(0, 16);
  var h = salt + '|' + String(username || '').toLowerCase().trim() + '|' + String(password || '') + '|' + authSalt_();
  for (var i = 0; i < AUTH_ITER_; i++) {
    h = authHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, h, Utilities.Charset.UTF_8));
  }
  return 'v2$' + salt + '$' + h;
}

/** ใช้เมื่อ "ตั้ง/เปลี่ยน" รหัสผ่าน (เก็บรุ่นใหม่เสมอ) */
function authHashPassword_(username, password) { return authHashV2_(username, password); }

/** ตรวจรหัสผ่านกับค่าที่เก็บไว้ — รองรับทั้งรุ่นเก่า (ไม่มี salt ต่อผู้ใช้) และ v2 */
function authVerifyPassword_(user, password) {
  var stored = String((user && user.PasswordHash) || '');
  if (!stored) return false;
  if (stored.indexOf('v2$') === 0) {
    var p = stored.split('$');
    if (p.length !== 3) return false;
    return authSafeEq_(authHashV2_(user.Username, password, p[1]), stored);
  }
  return authSafeEq_(authHashLegacy_(user.Username, password), stored);
}

function authHmac_(payload) {
  var key = authSalt_();
  var dig = Utilities.computeHmacSha256Signature(payload, key);
  return dig.map(function (b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? '0' + v : v;
  }).join('').slice(0, 32);
}

function authSafeEq_(a, b) {
  a = String(a); b = String(b);
  var d = a.length ^ b.length;
  for (var i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

function authMakeToken_(user) {
  var exp = Date.now() + AUTH_TOKEN_HOURS_ * 3600 * 1000;
  var payload = String(user.Username).toLowerCase() + '|' + String(user.Role).toUpperCase() + '|' + exp;
  return Utilities.base64EncodeWebSafe(payload + '|' + authHmac_(payload));
}

function authParseToken_(token) {
  if (!token) return null;
  try {
    var raw = Utilities.newBlob(Utilities.base64DecodeWebSafe(String(token))).getDataAsString();
    var parts = raw.split('|');
    if (parts.length < 4) return null;
    var username = parts[0], role = parts[1], exp = Number(parts[2]), sig = parts[3];
    var payload = username + '|' + role + '|' + exp;
    if (!authSafeEq_(authHmac_(payload), sig)) return null;
    if (Date.now() > exp) return null;
    return { username: username, role: role, exp: exp };
  } catch (e) {
    return null;
  }
}

function getUsers_(force) {
  var sh = getSheet_(SHEET.USERS, true);
  if (!sh || sh.getLastRow() < 2) return [];
  var H = HEADERS.Users, I = indexMap_(H);
  var vals = sh.getRange(2, 1, sh.getLastRow() - 1, H.length).getValues();
  var out = [];
  vals.forEach(function (r, idx) {
    if (!r[I.Username]) return;
    out.push({
      row: idx + 2,
      Username: String(r[I.Username]).toLowerCase().trim(),
      PasswordHash: String(r[I.PasswordHash] || ''),
      Role: String(r[I.Role] || 'VIEWER').toUpperCase(),
      DisplayName: String(r[I.DisplayName] || r[I.Username]),
      Active: String(r[I.Active]).toUpperCase() === 'TRUE',
      CreatedAt: r[I.CreatedAt],
      LastLogin: r[I.LastLogin]
    });
  });
  return out;
}

function findUser_(username) {
  var u = String(username || '').toLowerCase().trim();
  var list = getUsers_();
  for (var i = 0; i < list.length; i++) if (list[i].Username === u) return list[i];
  return null;
}

function ensureDefaultAdmin_() {
  var list = getUsers_();
  if (list.length) return;
  var sh = getSheet_(SHEET.USERS);
  var H = HEADERS.Users;
  var row = [];
  H.forEach(function () { row.push(''); });
  var I = indexMap_(H);
  row[I.Username] = 'admin';
  row[I.PasswordHash] = authHashPassword_('admin', 'Admin@123');
  row[I.Role] = 'ADMIN';
  row[I.DisplayName] = 'Administrator';
  row[I.Active] = 'TRUE';
  row[I.CreatedAt] = new Date();
  row[I.LastLogin] = '';
  sh.appendRow(row);
  Log.info('AUTH', 'สร้างผู้ใช้ admin เริ่มต้น (รหัส Admin@123) — ควรเปลี่ยนทันที');
}

/**
 * รีเซ็ตรหัสผ่าน admin เป็น Admin@123 (รันจาก Editor หรือเมนู OEM Verify)
 * ใช้เมื่อเข้าสู่ระบบไม่ได้เพราะ AUTH_SALT เปลี่ยน / รหัสเดิมลืม
 */
function resetAdminPassword() {
  assertEditor_();   // กันเรียกจากเว็บแบบไม่ล็อกอิน (google.script.run เรียกฟังก์ชันสาธารณะได้ทุกตัว)
  ensureDefaultAdmin_();
  var sh = getSheet_(SHEET.USERS);
  var H = HEADERS.Users, I = indexMap_(H);
  var user = findUser_('admin');
  var newHash = authHashPassword_('admin', 'Admin@123');
  if (user) {
    sh.getRange(user.row, I.PasswordHash + 1).setValue(newHash);
    sh.getRange(user.row, I.Active + 1).setValue('TRUE');
    sh.getRange(user.row, I.Role + 1).setValue('ADMIN');
  } else {
    var row = [];
    H.forEach(function () { row.push(''); });
    row[I.Username] = 'admin';
    row[I.PasswordHash] = newHash;
    row[I.Role] = 'ADMIN';
    row[I.DisplayName] = 'Administrator';
    row[I.Active] = 'TRUE';
    row[I.CreatedAt] = new Date();
    sh.appendRow(row);
  }
  var msg = 'รีเซ็ตรหัส admin แล้ว\n\nUsername: admin\nPassword: Admin@123\n\nเข้าสู่ระบบได้ทันที แล้วไปเปลี่ยนรหัสในเมนูผู้ใช้';
  Log.begin(makeId_('AUTH'), '');
  Log.info('AUTH', 'resetAdminPassword — ตั้งรหัส admin = Admin@123');
  Log.flush();
  try { SpreadsheetApp.getUi().alert('resetAdminPassword', msg, SpreadsheetApp.getUi().ButtonSet.OK); } catch (e) { /* รันนอกชีต */ }
  return msg;
}

/**
 * ตรวจสถานะ Auth + Web App (รันจาก Editor)
 */
function debugAuthStatus() {
  assertEditor_();   // กันเรียกจากเว็บแบบไม่ล็อกอิน (google.script.run เรียกฟังก์ชันสาธารณะได้ทุกตัว)
  var lines = [];
  try {
    var salt = '';
    try { salt = authSalt_(); } catch (e) { salt = '(error: ' + e.message + ')'; }
    lines.push('AUTH_SALT: ' + (salt ? (String(salt).slice(0, 8) + '… (' + String(salt).length + ' ตัว)') : '(ว่าง)'));

    var users = [];
    try { users = getUsers_(); } catch (e) { lines.push('อ่าน Users ไม่ได้: ' + e.message); }
    lines.push('จำนวนผู้ใช้: ' + users.length);
    users.forEach(function (u) {
      var matchDefault = authVerifyPassword_(u, 'Admin@123');
      lines.push('- ' + u.Username + ' | ' + u.Role + ' | Active=' + u.Active +
        ' | hash=' + (u.PasswordHash ? u.PasswordHash.slice(0, 12) + '…' : '(ว่าง)') +
        (u.Username === 'admin' ? (matchDefault ? ' | ตรง Admin@123' : ' | ไม่ตรง Admin@123') : ''));
    });

    var url = '';
    try { url = ScriptApp.getService().getUrl() || '(ยังไม่ Deploy เป็น Web App / getUrl ว่าง)'; } catch (e) { url = '(getUrl error: ' + e.message + ')'; }
    lines.push('Web App URL: ' + url);
    lines.push('URL ต้องลงท้าย /exec (ไม่ใช่ /dev)');

    var ss = null;
    try { ss = getSS_().getName(); } catch (e) { ss = '(error: ' + e.message + ')'; }
    lines.push('Spreadsheet: ' + ss);

    try {
      var cfg = getConfig_(true);
      lines.push('TEMP_FOLDER_ID: ' + (cfg.TEMP_FOLDER_ID ? 'ตั้งแล้ว' : '(ยังว่าง)'));
    } catch (e2) { lines.push('Config: ' + e2.message); }
  } catch (e) {
    lines.push('ERROR: ' + ((e && e.message) || e));
  }
  var msg = lines.join('\n');
  try { console.log(msg); } catch (e2) {}
  try { SpreadsheetApp.getUi().alert('debugAuthStatus', msg, SpreadsheetApp.getUi().ButtonSet.OK); } catch (e3) {}
  return msg;
}

/** เข้าสู่ระบบ — ไม่ต้องมี token */
function login(username, password) {
  try {
    ensureDefaultAdmin_();
    if (authFailCount_(username) >= LOGIN_MAX_FAIL_) {
      return { ok: false, error: 'ใส่รหัสผ่านผิดหลายครั้ง — ล็อกชั่วคราว ลองใหม่ใน ' + Math.round(LOGIN_LOCK_SEC_ / 60) + ' นาที หรือให้ Admin ช่วย' };
    }
    var user = findUser_(username);
    if (!user || !user.Active) {
      authFailBump_(username);
      Utilities.sleep(600);
      return { ok: false, error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' };
    }
    if (!authVerifyPassword_(user, password)) {
      authFailBump_(username);
      Utilities.sleep(600);
      return { ok: false, error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' };
    }
    authFailClear_(username);
    // ย้ายรหัสรุ่นเก่า -> v2 อัตโนมัติเมื่อล็อกอินสำเร็จ (ผู้ใช้ไม่ต้องทำอะไร)
    if (String(user.PasswordHash).indexOf('v2$') !== 0) {
      try {
        var shU = getSheet_(SHEET.USERS);
        shU.getRange(user.row, indexMap_(HEADERS.Users).PasswordHash + 1).setValue(authHashV2_(user.Username, password));
      } catch (eUp) { /* ย้ายไม่สำเร็จก็ยังล็อกอินได้ด้วยรุ่นเก่า */ }
    }
    // อัปเดต LastLogin
    try {
      var sh = getSheet_(SHEET.USERS);
      var I = indexMap_(HEADERS.Users);
      sh.getRange(user.row, I.LastLogin + 1).setValue(new Date());
    } catch (e) { /* ignore */ }
    var token = authMakeToken_(user);
    Log.info('AUTH', 'Login สำเร็จ: ' + user.Username + ' (' + user.Role + ')');
    Log.flush();
    return {
      ok: true,
      token: token,
      defaultPassword: authVerifyPassword_(user, 'Admin@123'),
      user: {
        username: user.Username,
        role: user.Role,
        displayName: user.DisplayName
      },
      version: APP_VERSION
    };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

/** ตรวจ session จาก token */
function authMe(token) {
  try {
    var sess = authParseToken_(token);
    if (!sess) return { ok: false, error: 'เซสชันหมดอายุ — กรุณาเข้าสู่ระบบใหม่' };
    var user = findUser_(sess.username);
    if (!user || !user.Active) return { ok: false, error: 'บัญชีถูกปิดใช้งาน' };
    // ถ้ารหัสผ่านเปลี่ยน / role เปลี่ยน ให้ role จากชีตล่าสุด
    return {
      ok: true,
      user: { username: user.Username, role: user.Role, displayName: user.DisplayName },
      version: APP_VERSION
    };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

/**
 * ตรวจสิทธิ์จาก token
 * minRole: VIEWER | USER | ADMIN
 * คืน { username, role, displayName }
 */
function requireAuth_(token, minRole) {
  ensureDefaultAdmin_();
  var sess = authParseToken_(token);
  if (!sess) {
    var e1 = new Error('กรุณาเข้าสู่ระบบก่อนใช้งาน');
    e1.expected = true;
    e1.auth = true;
    throw e1;
  }
  var user = findUser_(sess.username);
  if (!user || !user.Active) {
    var e2 = new Error('บัญชีไม่พร้อมใช้งาน');
    e2.expected = true;
    e2.auth = true;
    throw e2;
  }
  // ใช้ role ล่าสุดจากชีต
  if (!roleAtLeast_(user.Role, minRole || 'USER')) {
    var e3 = new Error('ไม่มีสิทธิ์ทำรายการนี้ (ต้องการ ' + (minRole || 'USER') + ' · สิทธิ์ของคุณคือ ' + user.Role + ')');
    e3.expected = true;
    e3.forbidden = true;   // ไม่ใช่ auth=true: ผู้ใช้ล็อกอินอยู่ แค่สิทธิ์ไม่พอ — ไม่ต้องเด้งออกจากระบบ
    throw e3;
  }
  return { username: user.Username, role: user.Role, displayName: user.DisplayName };
}

/** รายชื่อผู้ใช้ — ADMIN */
function listUsers(token) {
  return runGuarded_('USERS', token, false, function () {
    var list = getUsers_().map(function (u) {
      return {
        username: u.Username,
        role: u.Role,
        displayName: u.DisplayName,
        active: u.Active,
        lastLogin: u.LastLogin instanceof Date ? fmtDateTime_(u.LastLogin) : String(u.LastLogin || ''),
        createdAt: u.CreatedAt instanceof Date ? fmtDateTime_(u.CreatedAt) : String(u.CreatedAt || '')
      };
    });
    return { ok: true, users: list };
  }, 'ADMIN');
}

/**
 * บันทึกผู้ใช้ — ADMIN
 * req: { username, password?, role, displayName, active }
 * ถ้ามีผู้ใช้อยู่แล้ว = แก้ไข (รหัสผ่านเว้นว่าง = ไม่เปลี่ยน)
 */
function saveUser(token, req) {
  return runGuarded_('USERS', token, true, function () {
    req = req || {};
    var username = String(req.username || '').toLowerCase().trim();
    if (!/^[a-z0-9._-]{3,32}$/.test(username)) throw ocrError_('ชื่อผู้ใช้ต้องเป็น a-z 0-9 ._- ความยาว 3–32 ตัว');
    var role = String(req.role || 'VIEWER').toUpperCase();
    if (!ROLE_LEVEL_[role]) throw ocrError_('สิทธิ์ไม่ถูกต้อง (ADMIN / USER / VIEWER)');
    var active = req.active === false || String(req.active).toUpperCase() === 'FALSE' ? 'FALSE' : 'TRUE';
    var displayName = String(req.displayName || username).trim();
    var sh = getSheet_(SHEET.USERS);
    var H = HEADERS.Users, I = indexMap_(H);
    var existing = findUser_(username);
    if (existing) {
      sh.getRange(existing.row, I.Role + 1).setValue(role);
      sh.getRange(existing.row, I.DisplayName + 1).setValue(displayName);
      sh.getRange(existing.row, I.Active + 1).setValue(active);
      if (req.password) {
        if (String(req.password).length < 6) throw ocrError_('รหัสผ่านอย่างน้อย 6 ตัวอักษร');
        sh.getRange(existing.row, I.PasswordHash + 1).setValue(authHashPassword_(username, req.password));
      }
      // กันปิด admin คนสุดท้าย
      if (role !== 'ADMIN' || active === 'FALSE') {
        var admins = getUsers_().filter(function (u) { return u.Role === 'ADMIN' && u.Active && u.Username !== username; });
        if (!admins.length && (role !== 'ADMIN' || active === 'FALSE')) {
          // ถ้าแก้ตัวเองจนไม่มี admin เหลือ — ไม่อนุญาต
          var still = getUsers_().filter(function (u) {
            if (u.Username === username) return role === 'ADMIN' && active === 'TRUE';
            return u.Role === 'ADMIN' && u.Active;
          });
          if (!still.length) throw ocrError_('ต้องมีผู้ดูแลระบบ (ADMIN) ที่เปิดใช้อย่างน้อย 1 คน');
        }
      }
      return { ok: true, message: 'อัปเดตผู้ใช้ ' + username + ' แล้ว' };
    }
    if (!req.password || String(req.password).length < 6) throw ocrError_('ตั้งรหัสผ่านอย่างน้อย 6 ตัวอักษร');
    var row = [];
    H.forEach(function () { row.push(''); });
    row[I.Username] = username;
    row[I.PasswordHash] = authHashPassword_(username, req.password);
    row[I.Role] = role;
    row[I.DisplayName] = displayName;
    row[I.Active] = active;
    row[I.CreatedAt] = new Date();
    sh.appendRow(row);
    return { ok: true, message: 'สร้างผู้ใช้ ' + username + ' แล้ว' };
  }, 'ADMIN');
}

/** เปลี่ยนรหัสผ่านของตัวเอง */
function changePassword(token, req) {
  return runGuarded_('AUTH', token, true, function (runId, auth) {
    req = req || {};
    var user = findUser_(auth.username);
    if (!user) throw ocrError_('ไม่พบบัญชี');
    if (!authVerifyPassword_(user, req.currentPassword || '')) throw ocrError_('รหัสผ่านปัจจุบันไม่ถูกต้อง');
    if (!req.newPassword || String(req.newPassword).length < 6) throw ocrError_('รหัสผ่านใหม่ต้องอย่างน้อย 6 ตัวอักษร');
    var np = String(req.newPassword);
    if (np === String(req.currentPassword || '')) throw ocrError_('รหัสผ่านใหม่ต้องต่างจากรหัสเดิม');
    if (np === 'Admin@123' || np.toLowerCase() === String(user.Username).toLowerCase()) throw ocrError_('รหัสผ่านนี้เดาง่ายเกินไป — เลือกรหัสอื่น');
    var sh = getSheet_(SHEET.USERS);
    var I = indexMap_(HEADERS.Users);
    sh.getRange(user.row, I.PasswordHash + 1).setValue(authHashPassword_(user.Username, req.newPassword));
    return { ok: true, message: 'เปลี่ยนรหัสผ่านแล้ว — เข้าสู่ระบบใหม่ด้วยรหัสใหม่' };
  }, 'VIEWER');
}
