# Hệ thống Nhắc Nhở Cá Nhân (Telegram + Vercel + Google Apps Script + Google Sheet)

Hệ thống nhắc nhở miễn phí 100%, ưu tiên bảo mật để có thể đẩy code lên **GitHub công khai** và host **Web công khai trên Vercel** mà không lộ URL Google Apps Script, Token Bot, hay dữ liệu cá nhân.

## Kiến trúc bảo mật

```text
[Telegram App]
   │ POST (kèm header X-Telegram-Bot-Api-Secret-Token)
   ▼
[Vercel: /api/webhook.js] ──► Kiểm tra secret token ──► Forward (redirect: follow) + GAS_SECRET
                                                               │
[Web Tĩnh: /public]                                            ▼
   │ GET/POST (kèm header x-access-key)             [Google Apps Script: Code.gs] ◄──► [Google Sheet]
   ▼                                                           ▲
[Vercel: /api/gas.js] ──► Giấu GAS_URL + gắn GAS_SECRET ───────┘
```

- **Không có secret nào trong mã nguồn GitHub**: Toàn bộ `GAS_URL`, `GAS_SECRET`, `TELEGRAM_WEBHOOK_SECRET` nằm trong Vercel Environment Variables; `TELEGRAM_BOT_TOKEN`, `ALLOWED_CHAT_IDS`, `WEB_ACCESS_KEY_HASH` nằm trong Script Properties của Google Apps Script.
- **Chống dò mật khẩu Web**: Sai quá 5 lần sẽ bị khóa tạm 10 phút (`CacheService`). Phiên Web tự khóa sau 30 phút không thao tác.
- **Lịch nhắc tự động**: Chạy lúc **08:00, 12:00, 17:00** hàng ngày. Nếu chưa bấm **✅ Đã xong** (hoặc reply `"xong"`), bot sẽ tiếp tục nhắc ở các khung giờ và ngày kế tiếp.

---

## Hướng dẫn triển khai từng bước

### Bước 1: Tạo Bot Telegram & lấy Chat ID
1. Mở Telegram, chat với `@BotFather` -> gõ `/newbot` -> đặt tên và username (ví dụ `bot_nhac_nho_bot`) -> lưu lại **`TELEGRAM_BOT_TOKEN`**.
2. Nhắn tin bất kỳ cho bot vừa tạo, hoặc chat với `@userinfobot` để lấy **`CHAT_ID`** của bạn (dạng số, ví dụ `123456789`).

### Bước 2: Thiết lập Google Sheet & Google Apps Script
1. Tạo 1 Google Sheet mới trên Google Drive (ví dụ đặt tên `Database Nhac Nho`).
2. Vào menu **Tiện ích mở rộng (Extensions) > Apps Script**.
3. Dán nội dung file [`gas/Code.gs`](gas/Code.gs) vào `Code.gs` (và bật hiển thị `appsscript.json` trong **Cài đặt dự án** để dán nội dung [`gas/appsscript.json`](gas/appsscript.json) nếu cần, hoặc đảm bảo múi giờ là `(GMT+07:00) Hồ Chí Minh`).
4. Vào **Cài đặt dự án (Project Settings) > Thuộc tính tập lệnh (Script Properties)**, thêm các biến sau:
   - `TELEGRAM_BOT_TOKEN`: Token bot từ BotFather
   - `ALLOWED_CHAT_IDS`: Chat ID của bạn (nhiều ID thì cách nhau bởi dấu phẩy)
   - `GAS_SECRET`: Một chuỗi bí mật ngẫu nhiên dài (ví dụ tự tạo 32 ký tự ngẫu nhiên)
5. Tạo mật khẩu đăng nhập Web:
   - Mở `Code.gs`, tìm hàm `setWebAccessKeyHashOnce()`, thay `'THAY_BANG_MAT_KHAU_CUA_BAN'` bằng mật khẩu bạn muốn đặt.
   - Chọn hàm `setWebAccessKeyHashOnce` trên thanh công cụ và bấm **Chạy (Run)** (cấp quyền lần đầu).
   - **Quan trọng**: Xóa ngay mật khẩu vừa gõ trong `Code.gs` và lưu lại (mã hash SHA-256 đã được lưu an toàn trong Script Properties).
6. Tạo lịch nhắc tự động:
   - Chọn hàm `setupReminderTrigger` và bấm **Chạy (Run)** để tạo trigger chạy mỗi giờ (tự gửi nhắc nhở vào **08:00, 12:00, 17:00**).
7. Deploy Web App:
   - Bấm **Triển khai (Deploy) > Triển khai mới (New deployment)** -> Loại: **Ứng dụng web (Web app)**.
   - Thực thi dưới dạng: **Tôi (Me)**.
   - Ai có quyền truy cập: **Bất kỳ ai (Anyone)**.
   - Lưu lại URL dạng `https://script.google.com/macros/s/.../exec` — đây là **`GAS_URL`**.

### Bước 3: Deploy lên Vercel
1. Đẩy thư mục `web-nhac-nho` lên GitHub (có thể để repo Public vì không chứa secret nào).
2. Vào [Vercel](https://vercel.com), **Add New Project** -> chọn repo vừa tạo.
3. Trong phần **Environment Variables**, thêm đủ 3 biến:
   - `GAS_URL`: URL Web App từ Bước 2.7
   - `GAS_SECRET`: Chuỗi bí mật giống hệt `GAS_SECRET` ở Bước 2.4
   - `TELEGRAM_WEBHOOK_SECRET`: Một chuỗi bí mật ngẫu nhiên khác (chỉ gồm `A-Za-z0-9_-`) dùng để xác thực Telegram gọi vào Vercel.
4. Bấm **Deploy** và lấy domain Vercel của bạn (ví dụ `https://web-nhac-nho.vercel.app`).

### Bước 4: Gắn Webhook Telegram vào Vercel
Mở trình duyệt hoặc chạy `curl` thay các giá trị tương ứng:

```bash
curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<DOMAIN_VERCEL_CUA_BAN>/api/webhook",
    "secret_token": "<TELEGRAM_WEBHOOK_SECRET>"
  }'
```

Khi thấy `{"ok":true,"result":true,"description":"Webhook was set"}` là hoàn tất!

---

## Cách sử dụng nhanh

- **Trên Telegram:**
  - Nhắn tự do: `"cho Tuấn mượn sổ thứ 5 tuần sau trả"`, `"đóng tiền điện ngày 15/01"`, `"gọi lại khách 3 ngày nữa"`, `"họp team ngày mai"`.
  - Bấm nút **✅ Đã xong**, **📅 Dời +1 ngày**, **🗑 Xóa** ngay dưới tin nhắn.
  - Hoặc **Reply** trực tiếp tin nhắn nhắc của bot bằng `"xong"` / `"ok"` / `"đã nhận"` để kết thúc nhắc nhở.
  - Lệnh nhanh: `/homnay`, `/saptoi`, `/quahan`, `/tatca`, `/xong <mã>`, `/xoa <mã>`, `/help`.
- **Trên Web:**
  - Truy cập `https://<DOMAIN_VERCEL_CUA_BAN>`, nhập mã khóa bạn đã thiết lập ở Bước 2.5.
