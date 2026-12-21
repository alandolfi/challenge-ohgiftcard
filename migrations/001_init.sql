-- Modelo mínimo del núcleo de compra.
-- Las invariantes críticas viven en la base (CHECK, UNIQUE, índices parciales),
-- no solo en el código: si el código tiene un bug, la base igual rechaza el dato inválido.

CREATE TABLE events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL,
  -- Máximo de entradas que una cuenta puede tener en este evento (anti-reventa).
  max_tickets_per_account int NOT NULL DEFAULT 4 CHECK (max_tickets_per_account > 0)
);

CREATE TABLE sectors (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id    uuid NOT NULL REFERENCES events(id),
  name        text NOT NULL,
  price_cents int  NOT NULL CHECK (price_cents >= 0),
  capacity    int  NOT NULL CHECK (capacity >= 0),
  -- Contador de stock disponible. El CHECK es la última red de seguridad contra la sobreventa.
  available   int  NOT NULL CHECK (available >= 0 AND available <= capacity)
);

CREATE TABLE purchases (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         text NOT NULL,
  event_id        uuid NOT NULL REFERENCES events(id),
  sector_id       uuid NOT NULL REFERENCES sectors(id),
  quantity        int  NOT NULL CHECK (quantity > 0),
  amount_cents    int  NOT NULL CHECK (amount_cents >= 0),
  status          text NOT NULL CHECK (status IN
                    ('RESERVED','PAID','ISSUED','EXPIRED','CANCELLED','REFUND_PENDING','REFUNDED')),
  -- Pago aceptado para esta compra (el primero que la confirmó).
  payment_id      text UNIQUE,
  idempotency_key text NOT NULL,
  expires_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  -- El mismo pedido repetido (reintento de red, doble click) devuelve la misma compra.
  UNIQUE (user_id, idempotency_key)
);

-- Una sola reserva activa por cuenta y evento: dos dispositivos no pueden reservar en paralelo.
CREATE UNIQUE INDEX purchases_one_active_reservation
  ON purchases (user_id, event_id) WHERE status = 'RESERVED';

CREATE INDEX purchases_expiring ON purchases (expires_at) WHERE status = 'RESERVED';

-- Registro de notificaciones de pago procesadas (deduplicación y auditoría).
CREATE TABLE payment_inbox (
  payment_id   text NOT NULL,
  payment_status text NOT NULL,
  source       text NOT NULL CHECK (source IN ('webhook','reconciler')),
  received_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (payment_id, payment_status)
);

-- Outbox transaccional: los efectos externos (emitir, devolver) se registran en la misma
-- transacción que el cambio de estado y los ejecuta un worker con reintentos.
CREATE TABLE outbox (
  id              bigserial PRIMARY KEY,
  type            text NOT NULL CHECK (type IN ('ISSUE_TICKETS','REFUND_PAYMENT')),
  purchase_id     uuid NOT NULL REFERENCES purchases(id),
  payment_id      text,
  dedupe_key      text NOT NULL UNIQUE,
  status          text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DONE','FAILED')),
  attempts        int  NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_until    timestamptz,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX outbox_pending ON outbox (next_attempt_at) WHERE status = 'PENDING';
