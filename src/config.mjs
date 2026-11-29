import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { MAX_PROVIDER_ROUTES, isSupportedProviderType, modelPolicyViolation } from './model-policy.mjs';
import { plainObject } from './plain-object.mjs';
import { sameStatFields } from './stat-identity.mjs';

export const DEFAULT_CONFIG = Object.freeze({
  providers: {
    anthropic: {
      type: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      keyRef: 'keychain:offload-anthropic',
      pricing: 'anthropic-2026-10-19',
      attemptTimeoutMs: 300_000,
    },
    deepseek: {
      type: 'openai-chat',
      baseUrl: 'https://api.deepseek.com',
      keyRef: 'keychain:offload-deepseek',
      pricing: 'deepseek-2026-10-01',
      attemptTimeoutMs: 300_000,
    },
    openai: {
      type: 'openai-chat',
      baseUrl: 'https://api.openai.com/v1',
      keyRef: 'keychain:offload-openai',
      pricing: 'openai-2026-10-26',
      attemptTimeoutMs: 300_000,
    },
  },
  profiles: {
    // Command profiles try OpenAI first, then Claude, then DeepSeek Flash.
    sonnet: { provider: 'openai', model: 'latest-terra', fallback: 'claude-sonnet' },
    opus: { provider: 'openai', model: 'latest-sol', fallback: 'claude-opus' },
    'claude-sonnet': { provider: 'anthropic', model: 'latest-sonnet', fallback: 'flash' },
    'claude-opus': { provider: 'anthropic', model: 'latest-opus', fallback: 'flash' },
    flash: { provider: 'deepseek', model: 'latest-flash' },
  },
  default: 'sonnet',
  limits: { maxTurns: 80, timeoutMinutes: 30, maxUsd: 2 },
});
/**
 * Whether the effective config still routes a command Claude first, and
 * whether `node install.mjs` can fix it. The installer rewrites only a plain,
 * singly linked, writable config whose Claude profile names are free.
 */
export function legacyRoutingStatus({ profiles, configPath, fs = defaultFs }) {
  const { migrated, blocked } = migrateLegacyCommandProfiles({ profiles });
  const legacy = [...migrated, ...blocked];
  if (!legacy.length) return undefined;
  let reason = blocked.length ? 'conflict' : undefined;
  try {
    const stat = configPath ? fs.lstatSync(configPath) : undefined;
    if (stat?.isSymbolicLink()) reason = 'symlink';
    else if (stat?.nlink > 1) reason = 'hardlink';
    else if (stat && !(stat.mode & 0o200)) reason = 'readonly';
  } catch {
    // A missing file means the defaults apply, which are never legacy.
  }
  return { profiles: legacy, fix: reason ? 'manual' : 'install', ...(reason ? { reason } : {}) };
}
const MAX_CONFIG_BYTES = 1024 * 1024;
// Command profiles exactly as earlier releases shipped them in
// config.example.json. A config copied from those still routes Claude first,
// so the installer rewrites these (and only these) to the current chain.
const LEGACY_COMMAND_PROFILES = {
  sonnet: {
    claude: 'claude-sonnet',
    shapes: [
      { profile: { provider: 'anthropic', model: 'latest-sonnet', fallback: 'flash' } },
      {
        profile: { provider: 'anthropic', model: 'latest-sonnet', fallback: 'terra' },
        via: { terra: { provider: 'openai', model: 'latest-terra', fallback: 'flash' } },
      },
    ],
  },
  opus: {
    claude: 'claude-opus',
    shapes: [
      { profile: { provider: 'anthropic', model: 'latest-opus', fallback: 'flash' } },
      {
        profile: { provider: 'anthropic', model: 'latest-opus', fallback: 'sol' },
        via: { sol: { provider: 'openai', model: 'latest-sol', fallback: 'flash' } },
      },
    ],
  },
};

/** Command profile names whose chain is still a shipped Claude-first example. */
export function legacyCommandProfiles(profiles) {
  if (!plainObject(profiles)) return [];
  return Object.entries(LEGACY_COMMAND_PROFILES)
    .filter(([name, { shapes }]) =>
      shapes.some(
        ({ profile, via = {} }) =>
          isDeepStrictEqual(profiles[name], profile) &&
          Object.entries(via).every(([other, shape]) => isDeepStrictEqual(profiles[other], shape)),
      ),
    )
    .map(([name]) => name);
}

/**
 * Rewrite legacy command profiles in a user config to the current OpenAI ->
 * Claude -> Flash chain. A profile is left alone (and reported as blocked) when
 * the user already defines its Claude profile name differently.
 */
export function migrateLegacyCommandProfiles(user) {
  const legacy = legacyCommandProfiles(user?.profiles);
  const migrated = [],
    blocked = [];
  if (!legacy.length) return { config: user, migrated, blocked };
  const profiles = { ...user.profiles };
  for (const name of legacy) {
    const claude = LEGACY_COMMAND_PROFILES[name].claude;
    if (profiles[claude] !== undefined && !isDeepStrictEqual(profiles[claude], DEFAULT_CONFIG.profiles[claude])) {
      blocked.push(name);
      continue;
    }
    profiles[name] = { ...DEFAULT_CONFIG.profiles[name] };
    profiles[claude] = { ...DEFAULT_CONFIG.profiles[claude] };
    migrated.push(name);
  }
  return { config: migrated.length ? { ...user, profiles } : user, migrated, blocked };
}
const MAX_PROVIDERS = 64;
const MAX_PROFILES = 128;
const MAX_NAME = 128;
const MAX_PATH_TEXT = 4096;
const MAX_INTERPRETER_ROOTS = 32;
const BIGINT_STAT_OPTIONS = Object.freeze({ bigint: true });

export class ConfigError extends Error {
  constructor(message, code = 'E_CONFIG') {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
  }
}

/**
 * Select the native per-user configuration location.  XDG_CONFIG_HOME wins on
 * every host so CI and portable setups remain predictable.  Windows otherwise
 * follows APPDATA rather than creating a Unix-style .config directory.
 * `platform` is injectable to make the host-specific contract testable.
 */
export function defaultConfigPath(env = process.env, home = homedir(), platform = process.platform) {
  if (platform === 'win32') {
    const path = win32;
    if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, 'offload', 'config.json');
    const base = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(base, 'offload', 'config.json');
  }
  // `platform` is injectable, so never let the host separator leak into a
  // request for a POSIX location while tests/tools are running on Windows.
  if (env.XDG_CONFIG_HOME) return posix.join(env.XDG_CONFIG_HOME, 'offload', 'config.json');
  return posix.join(home, '.config', 'offload', 'config.json');
}

export function deepMerge(base, override) {
  if (override === undefined) return structuredClone(base);
  if (!plainObject(base) || !plainObject(override)) return structuredClone(override);
  assertSafeKeys(override);
  const result = structuredClone(base);
  for (const [key, value] of Object.entries(override)) {
    result[key] = plainObject(value) && plainObject(result[key]) ? deepMerge(result[key], value) : structuredClone(value);
  }
  return result;
}

/**
 * Read JSON through one checked descriptor. `rejectSymlink` is used for the
 * repository policy, which must never be redirected outside the checkout.
 * User-selected global config may remain a symlink, but still gets the same
 * descriptor/size race protection.
 */
export function parseJsonFile(filePath, label = 'config', { rejectSymlink = false, platform = process.platform, fs = defaultFs } = {}) {
  let fd;
  try {
    // Bigint Stats preserve nanosecond mtime/ctime.  A same-inode,
    // same-length in-place rewrite can otherwise evade the usual dev/ino/size
    // comparison on filesystems whose millisecond timestamps are rounded.
    const before = fs.lstatSync(filePath, BIGINT_STAT_OPTIONS);
    if ((!before.isFile() && !before.isSymbolicLink()) || (rejectSymlink && before.isSymbolicLink()))
      throw new ConfigError(`${label} must be a regular file`, 'E_CONFIG_FILE');
    // O_NOFOLLOW closes the final-component swap on POSIX. Windows has no
    // portable equivalent, so its fallback compares lstat/fstat identity.
    const noFollow = rejectSymlink && platform !== 'win32' ? fs.constants.O_NOFOLLOW || 0 : 0;
    const nonBlocking = platform === 'win32' ? 0 : fs.constants.O_NONBLOCK || 0;
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow | nonBlocking);
    const opened = fs.fstatSync(fd, BIGINT_STAT_OPTIONS);
    const size = checkedConfigSize(opened.size);
    if (!opened.isFile() || size === undefined || size > MAX_CONFIG_BYTES || (rejectSymlink && !sameConfigMetadata(before, opened))) {
      throw new ConfigError(
        size !== undefined && size > MAX_CONFIG_BYTES
          ? `${label} exceeds ${MAX_CONFIG_BYTES} byte limit`
          : `${label} changed while opening`,
        size !== undefined && size > MAX_CONFIG_BYTES ? 'E_CONFIG_SIZE' : 'E_CONFIG_FILE',
      );
    }
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new ConfigError(`${label} changed while reading`, 'E_CONFIG_FILE');
      offset += count;
    }
    const after = fs.fstatSync(fd, BIGINT_STAT_OPTIONS);
    if (!after.isFile() || !sameConfigMetadata(opened, after)) throw new ConfigError(`${label} changed while reading`, 'E_CONFIG_FILE');
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new ConfigError(`Invalid UTF-8 in ${label}: ${filePath}`, 'E_CONFIG_JSON');
    }
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw new ConfigError(`Invalid JSON in ${label}: ${filePath}`, 'E_CONFIG_JSON');
    if (rejectSymlink && ['ELOOP', 'EMLINK'].includes(error?.code))
      throw new ConfigError(`${label} must be a regular file`, 'E_CONFIG_FILE');
    throw error;
  } finally {
    if (fd !== undefined)
      try {
        fs.closeSync(fd);
      } catch {}
  }
}

export function validateConfig(config) {
  if (!plainObject(config)) throw new ConfigError('Config must be a JSON object');
  assertSafeKeys(config);
  assertAllowedKeys(config, ['providers', 'profiles', 'default', 'limits', 'verifier', 'complete'], 'Config');
  for (const key of ['providers', 'profiles']) if (!plainObject(config[key])) throw new ConfigError(`Config.${key} must be an object`);
  assertSafeKeys(config.providers);
  assertSafeKeys(config.profiles);
  if (Object.keys(config.providers).length > MAX_PROVIDERS || Object.keys(config.profiles).length > MAX_PROFILES)
    throw new ConfigError('Config has too many providers or profiles', 'E_CONFIG_LIMIT');
  if (!boundedText(config.default, MAX_NAME)) throw new ConfigError('Config.default must be a non-empty profile name');
  if (!Object.hasOwn(config.profiles, config.default)) throw new ConfigError(`Default profile does not exist: ${config.default}`);
  if (!plainObject(config.limits)) throw new ConfigError('Config.limits must be an object');
  assertSafeKeys(config.limits);
  assertAllowedKeys(config.limits, ['maxTurns', 'timeoutMinutes', 'maxUsd', 'creditCooldownMinutes'], 'Config.limits');
  numeric(config.limits.maxTurns, 'limits.maxTurns', 1, 1000, true);
  numeric(config.limits.timeoutMinutes, 'limits.timeoutMinutes', 1, 1440);
  numeric(config.limits.maxUsd, 'limits.maxUsd', 0, 10000);
  // How long later starts skip a route after its explicit credit exhaustion; 0 disables.
  if (config.limits.creditCooldownMinutes !== undefined)
    numeric(config.limits.creditCooldownMinutes, 'limits.creditCooldownMinutes', 0, 1440);
  if (config.verifier !== undefined) {
    if (!plainObject(config.verifier)) throw new ConfigError('Config.verifier must be an object');
    assertSafeKeys(config.verifier);
    assertAllowedKeys(config.verifier, ['interpreterRoots', 'minDurationFraction', 'expectedMsPerKiB', 'allowLoopback'], 'Config.verifier');
    // A verifier run under this share of its expected duration is reported as
    // suspiciously fast (0 turns the warning off). The expected duration is a
    // recent passing run of the same command, the untouched-snapshot run, or,
    // for the baseline-diff environment-dominated check, expectedMsPerKiB per
    // KiB of the files the testCommand names.
    if (config.verifier.minDurationFraction !== undefined)
      numeric(config.verifier.minDurationFraction, 'verifier.minDurationFraction', 0, 1);
    if (config.verifier.expectedMsPerKiB !== undefined) numeric(config.verifier.expectedMsPerKiB, 'verifier.expectedMsPerKiB', 0, 100_000);
    // Opt-in: let sandboxed verifier runs bind and connect on the loopback
    // interface only (never any other network), for suites with local HTTP tests.
    if (config.verifier.allowLoopback !== undefined && typeof config.verifier.allowLoopback !== 'boolean')
      throw new ConfigError('verifier.allowLoopback must be boolean');
    const roots = config.verifier.interpreterRoots;
    // An allowlist of directories a caller may declare as `verifierInterpreter`
    // (a virtualenv or interpreter the sandbox may then read and execute). Empty
    // or absent means no restriction beyond the built-in protections.
    if (
      roots !== undefined &&
      (!Array.isArray(roots) ||
        roots.length > MAX_INTERPRETER_ROOTS ||
        roots.some(
          (root) =>
            !boundedText(root, MAX_PATH_TEXT) || !isAbsolute(root) || /[\x00-\x1f\x7f]/.test(root) || root.split(/[\\/]/).includes('..'),
        ))
    )
      throw new ConfigError(
        `Config.verifier.interpreterRoots must be at most ${MAX_INTERPRETER_ROOTS} absolute paths without ".." segments`,
        'E_CONFIG_VERIFIER',
      );
  }
  if (config.complete !== undefined) {
    // `offload complete`: the DeepSeek provider it calls and optional per-caller daily USD caps.
    if (!plainObject(config.complete)) throw new ConfigError('Config.complete must be an object', 'E_CONFIG_COMPLETE');
    assertSafeKeys(config.complete);
    assertAllowedKeys(config.complete, ['provider', 'dailyUsdByCaller'], 'Config.complete');
    if (config.complete.provider !== undefined && !boundedText(config.complete.provider, MAX_NAME))
      throw new ConfigError('Config.complete.provider must be a provider name', 'E_CONFIG_COMPLETE');
    const caps = config.complete.dailyUsdByCaller;
    if (caps !== undefined) {
      if (!plainObject(caps) || Object.keys(caps).length > 64)
        throw new ConfigError('Config.complete.dailyUsdByCaller must be an object of at most 64 callers', 'E_CONFIG_COMPLETE');
      assertSafeKeys(caps);
      for (const [caller, usd] of Object.entries(caps)) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(caller))
          throw new ConfigError(`Config.complete.dailyUsdByCaller has an invalid caller name`, 'E_CONFIG_COMPLETE');
        numeric(usd, `complete.dailyUsdByCaller.${caller}`, 0, 10000);
      }
    }
  }
  for (const [name, provider] of Object.entries(config.providers)) {
    if (
      !boundedText(name, MAX_NAME) ||
      !plainObject(provider) ||
      typeof provider.type !== 'string' ||
      typeof provider.baseUrl !== 'string' ||
      typeof provider.keyRef !== 'string'
    ) {
      throw new ConfigError(`Provider ${name} requires type, baseUrl, and keyRef`);
    }
    assertSafeKeys(provider);
    assertAllowedKeys(provider, ['type', 'baseUrl', 'keyRef', 'pricing', 'pricingFile', 'attemptTimeoutMs'], `Provider ${name}`);
    if (!isSupportedProviderType(provider.type) || !safeProviderUrl(provider.baseUrl) || !safeKeyRef(provider.keyRef))
      throw new ConfigError(`Provider ${name} has invalid connection settings`, 'E_CONFIG_PROVIDER');
    if (provider.pricing !== undefined && !boundedText(provider.pricing, MAX_NAME))
      throw new ConfigError(`Provider ${name}.pricing must be a bounded string`, 'E_CONFIG_PROVIDER');
    if (provider.pricingFile !== undefined && !boundedText(provider.pricingFile, MAX_PATH_TEXT))
      throw new ConfigError(`Provider ${name}.pricingFile must be a bounded path string`, 'E_CONFIG_PROVIDER');
    if (provider.attemptTimeoutMs !== undefined)
      numeric(provider.attemptTimeoutMs, `providers.${name}.attemptTimeoutMs`, 30_000, 600_000, true);
  }
  for (const [name, profile] of Object.entries(config.profiles)) {
    if (
      !boundedText(name, MAX_NAME) ||
      !plainObject(profile) ||
      !boundedText(profile.provider, MAX_NAME) ||
      !boundedText(profile.model, MAX_NAME)
    )
      throw new ConfigError(`Profile ${name} requires provider and model`);
    assertSafeKeys(profile);
    assertAllowedKeys(profile, ['provider', 'model', 'effort', 'fallback'], `Profile ${name}`);
    if (!Object.hasOwn(config.providers, profile.provider))
      throw new ConfigError(`Profile ${name} refers to unknown provider: ${profile.provider}`);
    if (profile.effort !== undefined && !['normal', 'high'].includes(profile.effort))
      throw new ConfigError(`Profile ${name}.effort must be normal or high`);
    if (profile.fallback !== undefined) {
      if (!boundedText(profile.fallback, MAX_NAME) || !Object.hasOwn(config.profiles, profile.fallback) || profile.fallback === name)
        throw new ConfigError(`Profile ${name}.fallback must name another profile`, 'E_CONFIG_PROFILE');
    }
    const chain = [name];
    for (let next = profile.fallback; next !== undefined; next = config.profiles[next]?.fallback) {
      if (chain.includes(next)) throw new ConfigError(`Profile ${name} has a fallback cycle`, 'E_CONFIG_PROFILE');
      chain.push(next);
    }
    if (chain.length > MAX_PROVIDER_ROUTES)
      throw new ConfigError(`Profile ${name} fallback chain exceeds ${MAX_PROVIDER_ROUTES} routes`, 'E_CONFIG_PROFILE');
    const violation = modelPolicyViolation({
      type: config.providers[profile.provider].type,
      baseUrl: config.providers[profile.provider].baseUrl,
      model: profile.model,
      allowSelector: true,
    });
    if (violation) throw new ConfigError(`Profile ${name}: ${violation}`, 'E_CONFIG_MODEL_POLICY');
  }
  return config;
}

const TEST_OUTPUT_PLACEHOLDERS = ['{name}', '{file}', '{passed}', '{failed}'];

/**
 * Check one `testOutput` template: literal text with placeholders. `required`
 * placeholders appear exactly once, `optional` ones at most once, any other
 * `{` is refused; the template starts with a literal and no two placeholders
 * touch, so every capture has a delimiter and the matcher stays linear.
 */
function validateTestOutputTemplate(value, label, { required, optional = [] }) {
  const fail = (message) => {
    throw new ConfigError(`Repository config.testOutput.${label} ${message}`, 'E_REPO_CONFIG');
  };
  if (typeof value !== 'string' || value.length < 1 || value.length > 200 || /[\0\r\n]/.test(value))
    fail('must be a string of 1-200 characters without NUL or line breaks');
  const counts = new Map();
  let literal = false;
  for (let i = 0; i < value.length;) {
    if (value[i] === '{') {
      const known = TEST_OUTPUT_PLACEHOLDERS.find((placeholder) => value.startsWith(placeholder, i));
      if (!known || (!required.includes(known) && !optional.includes(known))) fail(`has an unsupported placeholder at position ${i}`);
      if (!literal) fail(i === 0 ? 'must start with literal text, not a placeholder' : 'must not have two placeholders next to each other');
      counts.set(known, (counts.get(known) ?? 0) + 1);
      literal = false;
      i += known.length;
    } else {
      literal = true;
      i += 1;
    }
  }
  for (const placeholder of required) if (counts.get(placeholder) !== 1) fail(`must contain ${placeholder} exactly once`);
  for (const placeholder of optional) if ((counts.get(placeholder) ?? 0) > 1) fail(`must contain ${placeholder} at most once`);
}

function validateTestOutput(value) {
  if (!plainObject(value)) throw new ConfigError('Repository config.testOutput must be an object', 'E_REPO_CONFIG');
  assertSafeKeys(value);
  for (const key of Object.keys(value))
    if (key !== 'failureLine' && key !== 'summaryLine')
      throw new ConfigError(`Unknown repository config.testOutput key: ${key}`, 'E_REPO_CONFIG');
  validateTestOutputTemplate(value.failureLine, 'failureLine', { required: ['{name}'], optional: ['{file}'] });
  validateTestOutputTemplate(value.summaryLine, 'summaryLine', { required: ['{passed}', '{failed}'] });
}

export function validateRepoConfig(config) {
  if (!plainObject(config)) throw new ConfigError('Repository config must be a JSON object', 'E_REPO_CONFIG');
  assertSafeKeys(config);
  const allowed = new Set(['testCommand', 'denyRead', 'disabled', 'testOutput']);
  for (const key of Object.keys(config))
    if (!allowed.has(key)) throw new ConfigError(`Unknown repository config key: ${key}`, 'E_REPO_CONFIG');
  if (config.disabled !== undefined && typeof config.disabled !== 'boolean')
    throw new ConfigError('Repository config.disabled must be boolean', 'E_REPO_CONFIG');
  if (config.testCommand !== undefined && !boundedText(config.testCommand, 8192))
    throw new ConfigError('Repository config.testCommand must be a bounded string', 'E_REPO_CONFIG');
  if (
    config.denyRead !== undefined &&
    (!Array.isArray(config.denyRead) || config.denyRead.length > 128 || config.denyRead.some((x) => !boundedText(x, MAX_PATH_TEXT)))
  )
    throw new ConfigError('Repository config.denyRead must be a bounded array of strings', 'E_REPO_CONFIG');
  if (config.testOutput !== undefined) validateTestOutput(config.testOutput);
  return config;
}

/** Load global config and the optional, deliberately narrow repository override. */
export function loadConfig({ configPath, repoPath, requireConfig = false, env = process.env } = {}) {
  configPath ||= defaultConfigPath(env);
  let user = {};
  if (configFilePresent(configPath)) user = parseJsonFile(configPath, 'config');
  else if (requireConfig) throw new ConfigError(`Config file not found: ${configPath}`, 'E_CONFIG_MISSING');
  const config = validateConfig(deepMerge(DEFAULT_CONFIG, user));
  let repoConfig = {};
  if (repoPath) {
    const file = join(resolve(repoPath), '.offload.json');
    if (configFilePresent(file)) {
      // Repo policy affects command execution. Its read opens exactly the
      // lstat-checked file and fails closed on a final-component link swap.
      try {
        repoConfig = validateRepoConfig(parseJsonFile(file, 'repository config', { rejectSymlink: true }));
      } catch (error) {
        if (error?.code === 'E_CONFIG_FILE')
          throw new ConfigError(`Repository config must be a regular in-repository file: ${file}`, 'E_REPO_CONFIG');
        throw error;
      }
    }
  }
  return { config, repoConfig, disabled: repoConfig.disabled === true, configPath: resolve(configPath) };
}

export function resolveConfigRelativePath(value, configPath) {
  return isAbsolute(value) ? value : resolve(dirname(configPath), value);
}

// existsSync follows symlinks and hides access errors. Only an absent entry
// may select defaults; a dangling link or unreadable policy must fail closed.
function configFilePresent(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function numeric(value, name, minimum, maximum, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum || (integer && !Number.isInteger(value)))
    throw new ConfigError(`Config.${name} must be a finite ${integer ? 'integer' : 'number'} between ${minimum} and ${maximum}`);
}
function boundedText(value, maximum) {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\0\r\n]/.test(value);
}
function assertSafeKeys(value) {
  for (const key of Object.keys(value))
    if (key === '__proto__' || key === 'constructor' || key === 'prototype')
      throw new ConfigError(`Unsafe config key: ${key}`, 'E_CONFIG_KEY');
}
function assertAllowedKeys(value, keys, label) {
  const allowed = new Set(keys);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new ConfigError(`${label} has unknown key: ${key}`, 'E_CONFIG_KEY');
}
function safeKeyRef(value) {
  if (!boundedText(value, MAX_PATH_TEXT)) return false;
  if (/^(?:env:[A-Za-z_][A-Za-z0-9_]*|keychain:[^\x00-\x1f\x7f]{1,256})$/.test(value)) return true;
  return value.startsWith('file:') && !/[\x00-\x1f\x7f]/.test(value.slice(5)) && isAbsolute(value.slice(5));
}
function safeProviderUrl(value) {
  if (!boundedText(value, 2048)) return false;
  try {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}

function checkedConfigSize(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    return Number(value);
  }
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function sameConfigMetadata(first, second) {
  return sameStatFields(first, second, ['dev', 'ino', 'size', 'mode']);
}

const defaultFs = Object.freeze({ constants, lstatSync, openSync, fstatSync, readSync, closeSync });
