const { Markup } = require('telegraf');
const {
  db, q, fmt, parseKyiv, futureSlots, adminCard, getBooking,
} = require('./db');

const ADMIN_ID = String(process.env.ADMIN_ID);
const btn = Markup.button.callback;

async function adminOnly(ctx, next) {
  if (String(ctx.from?.id) === ADMIN_ID) return next();
  if (ctx.callbackQuery) return ctx.answerCbQuery('Нет доступа');
  return ctx.reply('Нет доступа');
}

function orderButtons(b) {
  if (b.payment_status === 'unpaid') {
    return Markup.inlineKeyboard([[btn('💰 Отметить оплату', `a:paid:${b.id}`)]]);
  }
  return undefined;
}

function register(bot) {
  bot.command('admin', adminOnly, (ctx) => {
    ctx.session = {};
    return ctx.reply('Админ-панель', Markup.inlineKeyboard([
      [btn('📋 Все записи', 'a:orders:0')],
      [btn('🔎 Поиск по телефону', 'a:search')],
      [btn('🗓 Календарь', 'a:cal:0'), btn('➕ Слоты', 'a:add')],
      [btn('💵 Цены', 'a:prices')],
    ]));
  });

  bot.action(/^a:orders:(\d+)$/, adminOnly, async (ctx) => {
    await ctx.answerCbQuery();
    const from = Number(ctx.match[1]);
    const list = await q(db.from('bookings').select('id')
      .order('created_at', { ascending: false }).range(from, from + 4));
    if (!list.length) return ctx.reply('Записей больше нет.');
    for (const item of list) {
      const b = await getBooking(item.id);
      if (b) await ctx.reply(adminCard(b), orderButtons(b));
    }
    if (list.length === 5) {
      await ctx.reply('Показать ещё?', Markup.inlineKeyboard([
        btn('Дальше ➡️', `a:orders:${from + 5}`),
      ]));
    }
  });

  bot.action('a:search', adminOnly, async (ctx) => {
    await ctx.answerCbQuery();
    ctx.session = { admin: 'search' };
    return ctx.reply('Введите последние 4 цифры номера телефона клиента:');
  });

  bot.action(/^a:paid:([^:]+)$/, adminOnly, async (ctx) => {
    const id = ctx.match[1];
    const [updated] = await q(db.from('bookings').update({ payment_status: 'paid' })
      .eq('id', id).eq('payment_status', 'unpaid').select());
    if (!updated) return ctx.answerCbQuery('Оплата уже отмечена');
    const b = await getBooking(id);
    await ctx.answerCbQuery('Оплата отмечена');
    await ctx.editMessageText(adminCard(b)).catch(() => {});
    await ctx.telegram.sendMessage(
      b.telegram_user_id, 'Оплата по вашей записи отмечена. Спасибо!'
    ).catch((e) => console.error(e.message));
  });

  bot.action(/^a:cal:(\d+)$/, adminOnly, async (ctx) => {
    await ctx.answerCbQuery();
    const from = Number(ctx.match[1]);
    const slots = await futureSlots();
    if (!slots.length) return ctx.reply('Будущих слотов нет.');
    const rows = slots.slice(from, from + 20).map((s) => [
      s.busy ? btn(`🔒 ${fmt(s.starts_at)}`, 'a:busy')
        : btn(`🗑 ${fmt(s.starts_at)}`, `a:del:${s.id}`),
    ]);
    if (slots.length > from + 20) rows.push([btn('Дальше ➡️', `a:cal:${from + 20}`)]);
    return ctx.reply(
      '🔒 занято, 🗑 нажмите, чтобы удалить свободный слот',
      Markup.inlineKeyboard(rows)
    );
  });

  bot.action('a:busy', adminOnly, (ctx) =>
    ctx.answerCbQuery('Это время уже занято записью')
  );

  bot.action(/^a:del:([^:]+)$/, adminOnly, async (ctx) => {
    const { data, error } = await db.from('availability_slots').delete()
      .eq('id', ctx.match[1]).eq('status', 'available').select();
    if (error) throw error;
    return ctx.answerCbQuery(data.length ? 'Слот удалён' : 'Слот уже занят или удалён');
  });

  bot.action('a:add', adminOnly, async (ctx) => {
    await ctx.answerCbQuery();
    ctx.session = { admin: 'slots' };
    return ctx.reply(
      'Отправьте дату и время по Киеву, по одному на строку:\n\n' +
      '2027-01-15 18:00\n2027-01-15 19:00'
    );
  });

  bot.action('a:prices', adminOnly, async (ctx) => {
    await ctx.answerCbQuery();
    const services = await q(db.from('services').select('*').order('name'));
    for (const s of services) {
      await ctx.reply(`${s.name}: ${s.price_uah} грн / ${s.price_stars} ⭐`,
        Markup.inlineKeyboard([
          [btn('Цена в грн', `a:price:price_uah:${s.id}`)],
          [btn('Цена в ⭐', `a:price:price_stars:${s.id}`)],
        ]));
    }
  });

  bot.action(/^a:price:(price_uah|price_stars):([^:]+)$/, adminOnly, async (ctx) => {
    await ctx.answerCbQuery();
    ctx.session = { admin: 'price', field: ctx.match[1], serviceId: ctx.match[2] };
    return ctx.reply('Введите новую цену (целое число):');
  });

  bot.on('text', (ctx, next) => {
    if (!ctx.session.admin) return next();
    return adminOnly(ctx, async () => {
      const text = ctx.message.text.trim();

      if (ctx.session.admin === 'search') {
        const digits = text.replace(/\D/g, '');
        if (!/^\d{4}$/.test(digits)) return ctx.reply('Введите ровно 4 цифры.');
        const all = await q(db.from('bookings').select('id, phone')
          .not('phone', 'is', null).order('created_at', { ascending: false }).limit(1000));
        const matches = all.filter((item) =>
          String(item.phone).replace(/\D/g, '').endsWith(digits));
        ctx.session = {};
        if (!matches.length) return ctx.reply('Записей с таким номером не найдено.');
        await ctx.reply(`Найдено записей: ${matches.length}`);
        for (const item of matches.slice(0, 20)) {
          const b = await getBooking(item.id);
          if (b) await ctx.reply(adminCard(b), orderButtons(b));
        }
        if (matches.length > 20) await ctx.reply('Показаны первые 20 совпадений.');
        return;
      }

      if (ctx.session.admin === 'price') {
        const value = Number(text);
        if (!Number.isInteger(value) || value < 1 || value > 100000) {
          return ctx.reply('Нужно число от 1 до 100000.');
        }
        await q(db.from('services').update({ [ctx.session.field]: value })
          .eq('id', ctx.session.serviceId));
        ctx.session = {};
        return ctx.reply('Цена обновлена.');
      }

      const result = [];
      for (const line of text.split('\n').map((v) => v.trim()).filter(Boolean)) {
        const date = parseKyiv(line);
        if (!date || date <= new Date()) {
          result.push(`❌ ${line}: неверный формат или прошедшая дата`);
          continue;
        }
        const { error } = await db.from('availability_slots').insert({
          starts_at: date.toISOString(), status: 'available',
        });
        if (error?.code === '23505') result.push(`⚠️ ${line}: такое время уже есть`);
        else if (error) throw error;
        else result.push(`✅ ${line}`);
      }
      ctx.session = {};
      return ctx.reply(result.join('\n').slice(0, 4000));
    });
  });
}

module.exports = { register, orderButtons };
