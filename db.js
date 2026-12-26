
const { createClient } = require('@supabase/supabase-js');

for (const key of ['BOT_TOKEN', 'ADMIN_ID', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) {
  if (!process.env[key]) throw new Error(`Не задана переменная ${key}`);
}

const db = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
);

async function q(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

const TZ = 'Europe/Kyiv';

const formatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const fmt = (date) => formatter.format(new Date(date));

function parseKyiv(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;

  const [, y, mo, d, h, mi] = match;
  const utc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));

  for (const offset of [2, 3]) {
    const date = new Date(utc - offset * 3600000);
    if (fmt(date) === value) return date;
  }

  return null;
}

async function futureSlots() {
  const rows = await q(
    db.from('availability_slots')
      .select('id, starts_at, status, bookings(booking_status)')
      .gt('starts_at', new Date().toISOString())
      .order('starts_at')
  );

  return rows.map((slot) => ({
    ...slot,
    busy: slot.status !== 'available' ||
      (slot.bookings || []).some((b) => b.booking_status !== 'rejected'),
  }));
}

const STATUS = {
  pending: '⏳ ожидает',
  accepted: '✅ принят',
  rejected: '❌ отклонён',
};

const PAY = {
  unpaid: 'не оплачен',
  paid: 'оплачен',
  refunded: 'возвращён',
};

const money = (b) =>
  `${b.amount} ${b.payment_method === 'stars' ? '⭐' : 'грн'}`;

function card(b) {
  const date = b.availability_slots?.starts_at
    ? `${fmt(b.availability_slots.starts_at)} (Киев)`
    : 'время не указано';

  return (
    `Заказ №${b.id}\n` +
    `🗓 ${date}\n` +
    `Статус: ${STATUS[b.booking_status] || b.booking_status}\n` +
    `Оплата: ${money(b)}, ${PAY[b.payment_status] || b.payment_status}`
  );
}

function adminCard(b) {
  return (
    `${card(b)}\n` +
    `👤 ${b.client_name}\n` +
    `@${b.telegram_username || 'не указан'}\n` +
    `📞 ${b.phone || 'не указан'}\n` +
    `Telegram ID: ${b.telegram_user_id}`
  );
}

async function getBooking(id) {
  return q(
    db.from('bookings')
      .select('*, availability_slots(starts_at), services(name)')
      .eq('id', id)
      .maybeSingle()
  );
}

module.exports = {
  db, q, fmt, parseKyiv, futureSlots,
  card, adminCard, money, getBooking,
};
