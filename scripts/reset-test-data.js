#!/usr/bin/env node
/**
 * reset-test-data.js — rebuild a database as a clean demo environment.
 *
 * Keeps the `users` collection, empties every other collection, zeroes each
 * user's counters (stats, balance, followers/following, moderation counters)
 * and seeds a small catalogue of listings and trends owned by the users that
 * remain.
 *
 * Safety:
 *  - dry run by default; writes only with --apply
 *  - a protected production database additionally needs --allow-production
 *    (or ALLOW_PRODUCTION=1)
 *  - the target is verified before connecting and again on the live connection
 *  - every collection is exported to backups/<database>-<timestamp>/ first
 *
 * Usage:
 *   MONGO_URI='mongodb://localhost:27017/trenddrop' node scripts/reset-test-data.js
 *   MONGO_URI='…' node scripts/reset-test-data.js --apply
 *   MONGO_URI='…' node scripts/reset-test-data.js --apply --allow-production
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const serverRequire = createRequire(path.join(__dirname, '..', 'server', 'package.json'));

// Prefer the shell; fall back to the server's env file. Root .env is loaded
// first so a repo-level override still wins over server/.env.
for (const envPath of [path.join(__dirname, '..', '.env'), path.join(__dirname, '..', 'server', '.env')]) {
  if (!fs.existsSync(envPath)) continue;
  try {
    serverRequire('dotenv').config({ path: envPath, override: false });
  } catch (_) { /* dotenv optional */ }
}

const mongoose = serverRequire('mongoose');
const {
  assertScriptDatabaseTarget,
  assertConnectedScriptTarget,
} = require('../server/config/dbSafety');
const {
  USERS_COLLECTION,
  buildMetricReset,
  planWipe,
  planSeedSellers,
  DEMO_CLOSET,
  buildDemoClosetAccount,
  buildSellerProfile,
  sellerProfileUpdate,
  buildDemoListings,
  buildDemoTrends,
} = require('../server/services/testDataReset');
const User = require('../server/models/User');
const Listing = require('../server/models/Listing');
const Trend = require('../server/models/Trend');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const URI = process.env.MONGO_URI || process.env.MONGODB_URI;

if (!URI) {
  console.error('MONGO_URI (or MONGODB_URI) is required.');
  process.exit(1);
}

let target;
try {
  target = assertScriptDatabaseTarget(URI, { args, env: process.env });
} catch (error) {
  console.error(`Refusing to run: ${error.message}`);
  process.exit(2);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir = path.join(__dirname, '..', 'backups', `${target.database}-${stamp}`);

const backupCollections = async (db, names) => {
  fs.mkdirSync(backupDir, { recursive: true });
  for (const name of names) {
    const docs = await db.collection(name).find({}).toArray();
    fs.writeFileSync(path.join(backupDir, `${name}.json`), JSON.stringify(docs, null, 2));
  }
  // Users are not deleted, but their counters are rewritten: keep the original
  // documents so the reset can be undone by hand.
  const users = await db.collection(USERS_COLLECTION).find({}).toArray();
  fs.writeFileSync(path.join(backupDir, `${USERS_COLLECTION}.json`), JSON.stringify(users, null, 2));
};

const main = async () => {
  console.log(
    `Target database=${target.database} environment=${process.env.NODE_ENV || 'development'} `
    + `host=${target.host} production=${Boolean(target.production)} mode=${APPLY ? 'APPLY' : 'dry run'}`,
  );

  const connected = await mongoose.connect(URI, { serverSelectionTimeoutMS: 10000 });
  try {
    assertConnectedScriptTarget(connected.connection, target, { args, env: process.env });
  } catch (error) {
    console.error(`Refusing to run: ${error.message}`);
    await mongoose.disconnect();
    process.exit(2);
  }

  const db = connected.connection.db;
  const collections = (await db.listCollections({}, { nameOnly: true }).toArray())
    .map((c) => c.name)
    .sort();
  const toWipe = planWipe(collections);
  const userCount = await db.collection(USERS_COLLECTION).countDocuments();
  if (!userCount) {
    console.error('No users found; refusing to reset a database that would lose every account.');
    await mongoose.disconnect();
    process.exit(1);
  }

  console.log(`Collections to empty (${toWipe.length}): ${toWipe.join(', ') || '(none)'}`);
  console.log(`Users kept: ${userCount} (metrics will be zeroed)`);

  if (!APPLY) {
    console.log('\nDry run: nothing written. Re-run with --apply to reset and seed.');
    await mongoose.disconnect();
    return;
  }

  console.log(`\nBacking up ${collections.length} collections + users to ${backupDir}`);
  await backupCollections(db, collections);

  for (const name of toWipe) {
    const result = await db.collection(name).deleteMany({});
    console.log(`  emptied ${name}: ${result.deletedCount}`);
  }

  const usersResult = await User.updateMany({}, { $set: buildMetricReset() });
  console.log(`  zeroed metrics on ${usersResult.modifiedCount} user(s)`);

  const users = await User.find({}, 'name email role closetName bio location store shippingAddress').lean();
  const plan = planSeedSellers(users, 3);
  let sellers = plan.sellers;
  if (plan.needsDemoCloset) {
    // Every kept account is a harness account ("TestUser", "Sandbox Seller"…),
    // so a catalogue seeded under those names would not read as a real closet.
    // Own it with the curated demo closet instead.
    let closet = await User.findOne({ email: DEMO_CLOSET.email });
    if (!closet) {
      closet = await User.create(buildDemoClosetAccount(crypto.randomBytes(32).toString('hex')));
      console.log(`  created demo closet ${DEMO_CLOSET.name} <${DEMO_CLOSET.email}>`);
    } else {
      console.log(`  using existing demo closet ${DEMO_CLOSET.name} <${DEMO_CLOSET.email}>`);
    }
    sellers = [closet];
  }
  // Shopfront details are what a visitor sees next to every listing. Only empty
  // fields are filled, and never identity, money or moderation state.
  for (const seller of sellers) {
    await User.updateOne(
      { _id: seller._id },
      { $set: sellerProfileUpdate(buildSellerProfile(seller)) },
    );
  }
  const listings = await Listing.insertMany(buildDemoListings(sellers));
  console.log(`  seeded ${listings.length} listings for ${sellers.length} seller(s)`);

  const trends = await Trend.insertMany(buildDemoTrends());
  console.log(`  seeded ${trends.length} trends`);

  console.log(`\nReset complete: ${userCount} users kept, catalogue rebuilt. Backup: ${backupDir}`);
  await mongoose.disconnect();
};

main().catch(async (error) => {
  console.error('Reset failed:', error.message);
  try { await mongoose.disconnect(); } catch (_) { /* already closed */ }
  process.exit(1);
});
