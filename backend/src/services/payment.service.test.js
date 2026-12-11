'use strict';

// Run: npm test   (node's built-in runner, no DB or network needed)
const test = require('node:test');
const assert = require('node:assert');

// Stub the stripe SDK before PaymentService requires it.
let intent;
require.cache[require.resolve('stripe')] = {
  exports: () => ({ paymentIntents: { retrieve: async () => intent } }),
};

const Transaction = require('../models/Transaction');
const PaymentService = require('./payment.service');

const makeTx = () => ({
  _id: { toString: () => 'tx1' },
  amount: 5000,
  currency: 'USD',
  status: 'pending',
  paidWith: null,
  failed: null,
  markAsPaid: async function (method, id) { this.paidWith = id; },
  markAsFailed: async function (msg) { this.failed = msg; },
});

const run = async (tx, pi) => {
  intent = pi;
  Transaction.findById = async () => tx;
  const svc = new PaymentService({ mockMode: false, stripeSecret: 'sk_test_x' });
  svc.handlePaymentSuccess = async () => {};
  return svc.confirmPayment('pi_1', 'tx1');
};

const goodIntent = { status: 'succeeded', amount: 5000, currency: 'usd', metadata: { transactionId: 'tx1' } };

test('confirms when the intent belongs to the transaction', async () => {
  const tx = makeTx();
  await run(tx, goodIntent);
  assert.strictEqual(tx.paidWith, 'pi_1');
});

for (const [name, override] of [
  ['another transaction', { metadata: { transactionId: 'tx2' } }],
  ['a smaller amount', { amount: 100 }],
  ['another currency', { currency: 'eur' }],
]) {
  test(`rejects an intent paid for ${name}`, async () => {
    const tx = makeTx();
    await assert.rejects(run(tx, { ...goodIntent, ...override }), /does not match/);
    assert.strictEqual(tx.paidWith, null);
  });
}
