import {BoundaryError} from '../src/domain/errors.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {Worker} from 'node:worker_threads';
import {Effect, Schema} from 'effect';

const Stage = Schema.Struct({stage: Schema.String, success: Schema.optionalKey(Schema.Boolean)});
await test('native frame boundary rejects unsendable blocks without CPU loop and recovers on the same peers', {timeout: 12000}, async context => {
  const worker = new Worker(new URL('./ipfs-frame-worker.ts', import.meta.url), {
    execArgv: ['--import', 'tsx'], stderr: true,
    env: {...process.env, DEBUG: 'helia:bitswap:network:error'}
  });
  let logs = '', recovered = false;
  worker.stderr.on('data', (bytes: Buffer) => {logs += bytes.toString();});
  worker.on('message', (raw: unknown) => {
    const stage = Schema.decodeUnknownSync(Stage)(raw);
    context.diagnostic(JSON.stringify(raw));
    if (stage.stage === 'recovered') recovered = stage.success === true;
  });
  try {
    await Effect.runPromise(Effect.tryPromise({try: () => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Native frame worker exceeded its independent deadline')), 8000);
      worker.once('error', (error: Error) => {clearTimeout(timer); reject(error);});
      worker.once('exit', code => {clearTimeout(timer); if (code === 0) resolve(); else reject(new Error(`Native worker exit ${code}`));});
    }), catch: cause => BoundaryError.from(cause)}));
    assert.equal(recovered, true);
    assert.match(logs, /BlockTooLargeError/, 'Native packer must report its existing typed size error');
  } finally {await worker.terminate();}
});
