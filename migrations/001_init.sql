-- Modelo mínimo del núcleo de compra.
-- Las invariantes críticas viven en la base (CHECK, UNIQUE, índices parciales),
-- no solo en el código: si el código tiene un bug, la base igual rechaza el dato inválido.

CREATE TABLE events (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                     text NOT NULL,
  -- Máximo de entradas que una cuenta puede tener en este evento (anti-reventa).
  max_tickets_per_account  int  NOT NULL DEFAULT 4  CHECK (max_tickets_per_account > 0),
  -- Cuánto dura una reserva antes de iniciar el pago.
  reservation_ttl_minutes  int  NOT NULL DEFAULT 10 CHECK (reservation_ttl_minutes > 0),
  -- Tope total de retención de stock por compra, contado desde su creación.
  max_hold_minutes         int  NOT NULL DEFAULT 15 CHECK (max_hold_minutes >= reservation_ttl_minutes)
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
                    ('RESERVED','PAYMENT_PENDING','PAID','ISSUED','EXPIRED','REFUND_PENDING','REFUNDED')),
  idempotency_key text NOT NULL,
  -- Huella del pedido original: misma Idempotency-Key con otro payload se rechaza.
  request_hash    text NOT NULL,
  expires_at      timestamptz NOT NULL,
  -- Lease de "un solo intento de crear el pago a la vez": evita que dos dispositivos (o un reintento
  -- tras timeout) creen dos pagos en la pasarela. Solo quien lo toma consulta/crea en la pasarela.
  payment_attempt_until timestamptz,
  -- Primer claim de StartPayment (RESERVED → PAYMENT_PENDING). Marca "pago iniciado" aunque la
  -- creación del pago haya fallado sin dejar fila en payments: el reconciliador solo consulta estas.
  payment_started_at    timestamptz,
  -- Última consulta del reconciliador: rota los lotes acotados (las menos recientes primero).
  last_reconciled_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);

-- Una sola compra activa por cuenta y evento: dos dispositivos no pueden reservar en paralelo.
CREATE UNIQUE INDEX purchases_one_active_per_account
  ON purchases (user_id, event_id) WHERE status IN ('RESERVED','PAYMENT_PENDING');

CREATE INDEX purchases_expiring
  ON purchases (expires_at) WHERE status IN ('RESERVED','PAYMENT_PENDING');

-- Candidatas del reconciliador: compras con pago iniciado que todavía pueden recibir un pago.
CREATE INDEX purchases_reconcilable
  ON purchases (created_at) WHERE status IN ('PAYMENT_PENDING','EXPIRED');

-- Cada cobro tiene su propio ciclo: la restricción "cobrado ⇒ entradas o devolución" es por pago.
-- Fuente de verdad del dinero.
CREATE TABLE payments (
  payment_id   text PRIMARY KEY,
  purchase_id  uuid NOT NULL REFERENCES purchases(id),
  amount_cents int  NOT NULL CHECK (amount_cents >= 0),
  status       text NOT NULL CHECK (status IN ('CREATED','APPROVED','REJECTED','REFUND_PENDING','REFUNDED')),
  -- URL de pago de la pasarela: StartPayment idempotente devuelve SIEMPRE la misma.
  checkout_url text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- Un solo pago aprobado "ganador" por compra; un pago extra aprobado va directo a REFUND_PENDING.
CREATE UNIQUE INDEX payments_one_approved_per_purchase
  ON payments (purchase_id) WHERE status = 'APPROVED';

-- Auditoría de notificaciones de pago. No decide nada: el dedupe real lo dan las
-- transiciones condicionales y outbox.dedupe_key.
CREATE TABLE payment_inbox (
  payment_id     text NOT NULL,
  payment_status text NOT NULL,
  source         text NOT NULL CHECK (source IN ('webhook','reconciler','expirer')),
  received_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (payment_id, payment_status)
);

-- Outbox transaccional: los efectos externos (emitir, devolver) se registran en la misma
-- transacción que el cambio de estado y los ejecuta un worker con reintentos.
CREATE TABLE outbox (
  id                    bigserial PRIMARY KEY,
  type                  text NOT NULL CHECK (type IN ('ISSUE_TICKETS','REFUND_PAYMENT')),
  purchase_id           uuid NOT NULL REFERENCES purchases(id),
  payment_id            text REFERENCES payments(payment_id),
  dedupe_key            text NOT NULL UNIQUE,
  status                text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DONE','FAILED')),
  attempts              int  NOT NULL DEFAULT 0,
  had_ambiguous_attempt boolean NOT NULL DEFAULT false,
  next_attempt_at       timestamptz NOT NULL DEFAULT now(),
  locked_until          timestamptz,
  last_error            text,
  created_at            timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX outbox_pending ON outbox (next_attempt_at) WHERE status = 'PENDING';
