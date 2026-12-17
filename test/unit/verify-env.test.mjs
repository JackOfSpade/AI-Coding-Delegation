import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyVerifierEnvironment, isVerifierEnvironmentKind, VITE_CONFIG_LOADER_FIX } from '../../src/verify-env.mjs';

const failed = (stderr, extra = {}) => ({ verdict: 'FAIL', result: { code: 1, stdout: '', stderr, ...extra } });
const scope = ['src/**', 'test/**'];

test('a bare package that cannot be resolved is an environment failure, ESM or CJS, with its specifier', () => {
  const esm = classifyVerifierEnvironment(
    failed("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'jsdom' imported from /private/var/x/workspace/scripts/tests/testHelpers.js"),
  );
  assert.equal(esm.kind, 'missing-package');
  assert.equal(esm.specifier, 'jsdom');
  const cjs = classifyVerifierEnvironment(failed("Error: Cannot find module '@scope/pkg'\nRequire stack:\n- /w/a.js"));
  assert.equal(cjs.kind, 'missing-package');
  assert.equal(cjs.specifier, '@scope/pkg');
  assert.equal(classifyVerifierEnvironment(failed('', { stdout: "Cannot find module 'left-pad'" })).kind, 'missing-package');
});

test("the worker's own files, aliases, built-ins and ordinary failures are never environment failures", () => {
  for (const stderr of [
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/work/space/missing-helper.js' imported from /work/space/a.mjs",
    "Error: Cannot find module './nothere'",
    "Error: Cannot find module '../lib/x'",
    "Error: Cannot find module 'node:nonexistent'",
    "Error: Cannot find module 'file:///x/y.js'",
    "Error: Cannot find module '#internal/thing'",
    "Error: Cannot find module '@/components/Button'",
    "Error: Cannot find module '~/lib/x'",
    'AssertionError [ERR_ASSERTION]: expected 1 to equal 2',
    'TypeError: x is not a function',
    '',
  ])
    assert.equal(classifyVerifierEnvironment(failed(stderr)), null, stderr);
});

test('a passing, timed-out, cancelled, or unrun verifier is never classified', () => {
  const text = "Cannot find package 'jsdom'";
  assert.equal(classifyVerifierEnvironment({ verdict: 'PASS', result: { code: 0, stderr: text } }), null);
  assert.equal(classifyVerifierEnvironment(failed(text, { timedOut: true })), null);
  assert.equal(classifyVerifierEnvironment(failed(text, { cancelled: true })), null);
  assert.equal(classifyVerifierEnvironment({ verdict: 'UNVERIFIED', result: null }), null);
  assert.equal(classifyVerifierEnvironment(undefined), null);
  assert.equal(classifyVerifierEnvironment(null), null);
});

test('a faulthandler-native interpreter segfault is its own environment failure and names the module', () => {
  const crash = classifyVerifierEnvironment(
    failed(
      [
        'Fatal Python error: Segmentation fault',
        'Current thread 0x000000000 (most recent call first):',
        '  C  [libtorch_python.dylib:0x0000000101234567] initModule(_object*, _object*)',
        'Extension modules: torch._C (total: 1)',
      ].join('\n'),
      { code: 139 },
    ),
  );
  assert.deepEqual(crash, {
    kind: 'native-module-crash',
    module: 'torch',
    nativeModule: 'libtorch_python.dylib',
    detail: "native module 'torch' (libtorch_python.dylib) crashed during interpreter initialization (SIGSEGV / exit 139)",
  });
  const withUnrelatedLibrary = classifyVerifierEnvironment(
    failed('loaded libother.dylib\nFatal Python error: Segmentation fault\nC  [libtorch_python.dylib] initModule\n', { code: 139 }),
  );
  assert.equal(withUnrelatedLibrary.nativeModule, 'libtorch_python.dylib');
  assert.equal(
    classifyVerifierEnvironment(failed('Fatal Python error: Segmentation fault\nC  [libtorch_python.dylib] initModule', { code: 1 })),
    null,
    'the exit status must corroborate the native faulthandler evidence',
  );
  assert.equal(
    classifyVerifierEnvironment(failed('Fatal Python error: Segmentation fault\nPython stack only', { code: 139 })),
    null,
    'do not call an arbitrary Python crash a native-module sandbox failure',
  );
});

test('a command that cannot be found is an environment failure', () => {
  assert.equal(classifyVerifierEnvironment(failed('sh: vitest: command not found')).kind, 'command-not-found');
  assert.equal(classifyVerifierEnvironment(failed('/bin/sh: line 1: jest: command not found')).detail, "command 'jest' not found");
  assert.equal(classifyVerifierEnvironment(failed('npm error could not determine executable to run')).kind, 'command-not-found');
  assert.equal(classifyVerifierEnvironment(failed('', { code: 127 })).kind, 'command-not-found');
  // "not found" in a test's own output is not a shell diagnostic.
  assert.equal(classifyVerifierEnvironment(failed('AssertionError: user not found')), null);
});

test('a temporary Git fixture blocked from host configuration is an environment limitation, not a product-test failure', () => {
  const blocked = classifyVerifierEnvironment(
    failed("fatal: unable to access '/etc/gitconfig': Operation not permitted\nError: repoPath must be inside a git working tree"),
  );
  assert.deepEqual(blocked, {
    kind: 'git-config-denied',
    detail: 'Git fixture setup could not read host system configuration in the verifier sandbox',
  });
  assert.equal(
    classifyVerifierEnvironment(
      failed("fatal: unable to access '/etc/gitconfig': Operation not permitted\nAssertionError [ERR_ASSERTION]: expected a repository"),
    ),
    null,
    'an actual assertion remains a product-test failure',
  );
});

test('the Git reason JobManager.start now carries lets an xcode-select denial classify as an environment failure', () => {
  // What a suite driving JobManager inside the verifier printed before the git
  // environment fix: the shim fell back to xcode-select, which the sandbox denies.
  const carried = classifyVerifierEnvironment(
    failed(
      "Error: repoPath must be inside a git working tree (git rev-parse failed: xcode-select: error: unable to read data link at '/var/select/developer_dir', expected symbolic link (Operation not permitted))",
    ),
  );
  assert.equal(carried?.kind, 'git-config-denied');
  // The old message hid the reason, so the same failure was a repairable code failure.
  assert.equal(classifyVerifierEnvironment(failed('Error: repoPath must be inside a git working tree')), null);
});

test("permission denied counts only outside the job's write scope, in either spelling of the worktree", () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'offload-venv-')));
  try {
    const options = { workspacePath: workspace, writeScope: scope };
    const outside = classifyVerifierEnvironment(
      failed("Error: EPERM: operation not permitted, mkdir '/Users/me/project/node_modules/.cache'"),
      options,
    );
    assert.equal(outside.kind, 'permission-denied');
    assert.match(outside.detail, /node_modules\/\.cache/);
    const unowned = classifyVerifierEnvironment(
      failed(`Error: EACCES: permission denied, open '${workspace}/coverage/lcov.info'`),
      options,
    );
    assert.equal(unowned.kind, 'permission-denied', 'inside the worktree but outside ownedPaths');
    for (const owned of [`${workspace}/src/a.js`, `${workspace}/test/deep/b.js`])
      assert.equal(
        classifyVerifierEnvironment(failed(`Error: EACCES: permission denied, open '${owned}'`), options),
        null,
        'a denial on a path the worker may write is a code problem',
      );
    // macOS temp roots are symlinks; the error may print either spelling.
    if (process.platform === 'darwin') {
      const alias = workspace.replace(/^\/private/, '');
      assert.equal(classifyVerifierEnvironment(failed(`EPERM: operation not permitted, open '${alias}/src/a.js'`), options), null);
    }
    // No path to judge: do not guess.
    assert.equal(classifyVerifierEnvironment(failed('Error: permission denied'), options), null);
    assert.equal(classifyVerifierEnvironment(failed('permission denied: relative/thing'), options), null);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('Windows drive and UNC permission diagnostics preserve owned-path classification on every host', () => {
  for (const workspace of ['C:\\Users\\runneradmin\\project', '\\\\server\\share\\project']) {
    const options = { workspacePath: workspace, writeScope: scope };
    for (const path of [`${workspace}\\coverage\\lcov.info`, `${workspace}/coverage/lcov.info`]) {
      const denied = classifyVerifierEnvironment(failed(`Error: EACCES: permission denied, open '${path}'`), options);
      assert.equal(denied?.kind, 'permission-denied', path);
      assert.ok(denied.detail.includes(path));
    }
    for (const path of [`${workspace}\\src\\a.js`, `${workspace}/test/deep/b.js`, `${workspace.toUpperCase()}\\SRC\\a.js`])
      assert.equal(classifyVerifierEnvironment(failed(`Error: EPERM: operation not permitted, open '${path}'`), options), null, path);
    assert.equal(
      classifyVerifierEnvironment(failed(`EPERM: operation not permitted, open '${workspace}-other\\src\\a.js'`), options)?.kind,
      'permission-denied',
      'a shared string prefix is not a path inside the worktree',
    );
    assert.equal(
      classifyVerifierEnvironment(
        failed(`EACCES: permission denied, open '${workspace}\\coverage\\lcov.info'\nAssertionError: failed`),
        options,
      ),
      null,
      'an actual test assertion still wins over an incidental permission diagnostic',
    );
  }
  assert.equal(classifyVerifierEnvironment(failed('EACCES: permission denied, open C:\\temp\\cache'))?.kind, 'permission-denied');
  assert.equal(
    classifyVerifierEnvironment(failed("EACCES: permission denied, open 'D:\\directory with spaces\\cache'"))?.kind,
    'permission-denied',
  );
  assert.equal(classifyVerifierEnvironment(failed("EACCES: permission denied, open 'C:relative\\cache'")), null);
});

test('detail is bounded and control characters are neutralized', () => {
  const result = classifyVerifierEnvironment(failed(`Cannot find package '${'a'.repeat(400)}'`));
  assert.equal(result, null, 'an implausibly long specifier is not matched');
  const hostile = classifyVerifierEnvironment(failed('sh: ev\u001b[31mil: command not found'));
  assert.ok(!hostile || !/\u001b/.test(hostile.detail));
});

test('an ordinary assertion failure is never masked by an incidental module, command, or permission line', () => {
  const assertion = 'AssertionError [ERR_ASSERTION]: expected 3 to equal 4';
  for (const incidental of [
    "caught: Cannot find module 'optional-dep'",
    'sh: helper: command not found',
    "EACCES: permission denied, open '/etc/hosts'",
  ])
    assert.equal(classifyVerifierEnvironment(failed(`${incidental}\n${assertion}`), { writeScope: scope }), null, incidental);
  // Exit 127 and an unrunnable npx have no tests that could have failed.
  assert.equal(classifyVerifierEnvironment(failed(assertion, { code: 127 })).kind, 'command-not-found');
});

test('a hard-coded system temp path is a temp-dir-denied environment failure that names the path', () => {
  for (const path of ['/tmp/foo-XXXXXX', '/var/folders/ab/cd/T/foo-1', '/private/tmp/x', '/private/var/folders/ab/cd/T/y', '/tmp']) {
    const result = classifyVerifierEnvironment(failed(`Error: EPERM: operation not permitted, mkdtemp '${path}'`), { writeScope: scope });
    assert.equal(result?.kind, 'temp-dir-denied', path);
    assert.ok(result.detail.includes(path), `the detail names ${path}`);
    assert.match(result.detail, /per-run TMPDIR/);
  }
  // Look-alike POSIX prefixes and Windows absolute paths are ordinary permission denials.
  assert.equal(
    classifyVerifierEnvironment(failed("EPERM: operation not permitted, mkdir '/tmpfiles/x'"), { writeScope: scope }).kind,
    'permission-denied',
  );
  assert.equal(
    classifyVerifierEnvironment(failed("EPERM: operation not permitted, mkdir '/var/foldersx/y'"), { writeScope: scope }).kind,
    'permission-denied',
  );
  assert.equal(
    classifyVerifierEnvironment(failed("EPERM: operation not permitted, mkdir 'C:\\temp\\x'"), { writeScope: scope }).kind,
    'permission-denied',
  );
});

test("a denial on a file under the verifier's own per-run TMPDIR is not blamed on a hard-coded system temp path", () => {
  for (const path of [
    '/private/var/folders/g3/xx/T/offload-sandbox-AbC123/fixture/readonly.txt',
    '/tmp/offload-sandbox-AbC123',
    '/var/folders/g3/xx/T/offload-sandbox-Zz9/a',
  ]) {
    const result = classifyVerifierEnvironment(failed(`EACCES: permission denied, open '${path}'`), { writeScope: scope });
    assert.equal(result?.kind, 'permission-denied', path);
  }
  // A look-alike directory name outside the verifier's naming is still a system-temp denial.
  assert.equal(
    classifyVerifierEnvironment(failed("EACCES: permission denied, open '/tmp/offload-sandboxed/x'"), { writeScope: scope }).kind,
    'temp-dir-denied',
  );
});

test('a denial inside the worktree stays permission-denied even though the worktree itself lives under the OS temp root', () => {
  // On macOS tmpdir() is /var/folders/..., exactly the prefix a naive matcher keys on.
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'offload-venv-temp-')));
  try {
    const options = { workspacePath: workspace, writeScope: scope };
    const unowned = classifyVerifierEnvironment(
      failed(`Error: EACCES: permission denied, open '${workspace}/coverage/lcov.info'`),
      options,
    );
    assert.equal(unowned.kind, 'permission-denied');
    assert.equal(
      classifyVerifierEnvironment(failed(`Error: EACCES: permission denied, open '${workspace}/src/a.js'`), options),
      null,
      'owned path stays null',
    );
    // The same /tmp line next to an assertion failure is a code failure, not an environment one.
    assert.equal(
      classifyVerifierEnvironment(failed("EPERM: operation not permitted, mkdtemp '/tmp/x'\nAssertionError [ERR_ASSERTION]: no"), options),
      null,
    );
    // And the same /tmp denial is still a temp-dir failure when a worktree is known.
    assert.equal(classifyVerifierEnvironment(failed("EPERM: operation not permitted, mkdtemp '/tmp/x'"), options).kind, 'temp-dir-denied');
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('every permission line is read, so the temp-dir denial wins over an earlier unrelated denial in either order', () => {
  const other = "EPERM: operation not permitted, open '/opt/homebrew/etc/openssl@3/openssl.cnf'";
  const temp = "EPERM: operation not permitted, mkdtemp '/tmp/foo-XXXXXX'";
  for (const text of [`${other}\n${temp}`, `${temp}\n${other}`]) {
    const found = classifyVerifierEnvironment(failed(text), { writeScope: scope });
    assert.equal(found.kind, 'temp-dir-denied', text);
    assert.match(found.detail, /\/tmp\/foo-XXXXXX/);
  }
  // Without a temp line the first outside-scope denial is still reported.
  const first = classifyVerifierEnvironment(failed(`${other}\nEPERM: operation not permitted, open '/etc/hosts'`), { writeScope: scope });
  assert.equal(first.kind, 'permission-denied');
  assert.match(first.detail, /openssl\.cnf/);
});

test('an undeclared interpreter or virtualenv is a permission denial that says to declare it', () => {
  const ran = (command, stderr, extra = {}) => ({ command, ...failed(stderr, extra) });
  const venv = classifyVerifierEnvironment(
    ran('/Users/me/.venv/bin/python -m pytest', 'offload-command.sh: line 2: /Users/me/.venv/bin/python: Operation not permitted\n', {
      code: 126,
    }),
  );
  assert.equal(venv.kind, 'permission-denied');
  assert.match(venv.detail, /verifierInterpreter/);
  assert.match(venv.detail, /read and exec only/);
  assert.match(venv.detail, /absolute path/);
  assert.ok(venv.detail.includes('/Users/me/.venv/bin/python'), 'the denied path is named');
  assert.match(venv.detail.slice(0, 120), /verifierInterpreter/, 'the action leads, so a stored 240-character clip keeps it');
  assert.ok(venv.detail.length <= 240, venv.detail.length);
  assert.doesNotMatch(venv.detail, /write scope/, 'it is not blamed on the write scope');

  // CPython stats every directory of its own path; a base installation the sandbox cannot read denies there.
  const framework = 'python3: realpath: /Library/Frameworks/Python.framework/Versions/3.14/bin/: Operation not permitted';
  assert.match(classifyVerifierEnvironment(ran('python3 -m pytest', framework)).detail, /verifierInterpreter/);
  // A bare bin directory (a relocated install) is an interpreter denial only for a Python command.
  const relocated = 'python3: realpath: /opt/tools/bin/: Operation not permitted';
  assert.match(classifyVerifierEnvironment(ran('python3 -m pytest', relocated)).detail, /verifierInterpreter/);
  assert.match(classifyVerifierEnvironment(ran('node check.js', relocated)).detail, /write scope/);
  const siteDenied = classifyVerifierEnvironment(
    ran('pytest', "PermissionError: [Errno 1] Operation not permitted: '/Users/me/.venv/lib/python3.14/site-packages/yaml/__init__.py'"),
  );
  assert.match(siteDenied.detail, /verifierInterpreter/);
  // A Python test that merely writes somewhere it may not is still an ordinary denial.
  const data = classifyVerifierEnvironment(ran('pytest', "PermissionError: [Errno 1] Operation not permitted: '/Users/me/data/out.csv'"));
  assert.equal(data.kind, 'permission-denied');
  assert.match(data.detail, /write scope/);
  assert.doesNotMatch(data.detail, /verifierInterpreter/);

  // An interpreter that cannot read its standard library dies without naming a path.
  const startup =
    "Fatal Python error: init_fs_encoding: failed to get the Python codec of the filesystem encoding\nModuleNotFoundError: No module named 'encodings'";
  assert.match(classifyVerifierEnvironment(ran('/Users/me/.venv/bin/python -m pytest', startup)).detail, /interpreter startup/);
  assert.equal(classifyVerifierEnvironment(ran('node check.js', startup)), null, 'only for a Python command');
  // A real assertion failure that mentions a venv path is a code failure.
  assert.equal(
    classifyVerifierEnvironment(
      ran(
        'pytest',
        "AssertionError: expected 1\nPermissionError: Operation not permitted: '/Users/me/.venv/lib/python3.14/site-packages/x.py'",
      ),
    ),
    null,
  );
});

test('interpreter denials retain the complete Stock-Trading path through spaces and shell prefixes', () => {
  const python = '/Users/jack/Desktop/My Apps/Stock-Trading/.venv/bin/python';
  const escaped = python.replace(/ /g, '\\ ');
  const command = "'" + python + "' -m pytest";
  const lines = [
    'offload-command.sh: line 2: ' + python + ': Operation not permitted',
    '/bin/bash: line 2: ' + python + ': Operation not permitted',
    '/private/tmp/offload-command.sh: line 2: ' + python + ': Permission denied',
    "/bin/sh: '" + python + "': Operation not permitted",
    '/bin/sh: "' + python + '": Permission denied',
    '/bin/sh: ' + String.fromCharCode(96) + python + String.fromCharCode(96) + ': Permission denied',
    '/bin/bash: line 2: ' + escaped + ': Operation not permitted',
    'zsh: operation not permitted: ' + python,
    "PermissionError: [Errno 1] Operation not permitted: '" + python + "'",
    'Error: EACCES: permission denied, open ' + python,
  ];
  for (const stderr of lines) {
    const diagnosis = classifyVerifierEnvironment({ command, ...failed(stderr, { code: 126 }) });
    assert.equal(diagnosis?.kind, 'permission-denied', stderr);
    assert.ok(diagnosis.detail.includes(python), diagnosis.detail);
    assert.match(diagnosis.detail, /verifierInterpreter/);
    assert.doesNotMatch(diagnosis.detail, /outside the job's write scope/);
    assert.ok(diagnosis.detail.length <= 240);
  }
});

test('space-containing permission paths still respect owned files, Windows separators, quotes and redaction', () => {
  const workspacePath = '/Users/runner/Work Tree';
  for (const stderr of [
    '/bin/sh: ' + workspacePath + '/src/a file.js: Permission denied',
    'Error: EACCES: permission denied, open ' + workspacePath + '/src/a file.js',
    'PermissionError: Operation not permitted: "' + workspacePath + '/src/can\'t.py"',
  ])
    assert.equal(classifyVerifierEnvironment(failed(stderr), { workspacePath, writeScope: scope }), null, stderr);
  const windows = 'C:\\Users\\runner\\My Apps\\project';
  assert.equal(
    classifyVerifierEnvironment(failed('EACCES: permission denied, open ' + windows + '\\src\\a file.js'), {
      workspacePath: windows,
      writeScope: scope,
    }),
    null,
  );
  const secret = 'not-for-diagnostic-output';
  const diagnosis = classifyVerifierEnvironment(
    failed('/bin/sh: /Users/runner/My Apps/API_KEY=' + secret + '/.venv/bin/python: Operation not permitted'),
  );
  assert.equal(diagnosis?.kind, 'permission-denied');
  assert.match(diagnosis.detail, /API_KEY=\[REDACTED\]/);
  assert.doesNotMatch(diagnosis.detail, /not-for-diagnostic/);
});

test('a denied tool-cache write is a warning, not an environment failure, so a failing suite stays repairable', () => {
  const warning =
    "/venv/lib/python3.14/site-packages/_pytest/cacheprovider.py:469: PytestCacheWarning: could not create cache path /w/.pytest_cache/v/cache/nodeids: [Errno 1] Operation not permitted: '/w/pytest-cache-files-q0myw0ky'";
  const options = { workspacePath: '/w', writeScope: scope };
  const run = (stderr) => ({ command: 'PYTHONPATH=src /venv/bin/python -m pytest tests', ...failed(stderr) });
  assert.equal(classifyVerifierEnvironment(run(`${warning}\n1 failed, 3 passed`), options), null);
  for (const line of [
    "PermissionError: [Errno 1] Operation not permitted: '/w/src/__pycache__/a.cpython-314.pyc'",
    "OSError: [Errno 1] Operation not permitted: '/w/.mypy_cache/3.14/cache.db'",
    "PermissionError: [Errno 13] Permission denied: '/w/.hypothesis/examples'",
  ])
    assert.equal(classifyVerifierEnvironment(run(line), options), null, line);
  // The cache line does not hide a different denial on the same run.
  const other = classifyVerifierEnvironment(
    run(`${warning}\nPermissionError: [Errno 1] Operation not permitted: '/Users/me/data/out.csv'`),
    options,
  );
  assert.equal(other.kind, 'permission-denied');
  assert.match(other.detail, /out\.csv/);
});

test('tsx IPC permission failure names the exact loader substitution, including npm wrappers', () => {
  const stderr =
    'Error: listen EPERM: operation not permitted /private/var/folders/x/T/offload-sandbox-abc123/tsx-501/12345.pipe\n    at Server.listen (node:net:2000:1)';
  for (const command of ['npx tsx scripts/check.ts', 'tsx scripts/check.ts', 'npm run check']) {
    const diagnosis = classifyVerifierEnvironment({ ...failed(stderr), command });
    assert.equal(diagnosis.kind, 'permission-denied');
    assert.match(diagnosis.detail, /tsx CLI Unix-socket IPC/);
    assert.match(diagnosis.detail, /node --import tsx/);
    assert.doesNotMatch(diagnosis.detail, /12345|\/private\/var/);
  }
  for (const text of [
    stderr.replace('EPERM', 'EADDRINUSE'),
    stderr.replace('tsx-501', 'another-tool'),
    stderr.replace('offload-sandbox-abc123', 'unrelated-temp'),
    `${stderr}\nAssertionError [ERR_ASSERTION]: wrong value`,
  ])
    assert.doesNotMatch(classifyVerifierEnvironment(failed(text))?.detail ?? '', /node --import tsx/);
});

test('a PermissionError on the worktree .git pointer is git-metadata-denied with the exact fix', () => {
  const ws = '/private/var/folders/x/T/offload-worktree-lhNiWm/workspace';
  const trace = (path) =>
    [
      'collecting ... ',
      '_pytest/main.py:426: in pytest_ignore_collect',
      '    if collection_path.is_dir():',
      '/uv/python/lib/python3.13/pathlib/_abc.py:  in is_dir',
      '    return S_ISDIR(self.stat().st_mode)',
      `PermissionError: [Errno 1] Operation not permitted: '${path}'`,
      'ERROR collecting .',
    ].join('\n');
  const run = (stderr, extra = {}) =>
    classifyVerifierEnvironment(
      { command: 'python -m pytest tests/t.py', verdict: 'FAIL', result: { code: 4, stdout: '', stderr, ...extra } },
      { workspacePath: ws, writeScope: ['src/**'] },
    );
  const git = run(trace(`${ws}/.git`));
  assert.equal(git.kind, 'git-metadata-denied');
  assert.match(git.detail, /--ignore=\.git/);
  assert.equal(isVerifierEnvironmentKind('git-metadata-denied'), true);
  const other = run(trace(`${ws}/data/.git`));
  assert.equal(other.kind, 'permission-denied');
  assert.match(other.detail, /outside the job's write scope/);
  assert.equal(run(`${trace(`${ws}/.git`)}\nAssertionError: assert 1 == 2`), null);
  // A non-Python command reading .git is a test touching Git metadata, denied by design: no pytest advice.
  const node = classifyVerifierEnvironment(
    {
      command: 'node --test',
      verdict: 'FAIL',
      result: { code: 1, stdout: '', stderr: `Error: EPERM: operation not permitted, stat '${ws}/.git'` },
    },
    { workspacePath: ws, writeScope: ['src/**'] },
  );
  assert.notEqual(node?.kind, 'git-metadata-denied');
  assert.equal(
    run("PytestCacheWarning: cache path creation failed: [Errno 1] Operation not permitted: '" + ws + "/.pytest_cache'", { code: 1 }),
    null,
  );
});

test('a denied loopback bind is a loopback-denied environment failure, aborted or not, unless a real assertion failed', () => {
  const denied = 'Error: listen EPERM: operation not permitted 127.0.0.1\n    at Server.setupListenHandle [as _listen2] (node:net:1908:21)';
  const plain = classifyVerifierEnvironment(failed(denied));
  assert.equal(plain.kind, 'loopback-denied');
  assert.match(plain.detail, /verifier\.allowLoopback/);
  assert.equal(isVerifierEnvironmentKind('loopback-denied'), true);
  assert.equal(classifyVerifierEnvironment(failed('Error: bind EACCES 127.0.0.1:0')).kind, 'loopback-denied');
  // A native abort before any test reported counts even when assertion text appears elsewhere in the output.
  const aborted = classifyVerifierEnvironment(
    failed(`AssertionError noise from an earlier file\n${denied}`, { code: 134, signal: 'SIGABRT' }),
  );
  assert.equal(aborted.kind, 'loopback-denied');
  assert.equal(
    classifyVerifierEnvironment(failed('Assertion failed: (uv_tcp_bind(&tcp, addr, 0) == 0)', { code: null, signal: 'SIGABRT' })).kind,
    'loopback-denied',
  );
  // A real assertion failure with a logged denial is still a code failure; an unrelated abort is not a bind denial.
  assert.equal(classifyVerifierEnvironment(failed(`${denied}\nAssertionError [ERR_ASSERTION]: expected 1 to equal 2`)), null);
  assert.equal(classifyVerifierEnvironment(failed('Aborted: heap out of memory', { code: 134, signal: 'SIGABRT' })), null);
});

test('a denied Vite temp config names the loader fix even after an unrelated denial', () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'offload-venv-vite-')));
  try {
    const options = { workspacePath: workspace, writeScope: scope };
    const denied = `${workspace}/node_modules/.vite-temp/vite.config.js.timestamp-1-abc.mjs`;
    const result = classifyVerifierEnvironment(
      failed(
        `Error: EPERM: operation not permitted, mkdir '/Users/me/project/node_modules/.cache'\nEPERM: operation not permitted, open '${denied}'`,
      ),
      options,
    );
    assert.equal(result?.kind, 'permission-denied');
    assert.equal(VITE_CONFIG_LOADER_FIX.includes('--configLoader runner'), true);
    assert.equal(result.detail.includes(VITE_CONFIG_LOADER_FIX), true);
    assert.equal(result.detail.includes('node_modules/.vite-temp'), true);
    // A path the worker may write is a code problem, not the read-only node_modules one.
    assert.equal(
      classifyVerifierEnvironment(failed(`EPERM: operation not permitted, open '${denied}'`), {
        workspacePath: workspace,
        writeScope: ['node_modules/**'],
      }),
      null,
    );
    // Any other node_modules denial keeps the generic permission detail.
    const generic = classifyVerifierEnvironment(
      failed(`EPERM: operation not permitted, open '${workspace}/node_modules/.cache/vite'`),
      options,
    );
    assert.equal(generic?.kind, 'permission-denied');
    assert.equal(generic.detail.includes(VITE_CONFIG_LOADER_FIX), false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("Python's relative __pycache__ denial is a pycache-denied environment failure that names the path", () => {
  const found = classifyVerifierEnvironment(
    failed("[Errno 1] Operation not permitted: 'tools/scene3d/__pycache__'", { stdout: 'running py_compile' }),
    { writeScope: scope },
  );
  assert.equal(found?.kind, 'pycache-denied');
  assert.ok(found.detail.includes('tools/scene3d/__pycache__'), found.detail);
  assert.match(found.detail, /PYTHONPYCACHEPREFIX/);
  const nested = classifyVerifierEnvironment(
    failed("PermissionError: [Errno 13] Permission denied: 'x/__pycache__/m.cpython-312.pyc.1234'"),
    {
      writeScope: scope,
    },
  );
  assert.equal(nested?.kind, 'pycache-denied');
  assert.ok(nested.detail.includes('x/__pycache__/m.cpython-312.pyc.1234'), nested.detail);
  assert.equal(isVerifierEnvironmentKind('pycache-denied'), true);
});

test('an absolute __pycache__ denial inside the worktree is pycache-denied even when writeScope covers it', () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'offload-pycache-')));
  try {
    const path = `${workspace}/pkg/__pycache__/m.cpython-312.pyc`;
    const found = classifyVerifierEnvironment(failed(`PermissionError: [Errno 1] Operation not permitted: '${path}'`), {
      workspacePath: workspace,
      writeScope: ['pkg/**'],
    });
    assert.equal(found?.kind, 'pycache-denied');
    assert.ok(found.detail.includes(path), found.detail);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('pycache-denied is the headline after an earlier permission line, and never masks an assertion failure', () => {
  const other = "EPERM: operation not permitted, open '/opt/homebrew/etc/openssl@3/openssl.cnf'";
  const pycache = "[Errno 1] Operation not permitted: 'tools/scene3d/__pycache__'";
  for (const text of [`${other}\n${pycache}`, `${pycache}\n${other}`]) {
    const found = classifyVerifierEnvironment(failed(text), { writeScope: scope });
    assert.equal(found?.kind, 'pycache-denied', text);
    assert.ok(found.detail.includes('tools/scene3d/__pycache__'), text);
  }
  assert.notEqual(
    classifyVerifierEnvironment(failed(`AssertionError [ERR_ASSERTION]: no\n${pycache}`), { writeScope: scope })?.kind,
    'pycache-denied',
  );
  assert.equal(classifyVerifierEnvironment(failed(`AssertionError [ERR_ASSERTION]: no\n${pycache}`), { writeScope: scope }), null);
});

test('a Python startup that cannot read the random device is classified with a random-device cause', () => {
  const ran = (command, stderr, extra = {}) => ({ command, ...failed(stderr, extra) });
  const command = '/usr/bin/python3 -c "import ast"';
  const startup =
    'Fatal Python error: _Py_HashRandomization_Init: failed to get random numbers to initialize Python\nPython runtime state: preinitialized';
  const hash = classifyVerifierEnvironment(ran(command, startup, { code: 134 }));
  assert.equal(hash.kind, 'permission-denied');
  assert.equal(hash.cause, 'random-device-denied');
  assert.match(hash.detail, /PYTHONHASHSEED=0/);
  assert.match(hash.detail, /verifierInterpreter/);
  assert.ok(hash.detail.length < 240, hash.detail.length);

  const urandom = classifyVerifierEnvironment(
    ran(command, "PermissionError: [Errno 1] Operation not permitted: '/dev/urandom'", { code: 1 }),
  );
  assert.equal(urandom.kind, 'permission-denied');
  assert.equal(urandom.cause, 'random-device-denied');
  assert.doesNotMatch(urandom.detail, /write scope/);

  // Other interpreter-startup results carry their own cause.
  const encodings = classifyVerifierEnvironment(
    ran(
      '/Users/me/.venv/bin/python -m pytest',
      "Fatal Python error: init_fs_encoding: failed\nModuleNotFoundError: No module named 'encodings'",
    ),
  );
  assert.equal(encodings.kind, 'permission-denied');
  assert.equal(encodings.cause, 'interpreter-startup');

  // The same text under a non-Python command is not a Python random-device failure.
  const node = classifyVerifierEnvironment(ran('node check.js', startup, { code: 134 }));
  assert.notEqual(node?.cause, 'random-device-denied');
});

test('a denied worktree mktemp template names the exact extraWritable glob', () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'offload-venv-')));
  try {
    const run = (path) =>
      classifyVerifierEnvironment(failed(`mktemp: mkdtemp failed on ${path}: Permission denied`), {
        workspacePath: workspace,
        writeScope: ['src/**'],
      });
    const template = run(`${workspace}/.coord-career-XXXXXX`);
    assert.equal(template.kind, 'permission-denied');
    assert.deepEqual(template.extraWritable, ['.coord-career-**']);
    assert.match(template.detail, /re-start with extraWritable \[".coord-career-\*\*"\]/);
    assert.match(template.detail, /applyThenVerifyIn "scratch"/);
    assert.deepEqual(run(`${workspace}/out/report.json`).extraWritable, ['out/report.json']);
    // Outside the worktree there is no worktree glob to declare.
    const outside = classifyVerifierEnvironment(failed("Error: EPERM: operation not permitted, mkdir '/Users/me/other/.cache'"), {
      workspacePath: workspace,
      writeScope: ['src/**'],
    });
    assert.equal(outside.extraWritable, undefined);
    assert.doesNotMatch(outside.detail, /extraWritable/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
