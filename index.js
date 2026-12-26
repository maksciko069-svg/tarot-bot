
const { Telegraf, Markup, session } = require('telegraf');
const {
  db, q, fmt, futureSlots, card, adminCard, getBooking,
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

bot.command('cancel', (ctx) => home(ctx, 'Запись отменена.'));

bot.command('support', async (ctx) => {
  const text = ctx.message.text.replace(/^\/support(@\w+)?\s*/, '');
  if (!text) return ctx.reply('Напишите: /support ваш вопрос');

  await ctx.telegram.sendMessage(
    ADMIN_ID,
    `Вопрос от ${ctx.from.id}:\n${text.slice(0, 3000)}`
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
        btn(`${s.name} — ${s.price_uah} грн / ${s.price_stars} ⭐`, `s:${s.id}`),
      ])
    )
  );
});

// Мои записи
bot.hears('📋 Мои записи', async (ctx) => {
  ctx.session = {};

  const list = await q(
    db.from('bookings')
      .select('id')
      .eq('telegram_user_id', ctx.from.id)
      .order('created_at', { ascending: false })
      .limit(10)
  );

  if (!list.length) return ctx.reply('У вас пока нет записей.', menu);

  for (const item of list) {
    const b = await getBooking(item.id);
    if (b) await ctx.reply(card(b));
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

// Админ-панель
admin.register(bot);

// Переход к вводу контакта
async function askPayment(ctx) {
  const state = ctx.session;

  const service = await q(
    db.from('services')
      .select('*')
      .eq('id', state.serviceId)
      .single()
  );

  state.step = 'confirm';

  return ctx.reply(
    `Услуга: ${service.name}\nВыберите предпочтительный способ оплаты:`,
    Markup.inlineKeyboard([
      [btn('⭐ 15 Telegram Stars', 'c:stars')],
      [btn('💵 20 грн', 'c:' + 'uah')],
    ])
  );
}

// Имя и контакт клиента
bot.on('text', async (ctx) => {
  const state = ctx.session;
  const value = ctx.message.text.trim();

  if (state.step === 'name') {
    if (value.length < 2 || value.length > 50) {
      return ctx.reply('Имя: от 2 до 50 символов.');
    }

    state.name = value;
    state.step = 'contact';

    return ctx.reply(
      'Укажите номер телефона или Telegram username.\n\n' +
      'Например: +380XXXXXXXXX или @username.\n' +
      'Можно также поделиться контактом кнопкой ниже.',
      Markup.keyboard([
        [Markup.button.contactRequest('📱 Поделиться контактом')],
      ]).resize().oneTime()
    );
  }

  if (state.step === 'contact') {
    const phone = value.replace(/[\s()-]/g, '');
    const digits = phone.replace(/\D/g, '');

    if (/^@?[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(value)) {
      state.telegramUsername = value.startsWith('@')
        ? value.slice(1)
        : value;

      state.phone = null;
    } else if (/^\+?\d[\d\s()-]*$/.test(value) &&
               digits.length >= 7 && digits.length <= 15) {
      state.phone = value;
      state.telegramUsername = ctx.from.username || null;
    } else {
      return ctx.reply(
        'Введите корректный номер телефона или Telegram username, например @username.'
      );
    }

    return askPayment(ctx);
  }

  return ctx.reply('Воспользуйтесь меню. Отмена: /cancel', menu);
});

// Если клиент поделился контактом кнопкой
bot.on('contact', async (ctx) => {
  if (ctx.session.step !== 'contact') return;

  const contact = ctx.message.contact;

  if (contact.user_id !== ctx.from.id) {
    return ctx.reply('Отправьте именно свой контакт.');
  }

  ctx.session.phone = contact.phone_number;
  ctx.session.telegramUsername = ctx.from.username || null;

  return askPayment(ctx);
});

// Создание заявки
bot.action(/^c:(uah|stars)$/, async (ctx) => {
  await ctx.answerCbQuery();

  const state = ctx.session;
  if (state.step !== 'confirm') return;

  const method = ctx.match[1];

  const service = await q(
    db.from('services')
      .select('*')
      .eq('id', state.serviceId)
      .single()
  );

  // Проверяем, свободен ли слот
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
    ctx.session = {};
    return home(ctx, 'Это время уже заняли. Начните запись заново.');
  }

  const { data: b, error } = await db
    .from('bookings')
    .insert({
      telegram_user_id: ctx.from.id,
      telegram_username: state.telegramUsername || null,
      client_name: state.name,
      phone: state.phone || null,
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

    throw error;
  }

  ctx.session = {};

  const fullBooking = await getBooking(b.id);

  await ctx.reply(
    `Заявка отправлена!\n\n${card(fullBooking)}\n\n` +
    'Администратор свяжется с вами для подтверждения записи и оплаты.',
    menu
  );

  await ctx.telegram.sendMessage(
    ADMIN_ID,
    `🆕 Новая заявка!\n\n${adminCard(fullBooking)}`,
    admin.orderButtons(fullBooking)
  ).catch((e) => console.error(e.message));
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
