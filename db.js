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

const formatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Kyiv',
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
  const utc = Date.UTC(+y, +mo - 1, +d, +h, +mi);
  for (const offset of [2, 3]) {
    const date = new Date(utc - offset * 3600000);
    if (fmt(date) === value) return date;
  }
  return null;
}

async function futureSlots() {
  const slots = await q(
    db.from('availability_slots')
      .select('id, starts_at, status')
      .gt('starts_at', new Date().toISOString())
      .order('starts_at')
  );
  const bookings = await q(db.from('bookings').select('slot_id'));
  const busyIds = new Set(bookings.map((b) => b.slot_id));
  return slots.map((slot) => ({
    ...slot,
    busy: slot.status !== 'available' || busyIds.has(slot.id),
  }));
}

const PAY = {
  unpaid: 'не оплачено',
  paid: 'оплачено',
  refunded: 'возвращено',
};

const money = (b) =>
  `${b.amount} ${b.payment_method === 'stars' ? '⭐' : 'грн'}`;

function bookingNumber(b) {
  return String(b.id || '').replace(/-/g, '').slice(-6).toUpperCase();
}

function contactText(b) {
  const phone = b.phone || 'не указан';
  const username = b.telegram_username ? `@${b.telegram_username}` : 'не указан';
  return `Телефон: ${phone}\nTelegram: ${username}`;
}

function card(b) {
  const date = b.availability_slots?.starts_at
    ? `${fmt(b.availability_slots.starts_at)} (Киев)`
    : 'время не указано';
  return (
    `Запись №${bookingNumber(b)}\n` +
    `Имя: ${b.client_name || 'не указано'}\n` +
    `${contactText(b)}\n` +
    `Услуга: ${b.services?.name || 'не указана'}\n` +
    `Дата и время: ${date}\n` +
    `Способ оплаты: ${money(b)}`
  );
}

function adminCard(b) {
  const lastFour = b.phone
    ? String(b.phone).replace(/\D/g, '').slice(-4)
    : 'нет';
  return (
    `${card(b)}\n` +
    `Последние 4 цифры телефона: ${lastFour}\n` +
    `Оплата: ${PAY[b.payment_status] || b.payment_status}\n` +
    `Telegram ID: ${b.telegram_user_id}`
  );
}

async function getBooking(id) {
  const b = await q(
    db.from('bookings').select('*').eq('id', id).maybeSingle()
  );
  if (!b) return null;
  const [slot, service] = await Promise.all([
    q(db.from('availability_slots').select('starts_at').eq('id', b.slot_id).maybeSingle()),
    q(db.from('services').select('name').eq('id', b.service_id).maybeSingle()),
  ]);
  return { ...b, availability_slots: slot, services: service };
}

module.exports = {
  db, q, fmt, parseKyiv, futureSlots,
  card, adminCard, money, bookingNumber, getBooking,
};
