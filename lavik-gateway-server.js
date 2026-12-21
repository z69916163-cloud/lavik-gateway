/*
 * سرور درگاه پرداخت لاویک (ZarinPal) — بدون هیچ وابستگی بیرونی (فقط Node.js خالی)
 * ------------------------------------------------
 * این سرور همان چیزی است که GATE.tokenUrl در lavik.html به آن POST می‌زند.
 * ZarinPal را انتخاب کردم چون گرفتن مرچنت‌کد تست یا واقعی‌اش کاملاً آنلاین و
 * بدون نیاز به ترمینال فیزیکی بانک انجام می‌شود.
 *
 * جریان کار:
 *  1) لاویک POST /token می‌زند با {orderId, amount, kind, plan, credit, nationalCode, deviceName, back}
 *     amount به ریال است (لاویک خودش تومان را ضربدر ۱۰ کرده).
 *  2) این سرور از ZarinPal یک "authority" می‌گیرد و لینک درگاه را به لاویک برمی‌گرداند: {url}
 *  3) لاویک کاربر را به همان لینک (سایت ZarinPal) می‌فرستد؛ شماره کارت و رمز آنجا وارد می‌شود، نه در لاویک.
 *  4) بعد از پرداخت، ZarinPal کاربر را به GET /verify برمی‌گرداند.
 *  5) این سرور تراکنش را نزد ZarinPal تأیید می‌کند و کاربر را به صفحه‌ی لاویک با
 *     #paid-<orderId> (موفق) یا #fail-<orderId> (ناموفق) هدایت می‌کند.
 *
 * اجرا (به هیچ npm install ای نیاز ندارد، فقط Node.js نسخه ۱۸ به بالا):
 *   MERCHANT_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx PUBLIC_URL=https://your-domain.com node lavik-gateway-server.js
 *
 * برای تست بدون مرچنت واقعی (پول واقعی رد و بدل نمی‌شود):
 *   SANDBOX=1 MERCHANT_ID=00000000-0000-0000-0000-000000000000 node lavik-gateway-server.js
 */
const http = require('http');

// --- تنظیمات: این مقادیر را با متغیرهای محیطی پر کن ---
const MERCHANT_ID = process.env.MERCHANT_ID || ''; // مرچنت‌کد ZarinPal خودت
const PUBLIC_URL = process.env.PUBLIC_URL || 'http://localhost:3000'; // آدرس عمومی همین سرور (باید با https باشد تا ZarinPal قبول کند)
const SANDBOX = process.env.SANDBOX === '1'; // 1 فقط برای تست بدون پول واقعی
const PORT = process.env.PORT || 3000;

const ZP_BASE = SANDBOX ? 'https://sandbox.zarinpal.com' : 'https://payment.zarinpal.com';
const ZP_START = SANDBOX ? 'https://sandbox.zarinpal.com/pg/StartPay/' : 'https://www.zarinpal.com/pg/StartPay/';

// نگهداری سفارش‌های در انتظار پرداخت در حافظه. برای تولید واقعی به‌جای Map
// از یک دیتابیس (Redis، Postgres، حتی یک فایل JSON) استفاده کن تا با ری‌استارت سرور از بین نرود.
const pending = new Map(); // authority -> {orderId, amount, back, kind, ts}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, PUBLIC_URL);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  // ---------- مرحله‌ی ۱: گرفتن لینک پرداخت ----------
  if (req.method === 'POST' && url.pathname === '/token') {
    try {
      const body = await readJson(req);
      const { orderId, amount, kind, plan, credit, nationalCode, deviceName, back } = body;
      if (!orderId || !amount || !back) return sendJson(res, 400, { error: 'bad_request' });
      if (!MERCHANT_ID) return sendJson(res, 500, { error: 'merchant_not_configured' });

      const description = kind === 'topup' ? `شارژ ${credit} تومانی LAVIK Pro` : `اشتراک ${plan || ''} لاویک`;

      const r = await fetch(ZP_BASE + '/pg/v4/payment/request.json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          merchant_id: MERCHANT_ID,
          amount,
          description,
          callback_url: PUBLIC_URL + '/verify',
          metadata: { national_code: nationalCode, order_id: orderId, device: deviceName },
        }),
      });
      const j = await r.json();
      const authority = j && j.data && j.data.authority;
      if (!authority || j.data.code !== 100) {
        console.error('zarinpal request failed', j);
        return sendJson(res, 502, { error: 'gateway_request_failed' });
      }
      pending.set(authority, { orderId, amount, back, kind, ts: Date.now() });
      return sendJson(res, 200, { url: ZP_START + authority });
    } catch (e) {
      console.error(e);
      return sendJson(res, 500, { error: 'server_error' });
    }
  }

  // ---------- مرحله‌ی ۲: بازگشت از درگاه و تأیید تراکنش ----------
  if (req.method === 'GET' && url.pathname === '/verify') {
    const Authority = url.searchParams.get('Authority');
    const Status = url.searchParams.get('Status');
    const order = pending.get(Authority);
    if (!order) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('سفارش پیدا نشد.');
    }
    pending.delete(Authority);
    const failTo = order.back + '#fail-' + order.orderId;
    if (Status !== 'OK') {
      res.writeHead(302, { Location: failTo });
      return res.end();
    }
    try {
      const r = await fetch(ZP_BASE + '/pg/v4/payment/verify.json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ merchant_id: MERCHANT_ID, amount: order.amount, authority: Authority }),
      });
      const j = await r.json();
      const ok = j && j.data && (j.data.code === 100 || j.data.code === 101);
      res.writeHead(302, { Location: ok ? order.back + '#paid-' + order.orderId : failTo });
      return res.end();
    } catch (e) {
      console.error(e);
      res.writeHead(302, { Location: failTo });
      return res.end();
    }
  }

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('لاویک گیت‌وی آماده است.');
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('پیدا نشد.');
});

server.listen(PORT, () => console.log('لاویک گیت‌وی روی پورت ' + PORT + ' بالا آمد'));
