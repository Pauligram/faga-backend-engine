'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  parseNairaToKobo,
  formatKoboAsNaira,
  getBankEncryptionKey,
  encryptBankAccountNumber,
  decryptBankAccountNumber,
  mapPaystackTransferStatus,
  normalizeAccountName,
  maskAccountNumber
} = require('./provider-payouts');

const testKey = crypto.randomBytes(32).toString('hex');
const testEnv = { FAGA_BANK_DATA_ENCRYPTION_KEY: testKey };

test('converts Naira decimal strings to exact integer kobo', () => {
  assert.equal(parseNairaToKobo('1'), 100);
  assert.equal(parseNairaToKobo('100.5'), 10050);
  assert.equal(parseNairaToKobo('100.05'), 10005);
  assert.equal(parseNairaToKobo('0.01'), 1);
  assert.equal(parseNairaToKobo('0.00', { allowZero: true }), 0);
});

test('rejects zero, negative, malformed and over-precision payout amounts', () => {
  for (const value of ['0', '-1', '1.001', '1e3', '1,000', '', '  ']) {
    assert.throws(() => parseNairaToKobo(value));
  }
});

test('formats integer kobo as a two-decimal Naira string', () => {
  assert.equal(formatKoboAsNaira(1), '0.01');
  assert.equal(formatKoboAsNaira(10005), '100.05');
  assert.equal(formatKoboAsNaira(0), '0.00');
  assert.throws(() => formatKoboAsNaira(-1));
  assert.throws(() => formatKoboAsNaira(1.2));
});

test('requires a 32-byte bank-data encryption key', () => {
  assert.throws(() => getBankEncryptionKey({}), { code: 'BANK_ENCRYPTION_NOT_CONFIGURED' });
  assert.throws(() => getBankEncryptionKey({ FAGA_BANK_DATA_ENCRYPTION_KEY: 'short' }), { code: 'BANK_ENCRYPTION_KEY_INVALID' });
  assert.equal(getBankEncryptionKey(testEnv).length, 32);
  assert.equal(getBankEncryptionKey({ FAGA_BANK_DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64') }).length, 32);
});

test('encrypts bank account numbers with authenticated encryption and decrypts them', () => {
  const encrypted = encryptBankAccountNumber('0123456789', testEnv);
  assert.notEqual(encrypted.ciphertext, '0123456789');
  assert.equal(encrypted.last4, '6789');
  assert.equal(decryptBankAccountNumber({
    ciphertext: encrypted.ciphertext,
    iv: encrypted.iv,
    authTag: encrypted.authTag
  }, testEnv), '0123456789');
});

test('rejects invalid account numbers before encryption', () => {
  for (const value of ['123456789', '12345678901', '12345abcde', '']) {
    assert.throws(() => encryptBankAccountNumber(value, testEnv));
  }
});

test('authenticated encryption detects ciphertext or tag tampering', () => {
  const encrypted = encryptBankAccountNumber('0123456789', testEnv);
  const tampered = { ...encrypted, authTag: crypto.randomBytes(16).toString('hex') };
  assert.throws(() => decryptBankAccountNumber({
    ciphertext: tampered.ciphertext,
    iv: tampered.iv,
    authTag: tampered.authTag
  }, testEnv));
});

test('maps Paystack transfer states to FAGA payout states', () => {
  assert.equal(mapPaystackTransferStatus('pending'), 'PROCESSING');
  assert.equal(mapPaystackTransferStatus('received'), 'PROCESSING');
  assert.equal(mapPaystackTransferStatus('otp'), 'OTP_REQUIRED');
  assert.equal(mapPaystackTransferStatus('success'), 'PAID');
  assert.equal(mapPaystackTransferStatus('failed'), 'FAILED');
  assert.equal(mapPaystackTransferStatus('reversed'), 'REVERSED');
  assert.equal(mapPaystackTransferStatus('blocked'), 'RECONCILIATION_REQUIRED');
  assert.equal(mapPaystackTransferStatus('unexpected'), 'RECONCILIATION_REQUIRED');
});

test('normalizes account names for confirmation comparisons', () => {
  assert.equal(normalizeAccountName('  JOHN   DOE '), 'john doe');
  assert.equal(normalizeAccountName('Jane Doe'), normalizeAccountName(' jane  doe '));
});

test('masks account numbers without exposing the full value', () => {
  assert.equal(maskAccountNumber('1234567890'), '••••7890');
  assert.equal(maskAccountNumber('7890'), '••••7890');
  assert.equal(maskAccountNumber(''), null);
});

test('failed and reversed transfer events restore a reserved wallet amount only once', async () => {
  const { applyWebhookTransferStatus } = require('./provider-payouts');
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      if (String(sql).includes('INSERT INTO transactions')) return { rows: [{ id: 901 }] };
      return { rows: [] };
    }
  };
  const payout = {
    id: 7, wallet_id: 12, amount: '250.00', amount_kobo: '25000',
    debit_transaction_id: 88, transfer_reference: 'faga_payout_test_123456789',
    status: 'PROCESSING', reversal_transaction_id: null
  };

  await applyWebhookTransferStatus(client, payout, {
    id: 123, reference: payout.transfer_reference, amount: 25000,
    currency: 'NGN', status: 'failed', failures: 'Bank rejected transfer'
  });
  assert.equal(calls.filter(call => call.sql.includes('UPDATE wallets SET balance = balance +')).length, 1);
  assert.equal(calls.filter(call => call.sql.includes('INSERT INTO transactions')).length, 1);

  calls.length = 0;
  await applyWebhookTransferStatus(client, { ...payout, status: 'FAILED', reversal_transaction_id: 901 }, {
    id: 123, reference: payout.transfer_reference, amount: 25000,
    currency: 'NGN', status: 'reversed', reason: 'Transfer reversed'
  });
  assert.equal(calls.filter(call => call.sql.includes('UPDATE wallets SET balance = balance +')).length, 0);
  assert.equal(calls.filter(call => call.sql.includes('INSERT INTO transactions')).length, 0);
  assert.ok(calls.some(call => call.sql.includes('UPDATE provider_payouts SET status = $2') && call.params[1] === 'REVERSED'));
});

test('a success reported after wallet reversal is held for manual reconciliation', async () => {
  const { applyWebhookTransferStatus } = require('./provider-payouts');
  const calls = [];
  const client = { async query(sql, params) { calls.push({ sql: String(sql), params }); return { rows: [] }; } };
  const payout = {
    id: 8, wallet_id: 12, amount: '100.00', amount_kobo: '10000',
    debit_transaction_id: 89, transfer_reference: 'faga_payout_test_987654321',
    status: 'REVERSED', reversal_transaction_id: 902
  };
  await applyWebhookTransferStatus(client, payout, {
    id: 124, reference: payout.transfer_reference, amount: 10000,
    currency: 'NGN', status: 'success'
  });
  assert.ok(calls.some(call => call.sql.includes("status = 'RECONCILIATION_REQUIRED'")));
  assert.equal(calls.some(call => call.sql.includes('UPDATE wallets SET balance = balance +')), false);
  assert.equal(calls.some(call => call.sql.includes("UPDATE transactions SET status = 'COMPLETED'")), false);
});

// ---------- provider approval rules ----------

const { resolveApprovedProviderType } = require('./provider-payouts');

function createApprovalMockDb(account, applicationApproved = false) {
  return {
    async query(sql, params) {
      const query = sql.replace(/\s+/g, ' ').trim().toLowerCase();

      if (query.includes('from users where id = $1')) {
        return { rows: account ? [account] : [] };
      }

      if (query.includes('from rider_applications')) {
        return { rows: applicationApproved ? [{ id: 1 }] : [] };
      }

      if (query.includes('from seller_applications')) {
        return { rows: applicationApproved ? [{ id: 1 }] : [] };
      }

      throw new Error(`Unexpected approval test query: ${query}`);
    }
  };
}

test('allows an active rider with an approved rider application', async () => {
  const db = createApprovalMockDb(
    { id: 10, role: 'rider', is_active: true },
    true
  );

  assert.equal(
    await resolveApprovedProviderType(db, { id: 10, role: 'rider' }),
    'rider'
  );
});

test('rejects a rider without an approved application', async () => {
  const db = createApprovalMockDb(
    { id: 11, role: 'rider', is_active: true },
    false
  );

  await assert.rejects(
    resolveApprovedProviderType(db, { id: 11, role: 'rider' }),
    error => error.statusCode === 403 && /application must be approved/i.test(error.message)
  );
});

test('allows an active seller with an approved application and profile', async () => {
  const db = createApprovalMockDb(
    { id: 12, role: 'seller', is_active: true },
    true
  );

  assert.equal(
    await resolveApprovedProviderType(db, { id: 12, role: 'seller' }),
    'seller'
  );
});

test('rejects a seller without an approved application and profile', async () => {
  const db = createApprovalMockDb(
    { id: 13, role: 'seller', is_active: true },
    false
  );

  await assert.rejects(
    resolveApprovedProviderType(db, { id: 13, role: 'seller' }),
    error => error.statusCode === 403 && /seller application and profile/i.test(error.message)
  );
});

test('rejects inactive provider accounts even when their application is approved', async () => {
  const db = createApprovalMockDb(
    { id: 14, role: 'rider', is_active: false },
    true
  );

  await assert.rejects(
    resolveApprovedProviderType(db, { id: 14, role: 'rider' }),
    error => error.statusCode === 403 && /inactive/i.test(error.message)
  );
});

test('blocks artisan payouts until administrative verification is implemented', async () => {
  const db = createApprovalMockDb(
    { id: 15, role: 'artisan', is_active: true },
    true
  );

  await assert.rejects(
    resolveApprovedProviderType(db, { id: 15, role: 'artisan' }),
    error => error.statusCode === 403 && /administrative verification/i.test(error.message)
  );
});

test('blocks legacy driver role from provider payouts', async () => {
  const db = createApprovalMockDb(
    { id: 16, role: 'driver', is_active: true },
    true
  );

  await assert.rejects(
    resolveApprovedProviderType(db, { id: 16, role: 'driver' }),
    error => error.statusCode === 403
  );
});

test('rejects missing database accounts', async () => {
  const db = createApprovalMockDb(null);

  await assert.rejects(
    resolveApprovedProviderType(db, { id: 17, role: 'rider' }),
    error => error.statusCode === 403
  );
});

test('rejects requests without a user ID', async () => {
  const db = createApprovalMockDb(null);

  await assert.rejects(
    resolveApprovedProviderType(db, {}),
    error => error.statusCode === 403
  );
});


const { createProviderPayoutRouter } = require('./provider-payouts');

function createPayoutRouteHarness({ initialStatus = 'REQUESTED', transferCode = null, axios }) {
  const payout = {
    id: 501,
    user_id: 77,
    wallet_id: 88,
    debit_transaction_id: 99,
    amount: '5000.00',
    amount_kobo: 500000,
    status: initialStatus,
    transfer_reference: 'faga_payout_route_test_501',
    recipient_code: 'RCP_test_501',
    transfer_code: transferCode,
    reversal_transaction_id: null
  };

  const sqlCalls = [];
  const routes = new Map();

  const pool = {
    async connect() {
      return {
        async query(sql, params = []) {
          sqlCalls.push({ sql, params });
          const normalized = sql.replace(/\s+/g, ' ').trim();

          if (normalized === 'SELECT * FROM provider_payouts WHERE id = $1 FOR UPDATE') {
            return { rows: [{ ...payout }] };
          }

          if (normalized.includes("UPDATE provider_payouts SET status = 'INITIATING'")) {
            payout.status = 'INITIATING';
            return { rows: [] };
          }

          return { rows: [] };
        },
        release() {}
      };
    },

    async query(sql, params = []) {
      sqlCalls.push({ sql, params });
      const normalized = sql.replace(/\s+/g, ' ').trim();

      if (normalized.startsWith('UPDATE provider_payouts SET status = \'RECONCILIATION_REQUIRED\'')) {
        payout.status = 'RECONCILIATION_REQUIRED';
        payout.failure_reason = params[1];
      }

      return { rows: [] };
    }
  };

  const express = {
    Router() {
      return {
        get(path, ...handlers) {
          routes.set(`GET ${path}`, handlers[handlers.length - 1]);
        },
        post(path, ...handlers) {
          routes.set(`POST ${path}`, handlers[handlers.length - 1]);
        }
      };
    }
  };

  const router = createProviderPayoutRouter({
    express,
    pool,
    axios,
    jwt: {},
    JWT_SECRET: 'test-secret',
    authorizeRoles: () => (_req, _res, next) => next(),
    authorizeSuperAdmin: (_req, _res, next) => next()
  });

  async function invoke(method, path, { params = {}, body = {}, user = { id: 900 } } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.equal(typeof handler, 'function', `Route not registered: ${method} ${path}`);

    const response = {
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(value) {
        this.body = value;
        return this;
      }
    };

    await handler({ params, body, user, query: {}, get: () => '' }, response);
    return response;
  }

  return { payout, sqlCalls, invoke };
}

test('Paystack transfer timeout reserves funds and a later approval does not create a second transfer', async () => {
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_provider_payout_routes';

  let postCount = 0;
  let getCount = 0;

  const axios = {
    async post() {
      postCount += 1;
      const error = new Error('Network timeout');
      error.code = 'ECONNABORTED';
      throw error;
    },
    async get() {
      getCount += 1;
      throw new Error('Transfer not independently verifiable yet');
    }
  };

  const harness = createPayoutRouteHarness({ axios });

  const first = await harness.invoke('POST', '/admin/provider-payouts/:id/approve', {
    params: { id: '501' }
  });

  assert.equal(first.statusCode, 409);
  assert.equal(harness.payout.status, 'RECONCILIATION_REQUIRED');
  assert.equal(postCount, 1);

  const second = await harness.invoke('POST', '/admin/provider-payouts/:id/approve', {
    params: { id: '501' }
  });

  assert.equal(second.statusCode, 409);
  assert.equal(harness.payout.status, 'RECONCILIATION_REQUIRED');
  assert.equal(postCount, 1);
  assert.equal(getCount, 1);

  assert.equal(
    harness.sqlCalls.some(call => /UPDATE wallets SET balance = balance \+/.test(call.sql)),
    false,
    'An uncertain transfer must not refund reserved wallet funds.'
  );
});

test('Paystack rejection without verified transfer data does not refund the wallet', async () => {
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_provider_payout_routes';

  let postCount = 0;

  const axios = {
    async post() {
      postCount += 1;
      return { data: { status: false, message: 'Transfer request rejected' } };
    },
    async get() {
      throw new Error('Not expected in this test');
    }
  };

  const harness = createPayoutRouteHarness({ axios });

  const response = await harness.invoke('POST', '/admin/provider-payouts/:id/approve', {
    params: { id: '501' }
  });

  assert.equal(response.statusCode, 409);
  assert.equal(harness.payout.status, 'RECONCILIATION_REQUIRED');
  assert.equal(postCount, 1);

  assert.equal(
    harness.sqlCalls.some(call => /UPDATE wallets SET balance = balance \+/.test(call.sql)),
    false,
    'An unverified rejection response must not trigger a wallet refund.'
  );
});

test('OTP timeout prevents a second finalization attempt until reconciliation', async () => {
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_provider_payout_routes';

  let finalizeCount = 0;

  const axios = {
    async post(url) {
      if (url.includes('/transfer/finalize_transfer')) {
        finalizeCount += 1;
        throw new Error('OTP finalization timed out');
      }
      throw new Error(`Unexpected Paystack POST: ${url}`);
    },
    async get() {
      throw new Error('Not expected in this test');
    }
  };

  const harness = createPayoutRouteHarness({
    initialStatus: 'OTP_REQUIRED',
    transferCode: 'TRF_test_501',
    axios
  });

  const first = await harness.invoke('POST', '/admin/provider-payouts/:id/finalize', {
    params: { id: '501' },
    body: { otp: '123456' }
  });

  assert.equal(first.statusCode, 409);
  assert.equal(harness.payout.status, 'RECONCILIATION_REQUIRED');
  assert.equal(finalizeCount, 1);

  const second = await harness.invoke('POST', '/admin/provider-payouts/:id/finalize', {
    params: { id: '501' },
    body: { otp: '123456' }
  });

  assert.equal(second.statusCode, 409);
  assert.equal(finalizeCount, 1);
  assert.equal(harness.payout.status, 'RECONCILIATION_REQUIRED');
});
