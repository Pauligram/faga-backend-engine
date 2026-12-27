'use strict';

const crypto = require('node:crypto');

const PROVIDER_PAYOUT_SCHEMA = `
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
`;

function parseNairaToKobo(value, options = {}) {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new TypeError('Payout amount must be a number or decimal string.');
  }
  const raw = String(value).trim();
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(raw)) {
    throw new TypeError('Enter a positive amount with no more than two decimal places.');
  }
  const [whole, fraction = ''] = raw.split('.');
  const kobo = (BigInt(whole) * 100n) + BigInt((fraction + '00').slice(0, 2));
  if (kobo < (options.allowZero === true ? 0n : 1n) || kobo > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Payout amount is outside the supported range.');
  }
  return Number(kobo);
}

function formatKoboAsNaira(kobo) {
  if (!Number.isSafeInteger(kobo) || kobo < 0) {
    throw new TypeError('Kobo amount must be a non-negative safe integer.');
  }
  return (kobo / 100).toFixed(2);
}

function getBankEncryptionKey(env = process.env) {
  const raw = String(env.FAGA_BANK_DATA_ENCRYPTION_KEY || '').trim();
  if (!raw) {
    const error = new Error('FAGA_BANK_DATA_ENCRYPTION_KEY is not configured.');
    error.code = 'BANK_ENCRYPTION_NOT_CONFIGURED';
    throw error;
  }
  let key;
  if (/^[a-f0-9]{64}$/i.test(raw)) key = Buffer.from(raw, 'hex');
  else key = Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    const error = new Error('FAGA_BANK_DATA_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64 encoding).');
    error.code = 'BANK_ENCRYPTION_KEY_INVALID';
    throw error;
  }
  return key;
}

function encryptBankAccountNumber(accountNumber, env = process.env) {
  const value = String(accountNumber || '');
  if (!/^\d{10}$/.test(value)) throw new TypeError('A valid 10-digit Nigerian account number is required.');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getBankEncryptionKey(env), iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('hex'),
    authTag: cipher.getAuthTag().toString('hex'),
    last4: value.slice(-4)
  };
}

function decryptBankAccountNumber(record, env = process.env) {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    getBankEncryptionKey(env),
    Buffer.from(record.iv, 'hex')
  );
  decipher.setAuthTag(Buffer.from(record.authTag, 'hex'));
  return Buffer.concat([
    decipher.update(Buffer.from(record.ciphertext, 'base64')),
    decipher.final()
  ]).toString('utf8');
}

function normalizeAccountName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en');
}

function mapPaystackTransferStatus(status) {
  const value = String(status || '').toLowerCase();
  const map = {
    pending: 'PROCESSING',
    received: 'PROCESSING',
    queued: 'PROCESSING',
    otp: 'OTP_REQUIRED',
    success: 'PAID',
    failed: 'FAILED',
    rejected: 'FAILED',
    reversed: 'REVERSED',
    blocked: 'RECONCILIATION_REQUIRED'
  };
  return map[value] || 'RECONCILIATION_REQUIRED';
}

function maskAccountNumber(value) {
  const last4 = String(value || '').slice(-4);
  return last4 ? `••••${last4}` : null;
}

async function resolveApprovedProviderType(db, user) {
  const reject = (message) => {
    const error = new Error(message);
    error.statusCode = 403;
    throw error;
  };

  if (!user?.id) {
    reject('Your account could not be verified. Please sign in again.');
  }

  // Always use the current database account state, not potentially stale JWT claims.
  const accountResult = await db.query(
    'SELECT id, role, is_active FROM users WHERE id = $1 LIMIT 1',
    [user.id]
  );

  const account = accountResult.rows[0];

  if (!account || account.is_active !== true) {
    reject('Your account is inactive or unavailable for provider payouts.');
  }

  const role = String(account.role || '').trim().toLowerCase();

  if (role === 'rider') {
    const application = await db.query(
      `SELECT id FROM rider_applications
       WHERE user_id = $1 AND LOWER(TRIM(status)) = 'approved'
       LIMIT 1`,
      [account.id]
    );

    if (application.rows.length) return 'rider';

    reject('Your rider application must be approved before you can use bank payouts.');
  }

  if (role === 'seller') {
    const application = await db.query(
      `SELECT sa.id
       FROM seller_applications sa
       INNER JOIN seller_profiles sp ON sp.user_id = sa.user_id
       WHERE sa.user_id = $1
         AND LOWER(TRIM(sa.status)) = 'approved'
       LIMIT 1`,
      [account.id]
    );

    if (application.rows.length) return 'seller';

    reject('Your seller application and profile must be approved before you can use bank payouts.');
  }

  if (role === 'artisan' || role === 'service_provider') {
    reject('Artisan bank payouts are temporarily unavailable until administrative verification is enabled.');
  }

  reject('Your account is not eligible for provider payouts.');
}
function createProviderPayoutRouter({ express, pool, axios, jwt, JWT_SECRET, authorizeRoles, authorizeSuperAdmin }) {
  const router = express.Router();

  function paystackHeaders() {
    if (!process.env.PAYSTACK_SECRET_KEY) {
      const error = new Error('Paystack transfers are not configured.');
      error.statusCode = 503;
      throw error;
    }
    return { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' };
  }

  async function resolveProviderType(db, user) {
    return resolveApprovedProviderType(db, user);
  }

  function handleRouteError(res, error, label) {
    if (error.code === 'BANK_ENCRYPTION_NOT_CONFIGURED' || error.code === 'BANK_ENCRYPTION_KEY_INVALID') {
      console.error(`[PROVIDER-PAYOUT] ${label}:`, error.message);
      return res.status(503).json({ success: false, message: 'Bank-account security is not configured. Please contact FAGA support.' });
    }
    const status = Number(error.statusCode) || 500;
    if (status >= 500) console.error(`[PROVIDER-PAYOUT] ${label}:`, error.response?.data?.message || error.message);
    return res.status(status).json({ success: false, message: status >= 500 ? 'Unable to process the payout request right now.' : error.message });
  }

  async function applyTransferStatusWithClient(client, payout, transferData) {
    const transferStatus = mapPaystackTransferStatus(transferData.status);
    const transferId = Number.isSafeInteger(Number(transferData.id)) ? Number(transferData.id) : null;
    const transferCode = transferData.transfer_code || payout.transfer_code || null;

    if (transferStatus === 'PAID') {
      if (payout.reversal_transaction_id || ['FAILED', 'REVERSED', 'CANCELLED'].includes(payout.status)) {
        await client.query(
          `UPDATE provider_payouts SET status = 'RECONCILIATION_REQUIRED',
             failure_reason = 'Paystack reported success after a prior wallet reversal; manual financial reconciliation is required.',
             transfer_id = COALESCE($2, transfer_id), transfer_code = COALESCE($3, transfer_code),
             last_reconciled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`, [payout.id, transferId, transferCode]
        );
        return 'RECONCILIATION_REQUIRED';
      }
      await client.query(
        `UPDATE provider_payouts SET status = 'PAID', transfer_id = COALESCE($2, transfer_id),
           transfer_code = COALESCE($3, transfer_code), paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP),
           failure_reason = NULL, last_reconciled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`, [payout.id, transferId, transferCode]
      );
      await client.query(`UPDATE transactions SET status = 'COMPLETED' WHERE id = $1 AND status <> 'COMPLETED'`, [payout.debit_transaction_id]);
      return 'PAID';
    }

    if (transferStatus === 'FAILED' || transferStatus === 'REVERSED') {
      if (!payout.reversal_transaction_id) {
        await client.query(
          `UPDATE wallets SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
          [payout.amount, payout.wallet_id]
        );
        const reversal = await client.query(
          `INSERT INTO transactions (wallet_id, amount, type, status, description, payment_provider, payment_reference)
           VALUES ($1, $2, 'PROVIDER_PAYOUT_REVERSAL', 'COMPLETED', $3, 'internal', $4)
           RETURNING id`,
          [payout.wallet_id, payout.amount, `Wallet restoration for ${transferStatus.toLowerCase()} provider payout #${payout.id}`, `${payout.transfer_reference}-reversal`]
        );
        await client.query(
          `UPDATE provider_payouts SET status = $2, reversal_transaction_id = $3,
             transfer_id = COALESCE($4, transfer_id), transfer_code = COALESCE($5, transfer_code),
             failed_at = COALESCE(failed_at, CURRENT_TIMESTAMP), failure_reason = $6,
             last_reconciled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [payout.id, transferStatus, reversal.rows[0].id, transferId, transferCode,
            String(transferData.failures || transferData.reason || `Paystack transfer ${transferStatus.toLowerCase()}.`).slice(0, 2000)]
        );
        await client.query(`UPDATE transactions SET status = $2 WHERE id = $1`, [payout.debit_transaction_id, transferStatus]);
      } else {
        await client.query(
          `UPDATE provider_payouts SET status = $2, transfer_id = COALESCE($3, transfer_id),
             transfer_code = COALESCE($4, transfer_code), last_reconciled_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [payout.id, transferStatus, transferId, transferCode]
        );
      }
      return transferStatus;
    }

    await client.query(
      `UPDATE provider_payouts SET status = $2, transfer_id = COALESCE($3, transfer_id),
         transfer_code = COALESCE($4, transfer_code), last_reconciled_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [payout.id, transferStatus, transferId, transferCode]
    );
    return transferStatus;
  }

  async function getPayoutForUpdate(client, payoutId) {
    const result = await client.query('SELECT * FROM provider_payouts WHERE id = $1 FOR UPDATE', [payoutId]);
    return result.rows[0] || null;
  }

  async function submitTransfer(payoutId, adminId) {
    const headers = paystackHeaders();
    const client = await pool.connect();
    let payout;

    try {
      await client.query('BEGIN');
      payout = await getPayoutForUpdate(client, payoutId);

      if (!payout) {
        await client.query('ROLLBACK');
        const error = new Error('Payout request not found.');
        error.statusCode = 404;
        throw error;
      }

      if (!['REQUESTED', 'RECONCILIATION_REQUIRED'].includes(payout.status)) {
        await client.query('ROLLBACK');
        const error = new Error(`Payout cannot be initiated from status ${payout.status}.`);
        error.statusCode = 409;
        throw error;
      }

      if (payout.reversal_transaction_id) {
        await client.query('ROLLBACK');
        const error = new Error('This payout has already been reversed to the provider wallet. Manual financial reconciliation is required.');
        error.statusCode = 409;
        throw error;
      }

      // A payout already under reconciliation must never create a new transfer.
      // Only verify the original stable Paystack reference.
      if (payout.status === 'REQUESTED') {
        await client.query(
          `UPDATE provider_payouts SET status = 'INITIATING', reviewed_by = $2,
             reviewed_at = COALESCE(reviewed_at, CURRENT_TIMESTAMP),
             failure_reason = NULL, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [payout.id, adminId]
        );
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    if (payout.status === 'RECONCILIATION_REQUIRED') {
      try {
        const verified = await axios.get(
          `https://api.paystack.co/transfer/verify/${encodeURIComponent(payout.transfer_reference)}`,
          { headers, timeout: 15000 }
        );

        const data = verified.data?.data;
        if (verified.data?.status === true && data) {
          return await persistVerifiedTransfer(payout.id, data);
        }

        throw new Error('Paystack did not return a verified transfer.');
      } catch (error) {
        await markReconciliationRequired(
          payout.id,
          'Existing transfer could not be independently verified. No new transfer was initiated.'
        );

        throw Object.assign(
          new Error('The existing payout could not be verified. Funds remain reserved; manual reconciliation is required.'),
          { statusCode: 409 }
        );
      }
    }

    try {
      const response = await axios.post('https://api.paystack.co/transfer', {
        source: 'balance',
        amount: Number(payout.amount_kobo),
        currency: 'NGN',
        reference: payout.transfer_reference,
        recipient: payout.recipient_code,
        reason: `FAGA provider payout #${payout.id}`
      }, { headers, timeout: 20000 });

      const data = response.data?.data;
      if (response.data?.status !== true || !data) {
        throw new Error('Paystack returned an inconclusive transfer response.');
      }

      return await persistVerifiedTransfer(payout.id, data);
    } catch (error) {
      // Never fabricate a failed Paystack transfer or refund based on an HTTP error.
      // Only independently verified failed/reversed transfer data may restore funds.
      await markReconciliationRequired(
        payout.id,
        'Transfer submission was not conclusively verified. Funds remain reserved pending reconciliation.'
      );

      throw Object.assign(
        new Error('The transfer result is uncertain. Funds remain reserved; reconcile the existing Paystack reference before taking further action.'),
        { statusCode: 409 }
      );
    }
  }

  async function persistVerifiedTransfer(payoutId, data) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const payout = await getPayoutForUpdate(client, payoutId);
      if (!payout) throw new Error('Payout request not found during transfer reconciliation.');
      if (String(data.reference || '') !== payout.transfer_reference ||
          Number(data.amount) !== Number(payout.amount_kobo) ||
          String(data.currency || '').toUpperCase() !== 'NGN') {
        throw new Error('Paystack transfer details do not match the FAGA payout record.');
      }
      const status = await applyTransferStatusWithClient(client, payout, data);
      await client.query('COMMIT');
      return { id: payout.id, status, transferReference: payout.transfer_reference };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function markReconciliationRequired(payoutId, reason) {
    await pool.query(
      `UPDATE provider_payouts SET status = 'RECONCILIATION_REQUIRED', failure_reason = $2,
         updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status NOT IN ('PAID', 'FAILED', 'REVERSED', 'CANCELLED')`,
      [payoutId, String(reason).slice(0, 2000)]
    );
  }

  async function reconcileTransfer(payoutId) {
    const result = await pool.query('SELECT * FROM provider_payouts WHERE id = $1', [payoutId]);
    const payout = result.rows[0];
    if (!payout) { const error = new Error('Payout request not found.'); error.statusCode = 404; throw error; }
    if (!['INITIATING', 'OTP_REQUIRED', 'PROCESSING', 'RECONCILIATION_REQUIRED'].includes(payout.status)) {
      const error = new Error(`Payout cannot be reconciled from status ${payout.status}.`); error.statusCode = 409; throw error;
    }
    const response = await axios.get(
      `https://api.paystack.co/transfer/verify/${encodeURIComponent(payout.transfer_reference)}`,
      { headers: paystackHeaders(), timeout: 15000 }
    );
    if (response.data?.status !== true || !response.data?.data) throw new Error('Paystack did not return a verified transfer.');
    return persistVerifiedTransfer(payout.id, response.data.data);
  }

  router.get('/provider/banks', authorizeRoles('rider', 'driver', 'seller', 'artisan', 'service_provider'), async (req, res) => {
    try {
      await resolveProviderType(pool, req.user);
      const response = await axios.get('https://api.paystack.co/bank?currency=NGN&country=nigeria', {
        headers: paystackHeaders(), timeout: 15000
      });
      const banks = Array.isArray(response.data?.data) ? response.data.data : [];
      return res.json({ success: true, banks: banks.filter(bank => bank.active !== false).map(bank => ({ name: bank.name, code: String(bank.code), type: bank.type || 'nuban' })) });
    } catch (error) { return handleRouteError(res, error, 'bank list'); }
  });

  router.get('/provider/bank-account', authorizeRoles('rider', 'driver', 'seller', 'artisan', 'service_provider'), async (req, res) => {
    try {
      await resolveProviderType(pool, req.user);
      const result = await pool.query(
        `SELECT id, provider_type, bank_code, bank_name, account_name, account_last4,
                verified_at, created_at, updated_at
         FROM provider_bank_accounts WHERE user_id = $1 AND is_active = TRUE LIMIT 1`, [req.user.id]
      );
      const account = result.rows[0] || null;
      return res.json({ success: true, bankAccount: account ? { ...account, maskedAccountNumber: maskAccountNumber(account.account_last4), isVerified: true } : null });
    } catch (error) { return handleRouteError(res, error, 'read bank account'); }
  });

  router.post('/provider/bank-account/resolve', authorizeRoles('rider', 'driver', 'seller', 'artisan', 'service_provider'), async (req, res) => {
    try {
      await resolveProviderType(pool, req.user);
      const accountNumber = String(req.body?.accountNumber || '').trim();
      const bankCode = String(req.body?.bankCode || '').trim();
      if (!/^\d{10}$/.test(accountNumber) || !/^\d{2,10}$/.test(bankCode)) {
        return res.status(422).json({ success: false, message: 'Enter a valid 10-digit account number and bank code.' });
      }
      const response = await axios.get(
        `https://api.paystack.co/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
        { headers: paystackHeaders(), timeout: 15000 }
      );
      const accountName = String(response.data?.data?.account_name || '').trim();
      if (response.data?.status !== true || !accountName) {
        return res.status(422).json({ success: false, message: 'Paystack could not verify this bank account.' });
      }
      const verificationToken = jwt.sign({
        sub: String(req.user.id),
        bankCode,
        accountHash: crypto.createHash('sha256').update(accountNumber).digest('hex'),
        accountName
      }, JWT_SECRET, { expiresIn: '10m', issuer: 'faga-bank-account-verification', audience: 'faga-provider-bank-account' });
      return res.json({ success: true, accountName, bankCode, verificationToken, expiresInSeconds: 600 });
    } catch (error) { return handleRouteError(res, error, 'resolve bank account'); }
  });

  router.post('/provider/bank-account', authorizeRoles('rider', 'driver', 'seller', 'artisan', 'service_provider'), async (req, res) => {
    let client;
    try {
      const providerType = await resolveProviderType(pool, req.user);
      const accountNumber = String(req.body?.accountNumber || '').trim();
      const bankCode = String(req.body?.bankCode || '').trim();
      const accountName = String(req.body?.accountName || '').trim();
      const verificationToken = String(req.body?.verificationToken || '').trim();
      if (!/^\d{10}$/.test(accountNumber) || !/^\d{2,10}$/.test(bankCode) || !accountName || accountName.length > 255 || !verificationToken) {
        return res.status(422).json({ success: false, message: 'Verified account number, bank code, account name and verification token are required.' });
      }
      const verified = jwt.verify(verificationToken, JWT_SECRET, {
        issuer: 'faga-bank-account-verification', audience: 'faga-provider-bank-account'
      });
      const accountHash = crypto.createHash('sha256').update(accountNumber).digest('hex');
      if (String(verified.sub) !== String(req.user.id) || verified.bankCode !== bankCode || verified.accountHash !== accountHash || normalizeAccountName(verified.accountName) !== normalizeAccountName(accountName)) {
        return res.status(422).json({ success: false, message: 'Bank verification expired or does not match these account details. Verify the account again.' });
      }
      const encrypted = encryptBankAccountNumber(accountNumber);
      const bankListResponse = await axios.get('https://api.paystack.co/bank?currency=NGN&country=nigeria', {
        headers: paystackHeaders(), timeout: 15000
      });
      const selectedBank = (Array.isArray(bankListResponse.data?.data) ? bankListResponse.data.data : [])
        .find(bank => String(bank.code) === bankCode && bank.active !== false);
      if (!selectedBank) return res.status(422).json({ success: false, message: 'The selected bank is not currently available for NGN transfers.' });
      const recipientResponse = await axios.post('https://api.paystack.co/transferrecipient', {
        type: 'nuban', name: accountName, account_number: accountNumber,
        bank_code: bankCode, currency: 'NGN',
        description: `FAGA provider ${providerType} user ${req.user.id}`
      }, { headers: paystackHeaders(), timeout: 15000 });
      const recipient = recipientResponse.data?.data;
      if (recipientResponse.data?.status !== true || !recipient?.recipient_code) throw new Error('Paystack did not create a valid transfer recipient.');
      const resolvedBankName = String(recipient.details?.bank_name || selectedBank.name).slice(0, 150);

      client = await pool.connect();
      await client.query('BEGIN');
      await client.query('UPDATE provider_bank_accounts SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND is_active = TRUE', [req.user.id]);
      const saved = await client.query(
        `INSERT INTO provider_bank_accounts (
           user_id, provider_type, bank_code, bank_name, account_name,
           account_number_ciphertext, account_number_iv, account_number_auth_tag,
           account_last4, paystack_recipient_code, is_active
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,TRUE)
         RETURNING id, provider_type, bank_code, bank_name, account_name, account_last4, verified_at`,
        [req.user.id, providerType, bankCode, resolvedBankName, accountName,
         encrypted.ciphertext, encrypted.iv, encrypted.authTag, encrypted.last4, recipient.recipient_code]
      );
      await client.query('COMMIT');
      return res.status(201).json({ success: true, message: 'Bank account verified and saved.', bankAccount: { ...saved.rows[0], maskedAccountNumber: maskAccountNumber(saved.rows[0].account_last4), isVerified: true } });
    } catch (error) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      if (error.name === 'TokenExpiredError' || error.name === 'JsonWebTokenError') {
        return res.status(422).json({ success: false, message: 'Bank verification token is invalid or expired. Verify the account again.' });
      }
      return handleRouteError(res, error, 'save bank account');
    } finally { if (client) client.release(); }
  });

  router.post('/provider/payouts', authorizeRoles('rider', 'driver', 'seller', 'artisan', 'service_provider'), async (req, res) => {
    let client;
    let amountKobo = null;
    let idempotencyKey = '';
    try {
      amountKobo = parseNairaToKobo(req.body?.amount);
      idempotencyKey = String(req.get('Idempotency-Key') || '').trim();
      if (!/^[A-Za-z0-9._:-]{16,120}$/.test(idempotencyKey)) {
        return res.status(422).json({ success: false, message: 'A unique Idempotency-Key header (16–120 letters, numbers or . _ : -) is required.' });
      }
      const providerType = await resolveProviderType(pool, req.user);
      client = await pool.connect();
      await client.query('BEGIN');
      const existing = await client.query('SELECT * FROM provider_payouts WHERE user_id = $1 AND idempotency_key = $2 FOR UPDATE', [req.user.id, idempotencyKey]);
      if (existing.rows.length) {
        const prior = existing.rows[0];
        await client.query('ROLLBACK');
        if (Number(prior.amount_kobo) !== amountKobo) return res.status(409).json({ success: false, message: 'This Idempotency-Key was already used for a different payout amount.' });
        return res.status(200).json({ success: true, duplicate: true, payout: serializePayout(prior) });
      }
      const bankResult = await client.query(
        `SELECT * FROM provider_bank_accounts WHERE user_id = $1 AND is_active = TRUE FOR UPDATE`, [req.user.id]
      );
      if (!bankResult.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, message: 'Add and verify a bank account before requesting a payout.' });
      }
      const walletResult = await client.query(
        `INSERT INTO wallets (user_id, balance) VALUES ($1, 0.00)
         ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
         RETURNING id, balance`, [req.user.id]
      );
      const wallet = walletResult.rows[0];
      const lockedWallet = await client.query('SELECT id, balance FROM wallets WHERE id = $1 FOR UPDATE', [wallet.id]);
      const balanceKobo = parseNairaToKobo(String(lockedWallet.rows[0].balance), { allowZero: true });
      if (balanceKobo < amountKobo) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, message: 'Insufficient available FAGA wallet balance.' });
      }
      const bank = bankResult.rows[0];
      const reference = `faga_payout_${crypto.randomUUID()}`;
      const amount = formatKoboAsNaira(amountKobo);
      await client.query('UPDATE wallets SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [amount, wallet.id]);
      const debit = await client.query(
        `INSERT INTO transactions (wallet_id, amount, type, status, description, payment_provider, payment_reference)
         VALUES ($1, $2, 'PROVIDER_PAYOUT_RESERVATION', 'PENDING', $3, 'internal', $4)
         RETURNING id`,
        [wallet.id, `-${amount}`, `Reserved for provider payout ${reference}`, reference]
      );
      const payout = await client.query(
        `INSERT INTO provider_payouts (
           user_id, wallet_id, bank_account_id, provider_type, amount, amount_kobo,
           status, idempotency_key, transfer_reference, recipient_code,
           bank_name, account_name, account_last4, debit_transaction_id
         ) VALUES ($1,$2,$3,$4,$5,$6,'REQUESTED',$7,$8,$9,$10,$11,$12,$13)
         RETURNING *`,
        [req.user.id, wallet.id, bank.id, providerType, amount, amountKobo,
         idempotencyKey, reference, bank.paystack_recipient_code,
         bank.bank_name, bank.account_name, bank.account_last4, debit.rows[0].id]
      );
      await client.query('COMMIT');
      return res.status(201).json({ success: true, message: 'Payout request submitted. It will be reviewed before transfer.', payout: serializePayout(payout.rows[0]) });
    } catch (error) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      if (error instanceof TypeError || error instanceof RangeError) return res.status(422).json({ success: false, message: error.message });
      if (error.code === '23505' && idempotencyKey) {
        const priorResult = await pool.query('SELECT * FROM provider_payouts WHERE user_id = $1 AND idempotency_key = $2 LIMIT 1', [req.user.id, idempotencyKey]);
        const prior = priorResult.rows[0];
        if (prior && amountKobo !== null && Number(prior.amount_kobo) === amountKobo) {
          return res.status(200).json({ success: true, duplicate: true, payout: serializePayout(prior) });
        }
        return res.status(409).json({ success: false, message: 'This Idempotency-Key was already used for a different payout request.' });
      }
      return handleRouteError(res, error, 'create payout');
    } finally { if (client) client.release(); }
  });

  router.get('/provider/payouts', authorizeRoles('rider', 'driver', 'seller', 'artisan', 'service_provider'), async (req, res) => {
    try {
      await resolveProviderType(pool, req.user);
      const result = await pool.query(
        `SELECT * FROM provider_payouts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`, [req.user.id]
      );
      return res.json({ success: true, payouts: result.rows.map(serializePayout) });
    } catch (error) { return handleRouteError(res, error, 'list provider payouts'); }
  });

  router.get('/admin/provider-payouts', authorizeSuperAdmin, async (req, res) => {
    try {
      const status = String(req.query.status || '').trim().toUpperCase();
      const allowed = new Set(['REQUESTED','INITIATING','OTP_REQUIRED','PROCESSING','RECONCILIATION_REQUIRED','PAID','FAILED','REVERSED','CANCELLED']);
      if (status && !allowed.has(status)) return res.status(422).json({ success: false, message: 'Invalid payout status filter.' });
      const result = await pool.query(
        `SELECT p.*, u.name AS provider_name, u.email AS provider_email, u.phone AS provider_phone
         FROM provider_payouts p JOIN users u ON u.id = p.user_id
         WHERE ($1 = '' OR p.status = $1)
         ORDER BY CASE WHEN p.status IN ('REQUESTED','RECONCILIATION_REQUIRED','OTP_REQUIRED') THEN 0 ELSE 1 END,
                  p.created_at ASC LIMIT 250`, [status]
      );
      return res.json({ success: true, payouts: result.rows.map(row => ({ ...serializePayout(row), provider: { id: row.user_id, name: row.provider_name, email: row.provider_email, phone: row.provider_phone } })) });
    } catch (error) { return handleRouteError(res, error, 'admin list payouts'); }
  });

  router.post('/admin/provider-payouts/:id/reject', authorizeSuperAdmin, async (req, res) => {
    const payoutId = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    if (!Number.isSafeInteger(payoutId) || payoutId <= 0 || !reason || reason.length > 1000) return res.status(422).json({ success: false, message: 'A valid payout ID and rejection reason (1–1,000 characters) are required.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const payout = await getPayoutForUpdate(client, payoutId);
      if (!payout) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Payout request not found.' }); }
      if (payout.status !== 'REQUESTED') { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'Only a newly requested payout can be rejected.' }); }
      await client.query('UPDATE wallets SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [payout.amount, payout.wallet_id]);
      const reversal = await client.query(
        `INSERT INTO transactions (wallet_id, amount, type, status, description, payment_provider, payment_reference)
         VALUES ($1,$2,'PROVIDER_PAYOUT_REVERSAL','COMPLETED',$3,'internal',$4) RETURNING id`,
        [payout.wallet_id, payout.amount, `Rejected payout #${payout.id}: ${reason}`, `${payout.transfer_reference}-reversal`]
      );
      await client.query(
        `UPDATE provider_payouts SET status = 'CANCELLED', reversal_transaction_id = $2,
           reviewed_by = $3, reviewed_at = CURRENT_TIMESTAMP, failed_at = CURRENT_TIMESTAMP,
           failure_reason = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [payout.id, reversal.rows[0].id, req.user.id, reason]
      );
      await client.query(`UPDATE transactions SET status = 'CANCELLED' WHERE id = $1`, [payout.debit_transaction_id]);
      await client.query('COMMIT');
      return res.json({ success: true, message: 'Payout rejected and reserved wallet funds restored.' });
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); return handleRouteError(res, error, 'reject payout'); }
    finally { client.release(); }
  });

  router.post('/admin/provider-payouts/:id/approve', authorizeSuperAdmin, async (req, res) => {
    const payoutId = Number(req.params.id);
    if (!Number.isSafeInteger(payoutId) || payoutId <= 0) return res.status(422).json({ success: false, message: 'Invalid payout ID.' });
    try {
      const result = await submitTransfer(payoutId, req.user.id);
      return res.json({ success: true, message: 'Payout transfer submitted or reconciled.', payout: result });
    } catch (error) { return handleRouteError(res, error, 'approve payout'); }
  });

  router.post('/admin/provider-payouts/:id/finalize', authorizeSuperAdmin, async (req, res) => {
    const payoutId = Number(req.params.id);
    const otp = String(req.body?.otp || '').trim();

    if (!Number.isSafeInteger(payoutId) || payoutId <= 0 || !/^\d{4,12}$/.test(otp)) {
      return res.status(422).json({ success: false, message: 'A valid payout ID and transfer OTP are required.' });
    }

    let payout;

    try {
      // Claim the OTP operation under a row lock before contacting Paystack.
      const client = await pool.connect();

      try {
        await client.query('BEGIN');
        const found = await client.query(
          'SELECT * FROM provider_payouts WHERE id = $1 FOR UPDATE',
          [payoutId]
        );

        payout = found.rows[0];

        if (!payout) {
          await client.query('ROLLBACK');
          return res.status(404).json({ success: false, message: 'Payout request not found.' });
        }

        if (payout.status !== 'OTP_REQUIRED' || !payout.transfer_code) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: 'This payout is not waiting for OTP approval. Reconcile it if its status is uncertain.'
          });
        }

        await client.query(
          `UPDATE provider_payouts
           SET status = 'INITIATING', updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [payout.id]
        );

        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }

      const response = await axios.post(
        'https://api.paystack.co/transfer/finalize_transfer',
        { transfer_code: payout.transfer_code, otp },
        { headers: paystackHeaders(), timeout: 20000 }
      );

      const data = response.data?.data;
      if (response.data?.status !== true || !data) {
        await markReconciliationRequired(
          payout.id,
          'OTP finalization response was inconclusive. Verify the existing transfer before another OTP attempt.'
        );

        return res.status(409).json({
          success: false,
          message: 'Paystack did not confirm OTP finalization. Funds remain reserved; reconcile this payout before retrying.'
        });
      }

      const result = await persistVerifiedTransfer(payout.id, data);

      return res.json({
        success: true,
        message: 'Transfer OTP submitted and verified.',
        payout: result
      });
    } catch (error) {
      if (payout) {
        await markReconciliationRequired(
          payout.id,
          'OTP finalization could not be conclusively verified. Reconcile the existing transfer before retrying.'
        ).catch(() => {});

        return res.status(409).json({
          success: false,
          message: 'OTP finalization result is uncertain. Funds remain reserved; reconcile the existing transfer before retrying.'
        });
      }

      return handleRouteError(res, error, 'finalize payout');
    }
  });

  router.post('/admin/provider-payouts/:id/reconcile', authorizeSuperAdmin, async (req, res) => {
    const payoutId = Number(req.params.id);
    if (!Number.isSafeInteger(payoutId) || payoutId <= 0) return res.status(422).json({ success: false, message: 'Invalid payout ID.' });
    try {
      const result = await reconcileTransfer(payoutId);
      return res.json({ success: true, message: 'Payout status reconciled with Paystack.', payout: result });
    } catch (error) { return handleRouteError(res, error, 'reconcile payout'); }
  });

  return router;

  function serializePayout(row) {
    return {
      id: Number(row.id), providerType: row.provider_type,
      amount: Number(row.amount), currency: row.currency,
      status: row.status, transferReference: row.transfer_reference,
      bankName: row.bank_name, accountName: row.account_name,
      accountNumber: maskAccountNumber(row.account_last4),
      requestedAt: row.requested_at, reviewedAt: row.reviewed_at,
      paidAt: row.paid_at, failedAt: row.failed_at,
      failureReason: row.failure_reason || null
    };
  }
}

async function processProviderTransferWebhook({ pool, axios, event }) {
  const reference = String(event?.data?.reference || '').trim();
  if (!reference || reference.length > 64) throw new Error('Transfer webhook reference is missing or invalid.');
  const allowedEvents = new Set(['transfer.success', 'transfer.failed', 'transfer.reversed']);
  if (!allowedEvents.has(event.event)) throw new Error('Unsupported Paystack transfer event.');
  if (!process.env.PAYSTACK_SECRET_KEY) throw new Error('PAYSTACK_SECRET_KEY is not configured for transfer verification.');

  // Confirm the current provider-side state; webhook event payloads alone do not settle the ledger.
  const verifiedResponse = await axios.get(
    `https://api.paystack.co/transfer/verify/${encodeURIComponent(reference)}`,
    { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` }, timeout: 15000 }
  );
  const transfer = verifiedResponse.data?.data;
  if (verifiedResponse.data?.status !== true || !transfer || transfer.reference !== reference ||
      !Number.isSafeInteger(Number(transfer.amount)) || String(transfer.currency || '').toUpperCase() !== 'NGN' ||
      (event.data?.id != null && transfer.id != null && String(event.data.id) !== String(transfer.id))) {
    throw new Error('Paystack transfer verification did not match the webhook reference, amount or currency.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const eventKey = `${event.event}:${String(event.data?.id || reference)}`;
    const claimed = await client.query(
      `INSERT INTO paystack_webhook_events (event_key, event_type, payment_reference, processing_status)
       VALUES ($1,$2,$3,'PROCESSING') ON CONFLICT (event_key) DO NOTHING RETURNING id`,
      [eventKey, event.event, reference]
    );
    if (!claimed.rows.length) {
      await client.query('ROLLBACK');
      return { duplicate: true, reference };
    }
    const payoutResult = await client.query('SELECT * FROM provider_payouts WHERE transfer_reference = $1 FOR UPDATE', [reference]);
    const payout = payoutResult.rows[0];
    if (!payout) {
      await client.query(
        `UPDATE paystack_webhook_events SET processing_status = 'IGNORED', processed_at = CURRENT_TIMESTAMP,
           last_error = 'Verified Paystack transfer has no matching FAGA provider payout.' WHERE event_key = $1`, [eventKey]
      );
      await client.query('COMMIT');
      return { duplicate: false, unmatched: true, reference, status: null };
    }
    if (Number(transfer.amount) !== Number(payout.amount_kobo) || String(transfer.currency).toUpperCase() !== 'NGN') {
      throw new Error('Verified Paystack transfer amount or currency does not match the FAGA payout.');
    }
    // Paystack's verified current state is authoritative. Events can be delivered
    // late or out of order, so do not let an older event overwrite a newer state.
    const status = mapPaystackTransferStatus(transfer.status);
    if (!['PAID', 'FAILED', 'REVERSED'].includes(status)) {
      throw new Error(`Paystack transfer is not in a final state yet (current status: ${transfer.status}). The webhook should be retried.`);
    }

    // Reuse the same ledger settlement logic as the authenticated admin reconciliation route.
    await applyWebhookTransferStatus(client, payout, transfer);
    await client.query(
      `UPDATE paystack_webhook_events SET processing_status = 'PROCESSED', processed_at = CURRENT_TIMESTAMP,
         last_error = NULL WHERE event_key = $1`, [eventKey]
    );
    await client.query('COMMIT');
    return { duplicate: false, reference, status };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function applyWebhookTransferStatus(client, payout, transferData) {
  const transferStatus = mapPaystackTransferStatus(transferData.status);
  const transferId = Number.isSafeInteger(Number(transferData.id)) ? Number(transferData.id) : null;
  if (transferStatus === 'PAID') {
    if (payout.reversal_transaction_id || ['FAILED', 'REVERSED', 'CANCELLED'].includes(payout.status)) {
      await client.query(
        `UPDATE provider_payouts SET status = 'RECONCILIATION_REQUIRED',
           failure_reason = 'Verified transfer success conflicts with an earlier wallet reversal; manual reconciliation required.',
           transfer_id = COALESCE($2, transfer_id), last_reconciled_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [payout.id, transferId]
      );
      return;
    }
    await client.query(
      `UPDATE provider_payouts SET status = 'PAID', transfer_id = COALESCE($2, transfer_id),
         transfer_code = COALESCE($3, transfer_code), paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP),
         failure_reason = NULL, last_reconciled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`, [payout.id, transferId, transferData.transfer_code || null]
    );
    await client.query(`UPDATE transactions SET status = 'COMPLETED' WHERE id = $1`, [payout.debit_transaction_id]);
    return;
  }
  if (transferStatus === 'FAILED' || transferStatus === 'REVERSED') {
    if (!payout.reversal_transaction_id) {
      await client.query('UPDATE wallets SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [payout.amount, payout.wallet_id]);
      const reversal = await client.query(
        `INSERT INTO transactions (wallet_id, amount, type, status, description, payment_provider, payment_reference)
         VALUES ($1,$2,'PROVIDER_PAYOUT_REVERSAL','COMPLETED',$3,'internal',$4) RETURNING id`,
        [payout.wallet_id, payout.amount, `Wallet restoration for Paystack ${transferStatus.toLowerCase()} payout #${payout.id}`, `${payout.transfer_reference}-reversal`]
      );
      await client.query(
        `UPDATE provider_payouts SET status = $2, reversal_transaction_id = $3,
           transfer_id = COALESCE($4, transfer_id), transfer_code = COALESCE($5, transfer_code),
           failed_at = COALESCE(failed_at, CURRENT_TIMESTAMP), failure_reason = $6,
           last_reconciled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [payout.id, transferStatus, reversal.rows[0].id, transferId, transferData.transfer_code || null,
         String(transferData.failures || transferData.reason || `Paystack transfer ${transferStatus.toLowerCase()}.`).slice(0, 2000)]
      );
      await client.query('UPDATE transactions SET status = $2 WHERE id = $1', [payout.debit_transaction_id, transferStatus]);
    } else {
      await client.query(
        `UPDATE provider_payouts SET status = $2, transfer_id = COALESCE($3, transfer_id),
           transfer_code = COALESCE($4, transfer_code), failure_reason = $5,
           last_reconciled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [payout.id, transferStatus, transferId, transferData.transfer_code || null,
          String(transferData.failures || transferData.reason || `Paystack transfer ${transferStatus.toLowerCase()}.`).slice(0, 2000)]
      );
    }
    return;
  }
  await client.query(
    `UPDATE provider_payouts SET status = $2, transfer_id = COALESCE($3, transfer_id),
       transfer_code = COALESCE($4, transfer_code), last_reconciled_at = CURRENT_TIMESTAMP,
       updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [payout.id, transferStatus, transferId, transferData.transfer_code || null]
  );
}

module.exports = {
  resolveApprovedProviderType,
  PROVIDER_PAYOUT_SCHEMA,
  createProviderPayoutRouter,
  processProviderTransferWebhook,
  parseNairaToKobo,
  formatKoboAsNaira,
  getBankEncryptionKey,
  encryptBankAccountNumber,
  decryptBankAccountNumber,
  mapPaystackTransferStatus,
  normalizeAccountName,
  maskAccountNumber,
  applyWebhookTransferStatus
};
