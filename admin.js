
const { Markup } = require('telegraf');
const {
  db, q, fmt, parseKyiv, futureSlots, adminCard, card, getBooking,
} = require('./db');

const ADMIN_ID = String(process.env.ADMIN_ID);
const btn = Markup.button.callback;

async function adminOnly(ctx, next) {
  if (String(ctx.from?.id) === ADMIN_ID) return next();

  if (ctx.callbackQuery) return ctx.answerCbQuery('Нет доступа');
  return ctx.reply('Нет доступа');
}

function orderButtons(b) {
  const rows = [];

  const row = [];

  if (b.booking_status === 'pending') {
    row.push(btn('✅ Принять', `a:ok:${b.id}`));
  }

  if (b.booking_status !== 'rejected') {
    row.push(btn('❌ Отклонить', `a:no:${b.id}`));
  }

  if (row.length) rows.push(row);

  if (
    b.booking_status !== 'rejected' &&
    b.payment_method === 'uah' &&
    b.payment_status === 'unpaid'
  ) {
    rows.push([btn('💰 Отметить оплату', `a:paid:${b.id}`)]);
  }

  return Markup.inlineKeyboard(rows);
}

function register(bot) {
  bot.command('admin', adminOnly, (ctx) => {
    ctx.session = {};

    return ctx.reply(
      'Админ-панель',
      Markup.inlineKeyboard([
        [btn('📋 Все заказы', 'a:orders:0')],
        [btn('🗓 Календарь', 'a:cal:0'), btn('➕ Слоты', 'a:add')],
        [btn('💵 Цены', 'a:prices')],
      ])
    );
  });

  // Список заказов
  bot.action(/^a:orders:(\d+)$/, adminOnly, async (ctx) => {
    await ctx.answerCbQuery();

    const from = Number(ctx.match[1]);

    const list = await q(
      db.from('bookings')
        .select('id')
        .order('created_at', { ascending: false })
        .range(from, from + 4)
    );

    if (!list.length) return ctx.reply('Заказов больше нет.');

    for (const item of list) {
      const b = await getBooking(item.id);
      if (b) await ctx.reply(adminCard(b), orderButtons(b));
    }

    if (list.length === 5) {
      await ctx.reply(
        'Показать ещё?',
        Markup.inlineKeyboard([
          btn('Дальше ➡️', `a:orders:${from + 5}`),
        ])
      );
    }
  });

  // Принять, отклонить или отметить оплату
  bot.action(/^a:(ok|no|paid):([^:]+)$/, adminOnly, async (ctx) => {
    const [, action, id] = ctx.match;

    let query;

    if (action === 'ok') {
      query = db.from('bookings')
        .update({ booking_status: 'accepted' })
        .eq('id', id)
        .eq('booking_status', 'pending');
    } else if (action === 'no') {
      query = db.from('bookings')
        .update({ booking_status: 'rejected' })
        .eq('id', id)
        .neq('booking_status', 'rejected');
    } else {
      query = db.from('bookings')
        .update({ payment_status: 'paid' })
        .eq('id', id)
        .eq('payment_method', 'uah')
        .eq('payment_status', 'unpaid')
        .neq('booking_status', 'rejected');
    }

    const [updated] = await q(query.select());

    if (!updated) {
      return ctx.answerCbQuery('Заказ уже изменён');
    }

    let b = await getBooking(id);

    if (action === 'no') {
      if (b.payment_status === 'paid' && b.payment_method === 'stars') {
        if (!b.telegram_payment_charge_id) {
          await ctx.reply(`Не найден Charge ID для возврата Stars по заказу №${b.id}.`);
        } else {
          try {
            await ctx.telegram.callApi('refundStarPayment', {
              user_id: b.telegram_user_id,
              telegram_payment_charge_id: b.telegram_payment_charge_id,
            });

            await q(
              db.from('bookings')
                .update({ payment_status: 'refunded' })
                .eq('id', b.id)
            );
          } catch (e) {
            console.error('Ошибка возврата Stars:', e.message);
            await ctx.reply(`Не удалось вернуть Stars по заказу №${b.id}.`);
          }
        }
      } else if (b.payment_status === 'paid' && b.payment_method === 'uah') {
        await ctx.reply(`Заказ №${b.id} был оплачен гривнами. Деньги нужно вернуть вручную.`);
      }

      await q(
        db.from('availability_slots')
          .update({ status: 'available' })
          .eq('id', b.slot_id)
      );

      b = await getBooking(id);
    }

    await ctx.answerCbQuery('Готово');

    await ctx.editMessageText(adminCard(b), orderButtons(b))
      .catch(() => {});

    await ctx.telegram.sendMessage(
      b.telegram_user_id,
      `Обновление по вашей записи:\n\n${card(b)}`
    ).catch((e) => console.error(e.message));
  });

  // Календарь
  bot.action(/^a:cal:(\d+)$/, adminOnly, async (ctx) => {
    await ctx.answerCbQuery();

    const from = Number(ctx.match[1]);
    const slots = await futureSlots();

    if (!slots.length) return ctx.reply('Будущих слотов нет.');

    const rows = slots.slice(from, from + 20).map((s) => [
      s.busy
        ? btn(`🔒 ${fmt(s.starts_at)}`, 'a:busy')
        : btn(`🗑 ${fmt(s.starts_at)}`, `a:del:${s.id}`),
    ]);

    if (slots.length > from + 20) {
      rows.push([btn('Дальше ➡️', `a:cal:${from + 20}`)]);
    }

    return ctx.reply(
      '🔒 занято, 🗑 нажмите, чтобы удалить свободный слот',
      Markup.inlineKeyboard(rows)
    );
  });

  bot.action('a:busy', adminOnly, (ctx) =>
    ctx.answerCbQuery('Сначала отклоните заказ')
  );

  // Удаление свободного слота
  bot.action(/^a:del:([^:]+)$/, adminOnly, async (ctx) => {
    const { data, error } = await db.from('availability_slots')
      .delete()
      .eq('id', ctx.match[1])
      .eq('status', 'available')
      .select();

    if (error) throw error;

    return ctx.answerCbQuery(
      data.length ? 'Слот удалён' : 'Слот уже занят или удалён'
    );
  });

  // Добавление слотов
  bot.action('a:add', adminOnly, async (ctx) => {
    await ctx.answerCbQuery();

    ctx.session = { admin: 'slots' };

    return ctx.reply(
      'Отправьте дату и время по Киеву, по одному на строку:\n\n' +
      '2027-01-15 18:00\n' +
      '2027-01-15 19:00'
    );
  });

  // Управление ценами
  bot.action('a:prices', adminOnly, async (ctx) => {
    await ctx.answerCbQuery();

    const services = await q(
      db.from('services').select('*').order('name')
    );

    for (const s of services) {
      await ctx.reply(
        `${s.name}: ${s.price_uah} грн / ${s.price_stars} ⭐`,
        Markup.inlineKeyboard([
          [btn('Цена в грн', `a:price:price_uah:${s.id}`)],
          [btn('Цена в ⭐', `a:price:price_stars:${s.id}`)],
        ])
      );
    }
  });

  bot.action(
    /^a:price:(price_uah|price_stars):([^:]+)$/,
    adminOnly,
    async (ctx) => {
      await ctx.answerCbQuery();

      ctx.session = {
        admin: 'price',
        field: ctx.match[1],
        serviceId: ctx.match[2],
      };

      return ctx.reply('Введите новую цену (целое число):');
    }
  );

  // Ввод цены или дат
  bot.on('text', (ctx, next) => {
    if (!ctx.session.admin) return next();

    return adminOnly(ctx, async () => {
      const text = ctx.message.text.trim();

      if (ctx.session.admin === 'price') {
        const value = Number(text);

        if (!Number.isInteger(value) || value < 1 || value > 100000) {
          return ctx.reply('Нужно число от 1 до 100000.');
        }

        await q(
          db.from('services')
            .update({ [ctx.session.field]: value })
            .eq('id', ctx.session.serviceId)
        );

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
          starts_at: date.toISOString(),
          status: 'available',
        });

        if (error?.code === '23505') {
          result.push(`⚠️ ${line}: такое время уже есть`);
        } else if (error) {
          throw error;
        } else {
          result.push(`✅ ${line}`);
        }
      }

      ctx.session = {};
      return ctx.reply(result.join('\n').slice(0, 4000));
    });
  });
}

module.exports = { register, orderButtons };
