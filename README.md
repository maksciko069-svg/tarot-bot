# Telegram-бот записи на расклады Таро

## Настройка
1. Supabase: SQL Editor -> вставить schema.sql -> Run (один раз).
2. @BotFather -> /newbot -> получить BOT_TOKEN.
3. ADMIN_ID: ваш числовой Telegram ID (например, через @userinfobot).
4. Переменные на хостинге: BOT_TOKEN, ADMIN_ID, SUPABASE_URL,
   SUPABASE_SERVICE_ROLE_KEY, PAYMENT_DETAILS (необязательно).
5. Команда установки: npm install. Запуск: npm start. Node.js 22+.

Ключ service_role никогда не публикуйте.
Команды: /start, /cancel, /admin, /terms, /paysupport, /support.
