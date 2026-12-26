const { Telegraf, Markup, session } = require('telegraf');
const { db, q, fmt, futureSlots, card, adminCard, money } = require('./db');
const admin = require('./admin');

const bot = new Telegraf(process.env.BOT_TOKEN);
const ADMIN_ID = process.env.ADMIN_ID;
const btn = Markup.button.callback;
const menu = Markup.keyboard([['📝 Записаться', '📋 Мои записи']]).resize();

// только личные чаты (pre_checkout_query приходит без chat)
bot.use((ctx, next) => (ctx.chat && ctx.chat.type !== 'private' ? undefined : next()));
bot.use(session({ defaultSession: () => ({}) }));

const home = (ctx, text) => { ctx.session = {}; return ctx.reply(text, menu); };

bot.start((ctx) => home(ctx, '🔮 Добро пожаловать! Выберите действие:'));
bot.command('cancel', (ctx) => home(ctx, 'Отменено.'));
bot.command('terms', (ctx) => ctx.reply('Расклад проводится в выбранное время. Если заказ отклонён, оплата возвращается. Расклады носят развлекательный характер.'));
bot.command('paysupport', (ctx) => ctx.reply('По вопросам оплаты напишите: /support ваш вопрос'));
bot.command('support', async (ctx) => {
  const text = ctx.message.text.replace(/^\/support(@\w+)?\s*/, '');
  if (!text) return ctx.reply('Напишите: /support ваш вопрос');
  await ctx.telegram.sendMessage(ADMIN_ID, `Вопрос от ${ctx.from.id} @${ctx.from.username || '-'}:\n${text.slice(0, 3000)}`);
  return ctx.reply('Сообщение отправлено.');
});

bot.hears('📝 Записаться', async (ctx) => {
  ctx.session = {};
  const services = await q(db.from('services').select('*').eq('active', true).order('id'));
  return ctx.reply('Выберите услугу:', Markup.inlineKeyboard(services.map((s) => [
    btn(`${s.title}: ${s.price_uah} грн / ${s.price_stars} ⭐`, `s:${s.id}`),
  ])));
});

bot.hears('📋 Мои записи', async (ctx) => {
  ctx.session = {};
  // фильтр по Telegram ID: чужие записи недоступны
  const list = await q(db.from('bookings').select('*').eq('user_id', ctx.from.id)
    .order('id', { ascending: false }).limit(10));
  if (!list.length) return ctx.reply('У вас пока нет записей.', menu);
  for (const b of list) {
    const canPay = b.status !== 'rejected' && b.payment_status === 'unpaid';
    await ctx.reply(card(b), canPay ? Markup.inlineKeyboard([btn('💳 Оплатить', `pay:${b.id}`)]) : undefined);
  }
});

bot.action(/^s:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  ctx.session = { serviceId: ctx.match[1] };
  const dates = [...new Set((await futureSlots()).filter((s) => !s.busy)
    .map((s) => fmt(s.starts_at).slice(0, 10)))].slice(0, 30);
  if (!dates.length) return ctx.reply('Свободных дат пока нет.');
  return ctx.reply('Выберите дату:', Markup.inlineKeyboard(dates.map((d) => btn(d, `d:${d}`)), { columns: 2 }));
});

bot.action(/^d:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  await ctx.answerCbQuery();
  const slots = (await futureSlots()).filter((s) => !s.busy && fmt(s.starts_at).startsWith(ctx.match[1]));
  if (!slots.length) return ctx.reply('На эту дату мест не осталось.');
  return ctx.reply('Выберите время (Киев):', Markup.inlineKeyboard(
    slots.map((s) => btn(fmt(s.starts_at).slice(11), `t:${s.id}`)), { columns: 3 }));
});

bot.action(/^t:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  if (!ctx.session.serviceId) return home(ctx, 'Начните запись заново.');
  ctx.session.slotId = ctx.match[1];
  ctx.session.step = 'name';
  return ctx.reply('Как вас зовут?', Markup.removeKeyboard());
});

// админ-обработчики идут раньше клиентского ввода текста
admin.register(bot);

bot.on('text', (ctx) => {
  if (ctx.session.step !== 'name') return ctx.reply('Воспользуйтесь меню. Отмена: /cancel', ctx.session.step ? undefined : menu);
  const name = ctx.message.text.trim();
  if (name.length < 2 || name.length > 50) return ctx.reply('Имя: от 2 до 50 символов.');
  ctx.session.name = name;
  ctx.session.step = 'contact';
  return ctx.reply('Отправьте свой контакт кнопкой ниже (отмена: /cancel).',
    Markup.keyboard([Markup.button.contactRequest('📱 Поделиться контактом')]).resize().oneTime());
});

bot.on('contact', async (ctx) => {
  if (ctx.session.step !== 'contact') return;
  const { contact } = ctx.message;
  if (contact.user_id !== ctx.from.id) return ctx.reply('Отправьте именно свой контакт.');
  ctx.session.phone = contact.phone_number;
  ctx.session.step = 'confirm';
  const s = await q(db.from('services').select('*').eq('id', ctx.session.serviceId).single());
  await ctx.reply('Контакт получен ✅', menu);
  return ctx.reply(`Подтвердите заказ: ${s.title}. Выберите способ оплаты:`, Markup.inlineKeyboard([
    [btn(`${s.price_uah} грн`, 'c:uah'), btn(`${s.price_stars} ⭐`, 'c:stars')],
  ]));
});

async function requestPayment(ctx, b) {
  if (b.pay_method === 'uah') {
    return ctx.reply(`К оплате ${money(b)}.\n${process.env.PAYMENT_DETAILS || 'Реквизиты пришлёт администратор.'}\nКомментарий к платежу: заказ №${b.id}`);
  }
  return ctx.replyWithInvoice({
    title: `Расклад Таро №${b.id}`,
    description: `Запись на ${fmt(b.starts_at)}`,
    payload: String(b.id),
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: 'Расклад', amount: b.amount }],
  });
}

bot.action(/^c:(uah|stars)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const state = ctx.session;
  if (state.step !== 'confirm') return;
  ctx.session = {}; // защита от двойного нажатия

  const active = await q(db.from('bookings').select('id').eq('user_id', ctx.from.id)
    .neq('status', 'rejected').gt('starts_at', new Date().toISOString()));
  if (active.length >= 3) return ctx.reply('Можно иметь не более 3 активных записей.', menu);

  const slot = (await futureSlots()).find((s) => String(s.id) === state.slotId);
  if (!slot || slot.busy) return ctx.reply('Это время уже занято. Выберите другое.', menu);
  const service = await q(db.from('services').select('*').eq('id', state.serviceId).single());

  const { data: b, error } = await db.from('bookings').insert({
    user_id: ctx.from.id,
    username: ctx.from.username || null,
    name: state.name,
    phone: state.phone,
    service_id: service.id,
    slot_id: slot.id,
    starts_at: slot.starts_at,
    pay_method: ctx.match[1],
    amount: ctx.match[1] === 'uah' ? service.price_uah : service.price_stars,
  }).select().single();
  // 23505: кто-то занял слот одновременно с нами
  if (error?.code === '23505') return ctx.reply('Это время только что заняли.', menu);
  if (error) throw error;

  await ctx.reply(`Заказ создан!\n\n${card(b)}`, menu);
  await ctx.telegram.sendMessage(ADMIN_ID, `🆕 ${adminCard(b)}`, admin.orderButtons(b))
    .catch((e) => console.error(e.message));
  return requestPayment(ctx, b);
});

async function ownBooking(id, userId) {
  return q(db.from('bookings').select('*').eq('id', id).eq('user_id', userId).maybeSingle());
}

bot.action(/^pay:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const b = await ownBooking(ctx.match[1], ctx.from.id);
  if (!b || b.status === 'rejected' || b.payment_status !== 'unpaid') return ctx.reply('Оплата недоступна.');
  return requestPayment(ctx, b);
});

bot.on('pre_checkout_query', async (ctx) => {
  const p = ctx.preCheckoutQuery;
  const b = await ownBooking(p.invoice_payload, ctx.from.id);
  const ok = !!b && b.status !== 'rejected' && b.payment_status === 'unpaid' &&
    b.pay_method === 'stars' && p.currency === 'XTR' && p.total_amount === b.amount;
  return ctx.answerPreCheckoutQuery(ok, ok ? undefined : 'Этот счёт больше не действует');
});

bot.on('successful_payment', async (ctx) => {
  const pay = ctx.message.successful_payment;
  const [b] = await q(db.from('bookings')
    .update({ payment_status: 'paid', charge_id: pay.telegram_payment_charge_id })
    .eq('id', pay.invoice_payload).eq('user_id', ctx.from.id)
    .eq('payment_status', 'unpaid').neq('status', 'rejected').select());
  if (!b) {
    // заказ отклонили или уже оплатили: возвращаем Stars
    await ctx.telegram.callApi('refundStarPayment', {
      user_id: ctx.from.id, telegram_payment_charge_id: pay.telegram_payment_charge_id,
    });
    return ctx.reply('Заказ недоступен для оплаты, Stars возвращены.');
  }
  await ctx.reply('Оплата получена ⭐', menu);
  await ctx.telegram.sendMessage(ADMIN_ID, `💰 ${adminCard(b)}`, admin.orderButtons(b));
});

bot.catch((err, ctx) => {
  console.error('Ошибка:', err.message);
  return ctx.reply('Произошла ошибка. Попробуйте ещё раз: /start').catch(() => {});
});

bot.launch().catch((e) => { console.error(e.message); process.exit(1); });
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
