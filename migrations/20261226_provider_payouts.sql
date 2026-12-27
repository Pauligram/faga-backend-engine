-- FAGA provider bank accounts and payouts. Additive and idempotent.
-- Run against the existing FAGA PostgreSQL database after reviewing the deployment plan.
BEGIN;
CREATE TABLE IF NOT EXISTS provider_bank_accounts (
  id BIGSERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  provider_type VARCHAR(20) NOT NULL CHECK (provider_type IN ('rider', 'seller', 'artisan')),
  bank_code VARCHAR(20) NOT NULL,
  bank_name VARCHAR(150) NOT NULL,
  account_name VARCHAR(255) NOT NULL,
  account_number_ciphertext TEXT NOT NULL,
  account_number_iv VARCHAR(32) NOT NULL,
  account_number_auth_tag VARCHAR(32) NOT NULL,
  account_last4 CHAR(4) NOT NULL,
  paystack_recipient_code VARCHAR(100) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS provider_bank_accounts_one_active_per_user_idx
  ON provider_bank_accounts(user_id) WHERE is_active = TRUE;
CREATE INDEX IF NOT EXISTS provider_bank_accounts_user_history_idx
  ON provider_bank_accounts(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS provider_payouts (
  id BIGSERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  wallet_id INT NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT,
  bank_account_id BIGINT NOT NULL REFERENCES provider_bank_accounts(id) ON DELETE RESTRICT,
  provider_type VARCHAR(20) NOT NULL CHECK (provider_type IN ('rider', 'seller', 'artisan')),
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  amount_kobo BIGINT NOT NULL CHECK (amount_kobo > 0),
  currency CHAR(3) NOT NULL DEFAULT 'NGN' CHECK (currency = 'NGN'),
  status VARCHAR(32) NOT NULL DEFAULT 'REQUESTED'
    CHECK (status IN (
      'REQUESTED', 'INITIATING', 'OTP_REQUIRED', 'PROCESSING',
      'RECONCILIATION_REQUIRED', 'PAID', 'FAILED', 'REVERSED', 'CANCELLED'
    )),
  idempotency_key VARCHAR(120) NOT NULL,
  transfer_reference VARCHAR(64) NOT NULL UNIQUE,
  recipient_code VARCHAR(100) NOT NULL,
  bank_name VARCHAR(150) NOT NULL,
  account_name VARCHAR(255) NOT NULL,
  account_last4 CHAR(4) NOT NULL,
  transfer_code VARCHAR(100),
  transfer_id BIGINT,
  debit_transaction_id INT NOT NULL UNIQUE REFERENCES transactions(id) ON DELETE RESTRICT,
  reversal_transaction_id INT UNIQUE REFERENCES transactions(id) ON DELETE RESTRICT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_by INT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  paid_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  failure_reason TEXT,
  last_reconciled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, idempotency_key),
  CHECK (amount_kobo = ROUND(amount * 100)::BIGINT),
  CHECK (
    (status IN ('FAILED', 'REVERSED', 'CANCELLED') AND reversal_transaction_id IS NOT NULL)
    OR status NOT IN ('FAILED', 'REVERSED', 'CANCELLED')
  )
);

CREATE INDEX IF NOT EXISTS provider_payouts_user_created_idx
  ON provider_payouts(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS provider_payouts_status_created_idx
  ON provider_payouts(status, created_at ASC);
COMMIT;
