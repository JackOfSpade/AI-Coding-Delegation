import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  compactVerifierPreflight,
  narrowTestCommand,
  preflightVerifier,
  verifierBlockingMessage,
  verifierPreflightLines,
} from '../../src/verifier-preflight.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'offload-preflight-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, content) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  return { root, write };
}

test('verifier preflight follows package scripts, quoted globs and local imports before any execution', (t) => {
  const { root, write } = fixture(t);
  write('package.json', JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }));
  write('test/probe.test.mjs', "import { identity } from '../src/identity.mjs';\nconst dir = '/tmp/fixture';");
  write('src/identity.mjs', "import { execFile } from 'node:child_process';\nexecFile('ps', ['-p', process.pid]);");
  write('test/unrelated.mjs', "const path = '/var/folders/unrelated';");
  const result = preflightVerifier({ repoPath: root, testCommand: 'npm test' });
  assert.equal(result.status, 'warning');
  assert.equal(result.scannedFiles, 2);
  assert.deepEqual(result.warnings, [
    { code: 'system-temp', path: 'test/probe.test.mjs' },
    { code: 'child-process', path: 'src/identity.mjs', testFiles: ['test/probe.test.mjs'] },
    { code: 'process-inspection', path: 'src/identity.mjs', testFiles: ['test/probe.test.mjs'] },
  ]);
  assert.match(verifierPreflightLines(result).join('\n'), /TMPDIR.*\n.*spawn EPERM.*\n.*identity inspection/);
});

test('verifier preflight detects direct temp commands, recursive script cycles, and Python subprocesses', (t) => {
  const { root, write } = fixture(t);
  write('package.json', JSON.stringify({ scripts: { test: 'npm test' } }));
  write('tests/test_probe.py', "import subprocess\nsubprocess.run(['ps', '-p', '1'])\npath = '/private/tmp/x'");
  const result = preflightVerifier({ repoPath: root, testCommand: 'pytest tests && mkdir /tmp/x' });
  assert.equal(result.scannedFiles, 1);
  assert.ok(result.warnings.some((w) => w.path === 'testCommand' && w.code === 'system-temp'));
  assert.ok(result.warnings.some((w) => w.path.endsWith('.py') && w.code === 'child-process'));
  assert.equal(preflightVerifier({ repoPath: root, testCommand: 'npm test' }).limited, true);
});

test('verifier preflight honors denied reads, skips symlinks and never reports a scan as verified', (t) => {
  const { root, write } = fixture(t);
  write('test/ok.mjs', "import '../src/hidden.mjs';\nconst temp = os.tmpdir();");
  write('src/hidden.mjs', "const x = '/tmp/secret';");
  if (process.platform !== 'win32') symlinkSync(join(root, 'src/hidden.mjs'), join(root, 'test/link.mjs'));
  const result = preflightVerifier({ repoPath: root, testCommand: 'node --test test/*.mjs', denyRead: ['src/hidden.mjs'] });
  assert.equal(result.status, 'unknown');
  assert.equal(result.scannedFiles, 1);
  assert.deepEqual(result.warnings, []);
  assert.match(result.note, /No test was run/);
  assert.equal(preflightVerifier({ repoPath: root }), undefined);
});

test('oversized or unresolved verifier sources give an incomplete advisory', (t) => {
  const { root, write } = fixture(t);
  write('big.mjs', 'x'.repeat(2_000_001));
  const result = preflightVerifier({ repoPath: root, testCommand: 'node big.mjs' });
  assert.equal(result.limited, true);
  assert.equal(result.scannedFiles, 0);
  assert.match(verifierPreflightLines(result)[0], /incomplete/);
});

test('inline literal test arrays resolve concatenated imports and their transitive imports', (t) => {
  const { root, write } = fixture(t);
  write('scripts/register.mjs', "import './guard.mjs';");
  write('scripts/guard.mjs', 'export {};');
  write('scripts/tests/resume-download-bundle.js', "export * from '../../src/temp.js';");
  write('scripts/tests/platform-utils.js', "const path = '/var/folders/fixture';");
  write('scripts/tests/non-api-ai.js', 'const path = `/tmp/attachment-${process.pid}`;');
  write('scripts/tests/local-ai-application.js', "import '../../src/identity.js';");
  write('src/temp.js', "export const dir = '/tmp/bundle';");
  write('src/identity.js', "import { execFile } from 'node:child_process'; execFile('/bin/ps', ['-p', '1']);");
  write('scripts/tests/unselected.js', "const path = '/tmp/unselected';");
  const inline =
    "const files=['resume-download-bundle.js','platform-utils.js','non-api-ai.js','local-ai-application.js'];for(const f of files){await import('./scripts/tests/'+f)}";
  const result = preflightVerifier({
    repoPath: root,
    testCommand: `node --import ./scripts/register.mjs --input-type=module -e "${inline}"`,
  });
  assert.equal(result.scannedFiles, 8);
  assert.equal(result.limited, false);
  assert.equal(result.status, 'warning');
  assert.ok(result.warnings.some((w) => w.code === 'system-temp' && w.path === 'src/temp.js'));
  assert.ok(result.warnings.some((w) => w.code === 'system-temp' && w.path === 'scripts/tests/platform-utils.js'));
  assert.ok(result.warnings.some((w) => w.code === 'system-temp' && w.path === 'scripts/tests/non-api-ai.js'));
  assert.ok(result.warnings.some((w) => w.code === 'child-process' && w.path === 'src/identity.js'));
  assert.ok(result.warnings.some((w) => w.code === 'process-inspection' && w.path === 'src/identity.js'));
  assert.ok(!result.resolvedFiles.includes('scripts/tests/unselected.js'));
});

test('argv group runners and template imports resolve each command context without executing the runner', (t) => {
  const { root, write } = fixture(t);
  write('scripts/run-group.js', "import './group-loader.js'; throw new Error('never execute');");
  write('scripts/group-loader.js', 'const stem = process.argv[2]; await import(`./tests/${stem}.js`);');
  write('scripts/tests/temp.js', "require('../../src/temp.cjs');");
  write('scripts/tests/spawn.js', "export * from '../../src/spawn';");
  write('scripts/tests/other.js', "const dir = '/tmp/other';");
  write('src/temp.cjs', "const dir = '/private/var/folders';");
  write('src/spawn/index.js', "require('child_process').spawnSync('/bin/ps');");
  const result = preflightVerifier({ repoPath: root, testCommand: 'node scripts/run-group.js temp && node scripts/run-group.js spawn' });
  assert.equal(result.scannedFiles, 6);
  assert.equal(result.limited, false);
  assert.deepEqual(
    result.warnings.map((w) => [w.code, w.path]),
    [
      ['system-temp', 'src/temp.cjs'],
      ['child-process', 'src/spawn/index.js'],
      ['process-inspection', 'src/spawn/index.js'],
    ],
  );
  assert.ok(!result.resolvedFiles.includes('scripts/tests/other.js'));
});

test('unresolved dynamic imports are incomplete, and resolved dynamic paths still obey denied reads and symlink boundaries', (t) => {
  const { root, write } = fixture(t);
  write('tests/a.js', "const files=['hidden.js','escape.js'];for (const file of files) await import('./'+file); await import(getPath());");
  write('tests/hidden.js', "const path='/tmp/secret';");
  if (process.platform !== 'win32') symlinkSync(join(root, 'tests/hidden.js'), join(root, 'tests/escape.js'));
  const result = preflightVerifier({ repoPath: root, testCommand: 'node tests/a.js', denyRead: ['tests/hidden.js'] });
  assert.equal(result.scannedFiles, 1);
  assert.equal(result.limited, true);
  assert.deepEqual(result.warnings, []);
});

test('verifier preflight sizes only the files the command names, not what they import', (t) => {
  const { root, write } = fixture(t);
  write('package.json', JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }));
  write('test/a.test.mjs', `import '../src/big.mjs';\n${'x'.repeat(1000)}`);
  write('test/b.test.mjs', 'y'.repeat(500));
  write('src/big.mjs', 'z'.repeat(50_000));
  write('test/fixtures/recorded.json', JSON.stringify({ blob: 'f'.repeat(200_000) }));
  const result = preflightVerifier({ repoPath: root, testCommand: 'npm test' });
  assert.equal(result.scannedFiles, 3);
  assert.equal(result.commandBytes, Buffer.byteLength("import '../src/big.mjs';\n") + 1000 + 500);
  assert.equal(preflightVerifier({ repoPath: root, testCommand: 'node --test test/b.test.mjs' }).commandBytes, 500);
  // A named directory's data files are not test code.
  assert.equal(
    preflightVerifier({ repoPath: root, testCommand: 'node --test test' }).commandBytes,
    Buffer.byteLength("import '../src/big.mjs';\n") + 1000 + 500,
  );
});

test('native import warnings follow local Python imports and inline commands without executing them', (t) => {
  const { root, write } = fixture(t);
  write('tests/test_native.py', 'from helper import check\n');
  write('tests/helper.py', 'import os, torch\nraise RuntimeError("must never execute")\n');
  write('unrelated.py', 'import tensorflow\n');
  const result = preflightVerifier({ repoPath: root, testCommand: 'python tests/test_native.py' });
  assert.deepEqual(result.warnings, [{ code: 'native-import', path: 'tests/helper.py', testFiles: ['tests/test_native.py'] }]);
  assert.match(verifierPreflightLines(result).join('\n'), /accepted interpreter.*verifierImports before spending/);
  const inline = preflightVerifier({ repoPath: root, testCommand: 'python -c "import torch"' });
  assert.ok(inline.warnings.some((warning) => warning.code === 'native-import'));
  const denied = preflightVerifier({ repoPath: root, testCommand: 'python tests/test_native.py', denyRead: ['tests/helper.py'] });
  assert.deepEqual(denied.warnings, []);
});

test('a worktree-relative mkdtemp outside the write scope is a blocking finding naming the file, line and target', (t) => {
  const { root, write } = fixture(t);
  // The infinite-canvas case: the suite made its temp dir under the worktree root.
  write(
    'test/career-recovery.test.mjs',
    "import { mkdtemp } from 'node:fs/promises';\nimport { join } from 'node:path';\nconst ROOT = process.cwd();\nconst dir = await mkdtemp(join(ROOT, '.career-recovery-verbatim-'));\n",
  );
  write('test/fine.test.mjs', "import { tmpdir } from 'node:os';\nawait mkdtemp(join(tmpdir(), 'ok-'));\n");
  const testCommand = 'node --test test/career-recovery.test.mjs test/fine.test.mjs';
  const result = preflightVerifier({ repoPath: root, testCommand, writeScope: ['src/**'] });
  assert.equal(result.status, 'blocking');
  assert.deepEqual(result.blocking, [
    {
      code: 'temp-outside-scope',
      path: 'test/career-recovery.test.mjs',
      line: 4,
      call: 'mkdtemp',
      target: '.career-recovery-verbatim-XXXXXX',
      extraWritable: '.career-recovery-verbatim-**',
    },
  ]);
  assert.match(
    verifierPreflightLines(result).join('\n'),
    /verifier blocker: test\/career-recovery\.test\.mjs:4: mkdtemp \.career-recovery-verbatim-XXXXXX .*extraWritable: "\.career-recovery-verbatim-\*\*"/,
  );
  // The glob it suggests really covers the target; without a scope there is no claim at all.
  assert.equal(
    preflightVerifier({ repoPath: root, testCommand, writeScope: ['src/**', '.career-recovery-verbatim-**'] }).blocking,
    undefined,
  );
  assert.equal(preflightVerifier({ repoPath: root, testCommand }).blocking, undefined);
  // `..` climbs from the test directory; an interpolated suffix keeps the directory.
  write('test/deep/up.test.mjs', "await mkdtemp(path.resolve(__dirname, '..', '..', `.up-${process.pid}-`));");
  assert.deepEqual(
    preflightVerifier({ repoPath: root, testCommand: 'node --test test/deep/up.test.mjs', writeScope: ['src/**'] }).blocking.map(
      (finding) => finding.target,
    ),
    ['.up-<dynamic>-XXXXXX'],
  );
  // Fixture text and comments are not calls, and a name resolves from its nearest declaration.
  write(
    'test/fixture.test.mjs',
    [
      "write('x.mjs', \"await mkdtemp(join(process.cwd(), '.in-string-'))\");",
      '// mkdirSync(join(process.cwd(), "commented"));',
      "const re = /mkdtemp('/;",
      "test('a', () => { const root = process.cwd(); });",
      "test('b', async () => { const root = await mkdtemp(join(tmpdir(), 'r-')); await writeFile(join(root, 'f'), ''); });",
    ].join('\n'),
  );
  assert.equal(
    preflightVerifier({ repoPath: root, testCommand: 'node --test test/fixture.test.mjs', writeScope: ['src/**'] }).blocking,
    undefined,
  );
  // A target inside ownedPaths is writable to the verifier.
  write('test/own.test.mjs', 'await mkdtemp(join(__dirname, "tmp-"));');
  assert.equal(
    preflightVerifier({ repoPath: root, testCommand: 'node --test test/own.test.mjs', writeScope: ['test/**'] }).blocking,
    undefined,
  );
});

test('a hard-coded system temp write blocks and names the test file that imports the helper', (t) => {
  const { root, write } = fixture(t);
  write('test/report.test.mjs', "import { scratch } from './helpers/scratch.mjs';\nscratch();\n");
  write(
    'test/helpers/scratch.mjs',
    "import path from 'node:path';\nimport fs from 'node:fs';\nexport const scratch = () =>\n  fs.mkdtempSync(path.join('/tmp', 'ic-job-recovery-report-'));\n",
  );
  write('test/url.test.mjs', "writeFileSync(fileURLToPath(new URL('../fixtures/out.json', import.meta.url)), '{}');\n");
  write('test/mention.test.mjs', "assert.equal(clean('/tmp/x'), 'x');\n");
  const result = preflightVerifier({
    repoPath: root,
    testCommand: 'node --test test/report.test.mjs test/url.test.mjs test/mention.test.mjs',
    writeScope: ['src/**'],
  });
  assert.deepEqual(result.blocking, [
    {
      code: 'temp-outside-scope',
      path: 'test/url.test.mjs',
      line: 1,
      call: 'writeFileSync',
      target: 'fixtures/out.json',
      extraWritable: 'fixtures/out.json',
    },
    {
      code: 'system-temp-write',
      path: 'test/helpers/scratch.mjs',
      line: 4,
      call: 'mkdtempSync',
      target: '/tmp/ic-job-recovery-report-XXXXXX',
      testFiles: ['test/report.test.mjs'],
    },
  ]);
  // A bare mention stays an advisory warning, never a blocker.
  assert.ok(result.warnings.some((w) => w.code === 'system-temp' && w.path === 'test/mention.test.mjs'));
  const message = verifierBlockingMessage(result);
  assert.match(message, /refused the start/);
  assert.match(message, /test\/helpers\/scratch\.mjs:4: mkdtempSync \/tmp\/ic-job-recovery-report-XXXXXX .*run by test\/report\.test\.mjs/);
  assert.match(message, /acceptVerifierBlockers: true/);
  assert.doesNotMatch(message, /\n/, 'MCP error text drops control characters');
});

test('shell-expanded mkdir operands are not treated as repo-relative paths', (t) => {
  const { root } = fixture(t);
  for (const testCommand of ['mkdir -p $TMPDIR/foo && node --test', 'mkdir -p "${TMPDIR}/x"', 'mkdir -p "$(mktemp -d)/x"', 'mkdir ~/x'])
    assert.equal(preflightVerifier({ repoPath: root, testCommand, writeScope: [] }).blocking, undefined, testCommand);
  assert.equal(preflightVerifier({ repoPath: root, testCommand: 'mkdir -p out', writeScope: [] }).blocking?.[0]?.target, 'out');

  // An absolute operand keeps its literal system-temp prefix even when it also contains an expansion.
  for (const testCommand of ['mkdir -p /tmp/$USER-x', 'mkdir /private/tmp/$RANDOM', 'mktemp /tmp/foo.$$'])
    assert.ok(preflightVerifier({ repoPath: root, testCommand, writeScope: [] }).blocking?.length, testCommand);
});
test('Python tempfile dir= and shell mkdir targets are resolved too', (t) => {
  const { root, write } = fixture(t);
  write(
    'tests/test_io.py',
    "import tempfile\nfrom pathlib import Path\nHERE = Path(__file__).parent\nd = tempfile.mkdtemp(dir='/tmp')\nwith tempfile.TemporaryDirectory(dir=HERE, prefix='run-') as x:\n    pass\nok = tempfile.mkdtemp()\n",
  );
  const result = preflightVerifier({ repoPath: root, testCommand: 'pytest tests/test_io.py && mkdir -p out', writeScope: ['src/**'] });
  assert.deepEqual(
    result.blocking.map(({ code, path, line, target }) => ({ code, path, line, target })),
    [
      { code: 'temp-outside-scope', path: 'testCommand', line: 1, target: 'out' },
      { code: 'system-temp-write', path: 'tests/test_io.py', line: 4, target: '/tmp/tmpXXXXXX' },
      { code: 'temp-outside-scope', path: 'tests/test_io.py', line: 5, target: 'tests/run-XXXXXX' },
    ],
  );
  // A relative mktemp operand is a template under TMPDIR, not a worktree path.
  assert.equal(preflightVerifier({ repoPath: root, testCommand: 'd=$(mktemp -d -t x.XXXX)', writeScope: [] }).blocking, undefined);
});

test('narrowTestCommand drops literal files, rewrites node --test globs and inlines a plain node package script', (t) => {
  const { root, write } = fixture(t);
  write('test/a.test.mjs', "import './helpers/h.mjs';");
  write('test/b.test.mjs', "import './helpers/h.mjs';");
  write('test/c.test.mjs', '');
  write('test/helpers/h.mjs', '');
  const narrow = (testCommand, files) => narrowTestCommand({ repoPath: root, testCommand, files });
  assert.deepEqual(narrow('node --test test/a.test.mjs ./test/c.test.mjs', ['test/c.test.mjs']), {
    command: 'node --test test/a.test.mjs',
    drop: ['test/c.test.mjs'],
  });
  assert.deepEqual(narrow('node --test "test/*.test.mjs" && echo done', ['test/b.test.mjs']), {
    command: 'node --test test/a.test.mjs test/c.test.mjs && echo done',
    drop: ['test/b.test.mjs'],
  });
  // A helper maps to every test file that imports it.
  assert.deepEqual(narrow('node --test "test/*.test.mjs"', ['test/helpers/h.mjs']), {
    command: 'node --test test/c.test.mjs',
    drop: ['test/a.test.mjs', 'test/b.test.mjs'],
  });
  assert.match(narrow('node --test test/c.test.mjs', ['test/c.test.mjs']).reason, /every test file/);
  assert.match(narrow('node --test test/c.test.mjs', ['test/elsewhere.mjs']).reason, /not reached/);
  write('package.json', JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"', unit: 'vitest run test' } }));
  assert.deepEqual(narrow('npm test', ['test/a.test.mjs']), {
    command: 'node --test test/b.test.mjs test/c.test.mjs',
    drop: ['test/a.test.mjs'],
  });
  assert.deepEqual(narrow('npm run unit', ['test/a.test.mjs']), {
    command: 'npm run unit -- --exclude test/a.test.mjs',
    drop: ['test/a.test.mjs'],
  });
  assert.match(narrow('node --test test', ['test/a.test.mjs']).reason, /cannot be narrowed/);
});

test('narrowTestCommand uses runner exclusion flags for pytest directories', (t) => {
  const { root, write } = fixture(t);
  write('tests/test_a.py', '');
  write('tests/test_b.py', '');
  assert.deepEqual(narrowTestCommand({ repoPath: root, testCommand: '.venv/bin/python -m pytest tests -q', files: ['tests/test_b.py'] }), {
    command: '.venv/bin/python -m pytest tests -q --ignore=tests/test_b.py',
    drop: ['tests/test_b.py'],
  });
});

// The infinite-canvas shape: a runner statically imports every suite and runs
// only the ones named on its command line (by bare file name).
function runnerFixture(t, { suites = ['a.js', 'b.js', 'diag.js'], extra = '' } = {}) {
  const { root, write } = fixture(t);
  write('scripts/stubs/register.mjs', '');
  write(
    'scripts/test-runner.js',
    `${suites.map((name, index) => `import s${index} from './tests/${name}';`).join('\n')}\n${extra}const requested = process.argv.slice(2);\n`,
  );
  for (const name of suites) write(`scripts/tests/${name}`, 'export default [];');
  write('scripts/tests/diag.js', "import { mkdtempSync } from 'node:fs';\nexport default [() => mkdtempSync('/tmp/diag-')];");
  return { root, write };
}
const RUNNER = 'node --import ./scripts/stubs/register.mjs scripts/test-runner.js';

test('a runner given test-file arguments scopes blocking findings to those suites; the rest are advisory', (t) => {
  const { root } = runnerFixture(t);
  const result = preflightVerifier({ repoPath: root, testCommand: `npm run lint && ${RUNNER} a.js b.js`, writeScope: ['src/**'] });
  assert.equal(result.blocking, undefined);
  assert.equal(result.status, 'warning');
  assert.deepEqual(result.scoped, [{ runner: 'scripts/test-runner.js', files: ['scripts/tests/a.js', 'scripts/tests/b.js'] }]);
  assert.equal(result.advisoryCount, 1);
  assert.deepEqual(
    result.advisory.map(({ code, path, target, runner }) => ({ code, path, target, runner })),
    [{ code: 'system-temp-write', path: 'scripts/tests/diag.js', target: '/tmp/diag-XXXXXX', runner: 'scripts/test-runner.js' }],
  );
  // The unselected suite's advisory system-temp warning is not repeated either.
  assert.equal(
    result.warnings.some((warning) => warning.path === 'scripts/tests/diag.js'),
    false,
  );
  assert.match(
    verifierPreflightLines(result).join('\n'),
    /verifier advisory: 1 denied finding\(s\) in scripts\/tests\/diag\.js, which scripts\/test-runner\.js imports but was not given/,
  );
  // Selecting the suite, or giving the runner nothing to filter by, still blocks.
  assert.equal(preflightVerifier({ repoPath: root, testCommand: `${RUNNER} diag.js`, writeScope: [] }).blocking.length, 1);
  assert.equal(preflightVerifier({ repoPath: root, testCommand: `${RUNNER} scripts/tests/diag.js`, writeScope: [] }).blocking.length, 1);
  assert.equal(preflightVerifier({ repoPath: root, testCommand: RUNNER, writeScope: [] }).blocking.length, 1);
  // Arguments the runner does not import select nothing, so nothing is demoted.
  assert.equal(preflightVerifier({ repoPath: root, testCommand: `${RUNNER} missing.js`, writeScope: [] }).blocking.length, 1);
});

test('runner scoping keeps a write in a helper that a selected suite imports blocking', (t) => {
  const { root, write } = runnerFixture(t);
  write('scripts/tests/a.js', "import './shared.js';\nexport default [];");
  write('scripts/tests/shared.js', "import { mkdirSync } from 'node:fs';\nmkdirSync('/tmp/shared');");
  write(
    'scripts/tests/diag.js',
    "import './shared.js';\nimport { mkdtempSync } from 'node:fs';\nexport default [() => mkdtempSync('/tmp/diag-')];",
  );
  const result = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} a.js`, writeScope: [] });
  assert.deepEqual(
    result.blocking.map((finding) => finding.path),
    ['scripts/tests/shared.js'],
  );
  assert.deepEqual(
    result.advisory.map((finding) => finding.path),
    ['scripts/tests/diag.js'],
  );
});

test('the suites a runner is given are read first, so the scan limits cannot skip them', (t) => {
  // 300 suites imported ahead of the selected one exceed the 256-file scan limit.
  const filler = Array.from({ length: 300 }, (_, index) => `filler-${index}.js`);
  const { root, write } = runnerFixture(t, { suites: [...filler, 'a.js', 'diag.js'] });
  write('scripts/tests/a.js', "import { writeFileSync } from 'node:fs';\nwriteFileSync('/tmp/a-out', '');\nexport default [];");
  const result = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} a.js`, writeScope: [] });
  assert.equal(result.limited, true);
  assert.deepEqual(
    result.blocking.map((finding) => finding.path),
    ['scripts/tests/a.js'],
  );
  assert.deepEqual(result.scoped, [{ runner: 'scripts/test-runner.js', files: ['scripts/tests/a.js'] }]);
});

test('narrowTestCommand never drops a runner script while keeping its arguments', (t) => {
  const { root } = runnerFixture(t);
  const narrowed = narrowTestCommand({
    repoPath: root,
    testCommand: `npm run lint && ${RUNNER} a.js b.js`,
    files: ['scripts/tests/diag.js'],
  });
  assert.equal(narrowed.command, undefined);
  assert.match(narrowed.reason, /scripts\/test-runner\.js is the script this command runs and it is given arguments \(a\.js b\.js\)/);
  assert.deepEqual(narrowed.drop, ['scripts/test-runner.js']);
  // Options and their values before the script do not count as the script.
  assert.match(
    narrowTestCommand({
      repoPath: root,
      testCommand: `node --env-file .env ${RUNNER.slice(5)} --grep x`,
      files: ['scripts/test-runner.js'],
    }).reason,
    /is the script this command runs/,
  );
  // Without arguments, dropping it would leave `node --import …` with no program at all.
  assert.match(
    narrowTestCommand({ repoPath: root, testCommand: RUNNER, files: ['scripts/tests/diag.js'] }).reason,
    /is the script this command runs; dropping it would leave node with no program to run/,
  );
  // An ordinary file operand after another file is still dropped.
  assert.deepEqual(
    narrowTestCommand({
      repoPath: root,
      testCommand: 'node --test scripts/tests/a.js scripts/tests/diag.js',
      files: ['scripts/tests/diag.js'],
    }),
    { command: 'node --test scripts/tests/a.js', drop: ['scripts/tests/diag.js'] },
  );
});

test('a compact preflight carries counts and the first three findings; refusals name three and count the rest', (t) => {
  const { root, write } = fixture(t);
  write('test/many.test.mjs', Array.from({ length: 8 }, (_, index) => `mkdirSync('/tmp/many-${index}');`).join('\n'));
  const result = preflightVerifier({ repoPath: root, testCommand: 'node --test test/many.test.mjs', writeScope: [] });
  assert.equal(result.blocking.length, 8);
  const compact = compactVerifierPreflight({ ...result, resolvedFiles: Array.from({ length: 159 }, (_, index) => `f${index}.js`) });
  assert.deepEqual(compact.counts, { blocking: 8, advisory: 0, warnings: 1, resolvedFiles: 159 });
  assert.equal(compact.findings.length, 3);
  assert.deepEqual(compact.findings[0], {
    severity: 'blocking',
    code: 'system-temp-write',
    path: 'test/many.test.mjs',
    line: 1,
    call: 'mkdirSync',
    target: '/tmp/many-0',
  });
  assert.equal('resolvedFiles' in compact, false);
  assert.equal('blocking' in compact, false);
  assert.match(compact.more, /detail "full"/);
  assert.ok(JSON.stringify(compact).length < 1_500);
  const message = verifierBlockingMessage(result);
  assert.equal(message.match(/verifier blocker: test\/many/g).length, 3);
  assert.match(message, /verifier blocker: 5 more \(detail "full" lists them\)/);
  assert.equal(verifierPreflightLines(result, { lean: true }).filter((line) => line.startsWith('verifier blocker:')).length, 4);
  assert.equal(verifierPreflightLines(result).filter((line) => line.startsWith('verifier blocker:')).length, 8);
  assert.equal(compactVerifierPreflight(undefined), undefined);
});

test('runner scoping never demotes what always runs: runner helpers, module-scope suite writes, or an unfiltered second run', (t) => {
  const { root, write } = runnerFixture(t, { extra: "import './harness.js';\n" });
  write('scripts/harness.js', "import { mkdtempSync } from 'node:fs';\nexport const run = () => mkdtempSync('/tmp/harness-');");
  write('scripts/tests/b.js', "import { mkdtempSync } from 'node:fs';\nconst dir = mkdtempSync('/tmp/b-');\nexport default [];");
  const result = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} a.js`, writeScope: [] });
  // The harness the runner imports itself, and b.js's import-time write, still block.
  assert.deepEqual(result.blocking.map((finding) => finding.path).sort(), ['scripts/harness.js', 'scripts/tests/b.js']);
  // Only diag.js's write inside a test callback is advisory.
  assert.deepEqual(
    result.advisory.map((finding) => finding.path),
    ['scripts/tests/diag.js'],
  );
  assert.equal('moduleScope' in JSON.parse(JSON.stringify(result.blocking[0])), false);
  // A second segment that runs the same runner with no arguments runs every suite.
  const unfiltered = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} a.js && ${RUNNER}`, writeScope: [] });
  assert.equal(unfiltered.scoped, undefined);
  assert.ok(unfiltered.blocking.some((finding) => finding.path === 'scripts/tests/diag.js'));
});

test('a runner argument the worker will create inside ownedPaths is a pending selected suite', (t) => {
  const { root } = runnerFixture(t);
  const result = preflightVerifier({
    repoPath: root,
    testCommand: `${RUNNER} scripts/tests/new.js`,
    writeScope: ['src/**'],
    ownedPaths: ['scripts/tests/new.js'],
  });
  assert.equal(result.blocking, undefined);
  assert.equal(result.missingArguments, undefined);
  assert.deepEqual(
    result.advisory.map((finding) => finding.path),
    ['scripts/tests/diag.js'],
  );
  assert.deepEqual(result.scoped, [
    { runner: 'scripts/test-runner.js', files: ['scripts/tests/new.js'], pending: ['scripts/tests/new.js'] },
  ]);
});

test('a bare runner argument is pending when its suite folder plus the name is owned', (t) => {
  const { root } = runnerFixture(t);
  const globbed = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} new.js`, writeScope: [], ownedPaths: ['scripts/tests/**'] });
  assert.equal(globbed.blocking, undefined);
  assert.deepEqual(globbed.scoped, [
    { runner: 'scripts/test-runner.js', files: ['scripts/tests/new.js'], pending: ['scripts/tests/new.js'] },
  ]);
  // A literal ownedPath naming the file works without a glob.
  const literal = preflightVerifier({
    repoPath: root,
    testCommand: `${RUNNER} new.js`,
    writeScope: [],
    ownedPaths: ['scripts/tests/new.js'],
  });
  assert.equal(literal.blocking, undefined);
  assert.deepEqual(literal.scoped, [
    { runner: 'scripts/test-runner.js', files: ['scripts/tests/new.js'], pending: ['scripts/tests/new.js'] },
  ]);
});

test('a missing runner argument outside ownedPaths scopes nothing and the refusal says so', (t) => {
  const { root } = runnerFixture(t);
  const result = preflightVerifier({
    repoPath: root,
    testCommand: `${RUNNER} scripts/tests/new.js`,
    writeScope: [],
    ownedPaths: ['src/**'],
  });
  assert.equal(result.scoped, undefined);
  assert.ok(result.blocking.some((finding) => finding.path === 'scripts/tests/diag.js'));
  assert.deepEqual(result.missingArguments, [{ runner: 'scripts/test-runner.js', files: ['scripts/tests/new.js'], scoped: false }]);
  const scopeLine = verifierPreflightLines(result).find((line) => line.startsWith('verifier scope:'));
  assert.equal(
    scopeLine,
    'verifier scope: scripts/test-runner.js was given scripts/tests/new.js, which do not exist in the start snapshot and are not in ownedPaths, so no suite was selected and every suite it imports was scanned; if the worker creates them, the blockers in suites it was not given will not run, so add them to ownedPaths or pass acceptVerifierBlockers: true',
  );
  assert.ok(verifierBlockingMessage(result).includes(scopeLine));
});

test('a runner given an existing suite and a pending one keeps the helper blocking and the sibling advisory', (t) => {
  const { root, write } = runnerFixture(t);
  write('scripts/tests/a.js', "import './shared.js';\nexport default [];");
  write('scripts/tests/shared.js', "import { mkdirSync } from 'node:fs';\nmkdirSync('/tmp/shared');");
  const result = preflightVerifier({
    repoPath: root,
    testCommand: `${RUNNER} a.js scripts/tests/new.js`,
    writeScope: [],
    ownedPaths: ['scripts/tests/new.js'],
  });
  assert.deepEqual(
    result.blocking.map((finding) => finding.path),
    ['scripts/tests/shared.js'],
  );
  assert.deepEqual(
    result.advisory.map((finding) => finding.path),
    ['scripts/tests/diag.js'],
  );
  assert.deepEqual(result.scoped, [
    { runner: 'scripts/test-runner.js', files: ['scripts/tests/a.js', 'scripts/tests/new.js'], pending: ['scripts/tests/new.js'] },
  ]);
  // A missing argument next to an existing one is reported, and the scope is kept.
  const mixed = preflightVerifier({
    repoPath: root,
    testCommand: `${RUNNER} a.js scripts/tests/other.js`,
    writeScope: [],
    ownedPaths: [],
  });
  assert.deepEqual(mixed.missingArguments, [{ runner: 'scripts/test-runner.js', files: ['scripts/tests/other.js'], scoped: true }]);
  assert.match(verifierPreflightLines(mixed).join('\n'), /findings were scoped to the other arguments/);
});

test('a pending argument never scopes a runner that another segment runs unfiltered', (t) => {
  const { root } = runnerFixture(t);
  const result = preflightVerifier({
    repoPath: root,
    testCommand: `${RUNNER} scripts/tests/new.js && ${RUNNER}`,
    writeScope: [],
    ownedPaths: ['scripts/tests/**'],
  });
  assert.equal(result.scoped, undefined);
  assert.ok(result.blocking.some((finding) => finding.path === 'scripts/tests/diag.js'));
});

test('a compact preflight carries the pending count and the missing arguments', (t) => {
  const { root } = runnerFixture(t);
  const pending = compactVerifierPreflight(
    preflightVerifier({
      repoPath: root,
      testCommand: `${RUNNER} scripts/tests/new.js`,
      writeScope: ['src/**'],
      ownedPaths: ['scripts/tests/new.js'],
    }),
  );
  assert.deepEqual(pending.scoped, [{ runner: 'scripts/test-runner.js', files: 1, pending: 1 }]);
  assert.equal(pending.missingArguments, undefined);
  const missing = compactVerifierPreflight(
    preflightVerifier({
      repoPath: root,
      testCommand: `${RUNNER} scripts/tests/new.js`,
      writeScope: [],
      ownedPaths: ['src/**'],
    }),
  );
  assert.deepEqual(missing.missingArguments, [{ runner: 'scripts/test-runner.js', files: ['scripts/tests/new.js'], scoped: false }]);
  assert.equal(missing.scoped, undefined);
});

test('without ownedPaths a runner given a file the worker will create still blocks', (t) => {
  const { root } = runnerFixture(t);
  const result = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} scripts/tests/new.js`, writeScope: [] });
  assert.equal(result.scoped, undefined);
  assert.ok(result.blocking.some((finding) => finding.path === 'scripts/tests/diag.js'));
  assert.deepEqual(result.missingArguments, [{ runner: 'scripts/test-runner.js', files: ['scripts/tests/new.js'], scoped: false }]);
});

test('narrowTestCommand never leaves an option without its value or a runner with none of its file arguments', (t) => {
  const { root, write } = runnerFixture(t);
  write('scripts/stubs/register.mjs', "import { mkdirSync } from 'node:fs';\nmkdirSync('/tmp/stub');");
  assert.match(
    narrowTestCommand({ repoPath: root, testCommand: `${RUNNER} a.js`, files: ['scripts/stubs/register.mjs'] }).reason,
    /is loaded by --import for the whole command/,
  );
  // With paths as arguments, dropping every one would let the runner run all suites.
  assert.match(
    narrowTestCommand({
      repoPath: root,
      testCommand: 'node scripts/test-runner.js scripts/tests/diag.js',
      files: ['scripts/tests/diag.js'],
    }).reason,
    /would get none of its test-file arguments/,
  );
  assert.deepEqual(
    narrowTestCommand({
      repoPath: root,
      testCommand: 'node scripts/test-runner.js scripts/tests/a.js scripts/tests/diag.js',
      files: ['scripts/tests/diag.js'],
    }),
    { command: 'node scripts/test-runner.js scripts/tests/a.js', drop: ['scripts/tests/diag.js'] },
  );
});

test('the path, comment, interpolation and import patterns resolve as before after the backtracking rewrite', (t) => {
  const { root, write } = fixture(t);
  write(
    'tests/test_paths.py',
    [
      'import os',
      'from pathlib import Path',
      '   import numpy as np',
      "A = Path(os.getcwd()).resolve().parent / 'out' / 'a'",
      'os.makedirs(A)',
      "B = 'gen/b'    # a comment, with # inside",
      'os.makedirs(B)',
    ].join('\n'),
  );
  write('test/interp.test.mjs', "import { mkdirSync } from 'node:fs';\nconst name = 'x';\nmkdirSync(`build/${name}/${{ a: 1 }.a}`);");
  const py = preflightVerifier({ repoPath: root, testCommand: 'pytest tests/test_paths.py', writeScope: [] });
  assert.deepEqual(
    py.blocking.map((finding) => finding.target),
    ['out/a', 'gen/b'],
  );
  assert.ok(py.warnings.some((warning) => warning.code === 'native-import'));
  const js = preflightVerifier({ repoPath: root, testCommand: 'node --test test/interp.test.mjs', writeScope: [] });
  assert.match(js.blocking[0].target, /^build\/<dynamic>\//);
});

test('long adversarial source lines are scanned in linear time', (t) => {
  const { root, write } = fixture(t);
  const n = 80_000;
  // Each input made the earlier patterns backtrack quadratically (seconds at this size).
  const cases = {
    'test/path.test.mjs': `const p = Path(${' '.repeat(n)}\nmkdirSync(p)`,
    'test/resolve.test.mjs': `const p = Path(a)${'.resolve()'.repeat(n / 10)}x\nmkdirSync(p)`,
    'test/interp.test.mjs': `const p = \`${'${{'.repeat(n / 3)}\`;\nmkdirSync(p);`,
    'tests/test_comment.py': `p = 'x'${' '.repeat(n)}y\nos.makedirs(p)`,
    'tests/test_lines.py': `\n${'\n'.repeat(n)}x`,
    'tests/test_import.py': `\nimport ${' '.repeat(n)}x`,
  };
  for (const [path, text] of Object.entries(cases)) write(path, text);
  const started = performance.now();
  for (const path of Object.keys(cases))
    preflightVerifier({ repoPath: root, testCommand: path.endsWith('.py') ? `pytest ${path}` : `node --test ${path}`, writeScope: [] });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2_000, `${Math.round(elapsed)} ms`);
});

test('a write target the scan cannot place is uncertain, never a certain denial, and carries no invented path or glob', (t) => {
  const { root, write } = fixture(t);
  // The real false positive: a FileHandle's writeFile takes data, and its template was read as a path.
  write(
    'test/handle.test.mjs',
    "import { open } from 'node:fs/promises';\nconst handle = await open(p, 'a');\nlet separator = '';\nawait handle.writeFile(`${separator}${text}`, 'utf8');\nawait mkdir(join(process.cwd(), name));\n",
  );
  const result = preflightVerifier({ repoPath: root, testCommand: 'node --test test/handle.test.mjs', writeScope: ['src/**'] });
  assert.equal(result.blocking, undefined);
  assert.equal(result.status, 'warning');
  assert.deepEqual(
    result.uncertain.map((finding) => [finding.code, finding.line, finding.call, finding.target, finding.extraWritable]),
    [
      ['write-target-unresolved', 4, 'writeFile', '<dynamic>', undefined],
      ['write-target-unresolved', 5, 'mkdir', '<dynamic>', undefined],
    ],
  );
  assert.equal(result.uncertainCount, 2);
  const lines = verifierPreflightLines(result);
  assert.ok(lines.some((line) => /^verifier uncertain: test\/handle\.test\.mjs:4: writeFile target <dynamic>.*not refused/.test(line)));
  assert.equal(
    lines.some((line) => line.startsWith('verifier blocker')),
    false,
  );
  const compact = compactVerifierPreflight(result);
  assert.equal(compact.counts.uncertain, 2);
  assert.equal(compact.counts.blocking, 0);
  assert.equal(compact.findings[0].severity, 'uncertain');
  assert.equal(JSON.stringify(result).includes('OFFLOAD_UNRESOLVED_VALUE'), false, 'the internal placeholder never leaves the scan');
});

test('a known location with a dynamic name, and every literal denial, still blocks', (t) => {
  const { root, write } = fixture(t);
  write(
    'test/real.test.mjs',
    [
      "writeFileSync('out/data.json', 'x');",
      'writeFileSync(`out/${name}.json`, data);',
      "mkdirSync(join('logs', name));",
      "mkdtempSync(join(process.cwd(), '.literal-'));",
      "mkdirSync('/tmp/fixed');",
      'writeFileSync(`/tmp/${name}`, data);',
    ].join('\n'),
  );
  const result = preflightVerifier({ repoPath: root, testCommand: 'node --test test/real.test.mjs', writeScope: ['src/**'] });
  assert.equal(result.status, 'blocking');
  assert.equal(result.uncertain, undefined);
  assert.deepEqual(
    result.blocking.map((finding) => [finding.code, finding.target, finding.extraWritable]),
    [
      ['temp-outside-scope', 'out/data.json', 'out/data.json'],
      ['temp-outside-scope', 'out/<dynamic>.json', 'out/**'],
      ['temp-outside-scope', 'logs/<dynamic>', 'logs/**'],
      ['temp-outside-scope', '.literal-XXXXXX', '.literal-**'],
      ['system-temp-write', '/tmp/fixed', undefined],
      ['system-temp-write', '/tmp/<dynamic>', undefined],
    ],
  );
  // A dynamic target already inside the write scope is not a finding at all.
  const inScope = preflightVerifier({
    repoPath: root,
    testCommand: 'node --test test/real.test.mjs',
    writeScope: ['out/**', 'logs/**', '.literal-*'],
  });
  assert.deepEqual(
    inScope.blocking.map((finding) => finding.code),
    ['system-temp-write', 'system-temp-write'],
  );
});

test('runner scoping treats uncertain findings like the rest and names the selected suite that reaches a write', (t) => {
  const { root, write } = runnerFixture(t, { suites: ['a.js', 'b.js', 'diag.js', 'other.js'] });
  const suiteWrite = "let separator = '';\nexport default [(handle, text) => handle.writeFile(`${separator}${text}`, 'utf8')];";
  write('scripts/tests/other.js', suiteWrite);
  const unselected = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} a.js`, writeScope: ['src/**'] });
  assert.equal(unselected.uncertain, undefined, 'a write only an unselected suite reaches is out of scope');
  assert.ok(unselected.scoped);

  const selected = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} other.js`, writeScope: ['src/**'] });
  assert.deepEqual(
    selected.uncertain.map((finding) => [finding.path, finding.testFiles]),
    [['scripts/tests/other.js', undefined]],
  );
  assert.equal(selected.blocking, undefined);

  // Reached through an import of the selected suite: that suite, not the runner, is what runs it.
  write('scripts/helper.js', suiteWrite);
  write('scripts/tests/other.js', "import '../helper.js';\nexport default [];");
  const helper = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} other.js`, writeScope: ['src/**'] });
  assert.deepEqual(
    helper.uncertain.map((finding) => [finding.path, finding.testFiles]),
    [['scripts/helper.js', ['scripts/tests/other.js']]],
  );

  // A whole-suite run has no selection: a real denial stays blocking, an uncertain one stays reported.
  const whole = preflightVerifier({ repoPath: root, testCommand: RUNNER, writeScope: ['src/**'] });
  assert.ok(whole.blocking.some((finding) => finding.path === 'scripts/tests/diag.js'));
  assert.equal(whole.scoped, undefined);
  assert.ok(whole.uncertain.some((finding) => finding.path === 'scripts/helper.js'));
});

test('when selected suites reach past the scan limits, a real denial stays blocking and the report says why', (t) => {
  const { root, write } = runnerFixture(t, { suites: ['a.js', 'diag.js'] });
  // A chain longer than the file limit, so the selected closure cannot be read whole.
  for (let index = 0; index < 300; index++) write(`scripts/chain/c${index}.js`, `import './c${index + 1}.js';\nexport default 1;`);
  write('scripts/chain/c300.js', 'export default 1;');
  write(
    'scripts/tests/a.js',
    "import '../chain/c0.js';\nimport { mkdtempSync } from 'node:fs';\nexport default [() => mkdtempSync('/tmp/a-')];",
  );
  const result = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} a.js`, writeScope: ['src/**'] });
  assert.equal(result.scoped, undefined);
  assert.equal(result.limited, true);
  assert.equal(result.scopeUnavailable[0].runner, 'scripts/test-runner.js');
  assert.ok(result.scopeUnavailable[0].unreadFiles > 0);
  assert.ok(result.blocking.some((finding) => finding.code === 'system-temp-write'));
  const expected = /verifier scope: the suites scripts\/test-runner\.js was given reach \d+ file\(s\) past the scan limits/;
  assert.ok(verifierPreflightLines(result).some((line) => expected.test(line)));
  assert.match(verifierBlockingMessage(result), expected);
  assert.equal(compactVerifierPreflight(result).scopeUnavailable[0].runner, 'scripts/test-runner.js');
});

test('unplaced targets never crowd out a real denial, in one file or across a scan', (t) => {
  const { root, write } = fixture(t);
  const dynamic = (count) => Array.from({ length: count }, () => 'mkdirSync(join(process.cwd(), name));').join('\n');
  write('test/many.test.mjs', `${dynamic(30)}\nmkdtempSync('/tmp/real-');\n`);
  const oneFile = preflightVerifier({ repoPath: root, testCommand: 'node --test test/many.test.mjs', writeScope: ['src/**'] });
  assert.equal(oneFile.status, 'blocking');
  assert.deepEqual(
    oneFile.blocking.map((finding) => finding.target),
    ['/tmp/real-XXXXXX'],
  );
  assert.equal(oneFile.uncertainCount, 24);

  const imports = Array.from({ length: 12 }, (_, index) => `import './noise${index}.test.mjs';`).join('\n');
  for (let index = 0; index < 12; index++) write(`test/noise${index}.test.mjs`, dynamic(24));
  write('test/z-last.test.mjs', "mkdtempSync('/tmp/last-');");
  write('test/all.test.mjs', `${imports}\nimport './z-last.test.mjs';`);
  const scan = preflightVerifier({ repoPath: root, testCommand: 'node --test test/all.test.mjs', writeScope: ['src/**'] });
  assert.ok(scan.blocking.some((finding) => finding.target === '/tmp/last-XXXXXX'));
});

test('a join segment bound to a literal places the write, so a real denial still blocks', (t) => {
  const { root, write } = fixture(t);
  write('test/bound.test.mjs', "const sub = 'build';\nmkdtempSync(join(process.cwd(), sub, 'p-'));\n");
  const result = preflightVerifier({ repoPath: root, testCommand: 'node --test test/bound.test.mjs', writeScope: ['src/**'] });
  assert.equal(result.uncertain, undefined);
  assert.deepEqual(
    result.blocking.map((finding) => [finding.target, finding.extraWritable]),
    [['build/p-XXXXXX', 'build/p-**']],
  );
});

test('verifier preflight warns about tests that open a TCP listener so the testCommand can be narrowed', (t) => {
  const { root, write } = fixture(t);
  write('package.json', JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }));
  write('test/http.test.mjs', "import http from 'node:http';\nconst server = http.createServer(() => {});\nserver.listen(0, '127.0.0.1');");
  write('test/pure.test.mjs', "import assert from 'node:assert';\nassert.equal(1, 1);");
  const result = preflightVerifier({ repoPath: root, testCommand: 'npm test' });
  assert.deepEqual(result.warnings, [{ code: 'loopback-listen', path: 'test/http.test.mjs' }]);
  const lines = verifierPreflightLines(result).join('\n');
  assert.match(lines, /TCP listener.*verifier\.allowLoopback.*narrow testCommand/);
});

test('a warning names the suites that reach it, and a denied loopback becomes a blocker with a narrowed command', (t) => {
  const { root, write } = fixture(t);
  write(
    'test/helpers/server.mjs',
    "import { createServer } from 'node:http';\nexport const server = createServer(() => {}).listen(0, '127.0.0.1');",
  );
  write('test/env.test.mjs', "import { server } from './helpers/server.mjs';\nserver.close();");
  write('test/pure.test.mjs', "import assert from 'node:assert';\nassert.equal(1, 1);");
  const testCommand = 'node --test test/env.test.mjs test/pure.test.mjs';

  const warning = preflightVerifier({ repoPath: root, testCommand });
  assert.equal(warning.blocking, undefined);
  assert.equal(warning.status, 'warning');
  assert.deepEqual(warning.warnings, [{ code: 'loopback-listen', path: 'test/helpers/server.mjs', testFiles: ['test/env.test.mjs'] }]);
  assert.match(
    verifierPreflightLines(warning).join('\n'),
    /verifier warning: test\/helpers\/server\.mjs: .*reached by test\/env\.test\.mjs/,
  );
  assert.deepEqual(compactVerifierPreflight(warning).findings, [
    { severity: 'warning', code: 'loopback-listen', path: 'test/helpers/server.mjs', testFiles: ['test/env.test.mjs'] },
  ]);

  const denied = preflightVerifier({ repoPath: root, testCommand, loopbackDenied: true });
  assert.equal(denied.status, 'blocking');
  assert.deepEqual(denied.blocking, [
    { code: 'loopback-listen', path: 'test/helpers/server.mjs', line: 2, testFiles: ['test/env.test.mjs'] },
  ]);
  assert.equal(
    denied.warnings.some((w) => w.code === 'loopback-listen'),
    false,
  );
  const message = verifierBlockingMessage(denied);
  assert.match(message, /verifier blocker: test\/helpers\/server\.mjs:2: opens a TCP listener .*run by test\/env\.test\.mjs/);
  assert.match(message, /verifier\.allowLoopback/);
  assert.deepEqual(narrowTestCommand({ repoPath: root, testCommand, files: ['test/helpers/server.mjs'] }), {
    command: 'node --test test/pure.test.mjs',
    drop: ['test/env.test.mjs'],
  });
});

test('a denied loopback only an unselected runner suite runs stays advisory', (t) => {
  const { root, write } = runnerFixture(t);
  write(
    'scripts/tests/b.js',
    "import { createServer } from 'node:http';\nexport default [() => { createServer(() => {}).listen(0, '127.0.0.1'); }];",
  );
  const result = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} a.js`, loopbackDenied: true });
  assert.equal(result.blocking, undefined);
  assert.equal(result.status, 'warning');
  assert.deepEqual(
    result.advisory.map(({ code, path, runner }) => ({ code, path, runner })),
    [
      { code: 'system-temp-write', path: 'scripts/tests/diag.js', runner: 'scripts/test-runner.js' },
      { code: 'loopback-listen', path: 'scripts/tests/b.js', runner: 'scripts/test-runner.js' },
    ],
  );
  assert.equal(
    result.warnings.some((w) => w.code === 'loopback-listen'),
    false,
  );
  assert.match(
    verifierPreflightLines(result).join('\n'),
    /verifier advisory: 2 denied finding\(s\) in 2 suites \(scripts\/tests\/diag\.js, scripts\/tests\/b\.js\)/,
  );
});

test('a module-scope listener in a runner suite the runner was not given stays blocking', (t) => {
  const { root, write } = runnerFixture(t);
  write(
    'scripts/tests/b.js',
    "import { createServer } from 'node:http';\nconst server = createServer(() => {});\nserver.listen(0, '127.0.0.1');\nexport default [];",
  );
  const result = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} a.js`, loopbackDenied: true });
  assert.equal(result.status, 'blocking');
  // The runner was not given the suite, but importing it opens the listener all the same.
  assert.deepEqual(
    result.blocking.map(({ code, path, line }) => ({ code, path, line })),
    [{ code: 'loopback-listen', path: 'scripts/tests/b.js', line: 2 }],
  );
  assert.match(verifierBlockingMessage(result), /verifier blocker: scripts\/tests\/b\.js:2: opens a TCP listener/);
});

test('a listener a file only mentions in a string literal or a comment never blocks', (t) => {
  const { root, write } = fixture(t);
  write('test/fixture.test.mjs', 'const src = "server.listen(0); http.createServer(() => {})";\n// app.listen(3000)\n');
  const result = preflightVerifier({ repoPath: root, testCommand: 'node --test test/fixture.test.mjs', loopbackDenied: true });
  assert.equal(result.blocking, undefined);
  assert.equal(result.status, 'warning');
  assert.deepEqual(result.warnings, [{ code: 'loopback-listen', path: 'test/fixture.test.mjs' }]);
});

test('a listener inside a function no suite calls is never refused', (t) => {
  const { root, write } = fixture(t);
  write('test/app.test.mjs', "import { startServer } from '../src/server.mjs';\ntest('adds', () => {});");
  write(
    'src/server.mjs',
    "import { createServer } from 'node:http';\nexport function startServer() {\n  const server = createServer(() => {});\n  return server.listen(0, '127.0.0.1');\n}\n",
  );
  const result = preflightVerifier({
    repoPath: root,
    testCommand: 'node --test test/app.test.mjs',
    writeScope: [],
    loopbackDenied: true,
  });
  assert.notEqual(result.status, 'blocking');
  assert.equal(result.blocking, undefined);
  assert.deepEqual(result.warnings, [
    { code: 'loopback-listen', path: 'src/server.mjs', testFiles: ['test/app.test.mjs'], unreached: true },
  ]);
  const lines = verifierPreflightLines(result).join('\n');
  assert.match(lines, /not refused: no suite calls the function that opens it/);
  assert.equal(lines.includes('verifier blocker'), false);
});

test('a listener inside a class method is refused only when a suite calls that method', (t) => {
  const { root, write } = fixture(t);
  write(
    'electron/ipc/sync.js',
    "const http = require('http');\nclass Sync {\n  constructor() { this.port = 0; }\n  startServer() {\n    const server = http.createServer(() => {});\n    server.listen(0);\n    return server;\n  }\n  status() { return 'ok'; }\n}\nmodule.exports = { Sync };\n",
  );
  write('test/status.test.js', "const { Sync } = require('../electron/ipc/sync.js');\ntest('status', () => { new Sync().status(); });\n");
  write(
    'test/serve.test.js',
    "const { Sync } = require('../electron/ipc/sync.js');\ntest('serve', () => { new Sync().startServer(); });\n",
  );
  const scan = (file) => preflightVerifier({ repoPath: root, testCommand: `node --test ${file}`, writeScope: [], loopbackDenied: true });
  const unreached = scan('test/status.test.js');
  assert.equal(unreached.blocking, undefined);
  assert.deepEqual(
    unreached.warnings.filter((warning) => warning.code === 'loopback-listen'),
    [{ code: 'loopback-listen', path: 'electron/ipc/sync.js', testFiles: ['test/status.test.js'], unreached: true }],
  );
  const reached = scan('test/serve.test.js');
  assert.equal(reached.status, 'blocking');
  assert.deepEqual(reached.blocking, [
    { code: 'loopback-listen', path: 'electron/ipc/sync.js', line: 5, testFiles: ['test/serve.test.js'] },
  ]);
});

test('a listener inside a helper function a suite calls blocks, directly or one call away', (t) => {
  const { root, write } = fixture(t);
  write(
    'src/server.mjs',
    "import { createServer } from 'node:http';\nexport function startServer() {\n  createServer(() => {}).listen(0, '127.0.0.1');\n}\nexport function boot() {\n  startServer();\n}\n",
  );
  write('test/direct.test.mjs', "import { startServer } from '../src/server.mjs';\nstartServer();");
  write('test/indirect.test.mjs', "import { boot } from '../src/server.mjs';\nboot();");
  for (const [command, suite] of [
    ['node --test test/direct.test.mjs', 'test/direct.test.mjs'],
    ['node --test test/indirect.test.mjs', 'test/indirect.test.mjs'],
  ]) {
    const result = preflightVerifier({ repoPath: root, testCommand: command, writeScope: [], loopbackDenied: true });
    assert.equal(result.status, 'blocking', command);
    assert.deepEqual(
      result.blocking.map((finding) => [finding.path, finding.testFiles]),
      [['src/server.mjs', [suite]]],
      command,
    );
  }
});

test('a helper listener passed as a module-scope callback, and a module-scope listener, still block', (t) => {
  const { root, write } = fixture(t);
  write(
    'src/callback.mjs',
    "import { createServer } from 'node:http';\nexport function startServer() {\n  createServer(() => {}).listen(0, '127.0.0.1');\n}\n",
  );
  write(
    'src/module.mjs',
    "import { createServer } from 'node:http';\nexport const server = createServer(() => {}).listen(0, '127.0.0.1');",
  );
  write('test/callback.test.mjs', "import { startServer } from '../src/callback.mjs';\nprocess.on('ready', startServer);");
  write('test/module.test.mjs', "import '../src/module.mjs';");
  const callback = preflightVerifier({
    repoPath: root,
    testCommand: 'node --test test/callback.test.mjs',
    writeScope: [],
    loopbackDenied: true,
  });
  assert.equal(callback.status, 'blocking');
  assert.deepEqual(
    callback.blocking.map((finding) => [finding.path, finding.testFiles]),
    [['src/callback.mjs', ['test/callback.test.mjs']]],
  );
  const atModuleScope = preflightVerifier({
    repoPath: root,
    testCommand: 'node --test test/module.test.mjs',
    writeScope: [],
    loopbackDenied: true,
  });
  assert.equal(atModuleScope.status, 'blocking');
  assert.deepEqual(
    atModuleScope.blocking.map((finding) => [finding.path, finding.testFiles]),
    [['src/module.mjs', ['test/module.test.mjs']]],
  );
});

test('a listener function a helper only mentions in an export list is not refused', (t) => {
  const { root, write } = fixture(t);
  write(
    'src/exports.mjs',
    "import { createServer } from 'node:http';\nexport function start() {\n  createServer(() => {}).listen(0, '127.0.0.1');\n}\nmodule.exports = { start };\n",
  );
  write('test/exports.test.mjs', "import * as mod from '../src/exports.mjs';\nexport { start } from '../src/exports.mjs';\n");
  const result = preflightVerifier({
    repoPath: root,
    testCommand: 'node --test test/exports.test.mjs',
    writeScope: [],
    loopbackDenied: true,
  });
  assert.equal(result.status, 'warning');
  assert.equal(result.blocking, undefined);
  assert.deepEqual(result.warnings, [
    { code: 'loopback-listen', path: 'src/exports.mjs', testFiles: ['test/exports.test.mjs'], unreached: true },
  ]);
});

const tempSuite = "import { mkdtempSync } from 'node:fs';\ntest('writes temp', () => {\n  mkdtempSync('/tmp/x-');\n});\n";

test('a blocker in a suite ownedPaths covers must run, and names the test a command can skip', (t) => {
  const { root, write } = fixture(t);
  write('test/temp.test.mjs', tempSuite);
  const result = preflightVerifier({
    repoPath: root,
    testCommand: 'node --test test/temp.test.mjs',
    writeScope: [],
    ownedPaths: ['test/**'],
  });
  assert.equal(result.status, 'blocking');
  assert.equal(result.mustRunBlockers, 1);
  const [finding] = result.blocking;
  assert.equal(finding.path, 'test/temp.test.mjs');
  assert.equal(finding.line, 3);
  assert.equal(finding.mustRun, true);
  assert.equal(finding.testName, 'writes temp');
  assert.deepEqual(result.testNameExclusion, {
    testName: 'writes temp',
    command: "node --test --test-skip-pattern='writes temp' test/temp.test.mjs",
  });
  const message = verifierBlockingMessage(result);
  assert.ok(message.includes(result.testNameExclusion.command));
  assert.match(message, /this suite is in ownedPaths and must run, so dropping it from testCommand would drop the job's own test/);
  assert.ok(message.length <= 3_000);
  assert.match(verifierPreflightLines(result).join('\n'), /skip only "writes temp"/);
  const compact = compactVerifierPreflight(result);
  assert.equal(compact.mustRunBlockers, 1);
  assert.deepEqual(compact.testNameExclusion, result.testNameExclusion);
  assert.equal(compact.findings[0].mustRun, true);
  assert.equal(compact.findings[0].testName, 'writes temp');
});

test('a mustRun blocker in a custom script names no flag and points at baseline-diff or applyThenVerifyTolerate', (t) => {
  const { root, write } = fixture(t);
  write('test/temp.test.mjs', tempSuite);
  const result = preflightVerifier({
    repoPath: root,
    testCommand: 'node test/temp.test.mjs',
    writeScope: [],
    ownedPaths: ['test/**'],
  });
  assert.equal(result.blocking[0].mustRun, true);
  assert.equal(result.mustRunBlockers, 1);
  assert.deepEqual(result.testNameExclusion, { testName: 'writes temp', reason: 'runner has no test-name filter' });
  const message = verifierBlockingMessage(result);
  assert.match(message, /no per-test filter for this runner/);
  assert.match(message, /verifierMode "baseline-diff"/);
  assert.match(message, /applyThenVerifyTolerate \["writes temp"\]/);
  assert.equal(message.includes('--test-skip-pattern'), false);
});

test('a blocker outside ownedPaths keeps the drop-the-file advice and carries no mustRun', (t) => {
  const { root, write } = fixture(t);
  write('test/temp.test.mjs', tempSuite);
  const result = preflightVerifier({ repoPath: root, testCommand: 'node --test test/temp.test.mjs', writeScope: [] });
  assert.equal(result.status, 'blocking');
  assert.equal('mustRun' in result.blocking[0], false);
  assert.equal('testName' in result.blocking[0], false);
  assert.equal(result.mustRunBlockers, undefined);
  assert.equal(result.testNameExclusion, undefined);
  const message = verifierBlockingMessage(result);
  assert.match(message, /drop the files from testCommand/);
  assert.equal(message.includes('must run, so dropping'), false);
});

const ownedTemp = (t, command, source = tempSuite, file = 'test/temp.test.mjs') => {
  const { root, write } = fixture(t);
  write(file, source);
  return preflightVerifier({ repoPath: root, testCommand: command, writeScope: [], ownedPaths: ['test/**'] });
};
const countOf = (text, needle) => text.split(needle).length - 1;

test('a node --test-skip-pattern already skipping the blocked test leaves it advisory, not blocking', (t) => {
  const result = ownedTemp(t, "node --test --test-skip-pattern='writes temp' test/temp.test.mjs");
  assert.equal(result.blocking, undefined);
  assert.equal(result.status, 'warning');
  assert.equal(result.mustRunBlockers, undefined);
  assert.equal(result.testNameExclusion, undefined);
  assert.equal(result.advisoryCount, 1);
  assert.deepEqual(result.advisory, [
    {
      code: 'system-temp-write',
      path: 'test/temp.test.mjs',
      line: 3,
      call: 'mkdtempSync',
      target: '/tmp/x-XXXXXX',
      testName: 'writes temp',
      skippedBy: 'test-name-filter',
    },
  ]);
  const compact = compactVerifierPreflight(result);
  assert.equal(compact.counts.blocking, 0);
  assert.equal(compact.counts.advisory, 1);
  assert.equal(compact.findings[0].severity, 'advisory');
  assert.equal(compact.findings[0].skippedBy, 'test-name-filter');
  assert.deepEqual(
    verifierPreflightLines(result).filter((line) => line.startsWith('verifier advisory:')),
    [
      'verifier advisory: test/temp.test.mjs:3: the test "writes temp" is excluded by a test-name filter already in testCommand; not refused',
    ],
  );
});

test('a skip pattern for an unrelated test still blocks, and the suggestion adds the flag exactly once', (t) => {
  const command = "node --test --test-skip-pattern='other test' test/temp.test.mjs";
  const result = ownedTemp(t, command);
  assert.equal(result.status, 'blocking');
  assert.equal(result.blocking.length, 1);
  assert.equal(result.advisory, undefined);
  const suggested = result.testNameExclusion.command;
  assert.equal(countOf(suggested, '--test-skip-pattern'), 2);
  assert.equal(countOf(suggested, "--test-skip-pattern='writes temp'"), 1);
  assert.equal(suggested, "node --test --test-skip-pattern='writes temp' --test-skip-pattern='other test' test/temp.test.mjs");
  const again = ownedTemp(t, suggested);
  assert.equal(again.blocking, undefined);
  assert.equal(again.advisory[0].skippedBy, 'test-name-filter');
});

test('a node --test-name-pattern selecting only another test leaves the blocked one advisory', (t) => {
  const source = `${tempSuite}test('safe', () => {});\n`;
  const skipped = ownedTemp(t, 'node --test --test-name-pattern=safe test/temp.test.mjs', source);
  assert.equal(skipped.blocking, undefined);
  assert.equal(skipped.advisory[0].skippedBy, 'test-name-filter');
  const selected = ownedTemp(t, 'node --test --test-name-pattern "writes temp" test/temp.test.mjs', source);
  assert.equal(selected.status, 'blocking');
  assert.equal(selected.blocking[0].testName, 'writes temp');
});

test('the pytest -k suggestion round-trips to a non-blocking advisory finding', (t) => {
  const source = "import tempfile\n\ndef test_x():\n    tempfile.mkdtemp(dir='/tmp')\n\ndef test_y():\n    pass\n";
  const first = ownedTemp(t, 'pytest test/temp_test.py', source, 'test/temp_test.py');
  assert.equal(first.status, 'blocking');
  assert.equal(first.blocking[0].testName, 'test_x');
  assert.equal(first.testNameExclusion.command, "pytest test/temp_test.py -k 'not test_x'");
  const second = ownedTemp(t, first.testNameExclusion.command, source, 'test/temp_test.py');
  assert.equal(second.blocking, undefined);
  assert.equal(second.advisory[0].skippedBy, 'test-name-filter');
  assert.equal(second.testNameExclusion, undefined);
});

test('the pytest -k suggestion extends an existing expression without a second -k', (t) => {
  const source = "import tempfile\n\ndef test_x():\n    tempfile.mkdtemp(dir='/tmp')\n";
  const result = ownedTemp(t, "pytest test/temp_test.py -k 'not test_other'", source, 'test/temp_test.py');
  assert.equal(result.status, 'blocking');
  const suggested = result.testNameExclusion.command;
  assert.equal(suggested, "pytest test/temp_test.py -k '(not test_other) and not test_x'");
  assert.equal(countOf(suggested, ' -k '), 1);
});

test('the jest negative testNamePattern suggestion round-trips to a non-blocking advisory finding', (t) => {
  const first = ownedTemp(t, 'jest test/temp.test.mjs');
  assert.equal(first.status, 'blocking');
  assert.equal(first.testNameExclusion.command, "jest test/temp.test.mjs --testNamePattern='^(?!.*writes temp).*$'");
  const second = ownedTemp(t, first.testNameExclusion.command);
  assert.equal(second.blocking, undefined);
  assert.equal(second.advisory[0].skippedBy, 'test-name-filter');
  assert.equal(second.testNameExclusion, undefined);
  const vitest = ownedTemp(t, 'vitest run test/temp.test.mjs');
  assert.equal(vitest.testNameExclusion.command, "vitest run test/temp.test.mjs -t '^(?!.*writes temp).*$'");
  assert.equal(ownedTemp(t, vitest.testNameExclusion.command).blocking, undefined);
});

test('an unparseable skip pattern is ignored: the finding still blocks', (t) => {
  const result = ownedTemp(t, "node --test --test-skip-pattern='(' test/temp.test.mjs");
  assert.equal(result.status, 'blocking');
  assert.equal(result.blocking[0].testName, 'writes temp');
  assert.equal(result.advisory, undefined);
  assert.equal(
    result.testNameExclusion.command,
    "node --test --test-skip-pattern='writes temp' --test-skip-pattern='(' test/temp.test.mjs",
  );
});

const skipSuite = (options) =>
  `import { mkdtempSync } from 'node:fs';\ntest('writes temp', ${options}, async () => {\n  mkdtempSync('/tmp/x-');\n});\n`;

test('a test skipped when the sandbox is unavailable is advisory: nested sandbox-exec cannot run in the verifier', (t) => {
  for (const options of [
    '{ skip: !sandboxAvailable() && MACOS_SANDBOX_SKIP_REASON }',
    "{ skip: !HOMEBREW_NODE ? 'no homebrew node' : !sandboxAvailable() && MACOS_SANDBOX_SKIP_REASON }",
    '{ skip: MACOS_SANDBOX_SKIP_REASON }',
  ]) {
    const result = ownedTemp(t, 'node --test test/temp.test.mjs', skipSuite(options));
    assert.equal(result.blocking, undefined, options);
    assert.equal(result.status, 'warning', options);
    assert.equal(result.mustRunBlockers, undefined, options);
    assert.deepEqual(
      result.advisory.map(({ path, line, testName, skippedBy }) => ({ path, line, testName, skippedBy })),
      [{ path: 'test/temp.test.mjs', line: 3, testName: 'writes temp', skippedBy: 'sandbox-guard' }],
      options,
    );
  }
});

test('other skip expressions do not demote: those tests run in the verifier', (t) => {
  for (const options of [
    "{ skip: process.platform !== 'darwin' }",
    '{ skip: !HOMEBREW_NODE }',
    '{ timeout: 5000 }',
    "{ skip: 'sandbox is broken' }",
  ]) {
    const result = ownedTemp(t, 'node --test test/temp.test.mjs', skipSuite(options));
    assert.equal(result.status, 'blocking', options);
    assert.equal(result.blocking[0].testName, 'writes temp', options);
    assert.equal(result.advisory, undefined, options);
  }
});

test('vite build without a loader flag warns about the read-only node_modules/.vite-temp write', (t) => {
  const { root, write } = fixture(t);
  write('package.json', JSON.stringify({ scripts: { 'build:apps': 'tsc -b && vite build --mode production' } }));
  for (const command of ['vite build', 'npx vite build --mode production', 'npm run build:apps']) {
    const result = preflightVerifier({ repoPath: root, testCommand: command });
    assert.deepEqual(result.warnings, [{ code: 'vite-config-loader', path: 'testCommand' }], command);
    assert.equal(result.status, 'warning', command);
    const lines = verifierPreflightLines(result);
    assert.ok(
      lines.some((line) =>
        line.startsWith(
          "verifier warning: testCommand: vite build bundles the config into node_modules/.vite-temp by default, and the job's node_modules is linked read-only, so the verifier fails with EPERM (VERIFY_ENV_FAILED); add --configLoader runner",
        ),
      ),
      command,
    );
  }
});

test('py_compile and compileall in testCommand warn that they write __pycache__ the verifier denies', (t) => {
  const { root, write } = fixture(t);
  write('package.json', JSON.stringify({ scripts: { check: 'python -m py_compile a.py' } }));
  for (const command of [
    '/x/.venv/bin/python -m py_compile tools/a.py tools/b.py',
    'python3 -m compileall -q src',
    `python -c "import py_compile; py_compile.compile('a.py')"`,
    'npm run check',
    // PYTHONDONTWRITEBYTECODE and -B only affect import-time writes, not py_compile/compileall.
    'PYTHONDONTWRITEBYTECODE=1 python -m py_compile a.py',
    'python -B -m py_compile a.py',
    'python -I -X foo -m py_compile a.py',
  ]) {
    const result = preflightVerifier({ repoPath: root, testCommand: command });
    assert.deepEqual(result.warnings, [{ code: 'python-bytecode-write', path: 'testCommand' }], command);
    assert.equal(result.status, 'warning', command);
    const lines = verifierPreflightLines(result);
    assert.ok(
      lines.some((line) => line.startsWith('verifier warning: testCommand: py_compile/compileall write __pycache__')),
      command,
    );
    assert.ok(
      lines.some((line) => line.includes('ast.parse(open(p).read(), p)')),
      command,
    );
  }
});

test('python bytecode checks that do not write __pycache__ never warn', (t) => {
  const { root } = fixture(t);
  for (const command of [
    'env PYTHONPYCACHEPREFIX=/x/cache python -m compileall src',
    'python -X pycache_prefix=/x/cache -m py_compile a.py',
    'python -B -X pycache_prefix=/x/cache -m compileall src',
    `python -c "import ast; ast.parse(open('a.py').read())"`,
    'python -m pytest tests',
  ]) {
    const result = preflightVerifier({ repoPath: root, testCommand: command });
    assert.equal(
      result.warnings.some((warning) => warning.code === 'python-bytecode-write'),
      false,
      command,
    );
  }
  // An empty pycache prefix redirects nothing.
  for (const command of ['PYTHONPYCACHEPREFIX= python -m py_compile a.py', 'python -X pycache_prefix= -m py_compile a.py']) {
    const result = preflightVerifier({ repoPath: root, testCommand: command });
    assert.deepEqual(result.warnings, [{ code: 'python-bytecode-write', path: 'testCommand' }], command);
  }
});

test('vite build with a safe loader, vitest and vite preview never warn about the config loader', (t) => {
  const { root } = fixture(t);
  for (const command of ['vite build --configLoader runner', 'vite build --configLoader=native', 'vitest run', 'vite preview']) {
    const result = preflightVerifier({ repoPath: root, testCommand: command });
    assert.equal(
      result.warnings.some((warning) => warning.code === 'vite-config-loader'),
      false,
      command,
    );
  }
});

test('a blocking custom runner says baseline-diff cannot parse it and names a narrower alternative', (t) => {
  const { root } = runnerFixture(t);
  const result = preflightVerifier({ repoPath: root, testCommand: RUNNER, writeScope: ['src/**'] });
  assert.equal(result.status, 'blocking');
  assert.equal(result.customRunner, 'scripts/test-runner.js');
  const message = verifierBlockingMessage(result);
  assert.match(
    message,
    /verifier preflight: scripts\/test-runner\.js is a custom runner; baseline-diff can compare only node:test\/TAP\/jest\/vitest\/pytest\/go\/cargo output, so verifierMode "baseline-diff" is not an alternative here;/,
  );
  const alternatives = [
    /start with the verifier suggestion above/,
    /run only the suites it was given/,
    /omit testCommand \(the job ends DONE_UNVERIFIED\)/,
  ].filter((pattern) => pattern.test(message));
  assert.equal(alternatives.length, 1, message);
  assert.equal(compactVerifierPreflight(result).customRunner, 'scripts/test-runner.js');
});

test('node --test is not a custom runner and its refusal keeps the baseline-diff advice', (t) => {
  const { root, write } = fixture(t);
  write('test/a.test.js', "import { mkdtempSync } from 'node:fs';\nmkdtempSync('/tmp/x-');");
  const result = preflightVerifier({ repoPath: root, testCommand: 'node --test test/a.test.js', writeScope: ['src/**'] });
  assert.equal(result.status, 'blocking');
  assert.equal(result.customRunner, undefined);
  assert.equal(compactVerifierPreflight(result).customRunner, undefined);
  const message = verifierBlockingMessage(result);
  assert.equal(message.includes('is a custom runner'), false);
  assert.equal(message.includes('baseline-diff can compare only'), false);
});

test('a script that is itself a test file is not reported as a custom runner', (t) => {
  const { root, write } = fixture(t);
  write('test/a.test.js', "import { mkdtempSync } from 'node:fs';\nmkdtempSync('/tmp/x-');");
  const result = preflightVerifier({ repoPath: root, testCommand: 'node test/a.test.js', writeScope: ['src/**'] });
  assert.equal(result.status, 'blocking');
  assert.equal(result.customRunner, undefined);
});

const PS_STORE = `import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
async function darwinProcessStartIdentity(pid) {
  return execFileAsync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)]);
}
export async function processStartIdentity(pid) {
  return darwinProcessStartIdentity(pid);
}
export async function acquireMutationLease(pid) {
  return processStartIdentity(pid);
}
`;
const psFixture = (write) => {
  write('lib/store.mjs', PS_STORE);
  write('lib/index.mjs', "export * from './store.mjs';\n");
};
const LEASE_IMPORT = "import test, { beforeEach } from 'node:test';\nimport { acquireMutationLease } from '../lib/index.mjs';\n";
const SUITE_COMMAND = 'node --test test/lease.test.mjs';

test('a suite whose every test reaches a ps probe through call levels and a barrel is blocking', (t) => {
  const { root, write } = fixture(t);
  psFixture(write);
  write(
    'test/lease.test.mjs',
    `${LEASE_IMPORT}test('a', async () => {\n  await acquireMutationLease(1);\n});\ntest('b', async () => {\n  await acquireMutationLease(2);\n});\ntest('c', async () => {\n  await acquireMutationLease(3);\n});\n`,
  );
  const result = preflightVerifier({ repoPath: root, testCommand: SUITE_COMMAND });
  assert.equal(result.status, 'blocking');
  assert.deepEqual(result.blocking, [
    { code: 'process-inspection-suite', path: 'test/lease.test.mjs', probe: 'lib/store.mjs', probeLine: 5, tests: 3 },
  ]);
  assert.ok(result.warnings.some((warning) => warning.code === 'process-inspection' && warning.path === 'lib/store.mjs'));
  const view = compactVerifierPreflight(result).findings[0];
  assert.equal(view.code, 'process-inspection-suite');
  assert.equal(view.probe, 'lib/store.mjs');
  assert.equal(view.probeLine, 5);
  assert.equal(view.tests, 3);
});

test('a suite with a test that does not reach the ps probe is a process-inspection-tests blocker', (t) => {
  const { root, write } = fixture(t);
  psFixture(write);
  write(
    'test/lease.test.mjs',
    `${LEASE_IMPORT}test('a', async () => {\n  await acquireMutationLease(1);\n});\ntest('b', () => {\n  assert.ok(true);\n});\n`,
  );
  const result = preflightVerifier({ repoPath: root, testCommand: SUITE_COMMAND });
  assert.equal(result.status, 'blocking');
  assert.deepEqual(
    result.blocking.map(({ code, path }) => `${code}:${path}`),
    // The one reaching test makes the suite a process-inspection-tests blocker, no longer a warning.
    ['process-inspection-tests:test/lease.test.mjs'],
  );
  assert.deepEqual(
    result.warnings.map(({ code, path }) => `${code}:${path}`),
    ['child-process:lib/store.mjs', 'process-inspection:lib/store.mjs'],
  );
});

test('a ps probe a beforeEach hook reaches blocks the suite whatever its tests do', (t) => {
  const { root, write } = fixture(t);
  psFixture(write);
  write(
    'test/lease.test.mjs',
    `${LEASE_IMPORT}beforeEach(async () => {\n  await acquireMutationLease(1);\n});\ntest('a', () => {});\ntest('b', () => {});\n`,
  );
  const result = preflightVerifier({ repoPath: root, testCommand: SUITE_COMMAND });
  assert.equal(result.status, 'blocking');
  assert.equal(result.blocking.length, 1);
  assert.equal(result.blocking[0].code, 'process-inspection-suite');
  assert.equal(result.blocking[0].tests, 2);
});

test('a generic child-process call without a ps probe is never a suite blocker', (t) => {
  const { root, write } = fixture(t);
  write(
    'lib/store.mjs',
    "import { execFile } from 'node:child_process';\nexport async function acquireMutationLease() {\n  return execFile('node', ['--version']);\n}\n",
  );
  write('lib/index.mjs', "export * from './store.mjs';\n");
  write('test/lease.test.mjs', `${LEASE_IMPORT}test('a', async () => {\n  await acquireMutationLease(1);\n});\n`);
  const result = preflightVerifier({ repoPath: root, testCommand: SUITE_COMMAND });
  assert.equal(result.status, 'warning');
  assert.equal(result.blocking, undefined);
  assert.deepEqual(result.warnings, [{ code: 'child-process', path: 'lib/store.mjs', testFiles: ['test/lease.test.mjs'] }]);
});

const psCallStore = (write, head, body) => {
  write('lib/store.mjs', `${head}export async function acquireMutationLease(match, text) {\n  ${body}\n}\n`);
  write('lib/index.mjs', "export * from './store.mjs';\n");
};
const psSuite = (write) => write('test/lease.test.mjs', `${LEASE_IMPORT}test('a', async () => {\n  await acquireMutationLease(1);\n});\n`);

test("a quoted 'ps' passed to a string or RegExp method is not a ps probe", (t) => {
  for (const body of [
    // The exact line in psProbe that once blocked the preflight's own suite.
    "const at = match.index + match[0].lastIndexOf('ps');",
    "return text.indexOf('ps') + text.includes('/bin/ps') + text.startsWith('ps') + text.endsWith('ps');",
    "return text.split('ps').join(text.replace('/bin/ps', ''));",
    "return /x/g.exec('ps') ?? match.re.exec('ps');",
  ]) {
    const { root, write } = fixture(t);
    psCallStore(write, '', body);
    psSuite(write);
    const result = preflightVerifier({ repoPath: root, testCommand: SUITE_COMMAND });
    assert.equal(
      (result.blocking ?? []).some((finding) => finding.code === 'process-inspection-suite'),
      false,
      body,
    );
  }
});

test("execFile('ps', ...) and other process calls running ps still block the suite", (t) => {
  for (const [head, body, probeLine] of [
    ["import { execFile } from 'node:child_process';\n", "return execFile('ps', ['-p', '1']);", 3],
    [
      "import { execFile } from 'node:child_process';\nimport { promisify } from 'node:util';\n",
      "return promisify(execFile)('/bin/ps', ['-p', '1']);",
      4,
    ],
    ['', "return require('child_process').exec('ps');", 2],
    ["import { spawnSync } from 'node:child_process';\nconst PS = '/bin/ps';\n", "return spawnSync(PS, ['-p', '1']);", 2],
  ]) {
    const { root, write } = fixture(t);
    psCallStore(write, head, body);
    psSuite(write);
    const result = preflightVerifier({ repoPath: root, testCommand: SUITE_COMMAND });
    assert.deepEqual(
      result.blocking,
      [{ code: 'process-inspection-suite', path: 'test/lease.test.mjs', probe: 'lib/store.mjs', probeLine, tests: 1 }],
      body,
    );
  }
});

test('an owned ps suite is mustRun, names no single test and says to verify in the primary', (t) => {
  const { root, write } = fixture(t);
  psFixture(write);
  write('test/lease.test.mjs', `${LEASE_IMPORT}test('a', async () => {\n  await acquireMutationLease(1);\n});\n`);
  const result = preflightVerifier({
    repoPath: root,
    testCommand: SUITE_COMMAND,
    ownedPaths: ['test/lease.test.mjs'],
    writeScope: ['test/lease.test.mjs'],
  });
  assert.equal(result.status, 'blocking');
  assert.equal(result.blocking[0].code, 'process-inspection-suite');
  assert.equal(result.blocking[0].mustRun, true);
  assert.equal(result.blocking[0].testName, undefined);
  assert.equal(result.testNameExclusion, undefined);
  assert.equal(result.mustRunBlockers, 1);
  const message = verifierBlockingMessage(result);
  assert.match(message, /this suite is in ownedPaths, so omit testCommand/);
  assert.match(message, /verify it in the primary with offload_apply verifiedBy, because applyThenVerify runs under the same sandbox/);
  // No per-test skip can help a suite that fails in every test, so the refusal never says to keep running it.
  assert.doesNotMatch(message, /testCommand must keep running them|skip only the listed test name/);
  assert.match(message, /The blocked suites are in ownedPaths and fail in every test: omit testCommand/);
  assert.doesNotMatch(verifierPreflightLines(result).join('\n'), /testCommand must keep running them/);
});

test('the ps suite blocker line and refusal message are exact', (t) => {
  const { root, write } = fixture(t);
  psFixture(write);
  write('test/lease.test.mjs', `${LEASE_IMPORT}test('a', async () => {\n  await acquireMutationLease(1);\n});\n`);
  const result = preflightVerifier({ repoPath: root, testCommand: SUITE_COMMAND });
  const message = verifierBlockingMessage(result);
  const parts = message.split(' | ');
  assert.equal(
    parts[0],
    'verifier preflight refused the start: the testCommand runs writes the verifier sandbox is certain to deny, so the job would end VERIFY_ENV_FAILED after spending its budget.',
  );
  assert.equal(parts[1], 'A suite that reaches a ps probe in every test cannot pass in the verifier.');
  assert.equal(
    parts[2],
    'verifier blocker: test/lease.test.mjs: this suite cannot pass in the verifier: every one of its 1 test(s) reaches the ps process-inspection probe at lib/store.mjs:5, and the verifier sandbox denies exec of /bin/ps (spawn EPERM) — drop the suite from testCommand and run it in the primary checkout, or pass acceptVerifierBlockers: true to start anyway',
  );
});

// The shape of a repository whose runner script imports every suite and runs the ones it is given.
const LEDGER_COMMAND = 'node --import ./scripts/test-stubs/register.mjs scripts/test-runner.js application-authority-ledger-store.js';
const LEDGER_SUITE = 'scripts/tests/application-authority-ledger-store.js';
const ledgerStore = (extraMethod = '') => `import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
export class AuthorityLedgerStore {
  async appendReceiptPage() {
    return withMutationLease(this.root, async () => {});
  }
  async finalizePendingJournal() {
    return withMutationLease(this.root, async () => {});
  }
${extraMethod}}
export async function createAuthorityLedgerStore(root) {
  return new AuthorityLedgerStore(root);
}
export async function openAuthorityLedgerStore(root) {
  return new AuthorityLedgerStore(root);
}
async function withMutationLease() {
  await acquireMutationLease();
}
async function acquireMutationLease() {
  await currentProcessStartIdentity();
}
async function currentProcessStartIdentity() {
  return processStartIdentity(process.pid);
}
async function processStartIdentity(pid) {
  if (process.platform === 'darwin') return darwinProcessStartIdentity(pid);
}
async function darwinProcessStartIdentity(pid) {
  await execFileAsync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)]);
}
`;
const ledgerEntries = (bodies) =>
  `import { createAuthorityLedgerStore, openAuthorityLedgerStore } from '../test-dependencies.js';\nimport { helper } from './helpers.js';\nexport default [\n${bodies
    .map(
      (body, index) =>
        `  {\n    name: '${'abc'[index]}',\n    run: async () => {\n      const store = await createAuthorityLedgerStore('dir');\n      helper();\n      ${body}\n    },\n  },\n`,
    )
    .join('')}];\n`;
const ledgerFixture = (write, { bodies, store = ledgerStore(), helpers = 'export function helper() {\n  return 1;\n}\n', runner }) => {
  write('apps/store.js', store);
  write('scripts/test-dependencies.js', "export { createAuthorityLedgerStore, openAuthorityLedgerStore } from '../apps/store.js';\n");
  write('scripts/test-stubs/register.mjs', 'export {};\n');
  write('scripts/tests/helpers.js', helpers);
  write('scripts/tests/other-suite.js', "export default [{ name: 'o', run: async () => {} }];\n");
  write(LEDGER_SUITE, ledgerEntries(bodies));
  write(
    'scripts/test-runner.js',
    runner ??
      "import ledger from './tests/application-authority-ledger-store.js';\nimport other from './tests/other-suite.js';\nfor (const test of [...ledger, ...other]) await test.run();\n",
  );
};

test('object-style test entries that each reach a ps probe through method calls block the suite, not the runner', (t) => {
  const { root, write } = fixture(t);
  ledgerFixture(write, {
    bodies: ["await store.appendReceiptPage('x', []);", 'await store.finalizePendingJournal();', "await store.appendReceiptPage('y', []);"],
  });
  const result = preflightVerifier({ repoPath: root, testCommand: LEDGER_COMMAND });
  assert.equal(result.status, 'blocking');
  assert.deepEqual(result.blocking, [
    { code: 'process-inspection-suite', path: LEDGER_SUITE, probe: 'apps/store.js', probeLine: 31, tests: 3 },
  ]);
});

test('an object-style suite with an entry that never reaches the ps probe is not blocking', (t) => {
  const { root, write } = fixture(t);
  ledgerFixture(write, { bodies: ["await store.appendReceiptPage('x', []);", 'await store.finalizePendingJournal();', 'void store;'] });
  const result = preflightVerifier({ repoPath: root, testCommand: LEDGER_COMMAND });
  assert.ok(!(result.blocking ?? []).some((finding) => finding.code === 'process-inspection-suite'));
  assert.ok(result.warnings.some((warning) => warning.code === 'process-inspection' && warning.path === 'apps/store.js'));
});

test('a generic name another module defines, and a runner calls at module scope, does not widen a suite', (t) => {
  const { root, write } = fixture(t);
  ledgerFixture(write, {
    bodies: ["await store.appendReceiptPage('x', []);", 'void store;'],
    helpers: 'export function helper() {\n  return 1;\n}\nexport function run(store) {\n  return store.appendReceiptPage();\n}\n',
    runner:
      "import ledger from './tests/application-authority-ledger-store.js';\nimport { run } from './tests/helpers.js';\nrun({});\nfor (const test of ledger) await test.run();\n",
  });
  const result = preflightVerifier({ repoPath: root, testCommand: LEDGER_COMMAND });
  assert.ok(!(result.blocking ?? []).some((finding) => finding.code === 'process-inspection-suite'));
});

test('a member call to a stop-listed name defined in the store does not reach the ps probe', (t) => {
  const { root, write } = fixture(t);
  ledgerFixture(write, {
    store: ledgerStore('  async open() {\n    return withMutationLease(this.root, async () => {});\n  }\n'),
    bodies: ['await store.open();', 'await store.open();'],
  });
  const result = preflightVerifier({ repoPath: root, testCommand: LEDGER_COMMAND });
  assert.ok(!(result.blocking ?? []).some((finding) => finding.code === 'process-inspection-suite'));
  // The same entries calling a distinctive method name do reach it.
  const other = fixture(t);
  ledgerFixture(other.write, {
    store: ledgerStore('  async open() {\n    return withMutationLease(this.root, async () => {});\n  }\n'),
    bodies: ['await store.finalizePendingJournal();', 'await store.finalizePendingJournal();'],
  });
  const control = preflightVerifier({ repoPath: other.root, testCommand: LEDGER_COMMAND });
  assert.equal(control.blocking?.[0]?.code, 'process-inspection-suite');
  assert.equal(control.blocking[0].tests, 2);
});

test('a function header with destructured default parameters still names the function its calls sit in', (t) => {
  const { root, write } = fixture(t);
  write(
    'lib/store.mjs',
    "import { execFile } from 'node:child_process';\nasync function probe(pid) {\n  return execFile('/bin/ps', ['-p', String(pid)]);\n}\nasync function recover(dir) {\n  return probe(1);\n}\nexport async function openStore(dir, { namespace = 'n', verifyAll = false } = {}) {\n  return recover(dir);\n}\n",
  );
  write(
    'test/open.test.mjs',
    "import test from 'node:test';\nimport { openStore } from '../lib/store.mjs';\ntest('a', async () => {\n  await openStore('x');\n});\ntest('b', async () => {\n  await openStore('y', { verifyAll: true });\n});\n",
  );
  const result = preflightVerifier({ repoPath: root, testCommand: 'node --test test/open.test.mjs' });
  // Before the fix the `{` of the parameter list was taken for the body, so openStore never reached the probe.
  assert.deepEqual(result.blocking, [
    { code: 'process-inspection-suite', path: 'test/open.test.mjs', probe: 'lib/store.mjs', probeLine: 3, tests: 2 },
  ]);
});

// A ps probe reached through a barrel re-export by only some tests of a suite.
const PARTIAL_COMMAND = 'node scripts/test-runner.js partial.js all.js none.js';
const PARTIAL_STORE = `import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
export async function acquireLease(root) {
  return processStartIdentity(process.pid);
}
export function plainValue() {
  return 1;
}
async function processStartIdentity(pid) {
  return darwinStartIdentity(pid);
}
async function darwinStartIdentity(pid) {
  const { stdout } = await execFileAsync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)]);
  return stdout;
}
`;
const partialSuite = (calls) =>
  `import { ${[...new Set(calls)].join(', ')} } from '../test-dependencies.js';\nexport default [\n${calls
    .map((call, index) => `  { name: 't${index}', run: async () => { await ${call}(${index}); } },\n`)
    .join('')}];\n`;
function partialFixture(t, { barrel = "export { acquireLease, plainValue } from '../apps/store.js';\n", leased = 'acquireLease' } = {}) {
  const { root, write } = fixture(t);
  write('apps/store.js', PARTIAL_STORE);
  write('scripts/test-dependencies.js', barrel);
  write(
    'scripts/test-runner.js',
    "import partial from './tests/partial.js';\nimport all from './tests/all.js';\nimport none from './tests/none.js';\nfor (const test of [...partial, ...all, ...none]) await test.run();\n",
  );
  write('scripts/tests/partial.js', partialSuite([leased, 'plainValue', leased, 'plainValue']));
  write('scripts/tests/all.js', partialSuite([leased, leased]));
  write('scripts/tests/none.js', partialSuite(['plainValue', 'plainValue']));
  return { root, write };
}

test('a ps probe reached by some tests of a suite through a barrel is a process-inspection-tests blocker', (t) => {
  const { root } = partialFixture(t);
  const result = preflightVerifier({ repoPath: root, testCommand: PARTIAL_COMMAND });
  assert.deepEqual(
    result.blocking.filter((finding) => finding.code === 'process-inspection-tests'),
    [
      {
        code: 'process-inspection-tests',
        path: 'scripts/tests/partial.js',
        probe: 'apps/store.js',
        probeLine: 14,
        tests: 2,
        of: 4,
        testFiles: ['scripts/tests/partial.js'],
      },
    ],
  );
  // The suite whose every test reaches the probe blocks too, as a suite-wide blocker.
  assert.deepEqual(
    result.blocking.filter((finding) => finding.code === 'process-inspection-suite'),
    [{ code: 'process-inspection-suite', path: 'scripts/tests/all.js', probe: 'apps/store.js', probeLine: 14, tests: 2 }],
  );
  assert.equal(result.warnings.filter((warning) => warning.code === 'process-inspection-tests').length, 0);
  const lines = verifierPreflightLines(result);
  assert.ok(
    lines.includes(
      'verifier blocker: scripts/tests/partial.js: 2 of 4 test(s) reach the ps process-identity probe at apps/store.js:14; the verifier sandbox denies exec of /bin/ps (spawn EPERM), so those tests are certain to fail there — drop the suite from testCommand and run it in the primary checkout, or pass acceptVerifierBlockers: true to start anyway',
    ),
    lines.join('\n'),
  );
});

test('the process-inspection-tests blocker stands alone when no suite has every test reaching the probe', (t) => {
  const { root } = partialFixture(t);
  const result = preflightVerifier({ repoPath: root, testCommand: 'node scripts/test-runner.js partial.js none.js' });
  assert.equal(result.status, 'blocking');
  assert.deepEqual(
    result.blocking.map(({ code, path, tests, of }) => ({ code, path, tests, of })),
    [{ code: 'process-inspection-tests', path: 'scripts/tests/partial.js', tests: 2, of: 4 }],
  );
  // A suite no test of which reaches the probe gets neither a blocker nor a tests warning.
  const none = preflightVerifier({ repoPath: root, testCommand: 'node scripts/test-runner.js none.js' });
  assert.equal(none.blocking, undefined);
  assert.deepEqual(
    none.warnings.filter((warning) => warning.code === 'process-inspection-tests'),
    [],
  );
});

test('a barrel that renames a re-export still carries the ps probe reach to the tests that call it', (t) => {
  const { root } = partialFixture(t, {
    barrel: "export { acquireLease as takeLease, plainValue } from '../apps/store.js';\n",
    leased: 'takeLease',
  });
  const result = preflightVerifier({ repoPath: root, testCommand: 'node scripts/test-runner.js partial.js none.js' });
  assert.deepEqual(
    result.blocking.filter((finding) => finding.code === 'process-inspection-tests').map(({ path, tests, of }) => ({ path, tests, of })),
    [{ path: 'scripts/tests/partial.js', tests: 2, of: 4 }],
  );
});

test('narrowTestCommand drops one bare-name argument of a runner script and never the runner', (t) => {
  const { root } = runnerFixture(t);
  assert.deepEqual(narrowTestCommand({ repoPath: root, testCommand: `${RUNNER} a.js b.js`, files: ['scripts/tests/a.js'] }), {
    command: `${RUNNER} b.js`,
    drop: ['scripts/tests/a.js'],
  });
  // An argument written as a path is matched too.
  assert.deepEqual(narrowTestCommand({ repoPath: root, testCommand: `${RUNNER} scripts/tests/a.js b.js`, files: ['scripts/tests/a.js'] }), {
    command: `${RUNNER} b.js`,
    drop: ['scripts/tests/a.js'],
  });
});

test('narrowTestCommand maps a helper reached only through a selected suite to that suite', (t) => {
  const { root, write } = runnerFixture(t);
  write('scripts/tests/a.js', "import './shared.js';\nexport default [];");
  write('scripts/tests/shared.js', 'export const shared = 1;');
  assert.deepEqual(narrowTestCommand({ repoPath: root, testCommand: `${RUNNER} a.js b.js`, files: ['scripts/tests/shared.js'] }), {
    command: `${RUNNER} b.js`,
    drop: ['scripts/tests/a.js'],
  });
});

test('narrowTestCommand returns the reason when every runner file argument would be dropped', (t) => {
  const { root } = runnerFixture(t);
  const narrowed = narrowTestCommand({
    repoPath: root,
    testCommand: `${RUNNER} a.js b.js`,
    files: ['scripts/tests/a.js', 'scripts/tests/b.js'],
  });
  assert.equal(narrowed.command, undefined);
  assert.equal(
    narrowed.reason,
    'scripts/test-runner.js would get none of its test-file arguments and could then run every suite it loads; drop the suites by hand',
  );
  assert.deepEqual(narrowed.drop, ['scripts/tests/a.js', 'scripts/tests/b.js']);
});

test('a session failure with a cause and no files prints an interpreter-startup warning, not unknown files', () => {
  const lines = (failure) => verifierPreflightLines({ warnings: [], previousFailures: [failure] }).join('\n');
  const random = lines({ jobId: 'j1', kind: 'permission-denied', files: [], cause: 'random-device-denied' });
  assert.match(random, /verifier session warning: j1 \(permission-denied\): Python interpreter failed at startup \(random device denied\)/);
  assert.match(random, /PYTHONHASHSEED=0/);
  assert.doesNotMatch(random, /offending files unknown/);
  const startup = lines({ jobId: 'j2', kind: 'permission-denied', files: [], cause: 'interpreter-startup' });
  assert.match(startup, /interpreter not readable/);
  assert.match(startup, /declare verifierInterpreter and call it by absolute path/);
  assert.doesNotMatch(startup, /offending files unknown/);
  const plain = lines({ jobId: 'j3', kind: 'permission-denied', files: [] });
  assert.match(plain, /j3 \(permission-denied\): offending files unknown; exclude these files/);
  assert.doesNotMatch(plain, /startup/);
});

const SUGGESTION = { failureLine: 'FAIL {file} :: {name}:', summaryLine: '[TEST RUNNER] {passed} passed, {failed} failed' };
const SUGGESTION_LINE =
  'verifier preflight: scripts/test-runner.js prints output Offload cannot parse and .offload.json sets no testOutput; the templates failureLine "FAIL {file} :: {name}:", summaryLine "[TEST RUNNER] {passed} passed, {failed} failed" were inferred from the runner source; verifierMode "baseline-diff" and applyThenVerifyTolerate use them with no .offload.json edit needed (adding them as "testOutput" only makes them explicit)';

test('the start-time testOutput suggestion is named by the refusal, the report lines and the compact preflight', (t) => {
  const { root } = runnerFixture(t, { extra: 'console.log(`FAIL ${file} :: ${name}:`);\n' });
  const result = preflightVerifier({ repoPath: root, testCommand: RUNNER, writeScope: ['src/**'] });
  assert.equal(result.status, 'blocking');
  const plain = verifierBlockingMessage(result);
  assert.equal(plain.includes('"testOutput"'), false, 'no suggestion, no line');
  assert.equal(
    verifierPreflightLines(result).some((line) => line.includes('"testOutput"')),
    false,
  );
  assert.equal(compactVerifierPreflight(result).testOutputSuggestion, undefined);

  const suggested = { ...result, testOutputSuggestion: { ...SUGGESTION, inferred: 'runner-source' } };
  const parts = verifierBlockingMessage(suggested).split(' | ');
  assert.equal(parts.filter((part) => part === SUGGESTION_LINE).length, 1);
  const runnerAt = parts.findIndex((part) => part.startsWith('verifier preflight: scripts/test-runner.js is a custom runner;'));
  assert.ok(runnerAt >= 0);
  assert.equal(parts[runnerAt + 1], SUGGESTION_LINE, 'the suggestion follows the custom-runner line');
  assert.equal(verifierPreflightLines(suggested).filter((line) => line === SUGGESTION_LINE).length, 1);
  assert.deepEqual(compactVerifierPreflight(suggested).testOutputSuggestion, { ...SUGGESTION, inferred: 'runner-source' });
});

test('a malformed testOutput suggestion renders nothing and long templates are cut to 200 characters', (t) => {
  const { root } = runnerFixture(t);
  const result = preflightVerifier({ repoPath: root, testCommand: RUNNER, writeScope: ['src/**'] });
  for (const bad of [
    undefined,
    null,
    'x',
    {},
    { failureLine: 'a' },
    { failureLine: '', summaryLine: 'b' },
    { failureLine: 1, summaryLine: 2 },
  ]) {
    const value = { ...result, testOutputSuggestion: bad };
    assert.equal(verifierBlockingMessage(value).includes('"testOutput"'), false, JSON.stringify(bad));
    assert.equal(compactVerifierPreflight(value).testOutputSuggestion, undefined, JSON.stringify(bad));
  }
  const long = { ...result, testOutputSuggestion: { failureLine: `FAIL ${'x'.repeat(500)}`, summaryLine: 'S' } };
  assert.equal(compactVerifierPreflight(long).testOutputSuggestion.failureLine, `FAIL ${'x'.repeat(195)}`);
  assert.equal(
    verifierPreflightLines(long).some((line) => line.includes(JSON.stringify(`FAIL ${'x'.repeat(195)}`))),
    true,
  );
});

function unknownScopeFixture(t) {
  const suites = ['a.js', ...Array.from({ length: 30 }, (_, index) => `u${index}.js`)];
  const { root, write } = runnerFixture(t, { suites });
  // A file over the 2 MB read limit stays unread, so the selected suite's closure cannot be read whole.
  write('scripts/chain/big.js', `export default '${'x'.repeat(2_100_000)}';`);
  write(
    'scripts/tests/a.js',
    "import '../chain/big.js';\nimport { mkdtempSync } from 'node:fs';\nimport { join } from 'node:path';\nexport default [() => mkdtempSync(join(process.cwd(), '.x-'))];",
  );
  for (let index = 0; index < 30; index++)
    write(`scripts/tests/u${index}.js`, `import { mkdtempSync } from 'node:fs';\nexport default [() => mkdtempSync('/tmp/u${index}-')];`);
  return root;
}

test('without runner scoping, blockers only reachable through unselected suites are unknown and certain ones come first', (t) => {
  const root = unknownScopeFixture(t);
  const result = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} a.js`, writeScope: ['src/**'] });
  assert.ok(result.scopeUnavailable.length > 0);
  assert.ok(result.blocking.length <= 24);
  const certain = result.blocking.filter((finding) => !finding.scopeUnknown);
  const unknown = result.blocking.filter((finding) => finding.scopeUnknown);
  assert.deepEqual(
    certain.map((finding) => finding.path),
    ['scripts/tests/a.js'],
  );
  assert.equal(result.blocking[0].path, 'scripts/tests/a.js');
  assert.ok(unknown.length > 0);
  assert.ok(unknown.every((finding) => /^scripts\/tests\/u\d+\.js$/.test(finding.path) && finding.mustRun === undefined));
  assert.equal(result.unknownScopeBlockers, unknown.length);
  const message = verifierBlockingMessage(result);
  assert.ok(message.length <= 3000);
  assert.ok(message.indexOf('scripts/tests/a.js') < message.indexOf('of unknown scope'));
  assert.match(message, /1 certain/);
  assert.match(message, /acceptUnknownScopeBlockers: true/);
  const lines = verifierPreflightLines(result);
  assert.ok(lines.findIndex((line) => line.includes('scripts/tests/a.js')) < lines.findIndex((line) => line.includes('of unknown scope')));
  const compact = compactVerifierPreflight(result);
  assert.equal(compact.counts.blocking, result.blocking.length);
  assert.equal(compact.unknownScopeBlockers, unknown.length);
  assert.equal(compact.findings[0].scopeUnknown, undefined);
});

test('with only unknown blockers the message advises acceptUnknownScopeBlockers alone', (t) => {
  const root = unknownScopeFixture(t);
  const result = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} a.js`, writeScope: ['src/**', 'scripts/tests/a.js'] });
  const onlyUnknown = { ...result, blocking: result.blocking.filter((finding) => finding.scopeUnknown) };
  assert.ok(onlyUnknown.blocking.length > 0);
  assert.match(verifierBlockingMessage(onlyUnknown), /All blockers are of unknown scope: pass acceptUnknownScopeBlockers: true/);
  assert.match(verifierBlockingMessage(onlyUnknown), /unknown whether the suites it was given run them/);
  assert.doesNotMatch(verifierBlockingMessage(onlyUnknown), /certain to deny/);
});

test('when runner scoping is available no finding is marked unknown', (t) => {
  const { root } = runnerFixture(t);
  const result = preflightVerifier({ repoPath: root, testCommand: `${RUNNER} diag.js a.js`, writeScope: [] });
  assert.equal(result.unknownScopeBlockers, undefined);
  assert.ok(result.blocking.every((finding) => finding.scopeUnknown === undefined));
  assert.equal(verifierBlockingMessage(result).includes('unknown scope'), false);
});

// A runner that reads its suites from the folder at run time: no static import leads to them.
function envRunnerFixture(t, read = 'process.env.TEST_SUITES') {
  const { root, write } = fixture(t);
  write(
    'scripts/run-tests.mjs',
    `const only = ${read};\nconst dir = new URL('./tests/', import.meta.url);\nfor (const file of await readdir(dir)) await import(new URL(file, dir));\n`,
  );
  write('scripts/tests/app.js', "import { mkdtempSync } from 'node:fs';\nexport default [() => mkdtempSync('/tmp/app-')];");
  write('scripts/tests/other.js', "import { mkdtempSync } from 'node:fs';\nexport default [() => mkdtempSync('/tmp/other-')];");
  write('src/app.js', 'export default 1;');
  return { root, write };
}
const ENV_RUNNER = 'node scripts/run-tests.mjs';
const scanEnv = (root, testCommand) => preflightVerifier({ repoPath: root, testCommand, writeScope: ['src/**'] });
const blockedPaths = (result) => (result.blocking ?? []).map((finding) => finding.path);

test('suites a runner selects through an environment variable are scanned', (t) => {
  const { root, write } = envRunnerFixture(t);
  write('package.json', JSON.stringify({ scripts: { one: `TEST_SUITES=app ${ENV_RUNNER}`, all: ENV_RUNNER } }));
  for (const command of [
    `TEST_SUITES=app ${ENV_RUNNER}`,
    `env TEST_SUITES=app.js ${ENV_RUNNER}`,
    `export TEST_SUITES=app && ${ENV_RUNNER}`,
    'npm run one',
    'TEST_SUITES=app npm run all',
  ]) {
    const result = scanEnv(root, command);
    assert.deepEqual(blockedPaths(result), ['scripts/tests/app.js'], command);
    assert.equal(result.unscannedSuites, undefined, command);
  }
  assert.deepEqual(blockedPaths(scanEnv(root, `TEST_SUITES=app,other ${ENV_RUNNER}`)).sort(), [
    'scripts/tests/app.js',
    'scripts/tests/other.js',
  ]);
});

test('a selected suite with no file is named, and never matched to a source file', (t) => {
  const { root } = envRunnerFixture(t);
  const result = scanEnv(root, `TEST_SUITES=nope ${ENV_RUNNER}`);
  assert.equal(result.status, 'warning');
  assert.equal(result.limited, true);
  assert.deepEqual(result.unscannedSuites, [{ runner: 'scripts/run-tests.mjs', variable: 'TEST_SUITES', suites: ['nope'] }]);
  const line = /selects suites through TEST_SUITES; NOT scanned: nope/;
  assert.ok(verifierPreflightLines(result).some((entry) => line.test(entry)));
  assert.equal(compactVerifierPreflight(result).unscannedSuites[0].suites[0], 'nope');
  const mixed = scanEnv(root, `TEST_SUITES=app,nope ${ENV_RUNNER}`);
  assert.deepEqual(mixed.unscannedSuites[0].suites, ['nope']);
  assert.match(verifierBlockingMessage(mixed), line);
});

test('only a suite variable the runner reads selects files', (t) => {
  const { root } = envRunnerFixture(t, 'process.argv[2]');
  for (const command of [`TEST_SUITES=app ${ENV_RUNNER}`, `TEST_TIMEOUT_MS=5 RUN_TESTS=1 ${ENV_RUNNER}`]) {
    const result = scanEnv(root, command);
    assert.equal(result.blocking, undefined, command);
    assert.equal(result.unscannedSuites, undefined, command);
  }
});

test('a variable read through destructuring or a helper module still selects, and narrowing names the variable', (t) => {
  const { root, write } = envRunnerFixture(t, 'null');
  write('scripts/select.mjs', 'export const { TEST_SUITES } = process.env;');
  write('scripts/run-tests.mjs', "import './select.mjs';\nconst dir = new URL('./tests/', import.meta.url);\n");
  const command = `TEST_SUITES=app,other ${ENV_RUNNER}`;
  assert.equal(scanEnv(root, command).blocking.length, 2);
  const narrowed = narrowTestCommand({ repoPath: root, testCommand: command, files: ['scripts/tests/app.js'] });
  assert.equal(narrowed.command, undefined);
  assert.match(narrowed.reason, /selects these suites through TEST_SUITES/);
});

test('a script behind a launcher or prefix is never narrowed away, and is reported as a runner script', (t) => {
  const { root, write } = fixture(t);
  write('scripts/run-tests.mjs', "import './tests/a.js';\n");
  write('scripts/tests/a.js', 'export default [];');
  for (const command of [
    'npx tsx scripts/run-tests.mjs',
    'timeout 60 node scripts/run-tests.mjs',
    'NODE_ENV=test node scripts/run-tests.mjs',
    './scripts/run-tests.mjs',
  ]) {
    const narrowed = narrowTestCommand({ repoPath: root, testCommand: command, files: ['scripts/run-tests.mjs'] });
    assert.equal(narrowed.command, undefined, command);
    assert.deepEqual(preflightVerifier({ repoPath: root, testCommand: command }).runnerScripts, ['scripts/run-tests.mjs'], command);
  }
  // A suite run directly is not a runner script.
  assert.equal(preflightVerifier({ repoPath: root, testCommand: 'node scripts/tests/a.js' }).runnerScripts, undefined);
});

test('a blocker in the runner script never advises dropping it from testCommand', (t) => {
  const { root, write } = fixture(t);
  write('scripts/run-tests.mjs', "import { mkdtempSync } from 'node:fs';\nimport './tests/a.js';\nmkdtempSync('/tmp/runner-');\n");
  write('scripts/tests/a.js', 'export default [];');
  const message = verifierBlockingMessage(preflightVerifier({ repoPath: root, testCommand: 'node scripts/run-tests.mjs', writeScope: [] }));
  assert.match(message, /keep the runner script in testCommand, or no test runs/);
  assert.doesNotMatch(message, /drop the files from testCommand/);
});

const cwdSuite =
  "import { mkdtempSync } from 'node:fs';\nimport { join } from 'node:path';\ntest('makes a scratch dir', () => {\n  mkdtempSync(join(process.cwd(), '.coord-x-'));\n});\n";

test('mustRunFix names the exact glob and the scratch apply, ahead of the skip advice', (t) => {
  const { root, write } = fixture(t);
  write('test/cwd.test.mjs', cwdSuite);
  const command = 'node --test test/cwd.test.mjs';
  const result = preflightVerifier({ repoPath: root, testCommand: command, writeScope: [], ownedPaths: ['test/**'] });
  assert.equal(result.blocking[0].code, 'temp-outside-scope');
  assert.equal(result.blocking[0].mustRun, true);
  assert.deepEqual(result.mustRunFix, { extraWritable: ['.coord-x-**'], applyThenVerify: command, applyThenVerifyIn: 'scratch' });
  const message = verifierBlockingMessage(result);
  assert.ok(message.startsWith('verifier fix: re-start with extraWritable [".coord-x-**"]'));
  assert.ok(message.includes(`applyThenVerify \`${command}\` and applyThenVerifyIn "scratch"`));
  assert.ok(message.indexOf('verifier fix:') < message.indexOf('skip only'));
  assert.ok(message.length <= 3_000);
  const lines = verifierPreflightLines(result);
  assert.ok(lines[0].startsWith('verifier fix: re-start with extraWritable [".coord-x-**"]'));
  const accepted = verifierPreflightLines({ ...result, blockersAccepted: true });
  assert.match(
    accepted[0],
    /^verifier fix: this accepted run will end VERIFY_ENV_FAILED unless extraWritable \[".coord-x-\*\*"\] is declared/,
  );
  assert.deepEqual(compactVerifierPreflight(result).mustRunFix, result.mustRunFix);
});

test('mustRunFix omits the command when testCommand is longer than 300 characters', (t) => {
  const { root, write } = fixture(t);
  write('test/cwd.test.mjs', cwdSuite);
  const command = `node --test test/cwd.test.mjs ${'x'.repeat(300)}`;
  const result = preflightVerifier({ repoPath: root, testCommand: command, writeScope: [], ownedPaths: ['test/**'] });
  assert.deepEqual(result.mustRunFix, { extraWritable: ['.coord-x-**'], applyThenVerifyIn: 'scratch' });
  assert.ok(verifierBlockingMessage(result).includes('applyThenVerify <your check> and applyThenVerifyIn "scratch"'));
});

test('mustRunFix is absent for a non-owned blocker and for a system-temp-write blocker', (t) => {
  const first = fixture(t);
  first.write('test/cwd.test.mjs', cwdSuite);
  const notOwned = preflightVerifier({ repoPath: first.root, testCommand: 'node --test test/cwd.test.mjs', writeScope: [] });
  assert.equal(notOwned.status, 'blocking');
  assert.equal(notOwned.mustRunFix, undefined);
  assert.equal(verifierBlockingMessage(notOwned).includes('verifier fix:'), false);
  assert.equal(compactVerifierPreflight(notOwned).mustRunFix, undefined);
  const owned = ownedTemp(t, 'node --test test/temp.test.mjs');
  assert.equal(owned.mustRunBlockers, 1);
  assert.equal(owned.mustRunFix, undefined);
  assert.equal(verifierBlockingMessage(owned).includes('verifier fix:'), false);
});

test('a shell test script that mktemps a relative template outside the write scope is blocked with the exact glob', (t) => {
  const { root, write } = fixture(t);
  write('package.json', JSON.stringify({ scripts: { test: 'bash scripts/check.sh' } }));
  write('scripts/check.sh', '#!/bin/bash\nset -e\ndir=$(mktemp -d ./.coord-career-XXXXXX)\ntrap "rm -rf $dir" EXIT\necho ok\n');
  const result = preflightVerifier({ repoPath: root, testCommand: 'bash scripts/check.sh', writeScope: ['src/**'] });
  assert.equal(result.status, 'blocking');
  const finding = result.blocking.find((f) => f.path === 'scripts/check.sh');
  assert.equal(finding.code, 'temp-outside-scope');
  assert.equal(finding.line, 3);
  assert.equal(finding.extraWritable, '.coord-career-**');
  // The same call in testCommand itself, with $PWD, is the same blocker.
  const inline = preflightVerifier({ repoPath: root, testCommand: 'mktemp -d "$PWD/.coord-career-XXXXXX"', writeScope: ['src/**'] });
  assert.equal(inline.blocking?.[0]?.extraWritable, '.coord-career-**');
  // Declaring the glob (or using -t / TMPDIR) clears it.
  assert.equal(
    preflightVerifier({ repoPath: root, testCommand: 'bash scripts/check.sh', writeScope: ['src/**', '.coord-career-**'] }).blocking,
    undefined,
  );
  assert.equal(preflightVerifier({ repoPath: root, testCommand: 'mktemp -d -t coord-XXXXXX', writeScope: [] }).blocking, undefined);
  assert.equal(preflightVerifier({ repoPath: root, testCommand: 'mktemp -d "$ROOT/.x-XXXXXX"', writeScope: [] }).blocking, undefined);
});
