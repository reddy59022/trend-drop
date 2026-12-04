const { spawnSync } = require('child_process');
const path = require('path');

const shardCount = Number(process.env.JEST_SHARDS || 4);
if (!Number.isInteger(shardCount) || shardCount < 1 || shardCount > 20) {
  throw new Error('JEST_SHARDS must be an integer between 1 and 20');
}

// PARALLELISM: each worker now runs against its OWN database on the shared
// in-memory mongod (see jest.setup.js), so test files can run concurrently.
// --runInBand was only required while every worker shared one database and each
// file's afterAll wiped it. Override with JEST_WORKERS (e.g. "1" for the old
// serial behaviour, or a number/"50%" for the worker count).
const workers = process.env.JEST_WORKERS || '50%';

const jestBin = path.join(path.dirname(require.resolve('jest')), '..', 'bin', 'jest.js');
for (let shard = 1; shard <= shardCount; shard += 1) {
  console.log(`\n[jest-shards] Running shard ${shard}/${shardCount} (maxWorkers=${workers})`);
  const result = spawnSync(
    process.execPath,
    [jestBin, `--maxWorkers=${workers}`, '--forceExit', `--shard=${shard}/${shardCount}`],
    { stdio: 'inherit', env: process.env },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
console.log(`\n[jest-shards] All ${shardCount} shards passed`);
