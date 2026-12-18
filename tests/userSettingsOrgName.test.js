/**
 * V-PF-8: a display name of 86-200 characters (signup allows 200) used to make
 * the personal-org bootstrap fail for good, because "<name>'s Organization"
 * exceeded Organization.name maxlength 100. bootstrapNewUser runs a
 * transaction, so this uses the replica-set helper.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const db = require('./aiTracker/helpers/db');

const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const User = require('../src/models/User');
const { bootstrapNewUser } = require('../src/services/orgBootstrapService');

before(async () => {
  await db.connect();
  // P17: the users collection and its index builds must be done before the
  // bootstrap transaction writes to it (catalog-change error 112 otherwise).
  await Promise.all([Organization.init(), Workspace.init(), User.init()]);
});
after(async () => {
  await db.disconnect();
});

test('a 150-character display name still gets a personal org (name <= 100) and a workspace', async () => {
  const userId = new mongoose.Types.ObjectId();
  const { org, workspace } = await bootstrapNewUser(userId, 'a'.repeat(150));
  assert.ok(org, 'org created');
  assert.ok(workspace, 'workspace created');
  assert.ok(org.name.length <= 100, `org name length ${org.name.length}`);
  assert.equal(org.name, `${'a'.repeat(85)}'s Organization`);
});

test('a normal name is unchanged', async () => {
  const userId = new mongoose.Types.ObjectId();
  const { org } = await bootstrapNewUser(userId, 'Jane Doe');
  assert.equal(org.name, "Jane Doe's Organization");
});
