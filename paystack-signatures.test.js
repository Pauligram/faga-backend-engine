'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  fagaSafeHexCompare,
  verifyFagaPaystackSignature
} = require('./paystack-signatures');

const originalWebhookSecret = process.env.PAYSTACK_WEBHOOK_SECRET;
const originalSecretKey = process.env.PAYSTACK_SECRET_KEY;

const webhookSecret = 'whsec_test_signing_secret_for_faga';
const secretKey = 'sk_test_faga_paystack_secret';

const rawBody = Buffer.from(
  JSON.stringify({
    event: 'charge.success',
    data: {
      id: 123456,
      reference: 'FAGA-TEST-REFERENCE',
      status: 'success'
    }
  }),
  'utf8'
);

function createRequest(rawBodyValue, headers = {}) {
  return {
    rawBody: rawBodyValue,

    get(name) {
      const key = Object.keys(headers).find(
        header => header.toLowerCase() === name.toLowerCase()
      );

      return key ? headers[key] : undefined;
    }
  };
}

function createModernSignature(body, timestamp, secret = webhookSecret) {
  const signature = crypto
    .createHmac('sha512', secret)
    .update(Buffer.concat([
      Buffer.from(`${timestamp}.`, 'utf8'),
      body
    ]))
    .digest('hex');

  return `t=${timestamp},v1=whk_test:${signature}`;
}

function createLegacySignature(body, secret = secretKey) {
  return crypto
    .createHmac('sha512', secret)
    .update(body)
    .digest('hex');
}

test.beforeEach(() => {
  process.env.PAYSTACK_WEBHOOK_SECRET = webhookSecret;
  process.env.PAYSTACK_SECRET_KEY = secretKey;
});

test.after(() => {
  if (originalWebhookSecret === undefined) {
    delete process.env.PAYSTACK_WEBHOOK_SECRET;
  } else {
    process.env.PAYSTACK_WEBHOOK_SECRET = originalWebhookSecret;
  }

  if (originalSecretKey === undefined) {
    delete process.env.PAYSTACK_SECRET_KEY;
  } else {
    process.env.PAYSTACK_SECRET_KEY = originalSecretKey;
  }
});

test('accepts a valid modern Paystack signature', () => {
  const timestamp = Math.floor(Date.now() / 1000);

  const req = createRequest(rawBody, {
    'Paystack-Signature': createModernSignature(rawBody, timestamp)
  });

  assert.equal(verifyFagaPaystackSignature(req), true);
});

test('accepts multiple modern v1 signatures during key rotation', () => {
  const timestamp = Math.floor(Date.now() / 1000);

  const validSignature = createModernSignature(rawBody, timestamp)
    .split(',')[1];

  const header = [
    `t=${timestamp}`,
    'v1=whk_old:invalid',
    validSignature
  ].join(',');

  const req = createRequest(rawBody, {
    'Paystack-Signature': header
  });

  assert.equal(verifyFagaPaystackSignature(req), true);
});

test('rejects an incorrect modern signature', () => {
  const timestamp = Math.floor(Date.now() / 1000);

  const req = createRequest(rawBody, {
    'Paystack-Signature': `t=${timestamp},v1=whk_test:${'a'.repeat(128)}`
  });

  assert.equal(verifyFagaPaystackSignature(req), false);
});

test('rejects a modern signature with an expired timestamp', () => {
  const timestamp = Math.floor(Date.now() / 1000) - 301;

  const req = createRequest(rawBody, {
    'Paystack-Signature': createModernSignature(rawBody, timestamp)
  });

  assert.equal(verifyFagaPaystackSignature(req), false);
});

test('rejects a modern signature with a future timestamp outside tolerance', () => {
  const timestamp = Math.floor(Date.now() / 1000) + 301;

  const req = createRequest(rawBody, {
    'Paystack-Signature': createModernSignature(rawBody, timestamp)
  });

  assert.equal(verifyFagaPaystackSignature(req), false);
});

test('rejects a malformed modern signature header', () => {
  const req = createRequest(rawBody, {
    'Paystack-Signature': 't=invalid,v1=whk_test:invalid'
  });

  assert.equal(verifyFagaPaystackSignature(req), false);
});

test('rejects modern signature when signing secret is missing', () => {
  delete process.env.PAYSTACK_WEBHOOK_SECRET;

  const timestamp = Math.floor(Date.now() / 1000);

  const req = createRequest(rawBody, {
    'Paystack-Signature': createModernSignature(rawBody, timestamp)
  });

  assert.equal(verifyFagaPaystackSignature(req), false);
});

test('accepts a valid legacy Paystack signature', () => {
  const req = createRequest(rawBody, {
    'x-paystack-signature': createLegacySignature(rawBody)
  });

  assert.equal(verifyFagaPaystackSignature(req), true);
});

test('rejects an incorrect legacy Paystack signature', () => {
  const req = createRequest(rawBody, {
    'x-paystack-signature': 'a'.repeat(128)
  });

  assert.equal(verifyFagaPaystackSignature(req), false);
});

test('rejects a legacy signature when the secret key is missing', () => {
  delete process.env.PAYSTACK_SECRET_KEY;

  const req = createRequest(rawBody, {
    'x-paystack-signature': createLegacySignature(rawBody)
  });

  assert.equal(verifyFagaPaystackSignature(req), false);
});

test('rejects requests without a captured raw body', () => {
  const req = createRequest(undefined, {
    'x-paystack-signature': createLegacySignature(rawBody)
  });

  assert.equal(verifyFagaPaystackSignature(req), false);
});

test('rejects a modified request body', () => {
  const signature = createLegacySignature(rawBody);

  const modifiedBody = Buffer.from(
    rawBody.toString('utf8') + ' ',
    'utf8'
  );

  const req = createRequest(modifiedBody, {
    'x-paystack-signature': signature
  });

  assert.equal(verifyFagaPaystackSignature(req), false);
});

test('rejects malformed hexadecimal signatures safely', () => {
  assert.equal(fagaSafeHexCompare('invalid', 'invalid'), false);
  assert.equal(fagaSafeHexCompare('a'.repeat(128), 'xyz'), false);
  assert.equal(fagaSafeHexCompare(null, 'a'.repeat(128)), false);
  assert.equal(fagaSafeHexCompare('a'.repeat(127), 'a'.repeat(128)), false);
});

test('accepts valid hexadecimal signatures case-insensitively', () => {
  const signature = 'a'.repeat(128);

  assert.equal(
    fagaSafeHexCompare(signature.toUpperCase(), signature),
    true
  );
});