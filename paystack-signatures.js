'use strict';

const crypto = require('crypto');

// Compare hexadecimal signatures without timing leaks.
function fagaSafeHexCompare(expectedHex, suppliedHex) {
  if (
    typeof expectedHex !== 'string' ||
    typeof suppliedHex !== 'string' ||
    !/^[a-f0-9]{128}$/i.test(expectedHex) ||
    !/^[a-f0-9]{128}$/i.test(suppliedHex)
  ) {
    return false;
  }

  const expected = Buffer.from(expectedHex, 'hex');
  const supplied = Buffer.from(suppliedHex, 'hex');

  return (
    expected.length === supplied.length &&
    crypto.timingSafeEqual(expected, supplied)
  );
}


// Verify the current Paystack webhook signature.
// Paystack-Signature uses PAYSTACK_WEBHOOK_SECRET.
// Legacy x-paystack-signature uses PAYSTACK_SECRET_KEY.
function verifyFagaPaystackSignature(req) {
  const rawBody = req.rawBody;

  if (!Buffer.isBuffer(rawBody)) {
    return false;
  }

  const modernHeader = req.get('Paystack-Signature');

  if (modernHeader) {
    const signingSecret = process.env.PAYSTACK_WEBHOOK_SECRET;

    if (!signingSecret || !signingSecret.startsWith('whsec_')) {
      console.error(
        '[PAYSTACK-WEBHOOK] Modern signing secret is not configured.'
      );
      return false;
    }

    const fields = modernHeader.split(',');
    let timestamp = null;
    const signatures = [];

    for (const field of fields) {
      const separator = field.indexOf('=');

      if (separator < 1) continue;

      const key = field.slice(0, separator).trim();
      const value = field.slice(separator + 1).trim();

      if (key === 't') {
        timestamp = value;
      }

      if (key === 'v1') {
        signatures.push(value);
      }
    }

    if (
      !timestamp ||
      !/^\d+$/.test(timestamp) ||
      signatures.length === 0
    ) {
      return false;
    }

    const timestampSeconds = Number(timestamp);
    const currentSeconds = Math.floor(Date.now() / 1000);

    if (
      !Number.isSafeInteger(timestampSeconds) ||
      Math.abs(currentSeconds - timestampSeconds) > 300
    ) {
      console.warn(
        '[PAYSTACK-WEBHOOK] Rejected expired or future signature.'
      );
      return false;
    }

    const signedPayload = Buffer.concat([
      Buffer.from(`${timestamp}.`, 'utf8'),
      rawBody
    ]);

    const expected = crypto
      .createHmac('sha512', signingSecret)
      .update(signedPayload)
      .digest('hex');

    return signatures.some(value => {
      const colon = value.indexOf(':');

      if (colon < 1) return false;

      const keyId = value.slice(0, colon);
      const signature = value.slice(colon + 1);

      if (!keyId.startsWith('whk_')) return false;

      return fagaSafeHexCompare(expected, signature);
    });
  }

  // Legacy signature support.
  const legacyHeader = req.get('x-paystack-signature');
  const secretKey = process.env.PAYSTACK_SECRET_KEY;

  if (!legacyHeader || !secretKey) {
    return false;
  }

  const expected = crypto
    .createHmac('sha512', secretKey)
    .update(rawBody)
    .digest('hex');

  return fagaSafeHexCompare(expected, legacyHeader);
}

module.exports = {
  fagaSafeHexCompare,
  verifyFagaPaystackSignature
};
