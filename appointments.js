import { Redis } from "@upstash/redis";

// Ayarlar (public/index.html içindeki ayarlarla aynı olmalı)
const OPEN = 9 * 60 + 30;   // ilk randevu 09:30
const CLOSE = 20 * 60;      // son randevu 20:00
const STEP = 45;            // randevu aralığı (dk)
const GAP = 45;             // iki randevu arası en az (dk)
const DAYS = 14;            // kaç gün ilerisi için randevu alınabilir
const CLOSED_DAYS = [0];    // 0 = Pazar kapalı

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN,
});

function nowTR() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date());
  const g = (t) => parts.find((p) => p.type === t).value;
  return { date: `${g("year")}-${g("month")}-${g("day")}`, minutes: Number(g("hour")) * 60 + Number(g("minute")) };
}

function dayNumber(date) { return Math.floor(Date.parse(date + "T00:00:00Z") / 86400000); }

function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date + "T00:00:00Z"))) return false;
  const diff = dayNumber(date) - dayNumber(nowTR().date);
  return diff >= 0 && diff <= DAYS + 3;
}

function hhmm(m) { return String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0"); }

async function notify(text) {
  // ntfy (telefon uygulaması bildirimi): NTFY_TOPIC tanımlıysa gönderilir
  const topic = process.env.NTFY_TOPIC;
  if (topic) {
    try {
      await fetch(process.env.NTFY_SERVER || "https://ntfy.sh", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic, title: "Yeni randevu", message: text, priority: 4, tags: ["scissors"] }),
      });
    } catch (e) { /* bildirim gitmese de randevu kaydedilir */ }
  }
  // WhatsApp (CallMeBot): WHATSAPP_PHONE ve CALLMEBOT_APIKEY tanımlıysa gönderilir
  const phone = process.env.WHATSAPP_PHONE, apikey = process.env.CALLMEBOT_APIKEY;
  if (phone && apikey) {
    try {
      const url = "https://api.callmebot.com/whatsapp.php?phone=" + encodeURIComponent(phone) +
        "&apikey=" + encodeURIComponent(apikey) + "&text=" + encodeURIComponent(text);
      await fetch(url);
    } catch (e) { /* bildirim gitmese de randevu kaydedilir */ }
  }
  // Telegram (isteğe bağlı)
  const token = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (token && chat) {
    try {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chat, text }),
      });
    } catch (e) {}
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const adminKey = process.env.ADMIN_KEY;
  const isAdmin = !!adminKey && req.headers["x-admin-key"] === adminKey;

  try {
    if (req.method === "GET") {
      const date = String(req.query.date || "");
      if (!validDate(date)) return res.status(400).json({ error: "Geçersiz tarih" });
      const data = (await redis.hgetall("appt:" + date)) || {};
      const booked = Object.keys(data).map(Number);
      if (isAdmin) {
        return res.status(200).json({ booked, items: Object.entries(data).map(([m, v]) => ({ minutes: Number(m), name: v && v.name })) });
      }
      return res.status(200).json({ booked });
    }

    if (req.method === "POST") {
      const body = req.body || {};
      const date = String(body.date || "");
      const minutes = Number(body.minutes);
      const name = String(body.name || "").trim().replace(/\s+/g, " ").slice(0, 40);
      if (!validDate(date)) return res.status(400).json({ error: "Geçersiz tarih" });
      const dow = new Date(date + "T00:00:00Z").getUTCDay();
      if (CLOSED_DAYS.includes(dow)) return res.status(400).json({ error: "Bu gün kapalıyız" });
      if (!Number.isInteger(minutes) || minutes < OPEN || minutes > CLOSE || (minutes - OPEN) % STEP !== 0)
        return res.status(400).json({ error: "Geçersiz saat" });
      if (name.length < 2) return res.status(400).json({ error: "Lütfen adınızı yazın" });
      const now = nowTR();
      if (date === now.date && minutes <= now.minutes) return res.status(400).json({ error: "Bu saat geçti" });

      const lockKey = "lock:" + date;
      const got = await redis.set(lockKey, "1", { nx: true, ex: 5 });
      if (!got) return res.status(409).json({ error: "Şu an başka biri randevu alıyor, birkaç saniye sonra tekrar deneyin." });
      try {
        const data = (await redis.hgetall("appt:" + date)) || {};
        const clash = Object.keys(data).some((m) => Math.abs(Number(m) - minutes) < GAP);
        if (clash) return res.status(409).json({ error: "Bu saat az önce alındı. Lütfen başka bir saat seçin." });
        await redis.hset("appt:" + date, { [minutes]: { name, at: Date.now() } });
      } finally {
        await redis.del(lockKey);
      }
      const [y, mo, d] = date.split("-");
      await notify(`${name} - ${d}.${mo}.${y} saat ${hhmm(minutes)}`);
      return res.status(200).json({ ok: true });
    }

    if (req.method === "DELETE") {
      if (!isAdmin) return res.status(401).json({ error: "Yetkisiz" });
      const body = req.body || {};
      const date = String(body.date || ""), minutes = Number(body.minutes);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(minutes)) return res.status(400).json({ error: "Geçersiz istek" });
      await redis.hdel("appt:" + date, String(minutes));
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ error: "Desteklenmeyen istek" });
  } catch (e) {
    return res.status(500).json({ error: "Sunucu hatası, lütfen tekrar deneyin." });
  }
}
