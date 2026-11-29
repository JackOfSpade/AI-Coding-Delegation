/**
 * Verifier-only access to an Apple developer directory.
 *
 * The macOS verifier sandbox reads /Library (so the Command Line Tools work)
 * but not /Applications, and it pins DEVELOPER_DIR to the Command Line Tools,
 * which ship no XCTest. A Swift package whose tests import XCTest therefore
 * cannot be server-verified unless the caller declares the Xcode developer
 * directory to use. `verifierDeveloperDir` names it; the server validates the
 * path here, the verifier (never the worker's run_command) gets read and exec
 * of the Xcode bundle plus Xcode's non-secret license record, and
 * DEVELOPER_DIR points at it. Nothing becomes writable.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { developerRootOf } from './sandbox.mjs';

const COMMAND_LINE_TOOLS = '/Library/Developer/CommandLineTools';
const MAX_PATH = 4096;
const XCTEST_FRAMEWORK = 'Platforms/MacOSX.platform/Developer/Library/Frameworks/XCTest.framework';

export class VerifierDeveloperDirError extends Error {
  constructor(message) {
    super(`verifierDeveloperDir: ${message}`);
    this.name = 'VerifierDeveloperDirError';
    this.code = 'E_VERIFIER_DEVELOPER_DIR';
  }
}

const realpath = (path) => (realpathSync.native || realpathSync)(path);
const within = (child, parent) => {
  const rel = relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
};

/** Whether this developer dir ships XCTest for macOS. */
export const developerDirHasXCTest = (developerDir, { exists = existsSync } = {}) => exists(join(developerDir, XCTEST_FRAMEWORK));

/**
 * Validate a declared developer dir and return `{ declared, developerDir,
 * root }` with canonical paths. It must be an existing Xcode
 * `<name>.app/Contents/Developer` (or the Command Line Tools) with a usable
 * `usr/bin`, and never inside the repository.
 */
export function resolveVerifierDeveloperDir(value, { repoPath } = {}) {
  if (typeof value !== 'string' || !value || value.length > MAX_PATH || /[\0\r\n]/.test(value))
    throw new VerifierDeveloperDirError('must be an absolute path string');
  if (!isAbsolute(value)) throw new VerifierDeveloperDirError(`must be an absolute path: ${value}`);
  let developerDir;
  try {
    developerDir = realpath(resolve(value));
  } catch {
    throw new VerifierDeveloperDirError(`does not exist: ${value}`);
  }
  if (!statSync(developerDir).isDirectory()) throw new VerifierDeveloperDirError(`is not a directory: ${value}`);
  let root;
  try {
    root = developerRootOf(developerDir);
  } catch {
    throw new VerifierDeveloperDirError(
      `must be an Xcode developer directory such as /Applications/Xcode.app/Contents/Developer, or ${COMMAND_LINE_TOOLS}: ${value}`,
    );
  }
  let tools;
  try {
    tools = statSync(join(developerDir, 'usr', 'bin')).isDirectory();
  } catch {
    tools = false;
  }
  if (!tools) throw new VerifierDeveloperDirError(`has no usr/bin toolchain: ${value}`);
  if (repoPath) {
    let repo;
    try {
      repo = realpath(repoPath);
    } catch {
      repo = resolve(repoPath);
    }
    if (within(root, repo) || within(repo, root)) throw new VerifierDeveloperDirError('must not be inside, or contain, the repository');
  }
  return { declared: value, developerDir, root };
}

/**
 * The runCommand option for a job's declared developer dir, re-validated at
 * the moment it is granted. A path that vanished or no longer qualifies is
 * dropped: that can only reduce access, and the verifier then fails visibly.
 */
export function developerDirOption(job) {
  if (typeof job?.verifierDeveloperDir !== 'string') return {};
  try {
    const { developerDir } = resolveVerifierDeveloperDir(job.verifierDeveloperDir, { repoPath: job.repoPath });
    return { developerDir };
  } catch {
    return {};
  }
}

/** What offload_start/offload_job echo about a job's declaration. */
export function publicVerifierDeveloperDir(job) {
  if (typeof job?.verifierDeveloperDir !== 'string') return {};
  return {
    verifierDeveloperDir: {
      accepted: true,
      developerDir: job.verifierDeveloperDir,
      xctest: developerDirHasXCTest(job.verifierDeveloperDir),
      appliesTo: 'verifier',
      writable: false,
    },
  };
}

/** Marker files that make a repository a Swift project. */
export function swiftProjectMarkers(repoPath) {
  const markers = [];
  try {
    if (existsSync(join(repoPath, 'Package.swift'))) markers.push('Package.swift');
    for (const entry of readdirSync(repoPath)) if (entry.endsWith('.xcodeproj') || entry.endsWith('.xcworkspace')) markers.push(entry);
  } catch {
    /* an unreadable checkout has no markers */
  }
  return markers.slice(0, 8);
}

function selectedDeveloperDir({ execFile = execFileSync } = {}) {
  try {
    const out = String(
      execFile('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] }),
    ).trim();
    return out && isAbsolute(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

function xcodeCandidates({ list = readdirSync } = {}) {
  try {
    return list('/Applications')
      .filter((name) => /^Xcode[^/]*\.app$/.test(name))
      .sort()
      .map((name) => `/Applications/${name}/Contents/Developer`);
  } catch {
    return [];
  }
}

/**
 * Health's Swift readiness for a repository: whether a sandboxed verifier can
 * run XCTest. Without a declaration the verifier uses the Command Line Tools,
 * so `ok` requires a declared developer dir that ships XCTest.
 */
export function verifierSwiftStatus(repoPath, { developerDir, execFile, exists = existsSync, list } = {}) {
  const markers = swiftProjectMarkers(repoPath);
  if (!markers.length) return { status: 'not-applicable', reason: 'not-a-swift-project' };
  const selected = selectedDeveloperDir({ execFile });
  const suggestion = [selected, ...xcodeCandidates({ list })].find(
    (path) => path && path !== COMMAND_LINE_TOOLS && developerDirHasXCTest(path, { exists }),
  );
  const base = { markers, ...(selected ? { selected } : {}), buildSystem: 'native' };
  if (developerDir) {
    let resolved;
    try {
      resolved = resolveVerifierDeveloperDir(developerDir, { repoPath });
    } catch (error) {
      return { ...base, status: 'missing', reason: 'developer-dir-invalid', error: String(error.message).slice(0, 300) };
    }
    return developerDirHasXCTest(resolved.developerDir, { exists })
      ? { ...base, status: 'ok', reason: 'developer-dir-declared', developerDir: resolved.developerDir }
      : { ...base, status: 'partial', reason: 'developer-dir-without-xctest', developerDir: resolved.developerDir };
  }
  return suggestion
    ? { ...base, status: 'partial', reason: 'developer-dir-undeclared', suggestedDeveloperDir: suggestion }
    : { ...base, status: 'missing', reason: 'xctest-unavailable' };
}
