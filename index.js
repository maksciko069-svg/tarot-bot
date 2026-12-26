
const { Telegraf, Markup, session } = require('telegraf');
const {
  db, q, fmt, futureSlots, card, adminCard, money, getBooking,
} = require('./db');
const admin = require('./admin');

const bot = new Telegraf(process.env.BOT_TOKEN);
const ADMIN_ID = String(process.env.ADMIN_ID);
const btn = Markup.button.callback;

const menu = Markup.keyboard([
  ['📝 Записаться', '📋 Мои записи'],
]).resize();

bot.use((ctx, next) =>
  ctx.chat && ctx.chat.type !== 'private' ? undefined : next()
);
bot.use(session({ defaultSession: () => ({}) }));

const home = (ctx, text) => {
  ctx.session = {};
  return ctx.reply(text, menu);
};

bot.start((ctx) => home(ctx, '🔮 Добро пожаловать! Выберите действие:'));

bot.command('cancel', (ctx) => home(ctx, 'Отменено.'));

bot.command('terms', (ctx) =>
  ctx.reply('Расклады носят развлекательный характер. Если заказ отклонён, оплата возвращается.')
);

bot.command('paysupport', (ctx) =>
  ctx.reply('По вопросам оплаты напишите: /support ваш вопрос')
);

bot.command('support', async (ctx) => {
  const text = ctx.message.text.replace(/^\/support(@\w+)?\s*/, '');
  if (!text) return ctx.reply('Напишите: /support ваш вопрос');

  await ctx.telegram.sendMessage(
    ADMIN_ID,
    `Вопрос от ${ctx.from.id} @${ctx.from.username || '-'}:\n${text.slice(0, 3000)}`
  );

  return ctx.reply('Сообщение отправлено.');
});

// Выбор услуги
bot.hears('📝 Записаться', async (ctx) => {
  ctx.session = {};

  const services = await q(
    db.from('services')
      .select('*')
      .eq('active', true)
      .order('name')
  );

  if (!services.length) return ctx.reply('Услуг пока нет.');

  return ctx.reply(
    'Выберите услугу:',
    Markup.inlineKeyboard(
      services.map((s) => [
        btn(`${s.name}: ${s.price_uah} грн / ${s.price_stars} ⭐`, `s:${s.id}`),
      ])
    )
  );
});

// Мои записи
bot.hears('📋 Мои записи', async (ctx) => {
  ctx.session = {};

  const list = await q(
    db.from('bookings')
      .select('id, payment_status, booking_status')
      .eq('telegram_user_id', ctx.from.id)
      .order('created_at', { ascending: false })
      .limit(10)
  );

  if (!list.length) return ctx.reply('У вас пока нет записей.', menu);

  for (const item of list) {
    const b = await getBooking(item.id);
    if (!b) continue;

    const canPay =
      b.booking_status !== 'rejected' &&
      b.payment_status === 'unpaid';

    await ctx.reply(
      card(b),
      canPay
        ? Markup.inlineKeyboard([btn('💳 Оплатить', `pay:${b.id}`)])
        : undefined
    );
  }
});

// Выбор услуги
bot.action(/^s:([^:]+)$/, async (ctx) => {
  await ctx.answerCbQuery();

  ctx.session = { serviceId: ctx.match[1] };

  const slots = (await futureSlots()).filter((s) => !s.busy);
  const dates = [...new Set(slots.map((s) => fmt(s.starts_at).slice(0, 10)))];

  if (!dates.length) return ctx.reply('Свободных дат пока нет.');

  return ctx.reply(
    'Выберите дату:',
    Markup.inlineKeyboard(
      dates.slice(0, 30).map((d) => [btn(d, `d:${d}`)])
    )
  );
});

// Выбор даты
bot.action(/^d:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  await ctx.answerCbQuery();

  const slots = (await futureSlots()).filter(
    (s) => !s.busy && fmt(s.starts_at).startsWith(ctx.match[1])
  );

  if (!slots.length) return ctx.reply('На эту дату мест не осталось.');

  return ctx.reply(
    'Выберите время (Киев):',
    Markup.inlineKeyboard(
      slots.map((s) => [
        btn(fmt(s.starts_at).slice(11), `t:${s.id}`),
      ])
    )
  );
});

// Выбор времени
bot.action(/^t:([^:]+)$/, async (ctx) => {
  await ctx.answerCbQuery();

  if (!ctx.session.serviceId) {
    return home(ctx, 'Начните запись заново.');
  }

  ctx.session.slotId = ctx.match[1];
  ctx.session.step = 'name';

  return ctx.reply('Как вас зовут?', Markup.removeKeyboard());
});

// Админ-обработчики
admin.register(bot);

// Имя клиента
bot.on('text', (ctx) => {
  if (ctx.session.step !== 'name') {
    return ctx.reply('Воспользуйтесь меню. Отмена: /cancel', menu);
  }

  const name = ctx.message.text.trim();

  if (name.length < 2 || name.length > 50) {
    return ctx.reply('Имя: от 2 до 50 символов.');
  }

  ctx.session.name = name;
  ctx.session.step = 'contact';

  return ctx.reply(
    'Отправьте свой контакт кнопкой ниже.',
    Markup.keyboard([
      [Markup.button.contactRequest('📱 Поделиться контактом')],
    ]).resize().oneTime()
  );
});

// Контакт клиента
bot.on('contact', async (ctx) => {
  if (ctx.session.step !== 'contact') return;

  const contact = ctx.message.contact;

  if (contact.user_id !== ctx.from.id) {
    return ctx.reply('Отправьте именно свой контакт.');
  }

  ctx.session.phone = contact.phone_number;
  ctx.session.step = 'confirm';

  const service = await q(
    db.from('services')
      .select('*')
      .eq('id', ctx.session.serviceId)
      .single()
  );

  await ctx.reply('Контакт получен.', menu);

  return ctx.reply(
    `Подтвердите заказ: ${service.name}.\nВыберите способ оплаты:`,
    Markup.inlineKeyboard([
      [
        btn(`${service.price_uah} грн`, 'c: uah'.replace(' ', '')),
        btn(`${service.price_stars} ⭐`, 'c:stars'),
      ],
    ])
  );
});

// Отправка счёта или реквизитов
async function requestPayment(ctx, booking) {
  const b = await getBooking(booking.id);
  if (!b) return ctx.reply('Запись не найдена.');

  if (b.payment_method === 'uah') {
    return ctx.reply(
      `К оплате ${money(b)}.\n` +
      `${process.env.PAYMENT_DETAILS || 'Реквизиты пришлёт администратор.'}\n` +
      `Комментарий к платежу: заказ №${b.id}`
    );
  }

  return ctx.replyWithInvoice({
    title: `Расклад Таро №${b.id}`,
    description: `Запись на ${fmt(b.availability_slots.starts_at)}`,
    payload: String(b.id),
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: 'Расклад', amount: b.amount }],
  });
}

// Создание записи
bot.action(/^c:(uah|stars)$/, async (ctx) => {
  await ctx.answerCbQuery();

  const state = ctx.session;
  if (state.step !== 'confirm') return;

  ctx.session = {};

  const active = await q(
    db.from('bookings')
      .select('id, availability_slots!inner(starts_at)')
      .eq('telegram_user_id', ctx.from.id)
      .neq('booking_status', 'rejected')
      .gt('availability_slots.starts_at', new Date().toISOString())
  );

  if (active.length >= 3) {
    return ctx.reply('Можно иметь не более 3 активных записей.', menu);
  }

  const service = await q(
    db.from('services')
      .select('*')
      .eq('id', state.serviceId)
      .single()
  );

  // Бронируем слот только если он ещё свободен
  const { data: slot, error: slotError } = await db
    .from('availability_slots')
    .update({ status: 'booked' })
    .eq('id', state.slotId)
    .eq('status', 'available')
    .gt('starts_at', new Date().toISOString())
    .select()
    .maybeSingle();

  if (slotError) throw slotError;

  if (!slot) {
    return ctx.reply('Это время уже заняли. Выберите другое.', menu);
  }

  const method = ctx.match[1];

  const { data: b, error } = await db
    .from('bookings')
    .insert({
      telegram_user_id: ctx.from.id,
      telegram_username: ctx.from.username || null,
      client_name: state.name,
      phone: state.phone,
      service_id: service.id,
      slot_id: slot.id,
      payment_method: method,
      amount: method === 'uah' ? service.price_uah : service.price_stars,
      payment_status: 'unpaid',
      booking_status: 'pending',
    })
    .select()
    .single();

  if (error) {
    await db.from('availability_slots')
      .update({ status: 'available' })
      .eq('id', slot.id);

    if (error.code === '23505') {
      return ctx.reply('Это время только что заняли.', menu);
    }

    throw error;
  }

  const fullBooking = await getBooking(b.id);

  await ctx.reply(`Заказ создан!\n\n${card(fullBooking)}`, menu);

  await ctx.telegram.sendMessage(
    ADMIN_ID,
    `🆕 ${adminCard(fullBooking)}`,
    admin.orderButtons(fullBooking)
  ).catch((e) => console.error(e.message));

  return requestPayment(ctx, fullBooking);
});

// Проверка принадлежности записи клиенту
async function ownBooking(id, userId) {
  return q(
    db.from('bookings')
      .select('id')
      .eq('id', id)
      .eq('telegram_user_id', userId)
      .maybeSingle()
  );
}

// Повторная оплата
bot.action(/^pay:([^:]+)$/, async (ctx) => {
  await ctx.answerCbQuery();

  const own = await ownBooking(ctx.match[1], ctx.from.id);
  if (!own) return ctx.reply('Запись не найдена.');

  const b = await getBooking(own.id);

  if (
    !b ||
    b.booking_status === 'rejected' ||
    b.payment_status !== 'unpaid'
  ) {
    return ctx.reply('Оплата недоступна.');
  }

  return requestPayment(ctx, b);
});

// Проверка оплаты Stars перед списанием
bot.on('pre_checkout_query', async (ctx) => {
  const p = ctx.preCheckoutQuery;

  const own = await ownBooking(p.invoice_payload, ctx.from.id);
  const b = own ? await getBooking(own.id) : null;

  const ok =
    !!b &&
    b.booking_status !== 'rejected' &&
    b.payment_status === 'unpaid' &&
    b.payment_method === 'stars' &&
    p.currency === 'XTR' &&
    p.total_amount === b.amount;

  return ctx.answerPreCheckoutQuery(
    ok,
    ok ? undefined : 'Этот счёт больше не действует'
  );
});

// Успешная оплата Stars
bot.on('successful_payment', async (ctx) => {
  const pay = ctx.message.successful_payment;

  const own = await ownBooking(pay.invoice_payload, ctx.from.id);
  const b = own ? await getBooking(own.id) : null;

  if (
    !b ||
    b.booking_status === 'rejected' ||
    b.payment_status !== 'unpaid' ||
    b.payment_method !== 'stars' ||
    b.amount !== pay.total_amount
  ) {
    await ctx.telegram.callApi('refundStarPayment', {
      user_id: ctx.from.id,
      telegram_payment_charge_id: pay.telegram_payment_charge_id,
    });

    return ctx.reply('Заказ недоступен. Stars возвращены.');
  }

  const { data: updated, error } = await db
    .from('bookings')
    .update({
      payment_status: 'paid',
      telegram_payment_charge_id: pay.telegram_payment_charge_id,
    })
    .eq('id', b.id)
    .eq('payment_status', 'unpaid')
    .neq('booking_status', 'rejected')
    .select()
    .maybeSingle();

  if (error) throw error;

  if (!updated) {
    await ctx.telegram.callApi('refundStarPayment', {
      user_id: ctx.from.id,
      telegram_payment_charge_id: pay.telegram_payment_charge_id,
    });

    return ctx.reply('Заказ уже изменён. Stars возвращены.');
  }

  const fullBooking = await getBooking(b.id);

  await ctx.reply('Оплата получена ⭐', menu);

  await ctx.telegram.sendMessage(
    ADMIN_ID,
    `💰 ${adminCard(fullBooking)}`,
    admin.orderButtons(fullBooking)
  );
});

bot.catch((err, ctx) => {
  console.error('Ошибка:', err.message);
  return ctx.reply('Произошла ошибка. Попробуйте ещё раз: /start')
    .catch(() => {});
});

bot.launch().catch((e) => {
  console.error(e.message);
  process.exit(1);
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
