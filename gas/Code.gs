/**
 * Google Apps Script Backend cho Hệ thống Nhắc Nhở Cá Nhân
 * Kiến trúc: Telegram <-> Vercel (/api/webhook) <-> GAS (Code.gs) <-> Google Sheet
 *              Web Tĩnh <-> Vercel (/api/gas) <-> GAS (Code.gs) <-> Google Sheet
 *
 * Lưu ý bảo mật: Toàn bộ secrets lưu trong Script Properties (Project Settings > Script Properties).
 * KHÔNG ghi cứng token, secret, hay access key vào mã nguồn.
 */

const SHEET_NAME = 'Reminders';
const TIMEZONE = 'Asia/Ho_Chi_Minh';
const REMIND_HOURS = [8, 12, 17];
const MAX_AUTH_FAILURES = 5;
const AUTH_LOCK_SECONDS = 600;

const HEADERS = [
  'ID',
  'Content',
  'Category',
  'CreatedAt',
  'DueDate',
  'Status',
  'Source',
  'ChatId',
  'RemindCount',
  'LastRemindedAt',
  'CompletedAt',
  'Note'
];

// ============================================================================
// 1. CẤU HÌNH & BẢO MẬT
// ============================================================================

/**
 * Đọc cấu hình từ Script Properties.
 */
function getConfig_() {
  const props = PropertiesService.getScriptProperties();
  return {
    botToken: (props.getProperty('TELEGRAM_BOT_TOKEN') || '').trim(),
    allowedChatIds: (props.getProperty('ALLOWED_CHAT_IDS') || '')
      .split(',')
      .map(function (s) { return s.trim(); })
      .filter(Boolean),
    gasSecret: (props.getProperty('GAS_SECRET') || '').trim(),
    webKeyHash: (props.getProperty('WEB_ACCESS_KEY_HASH') || '').trim(),
    lastRemindSlot: (props.getProperty('LAST_REMIND_SLOT') || '').trim()
  };
}

/**
 * Hàm tiện ích chạy 1 lần trong GAS Editor để mã hóa và lưu WEB_ACCESS_KEY_HASH
 * nếu bạn muốn đặt mật khẩu Web an toàn (không lưu plaintext).
 * Cách dùng: sửa giá trị rawKey bên dưới -> chạy hàm -> xóa ngay giá trị rawKey sau khi chạy.
 */
function setWebAccessKeyHashOnce() {
  const rawKey = 'THAY_BANG_MAT_KHAU_CUA_BAN';
  if (!rawKey || rawKey === 'THAY_BANG_MAT_KHAU_CUA_BAN') {
    throw new Error('Vui lòng thay rawKey bằng mật khẩu thực tế trước khi chạy.');
  }
  const hash = sha256Hex_(rawKey);
  PropertiesService.getScriptProperties().setProperty('WEB_ACCESS_KEY_HASH', hash);
  Logger.log('Đã lưu WEB_ACCESS_KEY_HASH thành công.');
}

/**
 * Tạo hourly trigger tự động kiểm tra lịch nhắc lúc 08:00, 12:00, 17:00.
 * Chạy 1 lần trong GAS Editor.
 */
function setupReminderTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function (t) {
    if (t.getHandlerFunction() === 'runReminderCheck') {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger('runReminderCheck')
    .timeBased()
    .everyHours(1)
    .create();
  Logger.log('Đã tạo trigger runReminderCheck chạy mỗi giờ.');
}

function sha256Hex_(text) {
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  return digest.map(function (b) {
    const v = b < 0 ? b + 256 : b;
    return ('0' + v.toString(16)).slice(-2);
  }).join('');
}

function safeEqual_(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function verifyGasSecret_(providedSecret) {
  const cfg = getConfig_();
  if (!cfg.gasSecret) return false;
  return safeEqual_(String(providedSecret || '').trim(), cfg.gasSecret);
}

/**
 * Xác thực Access Key từ Web kèm cơ chế chống brute-force bằng CacheService.
 */
function verifyWebAuth_(providedKey) {
  const cfg = getConfig_();
  if (!cfg.webKeyHash) {
    return { ok: false, error: 'Chưa cấu hình WEB_ACCESS_KEY_HASH trên Apps Script.' };
  }

  const cache = CacheService.getScriptCache();
  const failCount = Number(cache.get('auth_fail_count') || '0');
  if (failCount >= MAX_AUTH_FAILURES) {
    return {
      ok: false,
      locked: true,
      error: 'Nhập sai quá nhiều lần. Vui lòng thử lại sau 10 phút.'
    };
  }

  const providedHash = sha256Hex_(String(providedKey || ''));
  if (!safeEqual_(providedHash, cfg.webKeyHash)) {
    cache.put('auth_fail_count', String(failCount + 1), AUTH_LOCK_SECONDS);
    const remaining = Math.max(0, MAX_AUTH_FAILURES - (failCount + 1));
    return {
      ok: false,
      error: 'Mã khóa không đúng. Còn ' + remaining + ' lần thử.'
    };
  }

  cache.remove('auth_fail_count');
  return { ok: true };
}

function isAllowedChat_(chatId) {
  const cfg = getConfig_();
  if (!cfg.allowedChatIds.length) return false;
  return cfg.allowedChatIds.indexOf(String(chatId)) !== -1;
}

// ============================================================================
// 2. HTTP ENTRYPOINTS (doGet & doPost)
// ============================================================================

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    if (!verifyGasSecret_(params.secret)) {
      return jsonResponse_({ ok: false, error: 'Unauthorized gateway' });
    }

    const auth = verifyWebAuth_(params.pin);
    if (!auth.ok) {
      return jsonResponse_({ ok: false, error: auth.error, locked: !!auth.locked });
    }

    const action = params.action || 'getData';
    if (action === 'verifyPin') {
      return jsonResponse_({ ok: true, message: 'Authenticated' });
    }

    if (action === 'getData') {
      const rows = readAllRows_();
      return jsonResponse_({
        ok: true,
        today: formatDateYMD_(new Date()),
        items: rows
      });
    }

    return jsonResponse_({ ok: false, error: 'Unknown action' });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err.message });
  }
}

function doPost(e) {
  try {
    const rawBody = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    const payload = JSON.parse(rawBody);

    // 1. Request từ Telegram (chuyển tiếp qua Vercel /api/webhook)
    if (payload && payload._source === 'telegram_webhook') {
      if (!verifyGasSecret_(payload._gasSecret)) {
        return jsonResponse_({ ok: false, error: 'Unauthorized telegram bridge' });
      }
      if (payload.update) {
        handleTelegramUpdate_(payload.update);
      }
      return jsonResponse_({ ok: true });
    }

    // 2. Request từ Web (chuyển tiếp qua Vercel /api/gas)
    if (!verifyGasSecret_(payload.secret)) {
      return jsonResponse_({ ok: false, error: 'Unauthorized gateway' });
    }

    const auth = verifyWebAuth_(payload.pin);
    if (!auth.ok) {
      return jsonResponse_({ ok: false, error: auth.error, locked: !!auth.locked });
    }

    const action = payload.action;
    const data = payload.data || {};

    if (action === 'create') {
      const created = createReminderFromWeb_(data);
      return jsonResponse_({ ok: true, item: created });
    }

    if (action === 'update') {
      const updated = updateReminderFromWeb_(data);
      return jsonResponse_({ ok: true, item: updated });
    }

    if (action === 'toggleDone') {
      const toggled = toggleDoneById_(data.id, data.done);
      return jsonResponse_({ ok: true, item: toggled });
    }

    if (action === 'delete') {
      deleteReminderById_(data.id);
      return jsonResponse_({ ok: true, id: data.id });
    }

    return jsonResponse_({ ok: false, error: 'Unknown action' });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err.message });
  }
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ============================================================================
// 3. GOOGLE SHEET DATABASE OPERATIONS
// ============================================================================

function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
  }
  ensureSchema_(sheet);
  return sheet;
}

function ensureSchema_(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADERS);
    sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
}

function readAllRows_() {
  const sheet = getSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];

  const values = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();
  return values
    .map(function (row, idx) {
      return {
        rowNumber: idx + 2,
        id: String(row[0] || ''),
        content: String(row[1] || ''),
        category: String(row[2] || 'Cá nhân'),
        createdAt: String(row[3] || ''),
        dueDate: normalizeYMD_(row[4]),
        status: String(row[5] || 'pending'),
        source: String(row[6] || 'web'),
        chatId: String(row[7] || ''),
        remindCount: Number(row[8] || 0),
        lastRemindedAt: String(row[9] || ''),
        completedAt: String(row[10] || ''),
        note: String(row[11] || '')
      };
    })
    .filter(function (item) {
      return item.id !== '';
    });
}

function findRowById_(id) {
  const rows = readAllRows_();
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].id === String(id)) {
      return rows[i];
    }
  }
  return null;
}

function generateId_() {
  const stamp = Utilities.formatDate(new Date(), TIMEZONE, 'yyMMddHHmmss');
  const rand = Math.floor(100 + Math.random() * 900);
  return 'R' + stamp.slice(-6) + rand;
}

function insertReminder_(item) {
  const sheet = getSheet_();
  const id = item.id || generateId_();
  const nowStr = formatDateTime_(new Date());
  const row = [
    id,
    item.content,
    item.category || 'Cá nhân',
    nowStr,
    item.dueDate,
    item.status || 'pending',
    item.source || 'web',
    String(item.chatId || ''),
    0,
    '',
    '',
    item.note || ''
  ];
  sheet.appendRow(row);
  return findRowById_(id);
}

function createReminderFromWeb_(data) {
  const content = String(data.content || '').trim();
  if (!content) throw new Error('Nội dung nhắc nhở không được để trống.');

  let dueDate = normalizeYMD_(data.dueDate);
  let category = String(data.category || '').trim();
  if (!dueDate) {
    const parsed = parseReminderText_(content, new Date());
    dueDate = parsed.dueDate;
    if (!category) category = parsed.category;
  }

  const cfg = getConfig_();
  const defaultChatId = cfg.allowedChatIds.length ? cfg.allowedChatIds[0] : '';

  return insertReminder_({
    content: content,
    category: category || 'Cá nhân',
    dueDate: dueDate,
    status: 'pending',
    source: 'web',
    chatId: defaultChatId,
    note: String(data.note || '').trim()
  });
}

function updateReminderFromWeb_(data) {
  const existing = findRowById_(data.id);
  if (!existing) throw new Error('Không tìm thấy nhắc nhở.');

  const sheet = getSheet_();
  const rowNum = existing.rowNumber;
  const content = data.content !== undefined ? String(data.content).trim() : existing.content;
  const category = data.category !== undefined ? String(data.category).trim() : existing.category;
  const dueDate = data.dueDate !== undefined ? normalizeYMD_(data.dueDate) : existing.dueDate;
  const status = data.status !== undefined ? String(data.status) : existing.status;
  const note = data.note !== undefined ? String(data.note).trim() : existing.note;
  const completedAt = status === 'done'
    ? (existing.completedAt || formatDateTime_(new Date()))
    : '';

  if (!content) throw new Error('Nội dung không được để trống.');
  if (!dueDate) throw new Error('Ngày đến hạn không hợp lệ.');

  sheet.getRange(rowNum, 2).setValue(content);
  sheet.getRange(rowNum, 3).setValue(category || 'Cá nhân');
  sheet.getRange(rowNum, 5).setValue(dueDate);
  sheet.getRange(rowNum, 6).setValue(status);
  sheet.getRange(rowNum, 11).setValue(completedAt);
  sheet.getRange(rowNum, 12).setValue(note);

  return findRowById_(data.id);
}

function toggleDoneById_(id, isDone) {
  const existing = findRowById_(id);
  if (!existing) throw new Error('Không tìm thấy nhắc nhở.');

  const sheet = getSheet_();
  const status = isDone ? 'done' : 'pending';
  const completedAt = isDone ? formatDateTime_(new Date()) : '';
  sheet.getRange(existing.rowNumber, 6).setValue(status);
  sheet.getRange(existing.rowNumber, 11).setValue(completedAt);
  return findRowById_(id);
}

function postponeReminderByDays_(id, days) {
  const existing = findRowById_(id);
  if (!existing) throw new Error('Không tìm thấy nhắc nhở.');

  const baseDate = parseYMDToDate_(existing.dueDate) || new Date();
  const today = stripTime_(new Date());
  const start = baseDate < today ? today : baseDate;
  const nextDate = addDays_(start, days);
  const nextYMD = formatDateYMD_(nextDate);

  const sheet = getSheet_();
  sheet.getRange(existing.rowNumber, 5).setValue(nextYMD);
  sheet.getRange(existing.rowNumber, 6).setValue('pending');
  sheet.getRange(existing.rowNumber, 11).setValue('');
  return findRowById_(id);
}

function deleteReminderById_(id) {
  const existing = findRowById_(id);
  if (!existing) throw new Error('Không tìm thấy nhắc nhở.');
  const sheet = getSheet_();
  sheet.deleteRow(existing.rowNumber);
}

// ============================================================================
// 4. PARSER TIẾNG VIỆT THUẦN TỪ KHÓA (RULE-BASED)
// ============================================================================

/**
 * Phân tích câu nhắn tiếng Việt để suy ra ngày đến hạn & danh mục.
 * Ví dụ: "cho Tuấn mượn sổ thứ 5 tuần sau trả"
 */
function parseReminderText_(text, now) {
  const refDate = stripTime_(now || new Date());
  const lower = normalizeVietnameseForMatch_(text);
  const dateResult = parseVietnameseDate_(lower, refDate);
  const category = detectCategory_(lower);

  return {
    content: String(text || '').trim(),
    dueDate: formatDateYMD_(dateResult.date),
    dateMatched: dateResult.matched,
    dateReason: dateResult.reason,
    category: category
  };
}

function normalizeVietnameseForMatch_(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function detectCategory_(lower) {
  if (/(mượn|cho vay|vay|nợ|trả nợ|trả lại|lấy lại)/.test(lower)) {
    return 'Cho mượn / Nợ';
  }
  if (/(tiền điện|tiền nước|internet|wifi|tiền trọ|tiền nhà|hóa đơn|đóng tiền|thanh toán|cước)/.test(lower)) {
    return 'Hóa đơn';
  }
  if (/(họp|báo cáo|deadline|dự án|gửi mail|khách hàng|công việc|duyệt|nộp bài)/.test(lower)) {
    return 'Công việc';
  }
  return 'Cá nhân';
}

function parseVietnameseDate_(lower, refDate) {
  // 1. Ngày cụ thể dd/mm/yyyy hoặc dd-mm-yyyy
  let m = lower.match(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})\b/);
  if (m) {
    const d = makeValidDate_(Number(m[3]), Number(m[2]), Number(m[1]));
    if (d) return { date: d, matched: true, reason: 'ngày cụ thể' };
  }

  // 2. Ngày cụ thể dd/mm hoặc dd-mm (hoặc "ngày dd tháng mm")
  m = lower.match(/\b(\d{1,2})[\/\-](\d{1,2})\b/);
  if (!m) {
    m = lower.match(/ngày\s+(\d{1,2})\s+tháng\s+(\d{1,2})(?:\s+năm\s+(\d{4}))?/);
  }
  if (m) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    let year = m[3] ? Number(m[3]) : refDate.getFullYear();
    let d = makeValidDate_(year, month, day);
    if (d) {
      if (!m[3] && d < refDate) {
        d = makeValidDate_(year + 1, month, day) || d;
      }
      return { date: d, matched: true, reason: 'ngày/tháng' };
    }
  }

  // 3. Từ khóa số + đơn vị: "X ngày nữa", "sau X ngày", "X tuần nữa", "X tháng nữa"
  const numWords = {
    'một': 1, 'hai': 2, 'ba': 3, 'bốn': 4, 'năm': 5,
    'sáu': 6, 'bảy': 7, 'tám': 8, 'chín': 9, 'mười': 10
  };
  const numPattern = '(\\d+|một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười)';
  const relRegex = new RegExp('(?:sau\\s+)?' + numPattern + '\\s*(ngày|hôm|tuần|tháng)(?:\\s*(?:nữa|tới|sau))?');
  m = lower.match(relRegex);
  if (m) {
    const qty = /^\d+$/.test(m[1]) ? Number(m[1]) : (numWords[m[1]] || 1);
    const unit = m[2];
    if (unit === 'ngày' || unit === 'hôm') {
      return { date: addDays_(refDate, qty), matched: true, reason: '+' + qty + ' ngày' };
    }
    if (unit === 'tuần') {
      return { date: addDays_(refDate, qty * 7), matched: true, reason: '+' + qty + ' tuần' };
    }
    if (unit === 'tháng') {
      const next = new Date(refDate.getTime());
      next.setMonth(next.getMonth() + qty);
      return { date: stripTime_(next), matched: true, reason: '+' + qty + ' tháng' };
    }
  }

  // 4. Thứ trong tuần: "thứ 2..7", "t2..t7", "chủ nhật", "cn" + tùy chọn "tuần này / tuần sau / tuần tới"
  const targetIsoDay = extractIsoWeekday_(lower);
  if (targetIsoDay !== null) {
    const currentIsoDay = getIsoWeekday_(refDate); // Mon=1 .. Sun=7
    const isNextWeek = /(tuần sau|tuần tới|sang tuần)/.test(lower);
    const isThisWeek = /tuần này/.test(lower);

    let diff;
    if (isNextWeek) {
      diff = (7 - currentIsoDay) + targetIsoDay;
    } else if (isThisWeek) {
      diff = targetIsoDay - currentIsoDay;
      if (diff < 0) diff += 7;
    } else {
      diff = (targetIsoDay - currentIsoDay + 7) % 7;
      if (diff === 0) diff = 7;
    }
    return {
      date: addDays_(refDate, diff),
      matched: true,
      reason: isNextWeek ? 'thứ trong tuần sau' : 'thứ sắp tới'
    };
  }

  // 5. Từ khóa tương đối đơn giản
  if (/(hôm nay|bữa nay|tối nay|chiều nay|sáng nay)/.test(lower)) {
    return { date: refDate, matched: true, reason: 'hôm nay' };
  }
  if (/(ngày mai|sáng mai|chiều mai|tối mai|\bmai\b)/.test(lower)) {
    return { date: addDays_(refDate, 1), matched: true, reason: 'ngày mai' };
  }
  if (/(ngày mốt|\bmốt\b)/.test(lower)) {
    return { date: addDays_(refDate, 2), matched: true, reason: 'ngày mốt' };
  }
  if (/(ngày kia|\bkia\b)/.test(lower)) {
    return { date: addDays_(refDate, 3), matched: true, reason: 'ngày kia' };
  }
  if (/cuối tuần sau/.test(lower)) {
    const cur = getIsoWeekday_(refDate);
    return { date: addDays_(refDate, (7 - cur) + 6), matched: true, reason: 'cuối tuần sau' };
  }
  if (/cuối tuần/.test(lower)) {
    const cur = getIsoWeekday_(refDate);
    const diff = cur <= 6 ? (6 - cur) : 6;
    return { date: addDays_(refDate, diff), matched: true, reason: 'cuối tuần' };
  }
  if (/đầu tháng sau/.test(lower)) {
    const d = new Date(refDate.getFullYear(), refDate.getMonth() + 1, 1);
    return { date: stripTime_(d), matched: true, reason: 'đầu tháng sau' };
  }
  if (/cuối tháng sau/.test(lower)) {
    const d = new Date(refDate.getFullYear(), refDate.getMonth() + 2, 0);
    return { date: stripTime_(d), matched: true, reason: 'cuối tháng sau' };
  }
  if (/cuối tháng/.test(lower)) {
    const d = new Date(refDate.getFullYear(), refDate.getMonth() + 1, 0);
    return { date: stripTime_(d), matched: true, reason: 'cuối tháng này' };
  }

  // Fallback: mặc định ngày mai nếu không tìm thấy mốc thời gian
  return { date: addDays_(refDate, 1), matched: false, reason: 'mặc định (+1 ngày)' };
}

function extractIsoWeekday_(lower) {
  if (/(chủ nhật|\bcn\b)/.test(lower)) return 7;
  const map = [
    { re: /(?:thứ\s*2|thứ\s*hai|\bt2\b)/, val: 1 },
    { re: /(?:thứ\s*3|thứ\s*ba|\bt3\b)/, val: 2 },
    { re: /(?:thứ\s*4|thứ\s*tư|\bt4\b)/, val: 3 },
    { re: /(?:thứ\s*5|thứ\s*năm|\bt5\b)/, val: 4 },
    { re: /(?:thứ\s*6|thứ\s*sáu|\bt6\b)/, val: 5 },
    { re: /(?:thứ\s*7|thứ\s*bảy|\bt7\b)/, val: 6 }
  ];
  for (let i = 0; i < map.length; i++) {
    if (map[i].re.test(lower)) return map[i].val;
  }
  return null;
}

// ============================================================================
// 5. TELEGRAM BOT HANDLERS & INLINE BUTTONS
// ============================================================================

function handleTelegramUpdate_(update) {
  if (update.callback_query) {
    handleTelegramCallback_(update.callback_query);
    return;
  }

  const msg = update.message;
  if (!msg || !msg.chat) return;

  const chatId = String(msg.chat.id);
  if (!isAllowedChat_(chatId)) {
    sendTelegramMessage_(chatId, '⛔ Bạn không có quyền sử dụng bot này. Chat ID của bạn: ' + chatId);
    return;
  }

  const text = String(msg.text || '').trim();
  if (!text) return;

  // Nếu người dùng Reply trực tiếp vào tin nhắn nhắc của bot để xác nhận xong
  if (msg.reply_to_message && msg.reply_to_message.text) {
    const handledReply = handleTelegramReply_(chatId, text, msg.reply_to_message.text);
    if (handledReply) return;
  }

  // Lệnh bắt đầu bằng /
  if (text.charAt(0) === '/') {
    handleTelegramCommand_(chatId, text);
    return;
  }

  // Nhắn đúng 1 chữ "all" -> trả về danh sách task tồn đọng dạng text (không nút hành động)
  if (text.toLowerCase() === 'all') {
    sendPlainAllTasks_(chatId);
    return;
  }

  // Văn bản thường -> Parse và lưu nhắc nhở mới
  const parsed = parseReminderText_(text, new Date());
  const created = insertReminder_({
    content: parsed.content,
    category: parsed.category,
    dueDate: parsed.dueDate,
    status: 'pending',
    source: 'telegram',
    chatId: chatId,
    note: parsed.dateMatched ? '' : 'Chưa rõ ngày, đặt mặc định +1 ngày'
  });

  const confirmText =
    '✅ *Đã lưu nhắc nhở* `#' + created.id + '`\n' +
    '📝 *Nội dung:* ' + escapeMarkdown_(created.content) + '\n' +
    '📅 *Ngày nhắc:* *' + formatDisplayDate_(created.dueDate) + '* (' + parsed.dateReason + ')\n' +
    '🏷 *Nhóm:* ' + created.category;

  sendTelegramMessage_(chatId, confirmText, {
    parse_mode: 'Markdown',
    reply_markup: buildTaskKeyboard_(created.id)
  });
}

function handleTelegramReply_(chatId, replyText, originalMsgText) {
  const lower = normalizeVietnameseForMatch_(replyText);
  const isAck = /^(xong|ok|oke|okay|rồi|đã xong|đã nhận|done|hoàn thành|nhận được rồi|xác nhận)/.test(lower);
  if (!isAck) return false;

  const idMatch = originalMsgText.match(/#(R\d+)/);
  if (!idMatch) return false;

  const id = idMatch[1];
  const item = findRowById_(id);
  if (!item) {
    sendTelegramMessage_(chatId, '⚠️ Không tìm thấy nhắc nhở #' + id + '.');
    return true;
  }

  toggleDoneById_(id, true);
  sendTelegramMessage_(
    chatId,
    '✅ Đã xác nhận hoàn thành `#' + id + '`:\n_' + escapeMarkdown_(item.content) + '_',
    { parse_mode: 'Markdown' }
  );
  return true;
}

function sendPlainAllTasks_(chatId) {
  const today = formatDateYMD_(new Date());
  const rows = readAllRows_().filter(function (r) { return r.status !== 'done'; });

  if (!rows.length) {
    sendTelegramMessage_(chatId, '✨ Hiện không có task nào tồn đọng!');
    return;
  }

  rows.sort(function (a, b) { return a.dueDate.localeCompare(b.dueDate); });

  const header = '📋 *Danh sách task tồn đọng (' + rows.length + ' việc):*\n\n';
  const lines = rows.map(function (item, idx) {
    const tag = item.dueDate < today
      ? '🚨 Quá hạn'
      : (item.dueDate === today ? '⏰ Hôm nay' : '📅 Sắp tới');
    return (idx + 1) + '. ' + tag + ' • `#' + item.id + '` • *' + formatDisplayDate_(item.dueDate) + '*\n' +
      '   ' + escapeMarkdown_(item.content);
  });

  // Chia nhỏ tin nhắn nếu vượt quá giới hạn 4096 ký tự của Telegram
  let buffer = header;
  for (let i = 0; i < lines.length; i++) {
    const entry = lines[i] + '\n\n';
    if (buffer.length + entry.length > 3500) {
      sendTelegramMessage_(chatId, buffer.trim(), { parse_mode: 'Markdown' });
      buffer = entry;
    } else {
      buffer += entry;
    }
  }
  if (buffer.trim()) {
    sendTelegramMessage_(chatId, buffer.trim(), { parse_mode: 'Markdown' });
  }
}

function handleTelegramCommand_(chatId, rawText) {
  const parts = rawText.split(/\s+/);
  const cmd = parts[0].split('@')[0].toLowerCase();
  const arg = parts.slice(1).join(' ').trim();
  const today = formatDateYMD_(new Date());

  if (cmd === '/start' || cmd === '/help') {
    const help =
      '🤖 *Bot Nhắc Nhở Cá Nhân*\n\n' +
      '💬 *Nhắn tự do* để tạo nhắc nhở:\n' +
      '• _"cho Tuấn mượn sổ thứ 5 tuần sau trả"_\n' +
      '• _"đóng tiền điện ngày 15/01"_\n' +
      '• _"gọi lại khách 3 ngày nữa"_\n\n' +
      '⚡ *Lệnh nhanh:*\n' +
      '/homnay — Việc đến hạn hôm nay & quá hạn\n' +
      '/saptoi — Việc sắp tới trong 7 ngày\n' +
      '/quahan — Việc đã quá hạn\n' +
      '/tatca — Tất cả việc chưa xong (kèm nút)\n' +
      '`all` — Danh sách việc tồn đọng (chỉ văn bản)\n' +
      '/xong `<mã>` — Đánh dấu hoàn thành\n' +
      '/xoa `<mã>` — Xóa nhắc nhở\n\n' +
      '⏰ Bot tự động nhắc lúc *08:00, 12:00, 17:00* cho tới khi bạn bấm *✅ Đã xong* hoặc reply *"xong"*.';
    sendTelegramMessage_(chatId, help, { parse_mode: 'Markdown' });
    return;
  }

  const rows = readAllRows_().filter(function (r) { return r.status !== 'done'; });

  if (cmd === '/homnay') {
    const list = rows.filter(function (r) { return r.dueDate <= today; });
    sendTaskList_(chatId, '📌 *Việc cần làm hôm nay & quá hạn*', list, today);
    return;
  }

  if (cmd === '/quahan') {
    const list = rows.filter(function (r) { return r.dueDate < today; });
    sendTaskList_(chatId, '🚨 *Việc đã quá hạn*', list, today);
    return;
  }

  if (cmd === '/saptoi') {
    const plus7 = formatDateYMD_(addDays_(new Date(), 7));
    const list = rows.filter(function (r) { return r.dueDate >= today && r.dueDate <= plus7; });
    sendTaskList_(chatId, '📅 *Việc sắp tới (7 ngày)*', list, today);
    return;
  }

  if (cmd === '/tatca') {
    sendTaskList_(chatId, '📋 *Tất cả việc đang chờ*', rows, today);
    return;
  }

  if (cmd === '/xong') {
    if (!arg) {
      sendTelegramMessage_(chatId, 'Cú pháp: `/xong R123456`', { parse_mode: 'Markdown' });
      return;
    }
    const cleanId = arg.replace('#', '');
    try {
      const updated = toggleDoneById_(cleanId, true);
      sendTelegramMessage_(chatId, '✅ Đã hoàn thành `#' + updated.id + '`: ' + escapeMarkdown_(updated.content), { parse_mode: 'Markdown' });
    } catch (e) {
      sendTelegramMessage_(chatId, '⚠️ ' + e.message);
    }
    return;
  }

  if (cmd === '/xoa') {
    if (!arg) {
      sendTelegramMessage_(chatId, 'Cú pháp: `/xoa R123456`', { parse_mode: 'Markdown' });
      return;
    }
    const cleanId = arg.replace('#', '');
    try {
      deleteReminderById_(cleanId);
      sendTelegramMessage_(chatId, '🗑 Đã xóa `#' + cleanId + '`.', { parse_mode: 'Markdown' });
    } catch (e) {
      sendTelegramMessage_(chatId, '⚠️ ' + e.message);
    }
    return;
  }

  sendTelegramMessage_(chatId, '❓ Lệnh chưa hỗ trợ. Gõ /help để xem hướng dẫn.');
}

function sendTaskList_(chatId, title, list, today) {
  if (!list.length) {
    sendTelegramMessage_(chatId, title + '\n\n✨ Không có việc nào!', { parse_mode: 'Markdown' });
    return;
  }

  list.sort(function (a, b) { return a.dueDate.localeCompare(b.dueDate); });
  const maxShow = Math.min(list.length, 5);

  sendTelegramMessage_(chatId, title + ' (' + list.length + ' việc):', { parse_mode: 'Markdown' });

  for (let i = 0; i < maxShow; i++) {
    const item = list[i];
    const tag = item.dueDate < today ? '🚨 Quá hạn' : (item.dueDate === today ? '⏰ Hôm nay' : '📅 Sắp tới');
    const msg =
      tag + ' • `#' + item.id + '`\n' +
      '📝 ' + escapeMarkdown_(item.content) + '\n' +
      '📆 Hạn: *' + formatDisplayDate_(item.dueDate) + '* | 🏷 ' + item.category;

    sendTelegramMessage_(chatId, msg, {
      parse_mode: 'Markdown',
      reply_markup: buildTaskKeyboard_(item.id)
    });
  }

  if (list.length > maxShow) {
    sendTelegramMessage_(chatId, '... và còn ' + (list.length - maxShow) + ' việc nữa. Hãy mở Web để xem đầy đủ.');
  }
}

function handleTelegramCallback_(callback) {
  const cbId = callback.id;
  const chatId = callback.message && callback.message.chat ? String(callback.message.chat.id) : '';
  const messageId = callback.message ? callback.message.message_id : null;
  const data = String(callback.data || '');

  if (!isAllowedChat_(chatId)) {
    answerCallbackQuery_(cbId, 'Không có quyền thao tác.');
    return;
  }

  const parts = data.split(':');
  const action = parts[0];
  const id = parts[1];

  try {
    if (action === 'done') {
      const item = toggleDoneById_(id, true);
      answerCallbackQuery_(cbId, '✅ Đã đánh dấu hoàn thành!');
      if (messageId) {
        const text =
          '✅ *ĐÃ HOÀN THÀNH* `#' + item.id + '`\n' +
          '📝 ~' + escapeMarkdown_(item.content) + '~\n' +
          '📆 Hạn cũ: ' + formatDisplayDate_(item.dueDate);
        editTelegramMessage_(chatId, messageId, text, { parse_mode: 'Markdown' });
      }
      return;
    }

    if (action === 'postpone1') {
      const item = postponeReminderByDays_(id, 1);
      answerCallbackQuery_(cbId, '📅 Đã dời sang ' + formatDisplayDate_(item.dueDate));
      if (messageId) {
        const text =
          '📅 *ĐÃ DỜI LỊCH* `#' + item.id + '`\n' +
          '📝 ' + escapeMarkdown_(item.content) + '\n' +
          '📆 Hạn mới: *' + formatDisplayDate_(item.dueDate) + '*';
        editTelegramMessage_(chatId, messageId, text, {
          parse_mode: 'Markdown',
          reply_markup: buildTaskKeyboard_(item.id)
        });
      }
      return;
    }

    if (action === 'delete') {
      deleteReminderById_(id);
      answerCallbackQuery_(cbId, '🗑 Đã xóa nhắc nhở.');
      if (messageId) {
        editTelegramMessage_(chatId, messageId, '🗑 Đã xóa nhắc nhở `#' + id + '`.', { parse_mode: 'Markdown' });
      }
      return;
    }
  } catch (err) {
    answerCallbackQuery_(cbId, '⚠️ ' + err.message);
  }
}

function buildTaskKeyboard_(id) {
  return {
    inline_keyboard: [[
      { text: '✅ Đã xong', callback_data: 'done:' + id },
      { text: '📅 Dời +1 ngày', callback_data: 'postpone1:' + id },
      { text: '🗑 Xóa', callback_data: 'delete:' + id }
    ]]
  };
}

function sendTelegramMessage_(chatId, text, extra) {
  const cfg = getConfig_();
  if (!cfg.botToken || !chatId) return;

  const body = Object.assign({ chat_id: chatId, text: text }, extra || {});
  UrlFetchApp.fetch('https://api.telegram.org/bot' + cfg.botToken + '/sendMessage', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(body),
    muteHttpExceptions: true
  });
}

function editTelegramMessage_(chatId, messageId, text, extra) {
  const cfg = getConfig_();
  if (!cfg.botToken || !chatId || !messageId) return;

  const body = Object.assign({ chat_id: chatId, message_id: messageId, text: text }, extra || {});
  UrlFetchApp.fetch('https://api.telegram.org/bot' + cfg.botToken + '/editMessageText', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(body),
    muteHttpExceptions: true
  });
}

function answerCallbackQuery_(callbackQueryId, text) {
  const cfg = getConfig_();
  if (!cfg.botToken || !callbackQueryId) return;

  UrlFetchApp.fetch('https://api.telegram.org/bot' + cfg.botToken + '/answerCallbackQuery', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ callback_query_id: callbackQueryId, text: text }),
    muteHttpExceptions: true
  });
}

// ============================================================================
// 6. TỰ ĐỘNG NHẮC NHỞ LÚC 08:00, 12:00, 17:00
// ============================================================================

/**
 * Trigger chạy mỗi giờ: kiểm tra nếu đang ở khung 8h, 12h, 17h thì gửi nhắc nhở.
 */
function runReminderCheck() {
  const now = new Date();
  const hour = Number(Utilities.formatDate(now, TIMEZONE, 'H'));
  if (REMIND_HOURS.indexOf(hour) === -1) return;

  const today = formatDateYMD_(now);
  const slotKey = today + '_' + ('0' + hour).slice(-2);
  const cfg = getConfig_();
  if (cfg.lastRemindSlot === slotKey) return; // Đã gửi trong khung giờ này rồi

  sendRemindersForSlot_(today, hour);
  PropertiesService.getScriptProperties().setProperty('LAST_REMIND_SLOT', slotKey);
}

/**
 * Có thể chạy thủ công trong GAS Editor để test gửi nhắc nhở ngay lập tức.
 */
function testSendRemindersNow() {
  const now = new Date();
  sendRemindersForSlot_(formatDateYMD_(now), Number(Utilities.formatDate(now, TIMEZONE, 'H')));
}

function sendRemindersForSlot_(today, hour) {
  const cfg = getConfig_();
  const defaultChatId = cfg.allowedChatIds.length ? cfg.allowedChatIds[0] : '';
  if (!defaultChatId) return;

  const sheet = getSheet_();
  const rows = readAllRows_();
  const dueItems = rows.filter(function (r) {
    return r.status !== 'done' && r.dueDate && r.dueDate <= today;
  });

  if (!dueItems.length) return;

  dueItems.sort(function (a, b) { return a.dueDate.localeCompare(b.dueDate); });

  const slotLabel = hour < 12 ? 'Buổi sáng' : (hour < 17 ? 'Buổi trưa' : 'Buổi chiều');
  const maxItems = Math.min(dueItems.length, 5);
  const nowStr = formatDateTime_(new Date());

  for (let i = 0; i < maxItems; i++) {
    const item = dueItems[i];
    const targetChat = item.chatId || defaultChatId;
    const isOverdue = item.dueDate < today;
    const badge = isOverdue ? '🚨 *QUÁ HẠN* (hạn ' + formatDisplayDate_(item.dueDate) + ')' : '⏰ *ĐẾN HẠN HÔM NAY*';

    const msg =
      '🔔 *Nhắc nhở ' + slotLabel + '* • `#' + item.id + '`\n' +
      badge + '\n' +
      '📝 *Nội dung:* ' + escapeMarkdown_(item.content) + '\n' +
      '🏷 *Nhóm:* ' + item.category + '\n\n' +
      '_Bấm nút bên dưới hoặc reply "xong" để kết thúc nhắc nhở._';

    sendTelegramMessage_(targetChat, msg, {
      parse_mode: 'Markdown',
      reply_markup: buildTaskKeyboard_(item.id)
    });

    sheet.getRange(item.rowNumber, 9).setValue(item.remindCount + 1);
    sheet.getRange(item.rowNumber, 10).setValue(nowStr);
  }

  if (dueItems.length > maxItems) {
    sendTelegramMessage_(
      defaultChatId,
      '📌 Còn ' + (dueItems.length - maxItems) + ' nhắc nhở khác chưa hoàn thành. Gõ /homnay hoặc mở Web để xem.'
    );
  }
}

// ============================================================================
// 7. TIỆN ÍCH NGÀY THÁNG & FORMAT
// ============================================================================

function stripTime_(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays_(date, days) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  d.setDate(d.getDate() + days);
  return d;
}

function getIsoWeekday_(date) {
  const day = date.getDay(); // Sun=0 .. Sat=6
  return day === 0 ? 7 : day; // Mon=1 .. Sun=7
}

function makeValidDate_(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(year, month - 1, day);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
    return null;
  }
  return stripTime_(d);
}

function formatDateYMD_(date) {
  return Utilities.formatDate(date, TIMEZONE, 'yyyy-MM-dd');
}

function formatDateTime_(date) {
  return Utilities.formatDate(date, TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
}

function normalizeYMD_(val) {
  if (!val) return '';
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime())) {
    return formatDateYMD_(val);
  }
  const s = String(val).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? (m[1] + '-' + m[2] + '-' + m[3]) : '';
}

function parseYMDToDate_(ymd) {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return makeValidDate_(Number(m[1]), Number(m[2]), Number(m[3]));
}

function formatDisplayDate_(ymd) {
  const d = parseYMDToDate_(ymd);
  if (!d) return ymd;
  const days = ['Chủ nhật', 'Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7'];
  const parts = ymd.split('-');
  return days[d.getDay()] + ', ' + parts[2] + '/' + parts[1] + '/' + parts[0];
}

function escapeMarkdown_(text) {
  return String(text || '').replace(/([_*`\[])/g, '\\$1');
}
