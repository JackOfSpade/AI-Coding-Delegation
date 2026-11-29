import test from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_CONFIG,
  ConfigError,
  deepMerge,
  defaultConfigPath,
  legacyCommandProfiles,
  loadConfig,
  migrateLegacyCommandProfiles,
  parseJsonFile,
  validateConfig,
  validateRepoConfig,
} from '../../src/config.mjs';
import { cleanup, tempDir } from './helpers.mjs';

test('config merges nested defaults and validates profile references', () => {
  assert.equal(DEFAULT_CONFIG.default, 'sonnet');
  assert.deepEqual(Object.keys(DEFAULT_CONFIG.profiles), ['sonnet', 'opus', 'claude-sonnet', 'claude-opus', 'flash']);
  assert.equal(DEFAULT_CONFIG.providers.anthropic.keyRef, 'keychain:offload-anthropic');
  assert.equal(DEFAULT_CONFIG.providers.anthropic.type, 'anthropic-messages');
  assert.equal(DEFAULT_CONFIG.providers.deepseek.keyRef, 'keychain:offload-deepseek');
  assert.equal(DEFAULT_CONFIG.providers.deepseek.attemptTimeoutMs, 300_000);
  assert.equal(DEFAULT_CONFIG.profiles.sonnet.provider, 'openai');
  assert.equal(DEFAULT_CONFIG.profiles.sonnet.model, 'latest-terra');
  assert.equal(DEFAULT_CONFIG.profiles.sonnet.fallback, 'claude-sonnet');
  assert.equal(DEFAULT_CONFIG.profiles.opus.model, 'latest-sol');
  assert.equal(DEFAULT_CONFIG.profiles.opus.fallback, 'claude-opus');
  assert.equal(DEFAULT_CONFIG.profiles['claude-sonnet'].model, 'latest-sonnet');
  assert.equal(DEFAULT_CONFIG.profiles['claude-sonnet'].fallback, 'flash');
  assert.equal(DEFAULT_CONFIG.profiles['claude-opus'].model, 'latest-opus');
  assert.equal(DEFAULT_CONFIG.profiles['claude-opus'].fallback, 'flash');
  assert.equal(DEFAULT_CONFIG.providers.openai.keyRef, 'keychain:offload-openai');
  assert.equal(DEFAULT_CONFIG.providers.openai.pricing, 'openai-2026-10-26');
  assert.equal(DEFAULT_CONFIG.profiles.flash.model, 'latest-flash');
  const merged = deepMerge(DEFAULT_CONFIG, {
    limits: { maxTurns: 4 },
    providers: { x: { type: 'openai-chat', baseUrl: 'https://x.example.test', keyRef: 'env:X' } },
    profiles: { p: { provider: 'x', model: 'm' } },
    default: 'p',
  });
  assert.equal(merged.limits.timeoutMinutes, 30);
  assert.equal(validateConfig(merged).profiles.p.model, 'm');
  assert.throws(() => validateConfig({ ...merged, default: 'missing' }), /does not exist/);
  assert.throws(() => validateConfig({ ...merged, limits: { maxTurns: 0, timeoutMinutes: 1, maxUsd: 1 } }), ConfigError);
  assert.throws(() => validateConfig({ ...merged, limits: { maxTurns: 1.5, timeoutMinutes: 1, maxUsd: 1 } }), ConfigError);
  assert.throws(() => validateConfig({ ...merged, default: null }), ConfigError);
  assert.throws(
    () => validateConfig({ ...merged, unknown: true }),
    (error) => error.code === 'E_CONFIG_KEY',
  );
  assert.throws(
    () => validateConfig({ ...merged, limits: { ...merged.limits, maxUSd: 1 } }),
    (error) => error.code === 'E_CONFIG_KEY',
  );
  assert.throws(
    () =>
      validateConfig({ ...merged, providers: { ...merged.providers, x: { ...merged.providers.x, baseURL: 'https://typo.example.test' } } }),
    (error) => error.code === 'E_CONFIG_KEY',
  );
  assert.throws(
    () => validateConfig({ ...merged, profiles: { ...merged.profiles, p: { ...merged.profiles.p, modelName: 'typo' } } }),
    (error) => error.code === 'E_CONFIG_KEY',
  );
  assert.throws(
    () =>
      validateConfig({
        ...merged,
        providers: { ...merged.providers, evil: { type: 'openai-chat', baseUrl: 'http://example.test', keyRef: 'env:X' } },
      }),
    (error) => error.code === 'E_CONFIG_PROVIDER',
  );
  assert.equal(
    validateConfig({
      ...merged,
      providers: { ...merged.providers, x: { ...merged.providers.x, attemptTimeoutMs: 45_000 } },
    }).providers.x.attemptTimeoutMs,
    45_000,
  );
  for (const attemptTimeoutMs of [29_999, 600_001, 30_000.5, '300000'])
    assert.throws(
      () => validateConfig({ ...merged, providers: { ...merged.providers, x: { ...merged.providers.x, attemptTimeoutMs } } }),
      ConfigError,
    );
  assert.throws(
    () =>
      validateConfig({
        ...merged,
        providers: {
          ...merged.providers,
          evil: { type: 'openai-chat', baseUrl: 'https://example.test', keyRef: 'keychain:service\tforged' },
        },
      }),
    (error) => error.code === 'E_CONFIG_PROVIDER',
  );
  assert.throws(
    () =>
      validateConfig({
        ...merged,
        providers: {
          ...merged.providers,
          evil: { type: 'openai-chat', baseUrl: 'https://example.test', keyRef: 'file:/private/key\tforged' },
        },
      }),
    (error) => error.code === 'E_CONFIG_PROVIDER',
  );
  const malicious = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.throws(
    () => deepMerge(DEFAULT_CONFIG, malicious),
    (error) => error.code === 'E_CONFIG_KEY',
  );
});
test('missing config receives the documented promo and fallback profiles', () => {
  const dir = tempDir();
  try {
    const result = loadConfig({ configPath: join(dir, 'absent.json') });
    assert.equal(result.config.default, 'sonnet');
    assert.equal(result.config.profiles.sonnet.model, 'latest-terra');
    assert.equal(result.config.profiles.sonnet.fallback, 'claude-sonnet');
    assert.equal(result.config.profiles.flash.model, 'latest-flash');
  } finally {
    cleanup(dir);
  }
});
test('profile references use declared keys while allowing explicit names inherited from Object.prototype', () => {
  for (const name of ['toString', 'valueOf', 'hasOwnProperty']) {
    const config = structuredClone(DEFAULT_CONFIG);
    assert.throws(() => validateConfig({ ...config, default: name }), /Default profile does not exist/);
    config.profiles = { flash: config.profiles.flash };
    config.default = 'flash';
    config.profiles.flash.provider = name;
    assert.throws(() => validateConfig(config), /unknown provider/);
    config.profiles.flash.provider = 'deepseek';
    config.profiles.flash.fallback = name;
    assert.throws(() => validateConfig(config), /fallback must name another profile/);

    config.providers[name] = { ...config.providers.deepseek };
    config.profiles = { [name]: { provider: name, model: config.profiles.flash.model } };
    config.default = name;
    assert.equal(validateConfig(config).default, name);
  }
});
test('dangling configuration symlinks fail instead of silently selecting defaults', (t) => {
  const dir = tempDir();
  try {
    const global = join(dir, 'config.json');
    const policy = join(dir, '.offload.json');
    try {
      symlinkSync(join(dir, 'missing-global.json'), global);
      symlinkSync(join(dir, 'missing-policy.json'), policy);
    } catch (error) {
      if (process.platform === 'win32' && error.code === 'EPERM')
        return t.skip('Windows symlink creation requires Developer Mode or elevation');
      throw error;
    }
    assert.throws(() => loadConfig({ configPath: global }), { code: 'ENOENT' });
    assert.throws(() => loadConfig({ configPath: join(dir, 'absent.json'), repoPath: dir }), /regular in-repository file/);
  } finally {
    cleanup(dir);
  }
});
test('config parser rejects an oversized file before JSON parsing', () => {
  const dir = tempDir();
  const file = join(dir, 'large.json');
  try {
    writeFileSync(file, ' '.repeat(1024 * 1024 + 1));
    assert.throws(
      () => loadConfig({ configPath: file }),
      (error) => error.code === 'E_CONFIG_SIZE',
    );
  } finally {
    cleanup(dir);
  }
});
test('config path honors XDG everywhere and APPDATA on Windows', () => {
  assert.equal(defaultConfigPath({ XDG_CONFIG_HOME: '/portable/config' }, '/home/a', 'linux'), '/portable/config/offload/config.json');
  assert.equal(
    defaultConfigPath({ APPDATA: 'C:\\Users\\A\\AppData\\Roaming' }, 'C:\\Users\\A', 'win32'),
    'C:\\Users\\A\\AppData\\Roaming\\offload\\config.json',
  );
  assert.equal(defaultConfigPath({}, 'C:\\Users\\A', 'win32'), 'C:\\Users\\A\\AppData\\Roaming\\offload\\config.json');
  assert.equal(defaultConfigPath({ XDG_CONFIG_HOME: 'D:\\portable' }, 'C:\\Users\\A', 'win32'), 'D:\\portable\\offload\\config.json');
});
test('loadConfig reads optional repo settings and honors disabled', () => {
  const dir = tempDir();
  try {
    const configPath = join(dir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        providers: { x: { type: 'openai-chat', baseUrl: 'https://x', keyRef: 'env:X' } },
        profiles: { p: { provider: 'x', model: 'x' } },
        default: 'p',
      }),
    );
    writeFileSync(join(dir, '.offload.json'), JSON.stringify({ disabled: true, denyRead: ['secrets/**'] }));
    const result = loadConfig({ configPath, repoPath: dir });
    assert.equal(result.disabled, true);
    assert.deepEqual(result.repoConfig.denyRead, ['secrets/**']);
  } finally {
    cleanup(dir);
  }
});
test('repo config is intentionally narrow', () => {
  assert.throws(() => validateRepoConfig({ providers: {} }), /Unknown/);
  assert.throws(() => validateRepoConfig({ extraWritable: ['build/**'] }), /Unknown repository config key: extraWritable/);
  assert.throws(() => validateRepoConfig({ disabled: 'yes' }), ConfigError);
});
test('repo config accepts a valid testOutput and rejects every malformed template with E_REPO_CONFIG', () => {
  const valid = { failureLine: 'FAIL {file} :: {name}:', summaryLine: '[TEST RUNNER] {passed} passed, {failed} failed' };
  assert.equal(validateRepoConfig({ testOutput: valid }).testOutput, valid);
  assert.doesNotThrow(() =>
    validateRepoConfig({ testOutput: { failureLine: 'FAIL {name}', summaryLine: 'ran {failed} bad {passed} ok' } }),
  );
  const rejected = (testOutput, label) =>
    assert.throws(
      () => validateRepoConfig({ testOutput }),
      (error) => error instanceof ConfigError && error.code === 'E_REPO_CONFIG',
      label,
    );
  const summaryLine = valid.summaryLine;
  const failureLine = valid.failureLine;
  rejected({ failureLine: 'FAIL {file}', summaryLine }, 'failureLine without {name}');
  rejected({ failureLine: 'FAIL {name} {name}', summaryLine }, '{name} twice');
  rejected({ failureLine: 'FAIL {file} {file} {name}', summaryLine }, '{file} twice');
  rejected({ failureLine: 'FAIL {name} at {line}', summaryLine }, 'unknown placeholder');
  rejected({ failureLine: '{name} failed', summaryLine }, 'leading placeholder');
  rejected({ failureLine: 'FAIL {file}{name}', summaryLine }, 'adjacent placeholders');
  rejected({ failureLine: 'FAIL {name}\nmore', summaryLine }, 'newline');
  rejected({ failureLine: `FAIL {name}${'x'.repeat(201 - 'FAIL {name}'.length)}`, summaryLine }, '201 characters');
  rejected({ failureLine, summaryLine, extra: 'x' }, 'extra key');
  rejected('FAIL {name}', 'string testOutput');
  rejected(null, 'null testOutput');
  rejected([], 'array testOutput');
  rejected({ failureLine, summaryLine: '[TEST RUNNER] {passed} passed' }, 'summaryLine without {failed}');
  // The 200 character boundary itself is accepted.
  assert.doesNotThrow(() =>
    validateRepoConfig({ testOutput: { failureLine: `FAIL {name}${'x'.repeat(200 - 'FAIL {name}'.length)}`, summaryLine } }),
  );
});
test(
  'repository config cannot be a symlink to host policy',
  { skip: process.platform === 'win32' && 'Windows symlink creation requires Developer Mode or elevation' },
  () => {
    const dir = tempDir(),
      outside = tempDir();
    try {
      writeFileSync(join(outside, 'policy.json'), JSON.stringify({ disabled: true }));
      symlinkSync(join(outside, 'policy.json'), join(dir, '.offload.json'));
      assert.throws(() => loadConfig({ configPath: join(dir, 'missing.json'), repoPath: dir }), /regular in-repository file/);
    } finally {
      cleanup(dir);
      cleanup(outside);
    }
  },
);
test(
  'repository policy read rejects a deterministic regular-file to symlink swap',
  { skip: process.platform === 'win32' && 'Windows symlink creation requires Developer Mode or elevation' },
  () => {
    const dir = tempDir(),
      outside = tempDir(),
      file = join(dir, '.offload.json');
    try {
      writeFileSync(file, '{"disabled":false}');
      writeFileSync(join(outside, 'policy.json'), '{"disabled":true}');
      let swapped = false;
      const fs = {
        constants: nodeFs.constants,
        lstatSync: nodeFs.lstatSync,
        fstatSync: nodeFs.fstatSync,
        readSync: nodeFs.readSync,
        closeSync: nodeFs.closeSync,
        openSync(path, flags) {
          if (!swapped) {
            swapped = true;
            nodeFs.rmSync(path);
            nodeFs.symlinkSync(join(outside, 'policy.json'), path);
          }
          return nodeFs.openSync(path, flags);
        },
      };
      // Simulate Windows' identity-check fallback even on a POSIX test host;
      // it must reject the opened symlink target without O_NOFOLLOW.
      assert.throws(
        () => parseJsonFile(file, 'repository config', { rejectSymlink: true, platform: 'win32', fs }),
        (error) => error.code === 'E_CONFIG_FILE',
      );
    } finally {
      cleanup(dir);
      cleanup(outside);
    }
  },
);
test('config parser rejects a same-inode same-size rewrite detected only by nanosecond metadata', () => {
  const content = '{"disabled":false}';
  const metadata = (overrides) => ({
    dev: 1n,
    ino: 2n,
    mode: 0o100600n,
    size: BigInt(Buffer.byteLength(content)),
    mtimeNs: 4_000_000_001n,
    ctimeNs: 4_000_000_001n,
    isFile: () => true,
    isSymbolicLink: () => false,
    ...overrides,
  });
  const before = metadata();
  const after = metadata({ mtimeNs: before.mtimeNs + 1n, ctimeNs: before.ctimeNs + 1n });
  let fstats = 0;
  const fs = {
    constants: nodeFs.constants,
    lstatSync: () => before,
    openSync: () => 7,
    fstatSync: () => (++fstats === 1 ? before : after),
    readSync: (_fd, bytes, offset, length) => {
      Buffer.from(content).copy(bytes, offset, 0, length);
      return length;
    },
    closeSync: () => {},
  };
  assert.throws(
    () => parseJsonFile('/private/offload-config-race.json', 'repository config', { rejectSymlink: true, fs }),
    (error) => error.code === 'E_CONFIG_FILE',
  );
});
test(
  'an explicitly selected user config may remain a symlink',
  { skip: process.platform === 'win32' && 'Windows symlink creation requires Developer Mode or elevation' },
  () => {
    const dir = tempDir(),
      outside = tempDir();
    try {
      const target = join(outside, 'config.json'),
        link = join(dir, 'config.json');
      writeFileSync(target, '{"limits":{"maxTurns":3}}');
      symlinkSync(target, link);
      assert.equal(loadConfig({ configPath: link }).config.limits.maxTurns, 3);
    } finally {
      cleanup(dir);
      cleanup(outside);
    }
  },
);

test('verifier.interpreterRoots is an optional bounded allowlist of absolute directories', async () => {
  const withRoots = (interpreterRoots) => deepMerge(DEFAULT_CONFIG, { verifier: { interpreterRoots } });
  assert.equal(validateConfig(structuredClone(DEFAULT_CONFIG)).verifier, undefined, 'absent by default: no restriction');
  assert.deepEqual(validateConfig(withRoots(['/Users/me/.venvs', '/opt/py'])).verifier.interpreterRoots, ['/Users/me/.venvs', '/opt/py']);
  assert.deepEqual(validateConfig(withRoots([])).verifier.interpreterRoots, [], 'empty is the shipped example and means unrestricted');
  assert.deepEqual(validateConfig(deepMerge(DEFAULT_CONFIG, { verifier: {} })).verifier, {});
  for (const bad of [
    ['relative'],
    ['/a/../b'],
    ['/a\\..\\b'],
    [''],
    [3],
    ['/a\nb'],
    'not-an-array',
    Array.from({ length: 33 }, (_, index) => `/r${index}`),
  ])
    assert.throws(
      () => validateConfig(withRoots(bad)),
      (error) => error.code === 'E_CONFIG_VERIFIER',
      JSON.stringify(bad).slice(0, 40),
    );
  assert.throws(() => validateConfig(deepMerge(DEFAULT_CONFIG, { verifier: { interpreters: [] } })), /unknown key/);
  assert.throws(() => validateConfig(deepMerge(DEFAULT_CONFIG, { verifier: [] })), /Config\.verifier must be an object/);
  // The shipped example config stays valid.
  const { readFile } = await import('node:fs/promises');
  const example = JSON.parse(await readFile(new URL('../../config.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(example.verifier, { interpreterRoots: [] });
  assert.doesNotThrow(() => validateConfig(deepMerge(DEFAULT_CONFIG, example)));
});

test('verifier duration thresholds are optional bounded numbers', () => {
  const withVerifier = (verifier) => deepMerge(DEFAULT_CONFIG, { verifier });
  assert.deepEqual(validateConfig(withVerifier({ minDurationFraction: 0.1, expectedMsPerKiB: 40 })).verifier, {
    minDurationFraction: 0.1,
    expectedMsPerKiB: 40,
  });
  assert.equal(validateConfig(withVerifier({ minDurationFraction: 0 })).verifier.minDurationFraction, 0, '0 turns the warning off');
  for (const bad of [
    { minDurationFraction: 1.5 },
    { minDurationFraction: -0.1 },
    { minDurationFraction: '0.2' },
    { expectedMsPerKiB: 1e6 },
  ])
    assert.throws(() => validateConfig(withVerifier(bad)), /verifier\.(?:minDurationFraction|expectedMsPerKiB)/, JSON.stringify(bad));
});

test('profile fallback chains reject cycles and more than four routes', () => {
  const base = structuredClone(DEFAULT_CONFIG);
  validateConfig(base);
  assert.throws(
    () => validateConfig({ ...base, profiles: { ...base.profiles, flash: { ...base.profiles.flash, fallback: 'sonnet' } } }),
    /cycle/,
  );
  const long = structuredClone(base);
  long.profiles.flash.fallback = 'claude-opus';
  long.profiles['claude-opus'].fallback = 'claude-sonnet';
  long.profiles['claude-sonnet'].fallback = 'opus';
  long.profiles.opus.fallback = 'sonnet';
  delete long.profiles.sonnet.fallback;
  assert.throws(() => validateConfig(long), /exceeds 4 routes|cycle/);
  // opus -> claude-opus -> claude-sonnet -> flash: four routes are allowed,
  // e.g. two Anthropic keys between the OpenAI primary and Flash.
  const four = structuredClone(base);
  four.profiles['claude-opus'].fallback = 'claude-sonnet';
  validateConfig(four);
  const twoKeys = structuredClone(base);
  twoKeys.providers.anthropic2 = { ...twoKeys.providers.anthropic, keyRef: 'keychain:offload-anthropic2' };
  twoKeys.profiles['claude-sonnet-2'] = { provider: 'anthropic2', model: 'latest-sonnet', fallback: 'flash' };
  twoKeys.profiles['claude-sonnet'].fallback = 'claude-sonnet-2';
  validateConfig(twoKeys);
  // opus -> claude-opus -> claude-sonnet -> claude-sonnet-2 -> flash: five.
  const five = structuredClone(twoKeys);
  five.profiles['claude-opus'].fallback = 'claude-sonnet';
  assert.throws(() => validateConfig(five), /exceeds 4 routes/);
});

// Command profiles as the a548949 (Claude -> Flash) and d5c7358 (Claude -> GPT
// -> Flash) example configs shipped them.
const CLAUDE_FLASH_EXAMPLE = {
  sonnet: { provider: 'anthropic', model: 'latest-sonnet', fallback: 'flash' },
  opus: { provider: 'anthropic', model: 'latest-opus', fallback: 'flash' },
  flash: { provider: 'deepseek', model: 'latest-flash' },
};
const CLAUDE_GPT_FLASH_EXAMPLE = {
  sonnet: { provider: 'anthropic', model: 'latest-sonnet', fallback: 'terra' },
  opus: { provider: 'anthropic', model: 'latest-opus', fallback: 'sol' },
  terra: { provider: 'openai', model: 'latest-terra', fallback: 'flash' },
  sol: { provider: 'openai', model: 'latest-sol', fallback: 'flash' },
  flash: { provider: 'deepseek', model: 'latest-flash' },
};
test('legacy Claude-first example profiles migrate to the OpenAI -> Claude -> Flash chain', () => {
  for (const profiles of [CLAUDE_FLASH_EXAMPLE, CLAUDE_GPT_FLASH_EXAMPLE]) {
    const user = { providers: {}, profiles: structuredClone(profiles), default: 'sonnet' };
    assert.deepEqual(legacyCommandProfiles(user.profiles), ['sonnet', 'opus']);
    const before = structuredClone(user);
    const { config, migrated, blocked } = migrateLegacyCommandProfiles(user);
    assert.deepEqual(user, before, 'the input is not mutated');
    assert.deepEqual(migrated, ['sonnet', 'opus']);
    assert.deepEqual(blocked, []);
    for (const name of ['sonnet', 'opus', 'claude-sonnet', 'claude-opus'])
      assert.deepEqual(config.profiles[name], DEFAULT_CONFIG.profiles[name]);
    assert.equal(config.default, 'sonnet');
    const merged = validateConfig(deepMerge(DEFAULT_CONFIG, config));
    assert.deepEqual(legacyCommandProfiles(merged.profiles), []);
    assert.deepEqual(migrateLegacyCommandProfiles(config).migrated, [], 'migration is idempotent');
  }
  // Merged over the defaults, a copied example still reads as legacy.
  assert.deepEqual(legacyCommandProfiles(deepMerge(DEFAULT_CONFIG, { profiles: CLAUDE_GPT_FLASH_EXAMPLE }).profiles), ['sonnet', 'opus']);
  assert.deepEqual(legacyCommandProfiles(DEFAULT_CONFIG.profiles), []);
});
test('only exact shipped shapes migrate; customized chains and Claude-name conflicts are left alone', () => {
  const custom = (mutate) => {
    const profiles = structuredClone(CLAUDE_GPT_FLASH_EXAMPLE);
    mutate(profiles);
    return { profiles };
  };
  for (const mutate of [
    (p) => (p.sonnet.effort = 'high'),
    (p) => (p.terra.fallback = undefined),
    (p) => (p.terra.model = 'gpt-6.1-terra'),
    (p) => (p.sonnet.model = 'claude-sonnet-5-5'),
  ])
    assert.deepEqual(migrateLegacyCommandProfiles(custom(mutate)).migrated.includes('sonnet'), false);
  const conflict = custom((p) => (p['claude-sonnet'] = { provider: 'anthropic', model: 'latest-opus' }));
  const result = migrateLegacyCommandProfiles(conflict);
  assert.deepEqual(result.migrated, ['opus']);
  assert.deepEqual(result.blocked, ['sonnet']);
  assert.deepEqual(result.config.profiles.sonnet, CLAUDE_GPT_FLASH_EXAMPLE.sonnet);
  assert.deepEqual(result.config.profiles['claude-sonnet'], conflict.profiles['claude-sonnet']);
  assert.deepEqual(migrateLegacyCommandProfiles({}).migrated, []);
});

test('limits.creditCooldownMinutes is optional, 0 to 1440 minutes', () => {
  const base = structuredClone(DEFAULT_CONFIG);
  assert.equal(validateConfig(base).limits.creditCooldownMinutes, undefined);
  for (const minutes of [0, 30, 1440])
    assert.equal(
      validateConfig({ ...base, limits: { ...base.limits, creditCooldownMinutes: minutes } }).limits.creditCooldownMinutes,
      minutes,
    );
  for (const minutes of [-1, 1441, '30', Number.NaN])
    assert.throws(() => validateConfig({ ...base, limits: { ...base.limits, creditCooldownMinutes: minutes } }), /creditCooldownMinutes/);
});

test('verifier.allowLoopback is an optional boolean', () => {
  const withVerifier = (verifier) => deepMerge(DEFAULT_CONFIG, { verifier });
  assert.equal(validateConfig(withVerifier({ allowLoopback: true })).verifier.allowLoopback, true);
  assert.equal(validateConfig(withVerifier({})).verifier.allowLoopback, undefined);
  assert.throws(() => validateConfig(withVerifier({ allowLoopback: 'yes' })), /verifier\.allowLoopback must be boolean/);
});
