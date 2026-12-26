const { createClient } = require('@supabase/supabase-js');

for (const key of ['BOT_TOKEN', 'ADMIN_ID', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) {
  if (!process.env[key]) throw new Error(`Не задана переменная ${key}`);
}

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

async function q(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

const TZ = 'Europe/Kyiv';
const formatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const fmt = (date) => formatter.format(new Date(date));

// "2027-01-15 18:00" по Киеву -> Date (или null)
function parseKyiv(text) {
  const utc = Date.parse(text.replace(' ', 'T') + ':00Z');
  if (Number.isNaN(utc)) return null;
  for (const hours of [2, 3]) {
    const date = new Date(utc - hours * 3600000);
    if (fmt(date) === text) return date;
  }
  return null;
}

// будущие слоты с признаком занятости
async function futureSlots() {
  const rows = await q(db.from('availability_slots')
    .select('id, starts_at, bookings(status)')
    .gt('starts_at', new Date().toISOString())
    .order('starts_at'));
  return rows.map((s) => ({ ...s, busy: s.bookings.some((b) => b.status !== 'rejected') }));
}

const STATUS = { pending: '⏳ ожидает', accepted: '✅ принят', rejected: '❌ отклонён' };
const PAY = { unpaid: 'не оплачен', paid: 'оплачен', refunded: 'возвращён' };
const money = (b) => `${b.amount} ${b.pay_method === 'stars' ? '⭐' : 'грн'}`;
const card = (b) =>
  `Заказ №${b.id}\n🗓 ${fmt(b.starts_at)} (Киев)\n` +
  `Статус: ${STATUS[b.status]}\nОплата: ${money(b)}, ${PAY[b.payment_status]}`;
const adminCard = (b) =>
  `${card(b)}\n👤 ${b.name}${b.username ? ' @' + b.username : ''}\n📞 ${b.phone}\nID: ${b.user_id}`;

module.exports = { db, q, fmt, parseKyiv, futureSlots, card, adminCard, money };
