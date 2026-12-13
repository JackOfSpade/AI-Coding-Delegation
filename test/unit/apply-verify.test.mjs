import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyVerifyTail,
  classifyApplyVerifyRun,
  customParsedRun,
  looksLikeFormatterCheck,
  normalizeApplyVerify,
  publicApplyFormat,
  suggestTestOutput,
  suggestTestOutputFromSource,
  parseCustomTestOutput,
  publicApplyVerify,
  tolerateFailures,
} from '../../src/apply-verify.mjs';
import { createFailureCollector } from '../../src/verify-baseline.mjs';

const ok = (extra = {}) => ({ verdict: 'PASS', result: { code: 0, sandbox: 'macos', durationMs: 1234.4, ...extra } });

test('normalizeApplyVerify returns null without a command and rejects dependent options on their own', () => {
  assert.equal(normalizeApplyVerify({}), null);
  assert.equal(normalizeApplyVerify(), null);
  assert.throws(
    () => normalizeApplyVerify({ applyThenVerifyTimeoutSec: 30 }),
    /applyThenVerifyTimeoutSec and unsafePolicyOnlyVerifier require applyThenVerify/,
  );
  assert.throws(() => normalizeApplyVerify({ unsafePolicyOnlyVerifier: true }), /require applyThenVerify/);
  assert.throws(() => normalizeApplyVerify({ unsafePolicyOnlyVerifier: false }), /require applyThenVerify/);
});

test('normalizeApplyVerify accepts a format command only beside a check command and never without the sandbox', () => {
  assert.throws(
    () => normalizeApplyVerify({ applyThenVerifyFormat: 'npx prettier --write a.md' }),
    /applyThenVerifyFormat requires applyThenVerify/,
  );
  const plan = normalizeApplyVerify({
    applyThenVerify: 'npx prettier --check a.md',
    applyThenVerifyFormat: '  npx prettier --write a.md \n',
  });
  assert.deepEqual(plan, {
    command: 'npx prettier --check a.md',
    timeoutSec: 300,
    policyOnly: false,
    location: 'primary',
    format: 'npx prettier --write a.md',
  });
  assert.equal(normalizeApplyVerify({ applyThenVerify: 'npm test' }).format, undefined, 'absent unless asked for');
  // Formatting happens before the apply, so it combines with a scratch check and a tolerance list.
  const scratch = normalizeApplyVerify({
    applyThenVerify: 'npm test',
    applyThenVerifyIn: 'scratch',
    applyThenVerifyTolerate: ['hard-coded /tmp'],
    applyThenVerifyFormat: 'black src',
  });
  assert.deepEqual([scratch.location, scratch.tolerate, scratch.format], ['scratch', ['hard-coded /tmp'], 'black src']);
  for (const bad of ['', '   ', 7, null, ['x'], 'a\0b', 'a\rb', 'x'.repeat(8_193)])
    assert.throws(
      () => normalizeApplyVerify({ applyThenVerify: 'npm test', applyThenVerifyFormat: bad }),
      /applyThenVerifyFormat must be a non-empty string of at most 8192 characters/,
      JSON.stringify(bad)?.slice(0, 20),
    );
  assert.throws(
    () => normalizeApplyVerify({ applyThenVerify: 'npm test', applyThenVerifyFormat: 'black src', unsafePolicyOnlyVerifier: true }),
    /applyThenVerifyFormat runs only under the macOS sandbox; it cannot be combined with unsafePolicyOnlyVerifier/,
  );
  assert.equal(
    normalizeApplyVerify({ applyThenVerify: 'npm test', applyThenVerifyFormat: 'black src', unsafePolicyOnlyVerifier: false }).format,
    'black src',
  );
});

test('looksLikeFormatterCheck recognises check-mode output of common formatters and nothing else', () => {
  for (const output of [
    'Checking formatting...\n[warn] docs/CLASSROOM.md\n[warn] Code style issues found in the above file. Run Prettier with --write to fix.\n',
    '[warn] Code style issues found in 3 files. Run Prettier with --write to fix.',
    'would reformat src/app.py\n\nOh no!\n1 file would be reformatted, 4 files would be left unchanged.',
    'Would reformat: src/app.py\n1 file would be reformatted',
    'Diff in /repo/src/main.rs at line 12:\n-fn  main() {}',
  ])
    assert.equal(looksLikeFormatterCheck(output), true, output.slice(0, 40));
  for (const output of [
    '',
    undefined,
    7,
    'AssertionError: expected 1 to equal 2',
    'not ok 3 - formats the date',
    'All matched files use Prettier code style!',
  ])
    assert.equal(looksLikeFormatterCheck(output), false, String(output).slice(0, 40));
});

test('publicApplyFormat keeps a bounded command and file list and drops a malformed record', () => {
  const record = {
    command: 'npx prettier --write a.md',
    changed: ['a.md', 7, 'b.md'],
    at: '2026-12-08T21:57:44.421Z',
    durationMs: 812.6,
    extra: 'x',
  };
  assert.deepEqual(publicApplyFormat(record), {
    command: 'npx prettier --write a.md',
    changed: ['a.md', 'b.md'],
    changedCount: 3,
    at: '2026-12-08T21:57:44.421Z',
    durationMs: 813,
  });
  const many = publicApplyFormat({ command: 'fmt', changed: Array.from({ length: 80 }, (_, index) => `f${index}.js`) });
  assert.equal(many.changed.length, 50);
  assert.equal(many.changedCount, 80);
  assert.equal(publicApplyFormat({ command: `fmt ${'x'.repeat(2_000)}`, changed: [] }).command.length, 500);
  for (const bad of [
    undefined,
    null,
    'fmt',
    [],
    {},
    { command: '', changed: [] },
    { command: 'fmt' },
    { command: 7, changed: [] },
    { command: 'fmt', changed: 'a' },
  ])
    assert.equal(publicApplyFormat(bad), undefined, JSON.stringify(bad));
});

test('normalizeApplyVerify trims the command, defaults the timeout to 300s, and keeps the sandbox rule explicit', () => {
  assert.deepEqual(normalizeApplyVerify({ applyThenVerify: '  node t.js \n' }), {
    command: 'node t.js',
    timeoutSec: 300,
    policyOnly: false,
    location: 'primary',
  });
  assert.deepEqual(normalizeApplyVerify({ applyThenVerify: 'x', applyThenVerifyTimeoutSec: 5, unsafePolicyOnlyVerifier: true }), {
    command: 'x',
    timeoutSec: 5,
    policyOnly: true,
    location: 'primary',
  });
  assert.equal(normalizeApplyVerify({ applyThenVerify: 'x', applyThenVerifyTimeoutSec: 900 }).timeoutSec, 900);
  assert.equal(normalizeApplyVerify({ applyThenVerify: 'x'.repeat(8192) }).command.length, 8192);
  assert.equal(normalizeApplyVerify({ applyThenVerify: 'x', unsafePolicyOnlyVerifier: false }).policyOnly, false);
});

test('applyThenVerifyIn selects a scratch copy, needs a command, and never combines with policy-only consent', () => {
  assert.equal(normalizeApplyVerify({ applyThenVerify: 'x', applyThenVerifyIn: 'scratch' }).location, 'scratch');
  assert.equal(normalizeApplyVerify({ applyThenVerify: 'x', applyThenVerifyIn: 'primary' }).location, 'primary');
  assert.throws(() => normalizeApplyVerify({ applyThenVerifyIn: 'scratch' }), /applyThenVerifyIn requires applyThenVerify/);
  for (const bad of ['copy', '', null, true])
    assert.throws(() => normalizeApplyVerify({ applyThenVerify: 'x', applyThenVerifyIn: bad }), /must be primary or scratch/);
  assert.throws(
    () => normalizeApplyVerify({ applyThenVerify: 'x', applyThenVerifyIn: 'scratch', unsafePolicyOnlyVerifier: true }),
    /only under the macOS sandbox/,
  );
  assert.equal(publicApplyVerify({ command: 'x', location: 'scratch' }).location, 'scratch');
  assert.equal(publicApplyVerify({ command: 'x', location: 'elsewhere' }).location, undefined);
});

test('normalizeApplyVerify rejects malformed commands, timeouts and consent with exact messages', () => {
  const command = /applyThenVerify must be a non-empty string of at most 8192 characters without NUL or carriage returns/;
  for (const bad of ['', '   ', 'a\0b', 'a\rb', 'x'.repeat(8193), 5, null, ['x']])
    assert.throws(() => normalizeApplyVerify({ applyThenVerify: bad }), command, JSON.stringify(bad));
  for (const bad of [4, 901, 1.5, '30', null, Number.NaN, Infinity])
    assert.throws(
      () => normalizeApplyVerify({ applyThenVerify: 'x', applyThenVerifyTimeoutSec: bad }),
      /applyThenVerifyTimeoutSec must be an integer from 5 to 900/,
      String(bad),
    );
  for (const bad of ['true', 1, null])
    assert.throws(
      () => normalizeApplyVerify({ applyThenVerify: 'x', unsafePolicyOnlyVerifier: bad }),
      /unsafePolicyOnlyVerifier must be boolean/,
    );
});

test('classifyApplyVerifyRun: only a clean exit under the required sandbox is PASSED', () => {
  const options = { requireSandbox: true, aborted: false };
  assert.deepEqual(classifyApplyVerifyRun(ok(), options), {
    outcome: 'PASSED',
    exitCode: 0,
    timedOut: false,
    cancelled: false,
    sandbox: 'macos',
    durationMs: 1234,
  });
  const failed = classifyApplyVerifyRun({ verdict: 'FAIL', result: { code: 1, sandbox: 'macos' } }, options);
  assert.equal(failed.outcome, 'FAILED');
  assert.equal(failed.exitCode, 1);
  // A timeout has no exit code, and a verdict that disagrees with the code never wins.
  assert.equal(
    classifyApplyVerifyRun({ verdict: 'FAIL', result: { code: null, timedOut: true, sandbox: 'macos' } }, options).outcome,
    'TIMED_OUT',
  );
  assert.equal(classifyApplyVerifyRun({ verdict: 'PASS', result: { code: 2, sandbox: 'macos' } }, options).outcome, 'FAILED');
  assert.equal(classifyApplyVerifyRun({ verdict: 'FAIL', result: { code: 0, sandbox: 'macos' } }, options).outcome, 'FAILED');
});

test('classifyApplyVerifyRun: cancellation, a thrown runner and a policy-only run are never a pass', () => {
  const options = { requireSandbox: true, aborted: false };
  assert.equal(
    classifyApplyVerifyRun({ verdict: 'FAIL', result: { code: null, cancelled: true, sandbox: 'macos' } }, options).outcome,
    'CANCELLED',
  );
  assert.equal(classifyApplyVerifyRun(null, { ...options, aborted: true }).outcome, 'CANCELLED', 'aborted before launch');
  // A late abort wins even over an exit 0: the caller asked for no change.
  assert.equal(classifyApplyVerifyRun(ok(), { ...options, aborted: true }).outcome, 'CANCELLED');
  const thrown = classifyApplyVerifyRun({ thrown: new Error('Required macOS sandbox is unavailable for this command') }, options);
  assert.equal(thrown.outcome, 'NOT_RUN');
  assert.equal(thrown.error, 'Required macOS sandbox is unavailable for this command');
  assert.equal(classifyApplyVerifyRun(null, options).outcome, 'NOT_RUN');
  const policyOnly = classifyApplyVerifyRun(ok({ sandbox: 'policy-only' }), options);
  assert.equal(policyOnly.outcome, 'NOT_RUN', 'exit 0 without the required sandbox must not be PASSED');
  assert.match(policyOnly.error, /required macOS sandbox/);
  assert.equal(classifyApplyVerifyRun(ok({ sandbox: 'policy-only' }), { requireSandbox: false, aborted: false }).outcome, 'PASSED');
});

test('applyVerifyTail keeps only the end of the output, stderr last, cleaned and redacted', () => {
  const lines = Array.from({ length: 200 }, (_, index) => `line ${index}`);
  const tail = applyVerifyTail({ stdout: lines.join('\n'), stderr: 'boom on stderr' });
  const kept = tail.split('\n');
  assert.ok(kept.length <= 40);
  assert.equal(kept.at(-1), 'boom on stderr');
  assert.equal(kept.at(-2), 'line 199');
  assert.ok(!tail.includes('line 0\n') && !tail.includes('line 100\n'));
  assert.equal(applyVerifyTail({}), '');
  assert.equal(applyVerifyTail(null), '');
  assert.equal(applyVerifyTail({ stdout: '\n\n', stderr: '' }), '');
});

test('applyVerifyTail strips escape sequences, redacts credentials and bounds one enormous line', () => {
  const cleaned = applyVerifyTail({ stdout: '\u001b[31mred\u001b[0m\nAPI_KEY=sk-live-abc123\nplain', stderr: '' });
  assert.doesNotMatch(cleaned, /\u001b/);
  assert.match(cleaned, /red/);
  assert.doesNotMatch(cleaned, /sk-live-abc123/);
  assert.match(cleaned, /API_KEY=\[REDACTED\]/);
  const huge = applyVerifyTail({ stdout: `first\n${'z'.repeat(50_000)}`, stderr: '' });
  assert.ok(huge.length <= 8000);
  assert.ok(huge.endsWith('zzz'));
  // Many lines of 100 chars: the 40-line cap and the 8000-char cap both hold.
  const wide = applyVerifyTail({ stdout: Array.from({ length: 500 }, (_, i) => `${i}:${'w'.repeat(98)}`).join('\n'), stderr: '' });
  assert.ok(wide.length <= 8000);
  assert.ok(wide.split('\n').length <= 40);
  assert.ok(wide.includes('499:'));
});

test('applyVerifyTail stays linear on unterminated escape introducers', () => {
  // No newline anywhere: the scan window cannot be shortened to the last line,
  // so only the cleaning itself decides the cost (several seconds when quadratic).
  const started = Date.now();
  const tail = applyVerifyTail({ stdout: '\u001b]0;'.repeat(20_000), stderr: '' });
  assert.ok(Date.now() - started < 500, 'a pathological escape run must not be quadratic');
  assert.doesNotMatch(tail, /\u001b/);
  // A terminated sequence is still removed and its neighbours survive.
  assert.equal(applyVerifyTail({ stdout: 'a\u001b]0;title\u0007b\u001b]8;;x\u001b\\c', stderr: '' }), 'abc');
});

test('applyVerifyTail shares terminal parsing for repeated OSC sequences and unterminated tails', () => {
  assert.equal(applyVerifyTail({ stdout: 'a\u001b]0;first\u001b\\b\u001b]0;second\u001b\\c' }), 'abc');
  assert.equal(applyVerifyTail({ stdout: 'visible\u001b]0;unterminated private payload' }), 'visible');
});

test('publicApplyVerify is a bounded whitelist that never carries the output tail', () => {
  const view = publicApplyVerify({
    command: `npm test ${'x'.repeat(1000)}`,
    outcome: 'FAILED',
    commandOutcome: 'bogus',
    phase: 'verifying',
    timeoutSec: 300,
    sandbox: 'required',
    ranUnder: 'macos',
    exitCode: 1,
    durationMs: 12,
    reverted: true,
    revertVerified: true,
    primaryRestoredExactly: false,
    autoRevertError: 'e'.repeat(900),
    attempts: 2,
    changed: Array.from({ length: 30 }, (_, i) => `f${i}`),
    outputTail: 'SECRET-OUTPUT',
    internalField: 'nope',
  });
  assert.equal(view.command.length, 500);
  assert.equal(view.autoRevertError.length, 500);
  assert.equal(view.changed.length, 20);
  assert.equal(view.commandOutcome, undefined, 'an unknown outcome is dropped');
  assert.equal(view.outputTail, undefined);
  assert.equal(view.internalField, undefined);
  assert.equal(view.phase, 'verifying');
  assert.equal(publicApplyVerify(undefined), undefined);
  assert.equal(publicApplyVerify([]), undefined);
});

// A flat `node --test` spec run (no nested suites, so every named failure is a
// real test) whose failing tests hard-code a path the sandbox denies.
const tolerateSpec = (failures, passed) => `✔ target test (0.312900ms)
${failures.map((name) => `✖ ${name} (0.212900ms)`).join('\n')}
ℹ tests ${failures.length + passed}
ℹ suites 0
ℹ pass ${passed}
ℹ fail ${failures.length}
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 12.4011

✖ failing tests:

${failures
  .map(
    (name) => `test at a.test.mjs:2:1
✖ ${name} (0.212900ms)
  AssertionError: /tmp is not writable in the sandbox`,
  )
  .join('\n\n')}
`;
const failingStdout = (text) => ({ code: 1, stdout: text, stderr: '' });

test('normalizeApplyVerify requires applyThenVerify for applyThenVerifyTolerate and deduplicates it', () => {
  assert.throws(
    () => normalizeApplyVerify({ applyThenVerifyTolerate: ['one'] }),
    /^Error: applyThenVerifyTolerate requires applyThenVerify$/,
  );
  assert.equal(normalizeApplyVerify({ applyThenVerify: 'x' }).tolerate, undefined);
  assert.equal(Object.hasOwn(normalizeApplyVerify({ applyThenVerify: 'x' }), 'tolerate'), false);
  assert.deepEqual(normalizeApplyVerify({ applyThenVerify: 'x', applyThenVerifyTolerate: ['  one  ', 'two', 'one'] }), {
    command: 'x',
    timeoutSec: 300,
    policyOnly: false,
    location: 'primary',
    tolerate: ['one', 'two'],
  });
});

test('normalizeApplyVerify rejects malformed applyThenVerifyTolerate lists with its exact message', () => {
  const shape = /applyThenVerifyTolerate must be an array of 1 to 50 exact test names/;
  for (const bad of [[], 'one', null, 5, new Array(51).fill('x')])
    assert.throws(() => normalizeApplyVerify({ applyThenVerify: 'x', applyThenVerifyTolerate: bad }), shape);
  const name = /applyThenVerifyTolerate names must be non-empty strings of at most 500 characters without NUL or carriage returns/;
  for (const bad of [[5], [''], ['   '], ['a\0b'], ['a\rb'], ['x'.repeat(501)]])
    assert.throws(() => normalizeApplyVerify({ applyThenVerify: 'x', applyThenVerifyTolerate: bad }), name, JSON.stringify(bad));
  assert.equal(normalizeApplyVerify({ applyThenVerify: 'x', applyThenVerifyTolerate: ['x'.repeat(500)] }).tolerate.length, 1);
});

test('tolerateFailures accepts a parsed failing run whose failing tests were all named', () => {
  const stdout = tolerateSpec(['hard-coded /tmp ignores TMPDIR', 'reads /tmp/fixture'], 1);
  assert.deepEqual(tolerateFailures(failingStdout(stdout), ['hard-coded /tmp ignores TMPDIR', 'reads /tmp/fixture']), {
    pass: true,
    tolerated: ['hard-coded /tmp ignores TMPDIR', 'reads /tmp/fixture'],
    unused: [],
  });
  // Names compare after whitespace collapse and trim.
  assert.deepEqual(tolerateFailures(failingStdout(stdout), ['  reads   /tmp/fixture ', 'hard-coded /tmp ignores TMPDIR']), {
    pass: true,
    tolerated: ['reads   /tmp/fixture', 'hard-coded /tmp ignores TMPDIR'],
    unused: [],
  });
});

test('tolerateFailures rejects an unnamed failing test and reports it', () => {
  const stdout = tolerateSpec(['known /tmp failure', 'real regression'], 1);
  assert.deepEqual(tolerateFailures(failingStdout(stdout), ['known /tmp failure']), {
    pass: false,
    reason: 'untolerated-failures',
    untolerated: ['real regression'],
  });
});

test('tolerateFailures rejects a run with no passing test, unparseable output, or no exit code', () => {
  const nothingPassed = tolerateSpec(['known /tmp failure'], 0);
  assert.deepEqual(tolerateFailures(failingStdout(nothingPassed), ['known /tmp failure']), {
    pass: false,
    reason: 'nothing-passed',
  });
  assert.deepEqual(tolerateFailures(failingStdout('Error: boom\n'), ['known /tmp failure']), {
    pass: false,
    reason: 'unparseable-output',
  });
  assert.deepEqual(tolerateFailures(failingStdout(''), ['known /tmp failure']), {
    pass: false,
    reason: 'unparseable-output',
  });
  // A timeout (code null) or cancelled run is never a tolerated pass.
  assert.deepEqual(tolerateFailures({ code: null, stdout: nothingPassed, stderr: '' }, ['known /tmp failure']), {
    pass: false,
    reason: 'not-a-failing-run',
  });
});

test('tolerateFailures reports tolerated names that did not fail this run', () => {
  const stdout = tolerateSpec(['known /tmp failure'], 1);
  assert.deepEqual(tolerateFailures(failingStdout(stdout), ['known /tmp failure', 'fixed /tmp failure']), {
    pass: true,
    tolerated: ['known /tmp failure'],
    unused: ['fixed /tmp failure'],
  });
});

test('publicApplyVerify exposes the tolerance fields and keeps them bounded', () => {
  assert.deepEqual(
    publicApplyVerify({
      command: 'node check.js',
      outcome: 'PASSED',
      exitCode: 1,
      tolerate: ['one', 'two'],
      tolerated: ['one'],
      toleratedUnused: ['two'],
      toleranceRejected: 'untolerated-failures',
      toleranceUntolerated: ['three'],
      outputTail: 'secret output',
    }),
    {
      command: 'node check.js',
      outcome: 'PASSED',
      exitCode: 1,
      tolerate: ['one', 'two'],
      tolerated: ['one'],
      toleratedUnused: ['two'],
      toleranceRejected: 'untolerated-failures',
      toleranceUntolerated: ['three'],
    },
  );
});

const customOutput = { failureLine: 'FAIL {file} :: {name}:', summaryLine: '[TEST RUNNER] {passed} passed, {failed} failed' };
const customName = 'scripts/tests/research-gate.js :: research gate [6 resume-job-source native resume]';
const customFailureLine =
  'FAIL scripts/tests/research-gate.js :: research gate [6 resume-job-source native resume]: AssertionError [ERR_ASSERTION]: expected native';
const customSample = (summary = '[TEST RUNNER] 263 passed, 1 failed') =>
  [
    '[TEST RUNNER] Deterministic smoke tests (2 groups)',
    'PASS scripts/tests/platform-profiles.js (5/5 tests)',
    customFailureLine,
    'FAIL scripts/tests/research-gate.js (5/6 tests)',
    summary,
    '',
  ].join('\n');

test('parseCustomTestOutput reads the real-case sample and ignores the group FAIL line', () => {
  assert.deepEqual(parseCustomTestOutput(customSample(), customOutput), {
    failures: [customName],
    summaryPassed: 263,
    summaryFailed: 1,
    summaries: 1,
    truncated: false,
  });
});

test('parseCustomTestOutput sums several summary lines and names failures without {file} by name alone', () => {
  const text = `${customSample('[TEST RUNNER] 10 passed, 1 failed')}[TEST RUNNER] 5 passed, 0 failed\n`;
  const parsed = parseCustomTestOutput(text, customOutput);
  assert.equal(parsed.summaries, 2);
  assert.equal(parsed.summaryPassed, 15);
  assert.equal(parsed.summaryFailed, 1);
  const bare = parseCustomTestOutput('FAIL widget breaks: boom\n', { failureLine: 'FAIL {name}:', summaryLine: customOutput.summaryLine });
  assert.deepEqual(bare.failures, ['widget breaks']);
});

test('tolerateFailures with testOutput tolerates the named failure and reports the repo format', () => {
  assert.deepEqual(tolerateFailures(failingStdout(customSample()), [customName], { testOutput: customOutput }), {
    pass: true,
    tolerated: [customName],
    unused: [],
    format: 'repo-testOutput',
  });
});

test('tolerateFailures with testOutput rejects an unlisted name and reports the real one', () => {
  assert.deepEqual(tolerateFailures(failingStdout(customSample()), ['some other test'], { testOutput: customOutput }), {
    pass: false,
    reason: 'untolerated-failures',
    untolerated: [customName],
  });
});

test('tolerateFailures with testOutput rejects unnamed, incomplete, and empty runs', () => {
  const reason = (result, extra = {}) => tolerateFailures(result, [customName], { testOutput: customOutput, ...extra });
  assert.deepEqual(reason(failingStdout(customSample('[TEST RUNNER] 262 passed, 2 failed'))), { pass: false, reason: 'unnamed-failures' });
  assert.deepEqual(reason(failingStdout('[TEST RUNNER] Exited before the summary: a test never settled\n')), {
    pass: false,
    reason: 'incomplete-output',
  });
  assert.deepEqual(reason(failingStdout(customSample('[TEST RUNNER] 0 passed, 1 failed'))), { pass: false, reason: 'nothing-passed' });
  assert.deepEqual(reason({ code: 0, stdout: customSample(), stderr: '' }), { pass: false, reason: 'not-a-failing-run' });
  // A summary without any named failure line cannot be matched against the list.
  assert.deepEqual(reason(failingStdout('[TEST RUNNER] 5 passed, 1 failed\n')), { pass: false, reason: 'unnamed-failures' });
});

test('tolerateFailures with testOutput reads failure lines from stderr and the summary from stdout', () => {
  const result = { code: 1, stdout: '[TEST RUNNER] 263 passed, 1 failed\n', stderr: `${customFailureLine}\n` };
  assert.deepEqual(tolerateFailures(result, [customName], { testOutput: customOutput }), {
    pass: true,
    tolerated: [customName],
    unused: [],
    format: 'repo-testOutput',
  });
});

test('parseCustomTestOutput handles a pathological 4096-character line in linear time', () => {
  const line = 'FAIL x :: '.repeat(410).slice(0, 4096);
  assert.equal(line.length, 4096);
  const start = performance.now();
  const parsed = parseCustomTestOutput(`${line}\n${line}\n[TEST RUNNER] 1 passed, 2 failed\n`, customOutput);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 500, `took ${elapsed}ms`);
  assert.equal(parsed.summaries, 1);
  assert.equal(parsed.truncated, false);
});

test('without testOutput the same sample is still not tolerated by the builtin parser', () => {
  const result = tolerateFailures(failingStdout(customSample()), [customName]);
  assert.equal(result.pass, false);
  assert.equal(Object.hasOwn(result, 'format'), false);
  // No builtin format claims a custom `FAIL <file> :: <name>:` line (it is not a go package line).
  assert.deepEqual(result, { pass: false, reason: 'unparseable-output' });
});

const INCIDENT_OUTPUT = [
  'PASS scripts/tests/other.js :: keeps going',
  'FAIL scripts/tests/job-run-staging.js :: stages a run in a temp dir:',
  '  Error: EPERM: operation not permitted, mkdtemp /tmp/job-run-abc',
  'FAIL scripts/tests/job-run-staging.js :: cleans up the staging dir:',
  '[TEST RUNNER] 114 passed, 2 failed',
  '',
].join('\n');

test('suggestTestOutput derives the exact templates for the incident runner output', () => {
  assert.deepEqual(suggestTestOutput(INCIDENT_OUTPUT), {
    failureLine: 'FAIL {file} :: {name}:',
    summaryLine: '[TEST RUNNER] {passed} passed, {failed} failed',
  });
});

test('suggestTestOutput strips terminal controls, accepts other markers and separators, and handles either summary order', () => {
  const colored = [
    '\u001b[31m✗ src/a.test.js › does a thing\u001b[0m',
    '✗ src/b.test.js › does another thing',
    'Summary: 2 failed, 10 passed in 2s',
    '',
  ].join('\n');
  assert.deepEqual(suggestTestOutput(colored), {
    failureLine: '✗ {file} › {name}',
    summaryLine: 'Summary: {failed} failed, {passed} passed in 2s',
  });
});

test('suggestTestOutput returns undefined for unrelated, summary-less or unaccounted output', () => {
  assert.equal(suggestTestOutput('all good\n5 passed, 0 failed\n'), undefined);
  assert.equal(suggestTestOutput('FAIL a.js :: one\nFAIL a.js :: two\n'), undefined);
  assert.equal(suggestTestOutput('[TEST RUNNER] 1 passed, 2 failed\n'), undefined);
  // The summary claims three failures but only two were named: the pair does not self-validate.
  assert.equal(suggestTestOutput(INCIDENT_OUTPUT.replace('2 failed', '3 failed')), undefined);
  assert.equal(suggestTestOutput(undefined), undefined);
  assert.equal(suggestTestOutput(''), undefined);
});

test('suggestTestOutput returns undefined when failure lines have inconsistent shapes', () => {
  const mixed = ['FAIL a.js :: one:', '✗ b.js › two', '[TEST RUNNER] 5 passed, 2 failed', ''].join('\n');
  assert.equal(suggestTestOutput(mixed), undefined);
  const colonMismatch = ['FAIL a.js :: one:', 'FAIL b.js :: two', '[TEST RUNNER] 5 passed, 2 failed', ''].join('\n');
  assert.equal(suggestTestOutput(colonMismatch), undefined);
});

test('customParsedRun builds a failure-run comparison object from the repository testOutput templates', () => {
  const templates = { failureLine: 'FAIL {file} :: {name}:', summaryLine: '[TEST RUNNER] {passed} passed, {failed} failed' };
  const run = customParsedRun(
    `${INCIDENT_OUTPUT}FAIL scripts/tests/other.js :: keeps going:\n[TEST RUNNER] 0 passed, 1 failed\n`,
    templates,
  );
  assert.deepEqual(run, {
    failures: new Map([
      ['scripts/tests/job-run-staging.js :: stages a run in a temp dir', 1],
      ['scripts/tests/job-run-staging.js :: cleans up the staging dir', 1],
      ['scripts/tests/other.js :: keeps going', 1],
    ]),
    total: 3,
    distinct: 3,
    truncated: false,
    stoppedEarly: false,
    format: 'repo-testOutput',
    complete: true,
    summaryFailed: 3,
    summaryPassed: 114,
    detailedFailures: 0,
    deniedFailures: 0,
  });
  const unsummarized = customParsedRun('FAIL a.js :: one:\n', templates);
  assert.equal(unsummarized.complete, false);
  assert.equal(unsummarized.total, 1);
  const mismatched = customParsedRun(INCIDENT_OUTPUT.replace('2 failed', '5 failed'), templates);
  assert.equal(mismatched.complete, false);
  assert.equal(mismatched.summaryFailed, 5);
});

test('the builtin collector reads the incident runner output as format none, but a real go package line as go', () => {
  const collect = (text) => {
    const collector = createFailureCollector();
    collector.push(Buffer.from(text));
    return collector.finish();
  };
  const incident = collect(
    [
      "FAIL scripts/tests/job-run-staging.js :: stages a run in a temp dir: EPERM: operation not permitted, mkdtemp '/tmp/x-'",
      'FAIL scripts/tests/job-run-staging.js :: cleans up the staging dir:',
      '[TEST RUNNER] 114 passed, 2 failed',
      '',
    ].join('\n'),
  );
  assert.equal(incident.format, 'none');
  assert.equal(incident.total, 0);
  const go = collect('FAIL example.com/pkg 0.012s\n');
  assert.equal(go.format, 'go');
  assert.deepEqual([...go.failures.keys()], ['package example.com/pkg']);
  const tabbed = collect('FAIL\texample.com/pkg\t0.012s\n');
  assert.equal(tabbed.format, 'go');
  assert.deepEqual([...tabbed.failures.keys()], ['package example.com/pkg']);
});

const INCIDENT_RUNNER_SOURCE = [
  "const { readdirSync } = require('node:fs');",
  '// prints `FAIL ${nothing}` style lines',
  'let passed = 0;',
  'let failed = 0;',
  'for (const file of files) {',
  '  for (const t of run(file)) {',
  '    if (t.ok) passed += 1;',
  '    else {',
  '      failed += 1;',
  '      console.log(`FAIL ${file} :: ${t.name}:`);',
  '      console.log(`  ${t.error?.message ?? `${t.error}`}`);',
  '    }',
  '  }',
  '}',
  'console.log(`[TEST RUNNER] ${passed} passed, ${failed} failed`);',
  '',
].join('\n');

test('suggestTestOutputFromSource reads the incident runner source into exactly the incident templates', () => {
  assert.deepEqual(suggestTestOutputFromSource(INCIDENT_RUNNER_SOURCE), {
    failureLine: 'FAIL {file} :: {name}:',
    summaryLine: '[TEST RUNNER] {passed} passed, {failed} failed',
  });
});

test('suggestTestOutputFromSource needs one failure template and one summary template', () => {
  const failureOnly = 'console.log(`FAIL ${file} :: ${t.name}:`);\n';
  assert.equal(suggestTestOutputFromSource(failureOnly), undefined, 'no summary');
  const twoShapes = `${INCIDENT_RUNNER_SOURCE}console.log(\`✗ \${file} › \${name}\`);\n`;
  assert.equal(suggestTestOutputFromSource(twoShapes), undefined, 'two failure shapes');
  const twoSummaries = `${INCIDENT_RUNNER_SOURCE}console.log(\`Summary: \${failed} failed, \${passed} passed\`);\n`;
  assert.equal(suggestTestOutputFromSource(twoSummaries), undefined, 'two summary shapes');
  const noTemplates = "console.log('FAIL ' + file + ' :: ' + name);\nconsole.log(passed + ' passed, ' + failed + ' failed');\n";
  assert.equal(suggestTestOutputFromSource(noTemplates), undefined, 'string concatenation is not read');
});

test('suggestTestOutputFromSource ignores literals in comments and strings, and never throws on garbage', () => {
  const commented = INCIDENT_RUNNER_SOURCE.replace(
    '      console.log(`FAIL ${file} :: ${t.name}:`);',
    '      // console.log(`FAIL ${file} :: ${t.name}:`);',
  );
  assert.notEqual(commented, INCIDENT_RUNNER_SOURCE);
  assert.equal(suggestTestOutputFromSource(commented), undefined, 'the only failure literal is in a comment');
  const quoted = INCIDENT_RUNNER_SOURCE.replace(
    '      console.log(`FAIL ${file} :: ${t.name}:`);',
    "      note('`');\n      console.log(`FAIL ${file} :: ${t.name}:`);",
  );
  assert.deepEqual(suggestTestOutputFromSource(quoted)?.failureLine, 'FAIL {file} :: {name}:', 'a quoted backtick does not open a literal');
  for (const garbage of [undefined, null, 42, {}, '', '`', '`${', '`${`${`', '${'.repeat(1000), '`'.repeat(5001), 'a'.repeat(100_000)])
    assert.equal(suggestTestOutputFromSource(garbage), undefined, String(garbage).slice(0, 20));
  const multiline = 'console.log(`FAIL ${file} :: ${name}:\n`);\nconsole.log(`[TEST RUNNER] ${a} passed, ${b} failed`);\n';
  assert.equal(suggestTestOutputFromSource(multiline), undefined, 'a literal with a newline is skipped');
});

test('publicApplyVerify keeps the inferred-testOutput tolerance format and drops unknown ones', () => {
  assert.equal(publicApplyVerify({ outcome: 'PASSED', toleranceFormat: 'inferred-testOutput' }).toleranceFormat, 'inferred-testOutput');
  assert.equal(publicApplyVerify({ outcome: 'PASSED', toleranceFormat: 'repo-testOutput' }).toleranceFormat, 'repo-testOutput');
  assert.equal(publicApplyVerify({ outcome: 'PASSED', toleranceFormat: 'made-up' }).toleranceFormat, undefined);
});

test('suggestTestOutputFromSource reads a summary literal padded with newline escapes, not one split by them', () => {
  const failure = 'console.error(`FAIL ${file} :: ${test.name}:`, error.message);\n';
  const padded = `${failure}console.log(\`\\n[TEST RUNNER] \${passed} passed, \${failed} failed\\n\`);\n`;
  assert.deepEqual(suggestTestOutputFromSource(padded), {
    failureLine: 'FAIL {file} :: {name}:',
    summaryLine: '[TEST RUNNER] {passed} passed, {failed} failed',
  });
  const split = `${failure}console.log(\`[TEST RUNNER] \${passed} passed,\\n\${failed} failed\`);\n`;
  assert.equal(suggestTestOutputFromSource(split), undefined);
});
