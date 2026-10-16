import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect, Schema } from 'effect';
import { BoundaryError } from '../src/domain/errors.ts';

const text = Schema.String.check(Schema.isMinLength(1));
const hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Inventory = Schema.Struct({version: Schema.Literal(1), baselineCommit: text, scope: text,
  gates: Schema.Array(Schema.Struct({id: text, title: text,
    weight: Schema.Int.check(Schema.isBetween({minimum: 1, maximum: 100})),
    implemented: Schema.Boolean, source: text, acceptance: text}))});
const Evidence = Schema.Struct({version: Schema.Literal(1), observations: Schema.Array(Schema.Struct({
  id: text, result: Schema.Literals(['pass', 'fail']), fingerprint: hash, rubricHash: hash,
  verifiedAt: text, evidence: Schema.Array(text).check(Schema.isMinLength(1))}))});
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const fail = (message: string) => { throw new Error(message); };

/** One fixed denominator; stale or absent observations never earn verified credit. */
export function deliveryStatus(inventoryInput: unknown, evidenceInput: unknown, fingerprint: string) {
  const inventory = Schema.decodeUnknownSync(Inventory)(inventoryInput);
  const evidence = Schema.decodeUnknownSync(Evidence)(evidenceInput);
  const ids = new Set(inventory.gates.map(gate => gate.id));
  if (ids.size !== inventory.gates.length || inventory.gates.reduce((sum, gate) => sum + gate.weight, 0) !== 100)
    fail('Delivery gates must have unique IDs and weights totaling 100.');
  const observed = new Set<string>();
  for (const observation of evidence.observations) {
    if (!ids.has(observation.id) || observed.has(observation.id))
      fail('Delivery observations must reference unique known gates.');
    if (!Number.isFinite(Date.parse(observation.verifiedAt))) fail('Invalid observation timestamp.');
    observed.add(observation.id);
  }
  const rubricHash = digest(JSON.stringify(inventory.gates.map(({implemented: _implemented, ...gate}) => gate)));
  const gates = inventory.gates.map(gate => {
    const observation = evidence.observations.find(value => value.id === gate.id);
    return {...gate, verified: gate.implemented && observation?.result === 'pass' &&
      observation.fingerprint === fingerprint && observation.rubricHash === rubricHash};
  });
  return {fingerprint, rubricHash, implemented: gates.reduce((sum, gate) => sum + (gate.implemented ? gate.weight : 0), 0),
    verified: gates.reduce((sum, gate) => sum + (gate.verified ? gate.weight : 0), 0), gates};
}

const read = (path: string) => Effect.tryPromise({try: () => readFile(path, 'utf8'),
  catch: cause => BoundaryError.from(cause, `Cannot read ${path}`)});
const run = Effect.gen(function* () {
  const inventory = yield* read('docs/DELIVERY.json').pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Inventory))));
  const evidence = yield* read('artifacts/delivery/scorecard.json').pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Evidence))),
    Effect.catch(error => error instanceof BoundaryError && error.cause instanceof Error &&
      'code' in error.cause && error.cause.code === 'ENOENT'
      ? Effect.succeed({version: 1 as const, observations: []}) : Effect.fail(error)));
  for (const observation of evidence.observations) for (const path of observation.evidence)
    yield* Effect.tryPromise({try: () => access(path), catch: cause => BoundaryError.from(cause, `Missing evidence ${path}`)});
  const paths = yield* Effect.try({try: () => [...new Set(execFileSync('git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {encoding: 'utf8'}).split('\0'))]
    .filter(path => /^(?:src|entrypoints|aggregator|public|scripts|tests|patches|\.github)\//.test(path) ||
      /^[^/]+\.(?:ts|json|yaml|yml)$/.test(path)).sort(),
    catch: cause => BoundaryError.from(cause, 'Cannot inventory delivery source')});
  const source = createHash('sha256');
  for (const path of paths) {
    const bytes = yield* Effect.tryPromise({try: () => readFile(path), catch: cause => BoundaryError.from(cause, `Cannot fingerprint ${path}`)})
      .pipe(Effect.catch(error => error.cause instanceof Error && 'code' in error.cause && error.cause.code === 'ENOENT'
        ? Effect.succeed(Buffer.from('[deleted]')) : Effect.fail(error)));
    source.update(path).update('\0').update(createHash('sha256').update(bytes).digest('hex')).update('\0');
  }
  const report = yield* Effect.try({try: () => deliveryStatus(inventory, evidence, source.digest('hex')),
    catch: cause => BoundaryError.from(cause, 'Invalid delivery scorecard')});
  yield* Effect.sync(() => {
    if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`Implemented: ${report.implemented}%. Verified for this source: ${report.verified}%.`);
      console.log(`Source: ${report.fingerprint}\nRubric: ${report.rubricHash}`);
      for (const gate of report.gates.filter(gate => !gate.implemented)) console.log(`Remaining: ${gate.id} — ${gate.title}`);
      console.log('Historical evidence is listed separately in docs/VERIFICATION.md.');
    }
  });
});
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.some(value => ['--help', '-h', 'help'].includes(value)))
    console.log('Usage: pnpm status [--json]\nRead local delivery acceptance and evidence. No network calls or mutations.');
  else await Effect.runPromise(run);
}
