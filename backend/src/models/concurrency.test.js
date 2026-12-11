'use strict';

// Race tests for booth reservation and session capacity. They need a MongoDB:
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npm test
// Each run uses its own new database (eventsphere_test_<time>) and drops only
// that one, so it never touches existing data. Skipped when the variable is unset.
const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
const Booth = require('./Booth');
const Session = require('./Session');

const uri = process.env.TEST_MONGODB_URI;
const id = () => new mongoose.Types.ObjectId();

test('booth and session races', { skip: !uri && 'TEST_MONGODB_URI not set' }, async (t) => {
  await mongoose.connect(uri, { dbName: `eventsphere_test_${Date.now()}` });
  try {
    await runRaceTests(t);
  } finally {
    // Models build indexes in the background; let that finish, or it recreates
    // the database after the drop.
    await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

async function runRaceTests(t) {
  await t.test('only one of 10 concurrent reservations wins a booth', async () => {
    const { _id } = await Booth.create({ expoId: id(), boothNumber: 'R1', gridCoordinates: { row: 0, col: 0 } });
    const copies = await Promise.all(Array.from({ length: 10 }, () => Booth.findById(_id)));
    const users = copies.map(() => id());
    const results = await Promise.allSettled(copies.map((b, i) => b.reserve(users[i])));

    const won = results.filter((r) => r.status === 'fulfilled');
    assert.strictEqual(won.length, 1);
    assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.statusCode === 409));
    const stored = await Booth.findById(_id);
    assert.strictEqual(stored.status, 'pending');
    assert.strictEqual(stored.assignedTo.toString(), won[0].value.assignedTo.toString());
    assert.strictEqual(stored.history.length, 1);
  });

  await t.test('expired locks are cleared whatever the booth status', async () => {
    const past = new Date(Date.now() - 60_000);
    const uiLock = await Booth.create({
      expoId: id(), boothNumber: 'L1', gridCoordinates: { row: 1, col: 0 },
      reservationLocked: true, lockedBy: id(),
    });
    const pending = await Booth.create({
      expoId: id(), boothNumber: 'L2', gridCoordinates: { row: 2, col: 0 },
      status: 'pending', assignedTo: id(), reservationLocked: true, lockedBy: id(),
    });
    // Write the past expiry directly: save() would auto-clear it in the pre-save hook.
    await Booth.updateMany({ _id: { $in: [uiLock._id, pending._id] } }, { reservationExpiresAt: past });

    await Booth.cleanupExpiredLocks();

    for (const b of await Booth.find({ _id: { $in: [uiLock._id, pending._id] } })) {
      assert.strictEqual(b.reservationLocked, false, b.boothNumber);
      assert.strictEqual(b.status, 'available', b.boothNumber);
    }
  });

  const newSession = (maxCapacity) => Session.create({
    expoId: id(), title: 'Race', location: 'Hall A', createdBy: id(), maxCapacity,
    startTime: new Date(Date.now() + 86_400_000), endTime: new Date(Date.now() + 90_000_000),
  });

  await t.test('10 concurrent registrations fill exactly maxCapacity seats', async () => {
    const { _id } = await newSession(3);
    const copies = await Promise.all(Array.from({ length: 10 }, () => Session.findById(_id)));
    const results = await Promise.allSettled(copies.map((s) => s.registerAttendee(id())));

    assert.strictEqual(results.filter((r) => r.status === 'fulfilled').length, 3);
    assert.ok(results.filter((r) => r.status === 'rejected').every((r) => /capacity/.test(r.reason.message)));
    assert.strictEqual((await Session.findById(_id)).attendees.length, 3);
    // In-memory copy reflects the new seat (controller reads spotsRemaining after).
    const winner = results.find((r) => r.status === 'fulfilled').value;
    assert.ok(winner.attendees.length >= 1);
  });

  await t.test('the same user registering twice at once gets one seat', async () => {
    const { _id } = await newSession(null);
    const user = id();
    const copies = await Promise.all([Session.findById(_id), Session.findById(_id)]);
    const results = await Promise.allSettled(copies.map((s) => s.registerAttendee(user)));

    assert.strictEqual(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.match(results.find((r) => r.status === 'rejected').reason.message, /already registered/);
    assert.strictEqual((await Session.findById(_id)).attendees.length, 1);
  });

  await t.test('a paid registration that loses the last seat keeps it and alerts admins', async (st) => {
    const Notification = require('./Notification');
    const User = require('./User');
    const PaymentService = require('../services/payment.service');
    const sent = [];
    st.mock.method(Notification, 'createAndEmit', async (_io, n) => { sent.push(n); });
    st.mock.method(User, 'find', () => ({ select: () => ({ lean: async () => [{ _id: 'admin1' }] }) }));
    st.mock.method(User, 'findById', async () => ({ name: 'Payer', role: 'attendee' }));

    const { _id } = await newSession(1);
    await Session.addAttendeeIfRoom(_id, id()); // someone took the only seat
    const payer = id();
    const tx = { _id: id(), type: 'session_registration', referenceId: _id, userId: payer, amount: 500, invoiceNumber: 'INV-1' };
    await new PaymentService({ mockMode: true }).handlePaymentSuccess(tx);

    const stored = await Session.findById(_id);
    assert.strictEqual(stored.attendees.length, 2);
    assert.ok(stored.attendees.some((a) => a.userId.equals(payer)));
    assert.ok(sent.some((n) => n.recipient === 'admin1' && n.title === 'Session over capacity'));
  });

  const payBooth = async (st, boothFields, payer) => {
    const Notification = require('./Notification');
    const User = require('./User');
    require('./Expo'); // success path populates booth.expoId
    const ExhibitorProfile = require('./Exhibitorprofile');
    const PaymentService = require('../services/payment.service');
    const sent = [];
    st.mock.method(Notification, 'createAndEmit', async (_io, n) => { sent.push(n); });
    st.mock.method(User, 'find', () => ({ select: () => ({ lean: async () => [{ _id: 'admin1' }] }) }));
    st.mock.method(User, 'findById', async () => ({ name: 'Payer', role: 'exhibitor' }));
    st.mock.method(ExhibitorProfile, 'findOne', async () => null);

    const expoId = id();
    const { _id } = await Booth.create({ expoId, boothNumber: 'P1', gridCoordinates: { row: 0, col: 0 }, ...boothFields });
    const tx = { _id: id(), type: 'booth_reservation', referenceId: _id, userId: payer, amount: 500, invoiceNumber: 'INV-2', expoId };
    await new PaymentService({ mockMode: true }).handlePaymentSuccess(tx);
    return { sent, stored: await Booth.findById(_id) };
  };

  await t.test('a paid booth reservation assigns the payer\'s own pending booth', async (st) => {
    const payer = id();
    const { stored } = await payBooth(st, { status: 'pending', assignedTo: payer, reservationLocked: true, lockedBy: payer }, payer);
    assert.strictEqual(stored.status, 'assigned');
    assert.strictEqual(stored.assignedTo.toString(), payer.toString());
    assert.strictEqual(stored.reservationLocked, false);
  });

  await t.test('a late booth payment never overwrites another exhibitor and alerts admins', async (st) => {
    const other = id();
    const payer = id();
    const { sent, stored } = await payBooth(st, { status: 'pending', assignedTo: other }, payer);
    assert.strictEqual(stored.status, 'pending');
    assert.strictEqual(stored.assignedTo.toString(), other.toString());
    assert.ok(sent.some((n) => n.recipient === 'admin1' && n.title === 'Paid booth no longer available'));
    assert.ok(sent.some((n) => n.recipient === payer));
    assert.ok(!sent.some((n) => n.type === 'payment_success' || n.type === 'booth_confirmed'));
  });

  const onSiteSetup = async (st) => {
    const Notification = require('./Notification');
    const User = require('./User');
    const Transaction = require('./Transaction');
    require('./Expo');
    const ExhibitorProfile = require('./Exhibitorprofile');
    const PaymentService = require('../services/payment.service');
    const sent = [];
    st.mock.method(Notification, 'createAndEmit', async (_io, n) => { sent.push(n); });
    st.mock.method(User, 'find', () => ({ select: () => ({ lean: async () => [{ _id: 'admin1' }] }) }));
    st.mock.method(User, 'findById', async () => ({ name: 'Payer', role: 'exhibitor' }));
    st.mock.method(ExhibitorProfile, 'findOne', async () => null);

    const payer = id();
    const expoId = id();
    const soon = new Date(Date.now() + 60_000);
    const booth = await Booth.create({
      expoId, boothNumber: 'OS1', gridCoordinates: { row: 0, col: 0 },
      status: 'pending', assignedTo: payer, reservationLocked: true, lockedBy: payer, reservationExpiresAt: soon,
    });
    const tx = await Transaction.createPending({
      userId: payer, type: 'booth_reservation', referenceId: booth._id, referenceModel: 'Booth', expoId, amount: 500,
    });
    return { sent, payer, booth, tx, Transaction, service: new PaymentService({ mockMode: true }) };
  };

  await t.test('pay at venue keeps the transaction pending and holds the booth', async (st) => {
    const { sent, payer, booth, tx, service } = await onSiteSetup(st);
    const out = await service.markOnSitePayment(tx._id, payer);

    assert.strictEqual(out.status, 'pending');
    assert.strictEqual(out.paymentMethod, 'on_site');
    assert.ok(out.expiresAt - Date.now() > 86_400_000);
    const stored = await Booth.findById(booth._id);
    assert.strictEqual(stored.status, 'pending');
    assert.strictEqual(stored.assignedTo.toString(), payer.toString());
    assert.strictEqual(stored.reservationLocked, true);
    assert.ok(stored.reservationExpiresAt - Date.now() > 86_400_000);
    assert.ok(sent.some((n) => n.recipient === payer && n.title.startsWith('Reserved')));
    assert.ok(sent.some((n) => n.recipient === 'admin1' && n.title === 'On-site payment pending'));
    assert.ok(!sent.some((n) => n.type === 'payment_success'));
    // 15-minute cleanups leave it alone
    await service.handleExpiredTransactions();
    await Booth.cleanupExpiredLocks();
    assert.strictEqual((await Booth.findById(booth._id)).status, 'pending');
    assert.strictEqual((await out.constructor.findById(tx._id)).status, 'pending');
  });

  await t.test('admin on-site confirm pays and assigns once; a second confirm is rejected silently', async (st) => {
    const { sent, payer, booth, tx, Transaction, service } = await onSiteSetup(st);
    const admin = id();
    await service.markOnSitePayment(tx._id, payer);
    sent.length = 0;

    const paid = await service.confirmOnSitePayment(tx._id, admin);
    assert.strictEqual(paid.status, 'paid');
    assert.strictEqual(paid.paymentMethod, 'on_site');
    assert.strictEqual((await Transaction.findById(tx._id)).paidBy.toString(), admin.toString());
    const stored = await Booth.findById(booth._id);
    assert.strictEqual(stored.status, 'assigned');
    assert.strictEqual(stored.assignedTo.toString(), payer.toString());

    const count = sent.length;
    assert.ok(count > 0);
    await assert.rejects(service.confirmOnSitePayment(tx._id, admin), /not pending/);
    assert.strictEqual(sent.length, count);
  });

  const Transaction_expire = (tx) => tx.constructor.updateOne({ _id: tx._id }, { expiresAt: new Date(Date.now() - 1000) });
  await t.test('cancelling or expiring a stale transaction leaves another user\'s booth alone', async (st) => {
    const { sent, payer, booth, tx, service } = await onSiteSetup(st);
    const other = id();
    await Booth.updateOne({ _id: booth._id }, { assignedTo: other, lockedBy: other });

    assert.strictEqual(await service.releaseBoothIfHeld(tx, payer, 'x'), null);
    await Transaction_expire(tx);
    await service.handleExpiredTransactions();
    const stored = await Booth.findById(booth._id);
    assert.strictEqual(stored.status, 'pending');
    assert.strictEqual(stored.assignedTo.toString(), other.toString());
    assert.strictEqual(stored.reservationLocked, true);
    assert.ok(sent.some((n) => n.recipient.equals(payer) && n.title.includes('Expired')));

    // still released when the transaction's own user holds it
    const mine = await onSiteSetup(st);
    assert.ok(await mine.service.releaseBoothIfHeld(mine.tx, mine.payer, 'x'));
    assert.strictEqual((await Booth.findById(mine.booth._id)).status, 'available');
  });

  await t.test('a succeeded payment on an expired or cancelled transaction grants nothing and notifies admins', async (st) => {
    const { sent, booth, tx, service } = await onSiteSetup(st);
    await tx.cancel('expired');
    await service.notifyAdminsUnmatchedPayment({ id: 'pi_1', amount: 500 }, tx);

    assert.strictEqual((await Booth.findById(booth._id)).status, 'pending');
    assert.ok(sent.some((n) => n.recipient === 'admin1' && n.type === 'system' && /refund needed/.test(n.title) && n.body.includes('pi_1') && n.body.includes('5.00')));
    assert.ok(!sent.some((n) => n.type === 'payment_success'));
  });

  await t.test('addAttendeeIfRoom reports full and stores subdocument defaults', async () => {
    const { _id } = await newSession(1);
    const first = await Session.addAttendeeIfRoom(_id, id());
    assert.ok(first.attendees[0].registeredAt instanceof Date);
    assert.strictEqual(first.attendees[0].attended, false);
    assert.strictEqual(await Session.addAttendeeIfRoom(_id, id()), 'full');
    assert.strictEqual(await Session.addAttendeeIfRoom(id(), id()), null);
  });
}
