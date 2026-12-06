import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  developerDirOption,
  resolveVerifierDeveloperDir,
  swiftProjectMarkers,
  verifierSwiftStatus,
} from '../../src/verify-developer-dir.mjs';
import { XCODE_LICENSE_RECORD, developerRootOf, macosProfile } from '../../src/sandbox.mjs';

const WINDOWS_SKIP = process.platform === 'win32' && 'Xcode developer directories are macOS paths; not applicable on Windows';

function fakeXcode(base, name = 'Xcode-fake.app', { xctest = true } = {}) {
  const developer = join(base, name, 'Contents', 'Developer');
  mkdirSync(join(developer, 'usr', 'bin'), { recursive: true });
  if (xctest) mkdirSync(join(developer, 'Platforms/MacOSX.platform/Developer/Library/Frameworks/XCTest.framework'), { recursive: true });
  return developer;
}

test('resolveVerifierDeveloperDir accepts an Xcode developer dir outside the repo and grants its bundle', { skip: WINDOWS_SKIP }, () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'offload-devdir-')));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  try {
    const developer = fakeXcode(base);
    const resolved = resolveVerifierDeveloperDir(developer, { repoPath: repo });
    assert.equal(resolved.developerDir, developer);
    assert.equal(resolved.root, join(base, 'Xcode-fake.app'));
    assert.deepEqual(developerDirOption({ verifierDeveloperDir: developer, repoPath: repo }), { developerDir: developer });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('resolveVerifierDeveloperDir refuses anything that is not a developer dir, or sits in the repository', { skip: WINDOWS_SKIP }, () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'offload-devdir-bad-')));
  try {
    const plain = join(base, 'plain');
    mkdirSync(join(plain, 'usr', 'bin'), { recursive: true });
    const noTools = join(base, 'NoTools.app', 'Contents', 'Developer');
    mkdirSync(noTools, { recursive: true });
    const repo = join(base, 'repo');
    const inside = fakeXcode(repo);
    for (const [value, pattern] of [
      ['relative/Xcode.app/Contents/Developer', /absolute path/],
      [join(base, 'missing.app', 'Contents', 'Developer'), /does not exist/],
      [plain, /must be an Xcode developer directory/],
      [noTools, /no usr\/bin toolchain/],
      [inside, /inside, or contain, the repository/],
      [42, /absolute path string/],
    ])
      assert.throws(() => resolveVerifierDeveloperDir(value, { repoPath: repo }), pattern, String(value));
    // A grant re-validated after the path vanished drops rather than widening.
    rmSync(join(repo, 'Xcode-fake.app'), { recursive: true, force: true });
    assert.deepEqual(developerDirOption({ verifierDeveloperDir: inside, repoPath: join(base, 'elsewhere') }), {});
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('developerRootOf is the .app bundle for Xcode and the directory itself for the Command Line Tools', () => {
  assert.equal(developerRootOf('/Applications/Xcode.app/Contents/Developer'), '/Applications/Xcode.app');
  assert.equal(developerRootOf('/Applications/Xcode-beta.app/Contents/Developer/'), '/Applications/Xcode-beta.app');
  assert.equal(developerRootOf('/Library/Developer/CommandLineTools'), '/Library/Developer/CommandLineTools');
  for (const bad of ['/Applications', '/Applications/Xcode.app', '/usr', 'Xcode.app/Contents/Developer'])
    assert.throws(() => developerRootOf(bad), /developerDir/);
});

test('a developer root grants read and exec of the bundle and the license record after the host-config deny, never write', () => {
  const profile = macosProfile({
    repoPath: '/repo',
    gitDir: '/repo/.git',
    tempPath: '/private/tmp/probe',
    developerRoot: '/Applications/Xcode.app',
  });
  assert.ok(profile.includes('(allow file-read* (subpath "/Applications/Xcode.app"))'));
  assert.ok(profile.includes('(allow process-exec (subpath "/Applications/Xcode.app"))'));
  const license = profile.indexOf(`(allow file-read* (literal "${XCODE_LICENSE_RECORD}"))`);
  assert.ok(license > profile.indexOf('(deny file-read* (subpath "/Library/Preferences"))'), 'the license allow follows the deny');
  assert.doesNotMatch(profile, /allow file-write\* \(subpath "\/Applications/);
  const without = macosProfile({ repoPath: '/repo', gitDir: '/repo/.git', tempPath: '/private/tmp/probe' });
  assert.doesNotMatch(without, /Xcode/);
  assert.throws(() => macosProfile({ repoPath: '/repo', tempPath: '/private/tmp/probe', developerRoot: 'Xcode.app' }), /absolute/);
});

test(
  'verifierSwiftStatus: not-applicable without a Swift project, partial with a suggestion, ok once declared',
  { skip: WINDOWS_SKIP },
  () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'offload-swift-status-')));
    const repo = join(base, 'repo');
    mkdirSync(repo);
    try {
      assert.deepEqual(verifierSwiftStatus(repo), { status: 'not-applicable', reason: 'not-a-swift-project' });
      writeFileSync(join(repo, 'Package.swift'), '// swift-tools-version:5.9\n');
      assert.deepEqual(swiftProjectMarkers(repo), ['Package.swift']);
      const developer = fakeXcode(base);
      const select = () => developer;
      const undeclared = verifierSwiftStatus(repo, { execFile: select, list: () => [] });
      assert.equal(undeclared.status, 'partial');
      assert.equal(undeclared.reason, 'developer-dir-undeclared');
      assert.equal(undeclared.suggestedDeveloperDir, developer);
      const declared = verifierSwiftStatus(repo, { developerDir: developer, execFile: select, list: () => [] });
      assert.equal(declared.status, 'ok');
      assert.equal(declared.developerDir, developer);
      const bare = fakeXcode(base, 'Bare.app', { xctest: false });
      assert.equal(
        verifierSwiftStatus(repo, { developerDir: bare, execFile: select, list: () => [] }).reason,
        'developer-dir-without-xctest',
      );
      const clt = verifierSwiftStatus(repo, { execFile: () => '/Library/Developer/CommandLineTools', list: () => [], exists: () => false });
      assert.deepEqual([clt.status, clt.reason], ['missing', 'xctest-unavailable']);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
);
