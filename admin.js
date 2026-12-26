const { Markup } = require('telegraf');
const { db, q, fmt, parseKyiv, futureSlots, adminCard } = require('./db');

const ADMIN_ID = String(process.env.ADMIN_ID);
const btn = Markup.button.callback;

// проверка прав на сервере для КАЖДОГО действия
async function adminOnly(ctx, next) {
  if (String(ctx.from?.id) === ADMIN_ID) return next();
  if (ctx.callbackQuery) return ctx.answerCbQuery('Нет доступа');
  return ctx.reply('Нет доступа');
}

function orderButtons(b) {
  const row = [];
  if (b.status === 'pending') row.push(btn('✅ Принять', `a:ok:${b.id}`));
  if (b.status !== 'rejected') row.push(btn('❌ Отклонить', `a:no:${b.id}`));
  const rows = [row];
  if (b.status !== 'rejected' && b.pay_method === 'uah' && b.payment_status === 'unpaid') {
    rows.push([btn('💰 Отметить оплату', `a:paid:${b.id}`)]);
  }
  return Markup.inlineKeyboard(rows);
}

function register(bot) {
  bot.command('admin', adminOnly, (ctx) => {
    ctx.session = {};
    return ctx.reply('Админ-панель', Markup.inlineKeyboard([
      [btn('📋 Все заказы', 'a:orders:0')],
      [btn('🗓 Календарь', 'a:cal:0'), btn('➕ Слоты', 'a:add')],
      [btn('💵 Цены', 'a:prices')],
    ]));
  });

  bot.action(/^a:orders:(\d+)$/, adminOnly, async (ctx) => {
    await ctx.answerCbQuery();
    const from = Number(ctx.match[1]);
    const list = await q(db.from('bookings').select('*')
      .order('id', { ascending: false }).range(from, from + 4));
    if (!list.length) return ctx.reply('Заказов больше нет.');
    for (const b of list) await ctx.reply(adminCard(b), orderButtons(b));
    if (list.length === 5) {
      await ctx.reply('Показать ещё?', Markup.inlineKeyboard([btn('Дальше ➡️', `a:orders:${from + 5}`)]));
    }
  });

  bot.action(/^a:(ok|no|paid):(\d+)$/, adminOnly, async (ctx) => {
    const [, action, id] = ctx.match;
    let query;
    if (action === 'ok') {
      query = db.from('bookings').update({ status: 'accepted' }).eq('id', id).eq('status', 'pending');
    } else if (action === 'no') {
      query = db.from('bookings').update({ status: 'rejected' }).eq('id', id).neq('status', 'rejected');
    } else {
      query = db.from('bookings').update({ payment_status: 'paid' }).eq('id', id)
        .eq('pay_method', 'uah').eq('payment_status', 'unpaid').neq('status', 'rejected');
    }
    const [b] = await q(query.select());
    if (!b) return ctx.answerCbQuery('Заказ уже изменён');
    await ctx.answerCbQuery('Готово');

    if (action === 'no' && b.payment_status === 'paid') {
      if (b.pay_method === 'stars') {
        try {
          await ctx.telegram.callApi('refundStarPayment', {
            user_id: b.user_id, telegram_payment_charge_id: b.charge_id,
          });
          await q(db.from('bookings').update({ payment_status: 'refunded' }).eq('id', b.id));
          b.payment_status = 'refunded';
        } catch (e) {
          console.error(e.message);
          await ctx.reply(`⚠️ Не удалось вернуть Stars по заказу №${b.id}. Charge ID: ${b.charge_id}`);
        }
      } else {
        await ctx.reply(`⚠️ Заказ №${b.id} был оплачен гривнами: верните деньги вручную.`);
      }
    }
    await ctx.editMessageText(adminCard(b), orderButtons(b));
    await ctx.telegram.sendMessage(b.user_id, `Обновление по вашей записи:\n\n${require('./db').card(b)}`)
      .catch((e) => console.error(e.message));
  });

  bot.action(/^a:cal:(\d+)$/, adminOnly, async (ctx) => {
    await ctx.answerCbQuery();
    const from = Number(ctx.match[1]);
    const slots = await futureSlots();
    if (!slots.length) return ctx.reply('Будущих слотов нет.');
    const rows = slots.slice(from, from + 20).map((s) => [
      s.busy ? btn(`🔒 ${fmt(s.starts_at)}`, 'a:busy') : btn(`🗑 ${fmt(s.starts_at)}`, `a:del:${s.id}`),
    ]);
    if (slots.length > from + 20) rows.push([btn('Дальше ➡️', `a:cal:${from + 20}`)]);
    return ctx.reply('🔒 занято, 🗑 нажмите, чтобы удалить', Markup.inlineKeyboard(rows));
  });

  bot.action('a:busy', adminOnly, (ctx) => ctx.answerCbQuery('Сначала отклоните заказ'));

  bot.action(/^a:del:(\d+)$/, adminOnly, async (ctx) => {
    const { data, error } = await db.from('availability_slots')
      .delete().eq('id', ctx.match[1]).select();
    if (error?.code === '23514') return ctx.answerCbQuery('Слот уже забронирован');
    if (error) throw error;
    return ctx.answerCbQuery(data.length ? 'Слот удалён' : 'Слота уже нет');
  });

  bot.action('a:add', adminOnly, async (ctx) => {
    await ctx.answerCbQuery();
    ctx.session = { admin: 'slots' };
    return ctx.reply('Отправьте дату и время по Киеву, по одному на строку:\n2027-01-15 18:00\n2027-01-15 19:00');
  });

  bot.action('a:prices', adminOnly, async (ctx) => {
    await ctx.answerCbQuery();
    for (const s of await q(db.from('services').select('*').order('id'))) {
      await ctx.reply(`${s.title}: ${s.price_uah} грн / ${s.price_stars} ⭐`, Markup.inlineKeyboard([
        btn('Цена в грн', `a:price:price_uah:${s.id}`),
        btn('Цена в ⭐', `a:price:price_stars:${s.id}`),
      ]));
    }
  });

  bot.action(/^a:price:(price_uah|price_stars):(\d+)$/, adminOnly, async (ctx) => {
    await ctx.answerCbQuery();
    ctx.session = { admin: 'price', field: ctx.match[1], serviceId: ctx.match[2] };
    return ctx.reply('Введите новую цену (целое число):');
  });

  bot.on('text', (ctx, next) => {
    if (!ctx.session.admin) return next();
    return adminOnly(ctx, async () => {
      const text = ctx.message.text.trim();
      if (ctx.session.admin === 'price') {
        const value = Number(text);
        if (!Number.isInteger(value) || value < 1 || value > 100000) return ctx.reply('Нужно число от 1 до 100000.');
        await q(db.from('services').update({ [ctx.session.field]: value }).eq('id', ctx.session.serviceId));
        ctx.session = {};
        return ctx.reply('Цена обновлена ✅');
      }
      const result = [];
      for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
        const date = parseKyiv(line);
        if (!date || date <= new Date()) { result.push(`❌ ${line}: неверный формат или прошлое`); continue; }
        const { error } = await db.from('availability_slots').insert({ starts_at: date.toISOString() });
        if (error && error.code !== '23505') throw error;
        result.push(error ? `⚠️ ${line}: уже есть` : `✅ ${line}`);
      }
      ctx.session = {};
      return ctx.reply(result.join('\n').slice(0, 4000));
    });
  });
}

module.exports = { register, orderButtons };
