create table services (
  id bigint generated always as identity primary key,
  title text not null,
  price_uah int not null check (price_uah > 0),
  price_stars int not null check (price_stars > 0),
  active boolean not null default true
);

create table availability_slots (
  id bigint generated always as identity primary key,
  starts_at timestamptz not null unique
);

create table bookings (
  id bigint generated always as identity primary key,
  user_id bigint not null,
  username text,
  name text not null,
  phone text not null,
  service_id bigint not null references services(id),
  slot_id bigint references availability_slots(id) on delete set null,
  starts_at timestamptz not null,
  pay_method text not null check (pay_method in ('uah','stars')),
  amount int not null,
  status text not null default 'pending' check (status in ('pending','accepted','rejected')),
  payment_status text not null default 'unpaid' check (payment_status in ('unpaid','paid','refunded')),
  charge_id text,
  created_at timestamptz not null default now(),
  -- не даёт удалить слот с активной записью
  check (status = 'rejected' or slot_id is not null)
);

-- защита от двойной записи
create unique index one_active_booking_per_slot
  on bookings (slot_id) where status <> 'rejected';

-- без политик: доступ только у service_role (сервер бота)
alter table services enable row level security;
alter table availability_slots enable row level security;
alter table bookings enable row level security;

insert into services (title, price_uah, price_stars) values ('1 вопрос', 20, 15);
