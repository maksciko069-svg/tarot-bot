const { Telegraf, Markup, session } = require('telegraf');
const { db, q, fmt, futureSlots, card, adminCard, getBooking } = require('./db');
const admin = require('./admin');

const bot = new Telegraf(process.env.BOT_TOKEN);
const ADMIN_ID = String(process.env.ADMIN_ID);
const btn = Markup.button.callback;
const menu = Markup.keyboard([
  ['📝 Записаться', '📋 Мои записи'],
  ['💬 Поддержка'],
]).resize();

bot.use((ctx, next) => ctx.chat && ctx.chat.type !== 'private' ? undefined : next());
bot.use(session({ defaultSession: () => ({}) }));

function keyboard(rows) { return Markup.inlineKeyboard(rows); }

async function show(ctx, text, markup) {
  const extra = markup || {};
  if (ctx.callbackQuery?.message) {
    try {
      return await ctx.editMessageText(text, extra);
    } catch (error) {
      if (!String(error.description || error.message).includes('message is not modified')) {
        return ctx.reply(text, extra);
      }
      return;
    }
  }
  return ctx.reply(text, extra);
}

async function home(ctx, text = '🔮 Добро пожаловать! Выберите действие:') {
  ctx.session = {};
  if (ctx.callbackQuery?.message) {
    await show(ctx, text, keyboard([[btn('📝 Записаться', 'home:book')], [btn('📋 Мои записи', 'home:bookings')], [btn('💬 Поддержка', 'home:support')]]));
    return;
  }
  return ctx.reply(text, menu);
}

function normalizePhone(value) {
  const digits = String(value).trim().replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return `+${digits}`;
}
function validTelegramUsername(value) {
  return /^@?[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(value);
}
function monthKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}
function parseMonth(value) {
  const [y, m] = value.split('-').map(Number);
  return new Date(y, m - 1, 1);
}
function availableByDate(slots) {
  const map = new Map();
  for (const slot of slots.filter((s) => !s.busy)) {
    const date = fmt(slot.starts_at).slice(0, 10);
    if (!map.has(date)) map.set(date, []);
    map.get(date).push(slot);
  }
  return map;
}
function calendarMarkup(month, dates) {
  const first = new Date(`${month}-01T12:00:00`);
  const year = first.getFullYear();
  const mon = first.getMonth();
  const startOffset = (new Date(year, mon, 1).getDay() + 6) % 7;
  const days = new Date(year, mon + 1, 0).getDate();
  const rows = [[
    btn('Пн', 'noop'), btn('Вт', 'noop'), btn('Ср', 'noop'), btn('Чт', 'noop'),
    btn('Пт', 'noop'), btn('Сб', 'noop'), btn('Вс', 'noop'),
  ]];
  let row = [];
  for (let i = 0; i < startOffset; i++) row.push(btn('·', 'noop'));
  for (let day = 1; day <= days; day++) {
    const date = `${month}-${String(day).padStart(2, '0')}`;
    row.push(dates.has(date) ? btn(`🟢 ${day}`, `d:${date}`) : btn(String(day), 'noop'));
    if (row.length === 7) { rows.push(row); row = []; }
  }
  if (row.length) {
    while (row.length < 7) row.push(btn('·', 'noop'));
    rows.push(row);
  }
  const previous = new Date(year, mon - 1, 1);
  const next = new Date(year, mon + 1, 1);
  rows.push([btn('◀️', `m:${monthKey(previous)}`), btn('Сегодня', 'm:current'), btn('▶️', `m:${monthKey(next)}`)]);
  rows.push([btn('⬅️ К услугам', 'back:services')]);
  return keyboard(rows);
}

async function renderCalendar(ctx, month) {
  const slots = await futureSlots();
  const dates = availableByDate(slots);
  if (!dates.size) {
    return show(ctx,
      'Сейчас нет доступного времени для записи. Попробуйте проверить расписание позже.',
      keyboard([[btn('🔄 Проверить ещё раз', 'calendar:refresh')], [btn('⬅️ К услугам', 'back:services')]])
    );
  }
  const chosenMonth = month || monthKey(new Date());
  const titleDate = parseMonth(chosenMonth);
  const monthName = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'Europe/Kyiv' }).format(titleDate);
  const monthHasSlots = [...dates.keys()].some((d) => d.startsWith(chosenMonth));
  const nearest = [...dates.keys()].sort()[0];
  const note = monthHasSlots ? '' : '\nВ этом месяце свободных дат нет. Перейдите к следующему месяцу.';
  const rows = calendarMarkup(chosenMonth, dates);
  const rowsWithNearest = rows.reply_markup.inline_keyboard;
  rowsWithNearest.unshift([btn(`Ближайшая свободная дата: ${nearest}`, `d:${nearest}`)]);
  return show(ctx, `Выберите свободную дату\n${monthName}${note}\n🟢 — есть свободное время`, Markup.inlineKeyboard(rowsWithNearest));
}

async function startBooking(ctx) {
  ctx.session = {};
  const services = await q(db.from('services').select('*').eq('active', true).order('name'));
  if (!services.length) return show(ctx, 'Услуг пока нет.', keyboard([[btn('В меню', 'home:menu')]]));
  ctx.session.flow = 'booking';
  return show(ctx, 'Выберите услугу:', keyboard([
    ...services.map((s) => [btn(`${s.name} — ${s.price_uah} грн / ${s.price_stars} ⭐`, `s:${s.id}`)]),
    [btn('⬅️ В меню', 'home:menu')],
  ]));
}

async function askPayment(ctx) {
  const state = ctx.session;
  const service = await q(db.from('services').select('*').eq('id', state.serviceId).single());
  state.service = { id: service.id, name: service.name, price_uah: service.price_uah, price_stars: service.price_stars };
  state.step = 'payment';
  return show(ctx, `Услуга: ${service.name}\nВыберите способ оплаты:`, keyboard([
    [btn('⭐ Telegram Stars', 'pay:stars')],
    [btn('💵 Гривны (доступно только в Украине)', 'pay:uah')],
    [btn('⬅️ Назад', 'back:contact')],
  ]));
}

async function showReview(ctx) {
  const state = ctx.session;
  const slots = await futureSlots();
  const slot = slots.find((s) => s.id === state.slotId && !s.busy);
  if (!slot) {
    await ctx.answerCbQuery('Это время уже заняли');
    return renderCalendar(ctx, state.month || monthKey(new Date()));
  }
  state.step = 'review';
  const contact = state.phone || `@${state.telegramUsername}`;
  return show(ctx,
    `Проверьте данные перед отправкой записи:\n\nУслуга: ${state.service.name}\nДата и время: ${fmt(slot.starts_at)} (Киев)\nИмя: ${state.name}\nКонтакт: ${contact}\nОплата: ${state.paymentMethod === 'stars' ? 'Telegram Stars' : 'Гривны'}\nСтоимость: ${state.paymentMethod === 'stars' ? `${state.service.price_stars} ⭐` : `${state.service.price_uah} грн`}`,
    keyboard([[btn('✅ Подтвердить запись', 'booking:submit')], [btn('⬅️ Изменить способ оплаты', 'back:payment')], [btn('❌ Отменить', 'home:menu')]])
  );
}

bot.start((ctx) => home(ctx));
bot.command('cancel', (ctx) => home(ctx, 'Запись отменена.'));
bot.command('support', (ctx) => {
  ctx.session = { step: 'support' };
  return ctx.reply('Напишите сообщение для поддержки. Оно будет отправлено администратору. Для отмены нажмите /cancel.');
});

bot.hears('📝 Записаться', startBooking);
bot.hears('📋 Мои записи', async (ctx) => {
  ctx.session = {};
  const list = await q(db.from('bookings').select('id').eq('telegram_user_id', ctx.from.id).order('created_at', { ascending: false }).limit(10));
  if (!list.length) return ctx.reply('У вас пока нет записей.', menu);
  const cards = [];
  for (const item of list) { const b = await getBooking(item.id); if (b) cards.push(card(b)); }
  return ctx.reply(cards.join('\n\n──────────\n\n'), menu);
});
bot.hears('💬 Поддержка', (ctx) => {
  ctx.session = { step: 'support' };
  return ctx.reply('Напишите сообщение для поддержки. Оно будет отправлено администратору. Для отмены нажмите /cancel.', Markup.forceReply());
});

bot.action('noop', (ctx) => ctx.answerCbQuery());
bot.action('home:menu', async (ctx) => { await ctx.answerCbQuery(); return home(ctx); });
bot.action('home:book', async (ctx) => { await ctx.answerCbQuery(); return startBooking(ctx); });
bot.action('home:bookings', async (ctx) => {
  await ctx.answerCbQuery();
  const list = await q(db.from('bookings').select('id').eq('telegram_user_id', ctx.from.id).order('created_at', { ascending: false }).limit(10));
  if (!list.length) return show(ctx, 'У вас пока нет записей.', keyboard([[btn('В меню', 'home:menu')]]));
  const cards = [];
  for (const item of list) { const b = await getBooking(item.id); if (b) cards.push(card(b)); }
  return show(ctx, cards.join('\n\n──────────\n\n'), keyboard([[btn('В меню', 'home:menu')]]));
});
bot.action('home:support', async (ctx) => {
  await ctx.answerCbQuery(); ctx.session = { step: 'support' };
  return show(ctx, 'Напишите сообщение для поддержки. Оно будет отправлено администратору. Для отмены нажмите /cancel.', keyboard([[btn('Отмена', 'home:menu')]]));
});

bot.action(/^s:([^:]+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  ctx.session.serviceId = ctx.match[1];
  return renderCalendar(ctx, monthKey(new Date()));
});
bot.action('calendar:refresh', async (ctx) => { await ctx.answerCbQuery(); return renderCalendar(ctx, ctx.session.month || monthKey(new Date())); });
bot.action(/^m:(\d{4}-\d{2}|current)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const month = ctx.match[1] === 'current' ? monthKey(new Date()) : ctx.match[1];
  ctx.session.month = month;
  return renderCalendar(ctx, month);
});
bot.action('back:services', async (ctx) => { await ctx.answerCbQuery(); return startBooking(ctx); });
bot.action(/^d:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  await ctx.answerCbQuery();
  const date = ctx.match[1];
  const slots = (await futureSlots()).filter((s) => !s.busy && fmt(s.starts_at).startsWith(date));
  if (!slots.length) return show(ctx, 'На эту дату свободного времени уже нет. Выберите другую дату.', keyboard([[btn('К календарю', `m:${date.slice(0, 7)}`)]]));
  ctx.session.date = date;
  return show(ctx, `Свободное время на ${date} (Киев):`, keyboard([
    ...slots.map((s) => [btn(fmt(s.starts_at).slice(11), `t:${s.id}`)]),
    [btn('⬅️ К календарю', `m:${date.slice(0, 7)}`)],
  ]));
});
bot.action(/^t:([^:]+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  if (!ctx.session.serviceId) return home(ctx, 'Начните запись заново.');
  ctx.session.slotId = ctx.match[1];
  ctx.session.step = 'name';
  return show(ctx, 'Как вас зовут? Напишите имя и фамилию.', keyboard([[btn('Отмена', 'home:menu')]]));
});
bot.action('back:contact', async (ctx) => { await ctx.answerCbQuery(); ctx.session.step = 'contact'; return show(ctx, 'Укажите номер телефона в международном формате или Telegram username.\nНапример: +380XXXXXXXXX, +48XXXXXXXXX или @username.'); });
bot.action('back:payment', async (ctx) => { await ctx.answerCbQuery(); return askPayment(ctx); });
bot.action(/^pay:(uah|stars)$/, async (ctx) => {
  await ctx.answerCbQuery();
  if (ctx.session.step !== 'payment') return;
  ctx.session.paymentMethod = ctx.match[1];
  return showReview(ctx);
});

bot.action('booking:submit', async (ctx) => {
  await ctx.answerCbQuery();
  const state = ctx.session;
  if (state.step !== 'review') return;
  const { data: bookingId, error } = await db.rpc('create_booking_atomic', {
    p_slot_id: state.slotId,
    p_service_id: state.serviceId,
    p_client_name: state.name,
    p_telegram_username: state.telegramUsername || null,
    p_telegram_user_id: ctx.from.id,
    p_payment_method: state.paymentMethod,
    p_amount: state.paymentMethod === 'uah' ? state.service.price_uah : state.service.price_stars,
    p_phone: state.phone || null,
  });
  if (error) {
    if (String(error.message).includes('slot_unavailable')) {
      state.step = 'booking';
      await show(ctx, 'Это время уже заняли. Выберите другую дату.', keyboard([[btn('К календарю', `m:${state.date?.slice(0, 7) || monthKey(new Date())}`)]]));
      return;
    }
    throw error;
  }
  const fullBooking = await getBooking(bookingId);
  const when = fullBooking.availability_slots?.starts_at ? fmt(fullBooking.availability_slots.starts_at) : 'время уточняется';
  ctx.session = {};
  await show(ctx, `Запись отправлена!\n\n${card(fullBooking)}\n\nТаролог свяжется с вами ${when}, чтобы обсудить детали и оплату.\n\nПосле оплаты будет проведён расклад.\n\nПримечание: расклад Таро носит прогнозный характер и не гарантирует точного исполнения предсказанного.`, keyboard([[btn('В меню', 'home:menu')]]));
  await ctx.telegram.sendMessage(ADMIN_ID, `🆕 Новая запись!\n\n${adminCard(fullBooking)}`, admin.orderButtons(fullBooking)).catch((e) => console.error(e.message));
});

admin.register(bot);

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

bot.on('text', async (ctx, next) => {
  const state = ctx.session || {};
  const value = ctx.message.text.trim();
  if (state.admin) return next();
  if (state.step === 'support') {
    if (!value || value.startsWith('/')) return ctx.reply('Напишите текст сообщения или нажмите /cancel для отмены.');
    await ctx.telegram.sendMessage(ADMIN_ID, `💬 Сообщение в поддержку\nОт: ${ctx.from.first_name || 'клиент'}\nTelegram ID: ${ctx.from.id}\nUsername: ${ctx.from.username ? '@' + ctx.from.username : 'не указан'}\n\n${value.slice(0, 3500)}`);
    ctx.session = {};
    return ctx.reply('Сообщение отправлено в поддержку.', menu);
  }
  if (state.step === 'name') {
    if (value.length < 2 || value.length > 50) return ctx.reply('Имя: от 2 до 50 символов.');
    state.name = value;
    state.step = 'contact';
    return ctx.reply('Укажите номер телефона в международном формате или Telegram username.\n\nНапример: +380XXXXXXXXX, +48XXXXXXXXX или @username. Можно также поделиться контактом кнопкой ниже.', Markup.keyboard([[Markup.button.contactRequest('📱 Поделиться контактом')], ['Отмена']]).resize().oneTime());
  }
  if (state.step === 'contact') {
    if (validTelegramUsername(value)) {
      state.telegramUsername = value.startsWith('@') ? value.slice(1) : value;
      state.phone = null;
    } else {
      const phone = normalizePhone(value);
      if (!phone) return ctx.reply('Введите номер с кодом страны (от 7 до 15 цифр) или Telegram username вида @username.');
      state.phone = phone;
      state.telegramUsername = ctx.from.username || null;
    }
    return askPayment(ctx);
  }
  if (value === 'Отмена') return home(ctx, 'Запись отменена.');
  return ctx.reply('Воспользуйтесь меню. Отмена: /cancel', menu);
});

// Отправка напоминаний за час до начала. Поле reminder_sent_at добавляется SQL-скриптом.
let reminderRunning = false;
async function sendReminders() {
  if (reminderRunning) return;
  reminderRunning = true;
  try {
    const now = new Date();
    const until = new Date(now.getTime() + 60 * 60 * 1000);
    const rows = await q(db.from('bookings')
      .select('id, telegram_user_id, slot_id, reminder_sent_at, availability_slots(starts_at)')
      .is('reminder_sent_at', null)
      .gt('availability_slots.starts_at', now.toISOString())
      .lte('availability_slots.starts_at', until.toISOString())
      .limit(100));
    for (const booking of rows) {
      const start = booking.availability_slots?.starts_at;
      if (!start) continue;
      try {
        await bot.telegram.sendMessage(booking.telegram_user_id, `⏰ Напоминание: ваша запись состоится через час, в ${fmt(start)} (Киев).`);
        await q(db.from('bookings').update({ reminder_sent_at: new Date().toISOString() }).eq('id', booking.id).is('reminder_sent_at', null));
      } catch (error) {
        console.error(`Не удалось отправить напоминание для записи ${booking.id}:`, error.message);
      }
    }
  } catch (error) {
    console.error('Ошибка проверки напоминаний:', error.message);
  } finally {
    reminderRunning = false;
  }
}

bot.catch((err, ctx) => {
  console.error('Ошибка:', err.message);
  return ctx.reply('Произошла ошибка. Попробуйте ещё раз: /start').catch(() => {});
});

bot.launch().then(() => {
  sendReminders();
  setInterval(sendReminders, 30 * 1000);
}).catch((e) => {
  console.error(e.message);
  process.exit(1);
});
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
