'use strict';

// Refresh-token revocation test. Needs a MongoDB:
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npm test
// Uses its own new database and drops only that one. Skipped when the variable is unset.
const test = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('./User');

const uri = process.env.TEST_MONGODB_URI;

test('refresh tokens die when tokenVersion is bumped', { skip: !uri && 'TEST_MONGODB_URI not set' }, async () => {
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';
  process.env.JWT_REFRESH_EXPIRES_IN = '1h';
  const { signRefreshToken, isRefreshTokenCurrent } = require('../middleware/Auth.middleware');

  await mongoose.connect(uri, { dbName: `eventsphere_test_auth_${Date.now()}` });
  try {
    const user = await User.create({ name: 'Auth Test', email: 'auth@test.example', role: 'attendee', password: 'Str0ng!Passw0rd' });
    const mint = (u) => jwt.verify(signRefreshToken({ id: u._id.toString(), tv: u.tokenVersion }), process.env.JWT_REFRESH_SECRET);

    const before = mint(user);
    assert.ok(isRefreshTokenCurrent(before, await User.findById(user._id)));

    // logout / password change both do exactly this
    await User.updateOne({ _id: user._id }, { $inc: { tokenVersion: 1 } });
    const fresh = await User.findById(user._id);
    assert.strictEqual(fresh.tokenVersion, 1);
    assert.strictEqual(isRefreshTokenCurrent(before, fresh), false);

    assert.ok(isRefreshTokenCurrent(mint(fresh), fresh));
  } finally {
    await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
