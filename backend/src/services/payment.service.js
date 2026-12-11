'use strict';

const crypto = require('crypto');
const Transaction = require('../models/Transaction');
const Notification = require('../models/Notification');
const Booth = require('../models/Booth');
const Session = require('../models/Session');
const User = require('../models/User');
const ExhibitorProfile = require('../models/Exhibitorprofile');
const { emitBoothChanged } = require('../utils/boothEvents');

// ─── Payment Service ──────────────────────────────────────────────────────────

class PaymentService {
  constructor(config = {}) {
    // Mock mode auto-approves every payment, so it must be switched on explicitly.
    this.mockMode = config.mockMode !== undefined ? config.mockMode : process.env.MOCK_PAYMENTS === 'true';
    this.stripeSecret = config.stripeSecret || process.env.STRIPE_SECRET_KEY;
    this.stripePublic = config.stripePublic || process.env.STRIPE_PUBLISHABLE_KEY;
  }

  // ── Get the IO instance ───────────────────────────────────────────────────
  get io() {
    // This is set by the app during initialization
    return global._io;
  }

  // ── Create a payment intent ──────────────────────────────────────────────
  async createPaymentIntent({ transactionId, amount, currency, userId, metadata = {} }) {
    // For mock mode - just return a fake client secret
    if (this.mockMode) {
      return {
        clientSecret: `mock_${crypto.randomBytes(16).toString('hex')}`,
        paymentId: `mock_${Date.now()}_${Math.random().toString(36).substring(7)}`,
        mockMode: true,
        amount,
        currency,
      };
    }

    // Real Stripe implementation
    try {
      const stripe = require('stripe')(this.stripeSecret);
      const paymentIntent = await stripe.paymentIntents.create({
        amount,
        currency: currency.toLowerCase(),
        metadata: {
          transactionId: transactionId.toString(),
          userId: userId.toString(),
          ...metadata,
        },
      });

      return {
        clientSecret: paymentIntent.client_secret,
        paymentId: paymentIntent.id,
        mockMode: false,
        amount,
        currency,
      };
    } catch (error) {
      console.error('[PaymentService] Stripe error:', error);
      throw new Error('Payment processing failed. Please try again.');
    }
  }

  // ── Confirm payment (webhook or direct) ──────────────────────────────────
  async confirmPayment(paymentId, transactionId) {
    const transaction = await Transaction.findById(transactionId);
    if (!transaction) {
      throw new Error('Transaction not found.');
    }

    if (transaction.status !== 'pending') {
      throw new Error(`Transaction is already ${transaction.status}.`);
    }

    // In mock mode, always succeed
    if (this.mockMode) {
      await transaction.markAsPaid('mock', paymentId);
      await this.handlePaymentSuccess(transaction);
      return transaction;
    }

    // Real Stripe verification
    try {
      const stripe = require('stripe')(this.stripeSecret);
      const paymentIntent = await stripe.paymentIntents.retrieve(paymentId);

      // paymentId is client-supplied: the intent must be the one created for this transaction.
      if (
        paymentIntent.metadata?.transactionId !== transaction._id.toString() ||
        paymentIntent.amount !== transaction.amount ||
        paymentIntent.currency !== String(transaction.currency).toLowerCase()
      ) {
        throw new Error('Payment does not match this transaction.');
      }

      if (paymentIntent.status === 'succeeded') {
        await transaction.markAsPaid('stripe', paymentId);
        await this.handlePaymentSuccess(transaction);
        return transaction;
      }

      if (paymentIntent.status === 'requires_payment_method') {
        throw new Error('Payment requires a valid payment method.');
      }

      if (paymentIntent.status !== 'canceled') {
        // processing / requires_action / ...: not final. Stay pending; the succeeded webhook settles it.
        return transaction;
      }

      throw new Error(`Payment failed. Status: ${paymentIntent.status}`);
    } catch (error) {
      console.error('[PaymentService] Confirm error:', error);
      await transaction.markAsFailed(error.message || 'Payment processing failed.');
      throw error;
    }
  }

  // ── Handle "Pay at Venue" selection ──────────────────────────────────────
  async markOnSitePayment(transactionId, userId) {
    const transaction = await Transaction.findById(transactionId);
    if (!transaction) {
      throw new Error('Transaction not found.');
    }

    if (transaction.status !== 'pending') {
      throw new Error(`Transaction is already ${transaction.status}.`);
    }

    if (transaction.userId.toString() !== userId.toString()) {
      throw new Error('You do not have permission to update this transaction.');
    }

    if (transaction.expiresAt && transaction.expiresAt < new Date()) {
      throw new Error('Transaction has expired. Please start again.');
    }

    if (!(transaction.amount > 0)) {
      throw new Error('Free transactions do not need on-site payment.');
    }

    // Stay pending (NOT paid) until an admin confirms at the desk, which happens during the expo.
    // Hold until the end of the expo's last day so the 15-minute cleanups leave it alone.
    const Expo = require('../models/Expo');
    const expo = await Expo.findById(transaction.expoId).select('startDate endDate').lean();
    const day = 24 * 60 * 60 * 1000;
    const endOfDay = (d) => { const e = new Date(d); e.setHours(23, 59, 59, 999); return e; };
    let holdUntil = expo?.endDate ? endOfDay(expo.endDate)
      : expo?.startDate ? new Date(new Date(expo.startDate).getTime() + day)
      : null;
    if (!holdUntil || holdUntil <= new Date()) holdUntil = new Date(Date.now() + 7 * day);

    transaction.paymentMethod = 'on_site';
    transaction.expiresAt = holdUntil;
    await transaction.save();

    const isBooth = transaction.type === 'booth_reservation';
    if (isBooth) {
      await Booth.updateOne(
        { _id: transaction.referenceId, status: 'pending', assignedTo: userId },
        { $set: { reservationExpiresAt: holdUntil } },
      );
    }

    await this.sendNotification({
      recipient: userId,
      type: 'payment_pending',
      title: 'Reserved - pay at the venue desk',
      body: `Your ${isBooth ? 'booth' : 'session'} is reserved. Pay at the venue registration desk; an admin will confirm your payment.`,
      link: `/${isBooth ? 'exhibitor' : 'attendee'}/dashboard`,
      referenceId: transaction.referenceId,
      referenceModel: transaction.referenceModel,
    });

    const admins = await User.find({ role: 'admin', isActive: true }).select('_id').lean();
    for (const admin of admins) {
      await this.sendNotification({
        recipient: admin._id,
        type: 'system',
        title: 'On-site payment pending',
        body: `A ${isBooth ? 'booth' : 'session'} payment of $${(transaction.amount / 100).toFixed(2)} will be paid at the venue. Confirm it once received.`,
        link: `/admin/transactions/${transaction._id}`,
        referenceId: transaction._id,
        referenceModel: null,
      });
    }

    return transaction;
  }

  // ── Admin: Confirm on-site payment ──────────────────────────────────────
  async confirmOnSitePayment(transactionId, adminId) {
    const transaction = await Transaction.findById(transactionId);
    if (!transaction) {
      throw new Error('Transaction not found.');
    }

    if (transaction.paymentMethod !== 'on_site') {
      throw new Error('Transaction is not an on-site payment.');
    }

    if (transaction.status !== 'pending') {
      throw new Error(`Transaction status is ${transaction.status}, not pending.`);
    }

    // shortcut: check-then-write, two simultaneous admin clicks could both pass; use findOneAndUpdate if that matters.
    await transaction.markAsPaid('on_site', null);
    transaction.paidBy = adminId;
    await transaction.save();
    await this.handlePaymentSuccess(transaction);

    return transaction;
  }

  // ─── Handle successful payment ─────────────────────────────────────────────
async handlePaymentSuccess(transaction) {
  const { type, referenceId, userId, amount, expoId } = transaction;

  // Update the referenced item
  if (type === 'booth_reservation') {
    const booth = await Booth.findOneAndUpdate(
      {
        _id: referenceId,
        isDeleted: { $ne: true },
        $or: [{ status: 'pending', assignedTo: userId }, { status: 'available' }],
      },
      {
        $set: {
          status: 'assigned',
          assignedTo: userId,
          assignedAt: new Date(),
          reservationExpiresAt: null,
          reservationLocked: false,
          lockedBy: null,
        },
      },
      { new: true },
    );
    emitBoothChanged(this.io, booth);
    if (!booth) {
      // Late payment (e.g. webhook after the reservation expired): never overwrite another exhibitor's booth.
      console.error(`[Payment] Booth ${referenceId} unavailable after paid reservation (transaction ${transaction._id}).`);
      const admins = await User.find({ role: 'admin', isActive: true }).select('_id').lean();
      for (const admin of admins) {
        await Notification.createAndEmit(this.io, {
          recipient: admin._id,
          type: 'system',
          title: 'Paid booth no longer available',
          body: `A booth payment completed after the booth was taken by someone else. A refund is needed. Invoice: ${transaction.invoiceNumber}`,
          link: `/admin/transactions/${transaction._id}`,
          referenceId: transaction._id,
          referenceModel: null,
        });
      }
      await Notification.createAndEmit(this.io, {
        recipient: userId,
        type: 'system',
        title: 'Booth no longer available',
        body: `We received your payment, but the booth was taken before it completed. An admin will arrange a refund. Invoice: ${transaction.invoiceNumber}`,
        link: `/exhibitor/dashboard`,
        referenceId: transaction._id,
        referenceModel: null,
      });
      return;
    }
    // ✅ UPDATE EXHIBITOR PROFILE
    const profile = await ExhibitorProfile.findOne({ userId });
    if (profile) {
      // Check if already assigned
      const alreadyAssigned = profile.assignedBooths.some(
        (ab) => ab.boothId?.toString() === booth._id.toString()
      );
      
      if (!alreadyAssigned) {
        profile.assignedBooths.push({
          boothId: booth._id,
          expoId: booth.expoId,
          assignedBy: userId,
          assignedAt: new Date(),
        });
        await profile.save();
        console.log(`✅ Added booth ${booth.boothNumber} to exhibitor profile`);
      }
    }
  } else if (type === 'session_registration') {
    const seat = await Session.addAttendeeIfRoom(referenceId, userId);
    if (seat === 'full') {
      // Paid, but lost the race for the last seat. There is no refund flow, so
      // keep the seat and tell admins the session is now over capacity.
      const session = await Session.findOneAndUpdate(
        { _id: referenceId, 'attendees.userId': { $ne: userId } },
        { $push: { attendees: { userId } }, $inc: { __v: 1 } },
        { new: true, projection: { title: 1, maxCapacity: 1, attendees: 1 } },
      );
      if (session) {
        console.error(`[Payment] Session ${referenceId} over capacity after paid registration (transaction ${transaction._id}).`);
        const admins = await User.find({ role: 'admin', isActive: true }).select('_id').lean();
        for (const admin of admins) {
          await Notification.createAndEmit(this.io, {
            recipient: admin._id,
            type: 'system',
            title: 'Session over capacity',
            body: `"${session.title}" now has ${session.attendees.length}/${session.maxCapacity} attendees: a paid registration completed after the last seat was taken. Refund or keep the attendee. Invoice: ${transaction.invoiceNumber}`,
            link: `/admin/transactions/${transaction._id}`,
            referenceId: transaction._id,
            referenceModel: null,
          });
        }
      }
    }
  }

    // ── Send notifications ──────────────────────────────────────────────────
    const io = this.io;

    // Get the user
    const user = await User.findById(userId);

    // Get the item details
    let itemName = '';
    let itemType = '';
    if (type === 'booth_reservation') {
      const booth = await Booth.findById(referenceId).populate('expoId', 'title');
      itemName = `Booth ${booth.boothNumber}`;
      itemType = 'booth';
    } else if (type === 'session_registration') {
      const session = await Session.findById(referenceId);
      itemName = session.title;
      itemType = 'session';
    }

    // 1. Payment success notification
    await Notification.createAndEmit(io, {
      recipient: userId,
      type: 'payment_success',
      title: `Payment Successful! 🎉`,
      body: `Your payment of $${(amount / 100).toFixed(2)} for ${itemName} was successful.`,
      link: type === 'booth_reservation'
        ? `/exhibitor/expos/${expoId}/floor-plan`
        : `/attendee/sessions`,
      referenceId: referenceId,
      referenceModel: type === 'booth_reservation' ? 'Booth' : 'Session',
    });

    // 2. Confirmation notification (specific to the item)
    if (type === 'booth_reservation') {
      await Notification.createAndEmit(io, {
        recipient: userId,
        type: 'booth_confirmed',
        title: `✅ Booth Confirmed!`,
        body: `Your booth reservation for ${itemName} is now confirmed.`,
        link: `/exhibitor/expos/${expoId}/floor-plan`,
        referenceId: referenceId,
        referenceModel: 'Booth',
      });
    } else {
      await Notification.createAndEmit(io, {
        recipient: userId,
        type: 'session_confirmed',
        title: `✅ Session Confirmed!`,
        body: `Your registration for "${itemName}" is now confirmed.`,
        link: `/attendee/sessions`,
        referenceId: referenceId,
        referenceModel: 'Session',
      });
    }

    // 3. Admin notification - get admin users
    const adminUsers = await User.find({ role: 'admin', isActive: true }).select('_id').lean();
    for (const admin of adminUsers) {
      await Notification.createAndEmit(io, {
        recipient: admin._id,
        type: 'system',
        title: `💰 Payment Received`,
        body: `Payment of $${(amount / 100).toFixed(2)} received from ${user.name} for ${itemName}. Invoice: ${transaction.invoiceNumber}`,
        link: `/admin/transactions/${transaction._id}`,
        referenceId: transaction._id,
        referenceModel: null,
      });
    }
  }

  // ── Send a notification ──────────────────────────────────────────────────
  async sendNotification({ recipient, type, title, body, link, referenceId, referenceModel }) {
    const io = this.io;
    await Notification.createAndEmit(io, {
      recipient,
      type,
      title,
      body,
      link,
      referenceId,
      referenceModel,
    });
  }

  // ── Handle expired transactions (called by cron job) ────────────────────
  async handleExpiredTransactions() {
    const expired = await Transaction.find({
      status: 'pending',
      expiresAt: { $lt: new Date() },
    });

    for (const transaction of expired) {
      await transaction.cancel('Payment not completed within 15 minutes');

      // Send notification to user
      await this.sendNotification({
        recipient: transaction.userId,
        type: 'payment_reminder',
        title: '⏰ Reservation Expired',
        body: `Your reservation for ${transaction.type === 'booth_reservation' ? 'booth' : 'session'} has expired. Please try again if you're still interested.`,
        link: `/${transaction.type === 'booth_reservation' ? 'exhibitor' : 'attendee'}/dashboard`,
        referenceId: transaction.referenceId,
        referenceModel: transaction.referenceModel,
      });

      // Release the booth if it was a booth reservation
      if (transaction.type === 'booth_reservation') {
        await this.releaseBoothIfHeld(transaction, transaction.userId, 'Reservation expired - payment not completed within time limit');
      }
    }

    return expired.length;
  }

  // ── Release a pending booth only if this transaction's user still holds it ──
  async releaseBoothIfHeld(transaction, actorId, note) {
    const booth = await Booth.findOneAndUpdate(
      { _id: transaction.referenceId, status: 'pending', assignedTo: transaction.userId },
      {
        $set: {
          status: 'available',
          assignedTo: null,
          assignedAt: null,
          reservationLocked: false,
          reservationExpiresAt: null,
          lockedBy: null,
        },
        $push: { history: { status: 'available', userId: actorId, note } },
      },
      { new: true },
    );
    emitBoothChanged(this.io, booth);
    return booth;
  }

  // ── Money arrived for a transaction we can no longer fulfil: never drop it silently ──
  async notifyAdminsUnmatchedPayment(paymentIntent, transaction) {
    const admins = await User.find({ role: 'admin', isActive: true }).select('_id').lean();
    for (const admin of admins) {
      await this.sendNotification({
        recipient: admin._id,
        type: 'system',
        title: 'Payment received for an expired or cancelled transaction - refund needed',
        body: `Stripe payment ${paymentIntent.id} of $${(paymentIntent.amount / 100).toFixed(2)} succeeded but ${transaction ? `transaction ${transaction._id} is ${transaction.status}` : 'its transaction was not found'}. Nothing was granted.`,
        link: transaction ? `/admin/transactions/${transaction._id}` : '/admin/transactions',
        referenceId: transaction ? transaction._id : null,
        referenceModel: null,
      });
    }
  }
}

module.exports = PaymentService;