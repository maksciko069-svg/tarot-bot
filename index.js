const { Telegraf, Markup, session } = require('telegraf');
const { db, q, fmt, futureSlots, card, adminCard, getBooking } = require('./db');
const admin = require('./admin');

const bot = new Telegraf(process.env.BOT_TOKEN);
const ADMIN_ID = String(process.env.ADMIN_ID);
const btn = Markup.button.callback;

const menu = Markup.keyboard([['📝 Записаться', '📋 Мои записи']]).resize();

bot.use((ctx, next) =>
  ctx.chat && ctx.chat.type !== 'private' ? undefined : next()
);
bot.use(session({ defaultSession: () => ({}) }));

const home = (ctx, text) => {
  ctx.session = {};
  return ctx.reply(text, menu);
};

function normalizePhone(value) {
  const digits = String(value).trim().replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return `+${digits}`;
}

function validTelegramUsername(value) {
  return /^@?[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(value);
}

bot.start((ctx) => home(ctx, '🔮 Добро пожаловать! Выберите действие:'));
bot.command('cancel', (ctx) => home(ctx, 'Запись отменена.'));

bot.command('support', async (ctx) => {
  const text = ctx.message.text.replace(/^\/support(@\w+)?\s*/, '');
  if (!text) return ctx.reply('Напишите: /support ваш вопрос');
  await ctx.telegram.sendMessage(ADMIN_ID,
    `Вопрос от ${ctx.from.id}:\n${text.slice(0, 3000)}`);
  return ctx.reply('Сообщение отправлено.');
});

bot.hears('📝 Записаться', async (ctx) => {
  ctx.session = {};
  const services = await q(db.from('services').select('*')
    .eq('active', true).order('name'));
  if (!services.length) return ctx.reply('Услуг пока нет.');
  return ctx.reply('Выберите услугу:', Markup.inlineKeyboard(
    services.map((s) => [
      btn(`${s.name} — ${s.price_uah} грн / ${s.price_stars} ⭐`, `s:${s.id}`),
    ])
  ));
});

bot.hears('📋 Мои записи', async (ctx) => {
  ctx.session = {};
  const list = await q(db.from('bookings').select('id')
    .eq('telegram_user_id', ctx.from.id)
    .order('created_at', { ascending: false }).limit(10));
  if (!list.length) return ctx.reply('У вас пока нет записей.', menu);
  for (const item of list) {
    const b = await getBooking(item.id);
    if (b) await ctx.reply(card(b));
  }
});

bot.action(/^s:([^:]+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  ctx.session = { serviceId: ctx.match[1] };
  const slots = (await futureSlots()).filter((s) => !s.busy);
  const dates = [...new Set(slots.map((s) => fmt(s.starts_at).slice(0, 10)))];
  if (!dates.length) return ctx.reply('Свободных дат пока нет.');
  return ctx.reply('Выберите дату:', Markup.inlineKeyboard(
    dates.slice(0, 30).map((d) => [btn(d, `d:${d}`)])
  ));
});

bot.action(/^d:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  await ctx.answerCbQuery();
  const slots = (await futureSlots()).filter(
    (s) => !s.busy && fmt(s.starts_at).startsWith(ctx.match[1])
  );
  if (!slots.length) return ctx.reply('На эту дату мест не осталось.');
  return ctx.reply('Выберите время (Киев):', Markup.inlineKeyboard(
    slots.map((s) => [btn(fmt(s.starts_at).slice(11), `t:${s.id}`)])
  ));
});

bot.action(/^t:([^:]+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  if (!ctx.session.serviceId) return home(ctx, 'Начните запись заново.');
  ctx.session.slotId = ctx.match[1];
  ctx.session.step = 'name';
  return ctx.reply('Как вас зовут?', Markup.removeKeyboard());
});

admin.register(bot);

async function askPayment(ctx) {
  const state = ctx.session;
  const service = await q(db.from('services').select('*')
    .eq('id', state.serviceId).single());
  state.step = 'confirm';
  return ctx.reply(
    `Услуга: ${service.name}\nВыберите способ оплаты:`,
    Markup.inlineKeyboard([
      [btn('⭐ Telegram Stars', 'c:stars')],
      [btn('💵 Гривны (доступно только в Украине)', 'c:uah')],
    ])
  );
}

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
      'Укажите номер телефона в международном формате или Telegram username.\n\n' +
      'Например: +380XXXXXXXXX, +48XXXXXXXXX или @username.\n' +
      'Можно также поделиться своим контактом кнопкой ниже.',
      Markup.keyboard([[Markup.button.contactRequest('📱 Поделиться контактом')]])
        .resize().oneTime()
    );
  }

  if (state.step === 'contact') {
    if (validTelegramUsername(value)) {
      state.telegramUsername = value.startsWith('@') ? value.slice(1) : value;
      state.phone = null;
    } else {
      const phone = normalizePhone(value);
      if (!phone) {
        return ctx.reply(
          'Введите номер с кодом страны (от 7 до 15 цифр), например +380XXXXXXXXX или +48XXXXXXXXX, либо Telegram username вида @username.'
        );
      }
      state.phone = phone;
      state.telegramUsername = ctx.from.username || null;
    }
    return askPayment(ctx);
  }

  return ctx.reply('Воспользуйтесь меню. Отмена: /cancel', menu);
});

bot.on('contact', async (ctx) => {
  if (ctx.session.step !== 'contact') return;
  const contact = ctx.message.contact;
  if (contact.user_id !== ctx.from.id) return ctx.reply('Отправьте именно свой контакт.');
  const phone = normalizePhone(contact.phone_number);
  if (!phone) return ctx.reply('Не удалось распознать номер. Введите его вручную с кодом страны.');
  ctx.session.phone = phone;
  ctx.session.telegramUsername = ctx.from.username || null;
  return askPayment(ctx);
});

bot.action(/^c:(uah|stars)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const state = ctx.session;
  if (state.step !== 'confirm') return;
  const method = ctx.match[1];

  const service = await q(db.from('services').select('*')
    .eq('id', state.serviceId).single());

  const { data: slot, error: slotError } = await db.from('availability_slots')
    .update({ status: 'booked' })
    .eq('id', state.slotId).eq('status', 'available')
    .gt('starts_at', new Date().toISOString()).select().maybeSingle();

  if (slotError) throw slotError;
  if (!slot) {
    ctx.session = {};
    return home(ctx, 'Это время уже заняли. Начните запись заново.');
  }

  const { data: b, error } = await db.from('bookings').insert({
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
  }).select().single();

  if (error) {
    await db.from('availability_slots').update({ status: 'available' }).eq('id', slot.id);
    throw error;
  }

  ctx.session = {};
  const fullBooking = await getBooking(b.id);
  const dateTime = fullBooking.availability_slots?.starts_at
    ? fmt(fullBooking.availability_slots.starts_at) : 'время уточняется';
  const [date, time] = dateTime.split(' ');

  await ctx.reply(`Запись отправлена!\n\n${card(fullBooking)}`, menu);
  await ctx.reply(
    `Ваша запись отправлена!\n\n` +
    `Таролог свяжется с вами ${date} в ${time}, чтобы обсудить детали и оплату.\n\n` +
    `После оплаты будет проведён расклад.\n\n` +
    `Примечание: расклад Таро носит прогнозный характер и не гарантирует точного исполнения предсказанного.`
  );

  await ctx.telegram.sendMessage(
    ADMIN_ID, `🆕 Новая запись!\n\n${adminCard(fullBooking)}`,
    admin.orderButtons(fullBooking)
  ).catch((e) => console.error(e.message));
});

bot.catch((err, ctx) => {
  console.error('Ошибка:', err.message);
  return ctx.reply('Произошла ошибка. Попробуйте ещё раз: /start').catch(() => {});
});

bot.launch().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
