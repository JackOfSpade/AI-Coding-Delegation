import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { doctor, doctorLive, keysSummary } from '../../src/doctor.mjs';
import { runCli } from '../../src/cli.mjs';
import { gitBinary } from '../../src/git-binary.mjs';

function sink() {
  let text = '';
  return {
    stream: new Writable({
      write(chunk, _, done) {
        text += chunk;
        done();
      },
    }),
    text: () => text,
  };
}

test('local doctor checks runtime, repository, config/key and registrations without a provider call', () => {
  const result = doctor({ root: process.cwd(), repoPath: process.cwd(), home: process.cwd() });
  assert.equal(typeof result.nodeOk, 'boolean');
  assert.equal(typeof result.git, 'boolean');
  assert.equal(result.repo.ok, true);
  assert.equal(typeof result.config.ok, 'boolean');
  assert.equal(typeof result.key.ok, 'boolean');
  assert.ok(['macos', 'policy-only'].includes(result.sandbox));
  assert.equal(result.sandboxSelfTest, undefined);
  assert.ok(['profile-applied', 'not-available'].includes(result.sandboxProbe));
});
test('doctor runs Git plumbing with a credential-free hardened environment', () => {
  const calls = [];
  const env = { PATH: '/usr/bin', HOME: '/private/home', OPENAI_API_KEY: 'must-not-reach-git', DEEPSEEK_API_KEY: 'also-private' };
  const spawnProcess = (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0, stdout: args.includes('--show-toplevel') ? `${process.cwd()}\n` : 'git version test' };
  };
  const result = doctor({ root: process.cwd(), repoPath: process.cwd(), home: process.cwd(), env, spawnProcess });
  assert.equal(result.git, true);
  assert.equal(result.repo.ok, true);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    // Plain `git`, or what macOS's /usr/bin/git shim would run, for the call's own environment.
    assert.equal(call.command, gitBinary(call.options.env));
    assert.deepEqual(call.args.slice(0, 5), [
      '--no-optional-locks',
      '-c',
      'core.fsmonitor=false',
      '-c',
      `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
    ]);
    assert.equal(call.options.env.OPENAI_API_KEY, undefined);
    assert.equal(call.options.env.DEEPSEEK_API_KEY, undefined);
    assert.equal(call.options.env.GIT_TERMINAL_PROMPT, '0');
  }
});
test('doctor preserves a signaled sandbox probe as a precise public diagnostic', () => {
  const spawnProcess = (_command, args) => ({
    status: 0,
    stdout: args.includes('--show-toplevel') ? `${process.cwd()}\n` : 'git version test',
  });
  const result = doctor({
    root: process.cwd(),
    repoPath: process.cwd(),
    home: process.cwd(),
    platform: 'darwin',
    spawnProcess,
    sandboxSpawnProcess: () => ({ signal: 'SIGABRT' }),
  });
  assert.equal(result.sandbox, 'policy-only');
  assert.equal(result.sandboxReason, 'sandbox-exec-signaled');
  assert.equal(result.sandboxProbeSignal, 'SIGABRT');
  assert.equal(result.sandboxProbeError, 'sandbox-exec did not apply the profile');
});
test('doctor recognizes escaped Windows MCP registration paths', async () => {
  const home = await mkdtemp(join(tmpdir(), 'offload-doctor-home-'));
  const root = 'C:\\Program Files\\Offload';
  const bin = 'C:\\Program Files\\Offload\\bin\\offload.mjs';
  const claudeHome = join(home, 'relocated-claude');
  const codexHome = join(home, 'relocated-codex');
  const env = { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome };
  await mkdir(claudeHome, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  await mkdir(join(home, '.cursor'), { recursive: true });
  await writeFile(
    join(codexHome, 'config.toml'),
    `# offload managed MCP\n[mcp_servers.offload]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(bin)}, "mcp"]\nstartup_timeout_sec = 15\ntool_timeout_sec = 60\ndefault_tools_approval_mode = "writes"\n`,
  );
  await writeFile(
    join(claudeHome, '.claude.json'),
    JSON.stringify({ mcpServers: { offload: { type: 'stdio', command: process.execPath, args: [bin, 'mcp'], env: {} } } }),
  );
  await writeFile(
    join(home, '.cursor', 'mcp.json'),
    JSON.stringify({ mcpServers: { offload: { command: process.execPath, args: [bin, 'mcp'] } } }),
  );
  const result = doctor({ root, home, platform: 'win32', env });
  assert.deepEqual(result.registration, { codex: true, claude: true, cursor: true });
  assert.equal(result.sandbox, 'policy-only');
  assert.equal(win32.join(root, 'bin', 'offload.mjs'), bin);
});

function codexRegistration(
  bin,
  { command = process.execPath, args = [bin, 'mcp'], marker = true, approvalMode = 'writes', extra = '' } = {},
) {
  return `${marker ? '# offload managed MCP\n' : ''}[mcp_servers.offload]\ncommand = ${JSON.stringify(command)}\nargs = [${args.map(JSON.stringify).join(', ')}]\nstartup_timeout_sec = 15\ntool_timeout_sec = 60\ndefault_tools_approval_mode = ${JSON.stringify(approvalMode)}${extra}\n`;
}
function claudeRegistration(bin, { type = 'stdio', command = process.execPath, args = [bin, 'mcp'], env = {} } = {}) {
  return { mcpServers: { offload: { type, command, args, env } } };
}
function cursorRegistration(bin, { command = process.execPath, args = [bin, 'mcp'] } = {}) {
  return { mcpServers: { offload: { command, args } } };
}
test('doctor rejects non-canonical launch commands and arguments', async () => {
  const home = await mkdtemp(join(tmpdir(), 'offload-doctor-home-'));
  const root = await mkdtemp(join(tmpdir(), 'offload-doctor-root-'));
  const bin = join(root, 'bin', 'offload.mjs');
  const claudePath = join(home, '.claude.json'),
    codexPath = join(home, '.codex', 'config.toml'),
    cursorPath = join(home, '.cursor', 'mcp.json');
  await mkdir(dirname(codexPath), { recursive: true });
  await mkdir(dirname(cursorPath), { recursive: true });
  const writeGood = async () => {
    await writeFile(claudePath, JSON.stringify(claudeRegistration(bin)));
    await writeFile(codexPath, codexRegistration(bin));
    await writeFile(cursorPath, JSON.stringify(cursorRegistration(bin)));
  };
  const registration = () => doctor({ root, home }).registration;
  await writeGood();
  assert.deepEqual(registration(), { codex: true, claude: true, cursor: true });
  await writeFile(claudePath, JSON.stringify(claudeRegistration(bin, { command: 'node-not-offload' })));
  assert.equal(registration().claude, false);
  await writeGood();
  await writeFile(cursorPath, JSON.stringify(cursorRegistration(bin, { command: 'node-not-offload' })));
  assert.equal(registration().cursor, false);
  await writeGood();
  await writeFile(codexPath, codexRegistration(bin, { command: 'node-not-offload' }));
  assert.equal(registration().codex, false);
  await writeGood();
  await writeFile(claudePath, JSON.stringify(claudeRegistration(bin, { args: ['mcp', bin] })));
  assert.equal(registration().claude, false);
  await writeGood();
  await writeFile(cursorPath, JSON.stringify(cursorRegistration(bin, { args: [bin] })));
  assert.equal(registration().cursor, false);
  await writeGood();
  await writeFile(codexPath, codexRegistration(bin, { args: [bin] }));
  assert.equal(registration().codex, false);
  await writeGood();
  await writeFile(codexPath, codexRegistration(bin, { approvalMode: 'approve' }));
  assert.equal(registration().codex, true);
  await writeGood();
  await writeFile(codexPath, codexRegistration(bin, { approvalMode: 'always' }));
  assert.equal(registration().codex, false);
  await writeGood();
  await writeFile(claudePath, JSON.stringify(claudeRegistration(bin, { env: { OFFLOAD_MCP_APPROVAL_MODE: 'approve' } })));
  assert.equal(registration().claude, true);
  await writeFile(claudePath, JSON.stringify(claudeRegistration(bin, { env: { UNRELATED: 'value' } })));
  assert.equal(registration().claude, false);
});
test('doctor rejects an invalid Claude type and unsafe Codex table variants', async () => {
  const home = await mkdtemp(join(tmpdir(), 'offload-doctor-home-'));
  const root = await mkdtemp(join(tmpdir(), 'offload-doctor-root-'));
  const bin = join(root, 'bin', 'offload.mjs');
  const claudePath = join(home, '.claude.json'),
    codexPath = join(home, '.codex', 'config.toml');
  await mkdir(dirname(codexPath), { recursive: true });
  await writeFile(claudePath, JSON.stringify(claudeRegistration(bin)));
  const registration = () => doctor({ root, home }).registration;
  await writeFile(claudePath, JSON.stringify(claudeRegistration(bin, { type: 'sse' })));
  assert.equal(registration().claude, false);
  await writeFile(claudePath, JSON.stringify(claudeRegistration(bin)));
  await writeFile(
    codexPath,
    `${codexRegistration(bin)}[mcp_servers.offload]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(bin)}, "mcp"]\nstartup_timeout_sec = 15\ntool_timeout_sec = 60\ndefault_tools_approval_mode = "writes"\n`,
  );
  assert.equal(registration().codex, false);
  await writeFile(
    codexPath,
    '# offload managed MCP\n[mcp_servers.offload]\ncommand = "unterminated\nargs = []\nstartup_timeout_sec = 15\ntool_timeout_sec = 60\ndefault_tools_approval_mode = "writes"\n',
  );
  assert.equal(registration().codex, false);
  await writeFile(codexPath, codexRegistration(bin, { marker: false }));
  assert.equal(registration().codex, false);
  await writeFile(
    codexPath,
    '# offload managed MCP\n[mcp_servers.offload]\ncommand = "node"\nargs = []\nstartup_timeout_sec = 15\ntool_timeout_sec = 60\n',
  );
  assert.equal(registration().codex, false, 'missing approval mode is not a healthy managed registration');
});

async function liveConfig({ attemptTimeoutMs } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'offload-doctor-'));
  const configPath = join(dir, 'config.json');
  const pricingFile = join(dir, 'pricing.json');
  await writeFile(
    pricingFile,
    JSON.stringify({
      fetched_at: '2026-10-01',
      models: {
        mock: {
          usd_per_1m: {
            input_cache_hit: { off_peak: 0, peak: 0 },
            input_cache_miss: { off_peak: 1, peak: 1 },
            output: { off_peak: 1, peak: 1 },
          },
        },
      },
    }),
  );
  await writeFile(
    configPath,
    JSON.stringify({
      providers: {
        mock: {
          type: 'openai-chat',
          baseUrl: 'http://localhost',
          keyRef: 'env:DOCTOR_LIVE_KEY',
          pricingFile: 'pricing.json',
          ...(attemptTimeoutMs === undefined ? {} : { attemptTimeoutMs }),
        },
      },
      profiles: { mock: { provider: 'mock', model: 'mock', effort: 'high' } },
      default: 'mock',
      limits: { maxTurns: 1, timeoutMinutes: 1, maxUsd: 1 },
    }),
  );
  return { configPath, env: { DOCTOR_LIVE_KEY: 'live-test-key' } };
}
const tool = (args = '{"ok":true}') => ({
  choices: [
    {
      delta: {
        tool_calls: [{ index: 0, id: 'doctor-call', type: 'function', function: { name: 'offload_doctor_echo', arguments: args } }],
      },
    },
  ],
});
const usage = (input, output) => ({
  choices: [{ delta: {} }],
  usage: { prompt_tokens: input, completion_tokens: output, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: input },
});
function scriptedFetch(scripts) {
  const requests = [];
  return {
    requests,
    fetchImpl: async (url, init) => {
      requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      const script = scripts.shift();
      if (script.status) return new Response('untrusted', { status: script.status });
      return new Response(`${script.chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`, {
        status: 200,
      });
    },
  };
}
test('live doctor probes Anthropic without a forced tool_choice and with room for a tool_use block', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'offload-doctor-anthropic-'));
  const configPath = join(dir, 'config.json');
  await writeFile(
    join(dir, 'pricing.json'),
    JSON.stringify({
      fetched_at: '2026-10-01',
      models: {
        'claude-sonnet-5-5': {
          usd_per_1m: {
            input_cache_hit: { off_peak: 0, peak: 0 },
            input_cache_miss: { off_peak: 1, peak: 1 },
            output: { off_peak: 1, peak: 1 },
          },
        },
      },
    }),
  );
  await writeFile(
    configPath,
    JSON.stringify({
      providers: {
        claude: { type: 'anthropic-messages', baseUrl: 'http://localhost', keyRef: 'env:DOCTOR_LIVE_KEY', pricingFile: 'pricing.json' },
      },
      profiles: { claude: { provider: 'claude', model: 'claude-sonnet-5-5' } },
      default: 'claude',
      limits: { maxTurns: 1, timeoutMinutes: 1, maxUsd: 1 },
    }),
  );
  const sse = (events) =>
    new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { status: 200 });
  const model = 'claude-sonnet-5-5';
  const scripts = [
    [
      { type: 'message_start', message: { model, usage: { input_tokens: 9 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'offload_doctor_echo', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"ok":true}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 40 } },
      { type: 'message_stop' },
    ],
    [
      { type: 'message_start', message: { model, usage: { input_tokens: 13 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ],
  ];
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return sse(scripts.shift());
  };
  const result = await doctorLive({ configPath, env: { DOCTOR_LIVE_KEY: 'live-test-key' }, maxUsd: 0.02, fetchImpl });
  assert.equal(result.live, true);
  assert.equal(result.first.toolCall, true);
  assert.equal(bodies.length, 2);
  // Claude rejects tool_choice "tool"/"any" with HTTP 400; the probe must leave it on auto.
  assert.equal(bodies[0].tool_choice, undefined);
  assert.equal(bodies[1].tool_choice, undefined);
  assert.equal(bodies[0].max_tokens, 256);
  assert.equal(bodies[1].max_tokens, 256);
});
test('live doctor uses two no-retry, pre-reserved synthetic requests and replays reasoning', async () => {
  const mock = scriptedFetch([
    { chunks: [{ model: 'mock', choices: [{ delta: { reasoning_content: 'mock reasoning' } }] }, tool(), usage(9, 1)] },
    { chunks: [{ model: 'mock', choices: [{ delta: { content: 'ok' } }] }, usage(13, 1)] },
  ]);
  const options = await liveConfig();
  const result = await doctorLive({ ...options, maxUsd: 0.02, fetchImpl: mock.fetchImpl });
  assert.equal(result.live, true);
  assert.equal(result.reasoningReplayed, true);
  assert.equal(result.first.returnedModel, 'mock');
  assert.equal(result.first.usage.inputTokens, 9);
  assert.equal(mock.requests.length, 2);
  assert.equal(mock.requests[0].headers.authorization, 'Bearer live-test-key');
  assert.equal(mock.requests[0].body.max_tokens, 32);
  assert.deepEqual(mock.requests[0].body.tool_choice, { type: 'function', function: { name: 'offload_doctor_echo' } });
  assert.equal(mock.requests[0].body.reasoning_effort, undefined);
  assert.deepEqual(mock.requests[0].body.thinking, { type: 'disabled' });
  assert.deepEqual(mock.requests[1].body.thinking, { type: 'disabled' });
  const replay = mock.requests[1].body.messages.find((message) => message.role === 'assistant');
  assert.equal(replay.reasoning_content, 'mock reasoning');
  assert.deepEqual(replay.tool_calls[0].function, { name: 'offload_doctor_echo', arguments: '{"ok":true}' });
  assert.ok(mock.requests[1].body.tools.length);
  assert.doesNotMatch(JSON.stringify(result), /live-test-key|mock reasoning|offload_doctor_echo once/);
});
test('live doctor preserves nullable, empty, and absent reasoning exactly in its mixed tool transcript replay', async () => {
  const options = await liveConfig();
  for (const [label, delta, expected] of [
    ['null', { reasoning_content: null }, null],
    ['empty', { reasoning_content: '' }, ''],
    ['absent', {}, undefined],
  ]) {
    const mock = scriptedFetch([
      { chunks: [{ model: 'mock', choices: [{ delta }] }, tool(), usage(9, 1)] },
      { chunks: [{ model: 'mock', choices: [{ delta: { content: 'ok' } }] }, usage(13, 1)] },
    ]);
    const result = await doctorLive({ ...options, maxUsd: 0.02, fetchImpl: mock.fetchImpl });
    const assistant = mock.requests[1].body.messages.find((message) => message.role === 'assistant');
    assert.ok(assistant.tool_calls?.length, `${label} replay retains the tool transaction`);
    if (expected === undefined)
      assert.equal(Object.hasOwn(assistant, 'reasoning_content'), false, `${label} replay omits absent reasoning`);
    else assert.equal(assistant.reasoning_content, expected, `${label} replay is exact`);
    assert.equal(result.reasoningReplayed, expected !== undefined, `${label} diagnostic tracks field presence, not truthiness`);
  }
});
test('live doctor replays a string when null reasoning placeholders surround streamed fragments', async () => {
  const options = await liveConfig();
  const mock = scriptedFetch([
    {
      chunks: [
        { model: 'mock', choices: [{ delta: { reasoning_content: null } }] },
        { choices: [{ delta: { reasoning_content: 'inspect ' } }] },
        { choices: [{ delta: { reasoning_content: 'first' } }] },
        { choices: [{ delta: { reasoning_content: null } }] },
        tool(),
        usage(9, 1),
      ],
    },
    { chunks: [{ model: 'mock', choices: [{ delta: { content: 'ok' } }] }, usage(13, 1)] },
  ]);
  const result = await doctorLive({ ...options, maxUsd: 0.02, fetchImpl: mock.fetchImpl });
  const assistant = mock.requests[1].body.messages.find((message) => message.role === 'assistant');
  assert.equal(assistant.reasoning_content, 'inspect first');
  assert.equal(result.reasoningReplayed, true);
});
test('live doctor forwards the configured provider attempt timeout', async () => {
  const options = await liveConfig({ attemptTimeoutMs: 45_000 });
  const originalSetTimeout = globalThis.setTimeout;
  const seenDelays = [];
  globalThis.setTimeout = (callback, delay, ...args) => {
    seenDelays.push(delay);
    if (delay === 45_000) {
      queueMicrotask(() => callback(...args));
      return { unref() {} };
    }
    return originalSetTimeout(callback, delay, ...args);
  };
  try {
    await assert.rejects(
      doctorLive({
        ...options,
        maxUsd: 0.02,
        fetchImpl: async (_url, { signal }) =>
          new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('provider aborted')), { once: true })),
      }),
      /Provider request timed out/,
    );
    assert.ok(seenDelays.includes(45_000));
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});
test('live doctor refuses cap/usage failures and never retries an HTTP error', async () => {
  const mock = scriptedFetch([{ status: 401 }]);
  const options = await liveConfig();
  await assert.rejects(doctorLive({ ...options, maxUsd: 0.000001, fetchImpl: mock.fetchImpl }), /cap is insufficient/);
  assert.equal(mock.requests.length, 0);
  await assert.rejects(doctorLive({ ...options, maxUsd: 0.02, fetchImpl: mock.fetchImpl }), /HTTP 401/);
  assert.equal(mock.requests.length, 1);
  const malformed = scriptedFetch([{ chunks: [{ model: 'mock', choices: [{ delta: {} }] }] }]);
  await assert.rejects(doctorLive({ ...options, maxUsd: 0.02, fetchImpl: malformed.fetchImpl }), /exactly one usage/);
  assert.equal(malformed.requests.length, 1);
  await assert.rejects(doctorLive({ ...options, maxUsd: 0.021, fetchImpl: mock.fetchImpl }), /at most/);
});
test('live doctor reserves its disabled-thinking and forced-tool wire fields before the first request', async () => {
  const options = await liveConfig();
  const pricingFile = join(dirname(options.configPath), 'pricing.json');
  await writeFile(
    pricingFile,
    JSON.stringify({
      fetched_at: '2026-10-01',
      models: {
        mock: {
          usd_per_1m: {
            input_cache_hit: { off_peak: 0, peak: 0 },
            input_cache_miss: { off_peak: 10, peak: 10 },
            output: { off_peak: 10, peak: 10 },
          },
        },
      },
    }),
  );
  const mock = scriptedFetch([{ status: 401 }]);
  await assert.rejects(doctorLive({ ...options, maxUsd: 0.015, fetchImpl: mock.fetchImpl }), /cap is insufficient/);
  assert.equal(mock.requests.length, 0);
});
test('live doctor rejects a returned model outside its reservation before a follow-up request', async () => {
  const mock = scriptedFetch([
    { chunks: [{ model: 'substituted-model', choices: [{ delta: { reasoning_content: 'ignore' } }] }, tool(), usage(1, 1)] },
  ]);
  const options = await liveConfig();
  await assert.rejects(doctorLive({ ...options, maxUsd: 0.02, fetchImpl: mock.fetchImpl }), /not authorized by its reservation/);
  assert.equal(mock.requests.length, 1);
});
test('live doctor rejects conflicting model metadata within one streamed response', async () => {
  const mock = scriptedFetch([
    {
      chunks: [
        { model: 'mock', choices: [{ delta: { reasoning_content: 'ignore' } }] },
        tool(),
        { model: 'substituted-model', ...usage(1, 1) },
      ],
    },
  ]);
  const options = await liveConfig();
  await assert.rejects(doctorLive({ ...options, maxUsd: 0.02, fetchImpl: mock.fetchImpl }), /conflicting model metadata/);
  assert.equal(mock.requests.length, 1);
});
test('live doctor refuses an oversized local pricing file before contacting a provider', async () => {
  const options = await liveConfig();
  const oversized = join(dirname(options.configPath), 'pricing.json');
  await writeFile(oversized, ' '.repeat(1024 * 1024 + 1));
  const mock = scriptedFetch([]);
  await assert.rejects(doctorLive({ ...options, maxUsd: 0.02, fetchImpl: mock.fetchImpl }), /pricing file is unavailable/);
  assert.equal(mock.requests.length, 0);
});
test('ordinary doctor never contacts the configured provider and CLI requires a live cap', async () => {
  const options = await liveConfig();
  doctor({ root: process.cwd(), configPath: options.configPath, repoPath: process.cwd(), home: process.cwd() });
  const out = sink(),
    err = sink();
  const code = await runCli(['doctor', '--live'], { core: { job: async () => ({}) }, stdout: out.stream, stderr: err.stream });
  assert.equal(code, 2);
  assert.match(err.text(), /requires --maxUsd/);
  assert.equal(out.text(), '');
});
test('explicit false doctor flags do not enable a live request or hook-only output', async () => {
  const out = sink(),
    err = sink();
  const code = await runCli(['doctor', '--live=false', '--hook=false'], {
    core: { job: async () => ({ health: {} }) },
    stdout: out.stream,
    stderr: err.stream,
  });
  assert.equal(code, 0);
  assert.equal(err.text(), '');
  const result = JSON.parse(out.text());
  assert.equal(result.live, undefined);
  assert.equal(typeof result.nodeOk, 'boolean');
});

test('doctor reports a stale installed skill and another Offload hook root without treating a missing skill as drift', async () => {
  const home = await mkdtemp(join(tmpdir(), 'offload-doctor-drift-'));
  const root = process.cwd();
  const claudeDir = join(home, '.claude');
  await mkdir(join(claudeDir, 'skills', 'offload_economy'), { recursive: true });
  const spawnProcess = (_command, args) => ({
    status: 0,
    stdout: args.includes('--show-toplevel') ? `${root}\n` : 'git version test',
  });
  const run = () => doctor({ root, repoPath: root, home, spawnProcess, env: { HOME: home } });
  // Nothing installed: a missing copy is normal and not drift.
  assert.deepEqual(run().skill, { claude: 'missing', codex: 'missing' });
  assert.deepEqual(run().otherDoctorHooks, []);

  const premium = join(claudeDir, 'skills', 'offload_premium', 'SKILL.md');
  await mkdir(dirname(premium), { recursive: true });
  await writeFile(premium, await readFile(join(root, 'plugins', 'offload', 'skills', 'offload_premium', 'SKILL.md')));
  assert.equal(run().skill.claude, 'current', 'a current premium-only installation agrees with MCP health');

  const packaged = await readFile(join(root, 'plugins', 'offload', 'skills', 'offload_economy', 'SKILL.md'), 'utf8');
  await writeFile(join(claudeDir, 'skills', 'offload_economy', 'SKILL.md'), packaged);
  assert.equal(run().skill.claude, 'current');
  await writeFile(join(claudeDir, 'skills', 'offload_economy', 'SKILL.md'), `${packaged}\nolder protocol\n`);
  assert.equal(run().skill.claude, 'stale');

  // Codex can receive both skills through the Offload plugin instead of native copies.
  const pluginSkills = join(home, '.codex', 'plugins', 'cache', 'personal', 'offload', '0.1.0+codex.test', 'skills');
  for (const name of ['offload_economy', 'offload_premium']) {
    await mkdir(join(pluginSkills, name), { recursive: true });
    await writeFile(join(pluginSkills, name, 'SKILL.md'), await readFile(join(root, 'plugins', 'offload', 'skills', name, 'SKILL.md')));
  }
  assert.equal(run().skill.codex, 'current', 'a current plugin copy is not reported missing');
  await writeFile(join(pluginSkills, 'offload_premium', 'SKILL.md'), 'an older plugin skill\n');
  assert.equal(run().skill.codex, 'stale', 'a stale plugin copy is drift');

  const hook = (installer) => ({ type: 'command', command: `'/usr/bin/node' '${installer}' --doctor-hook` });
  await writeFile(
    join(claudeDir, 'settings.json'),
    JSON.stringify({
      hooks: {
        SessionStart: [
          { matcher: 'startup', hooks: [hook(join(root, 'install.mjs')), { type: 'command', command: 'echo unrelated' }] },
          { matcher: 'startup', hooks: [hook('/old/global/offload/install.mjs'), hook('/old/global/offload/install.mjs')] },
        ],
      },
    }),
  );
  assert.deepEqual(run().otherDoctorHooks, ['/old/global/offload/install.mjs']);
});
async function routeConfig(keys) {
  const dir = await mkdtemp(`${tmpdir()}/offload-doctor-keys-`);
  const configPath = join(dir, 'config.json');
  const provider = (keyRef) => ({ type: 'openai-chat', baseUrl: 'https://api.example.test', keyRef, pricing: 'deepseek-2026-10-01' });
  await writeFile(
    configPath,
    JSON.stringify({
      providers: { a: provider('env:KEY_A'), o: provider('env:KEY_O'), d: provider('env:KEY_D') },
      profiles: {
        sonnet: { provider: 'a', model: 'm', fallback: 'terra' },
        opus: { provider: 'a', model: 'm', fallback: 'sol' },
        terra: { provider: 'o', model: 'm', fallback: 'flash' },
        sol: { provider: 'o', model: 'm', fallback: 'flash' },
        flash: { provider: 'd', model: 'm' },
      },
      default: 'sonnet',
      limits: { maxTurns: 1, timeoutMinutes: 1, maxUsd: 1 },
    }),
  );
  return { configPath, env: { ...keys } };
}
test('doctor checks every provider key in the default, sonnet and opus chains and dedupes by keyRef', async () => {
  const { configPath, env } = await routeConfig({ KEY_A: 'x', KEY_D: 'y' });
  const result = doctor({ root: process.cwd(), repoPath: process.cwd(), home: process.cwd(), configPath, env });
  assert.deepEqual(
    result.keys.map(({ provider, ok }) => [provider, ok]),
    [
      ['a', true],
      ['o', false],
      ['d', true],
    ],
  );
  assert.equal(result.key.ok, false);
  assert.equal(keysSummary(result), 'keys missing: o');
  assert.doesNotMatch(JSON.stringify(result), /"x"|"y"/);
  const all = doctor({
    root: process.cwd(),
    repoPath: process.cwd(),
    home: process.cwd(),
    configPath,
    env: { KEY_A: 'x', KEY_O: 'z', KEY_D: 'y' },
  });
  assert.equal(all.key.ok, true);
  assert.equal(keysSummary(all), 'keys ok');
});
test('doctor --live resolves the latest Opus, Terra and Sol selectors', async () => {
  for (const [model, ids, expected] of [
    ['latest-terra', ['gpt-6-terra', 'gpt-6.1-terra', 'gpt-5.6-terra', 'gpt-6.1-sol'], 'gpt-6.1-terra'],
    ['latest-sol', ['gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.1-terra'], 'gpt-6.1-sol'],
  ]) {
    const dir = await mkdtemp(`${tmpdir()}/offload-doctor-live-`);
    const configPath = join(dir, 'config.json');
    await writeFile(
      configPath,
      JSON.stringify({
        providers: {
          openai: { type: 'openai-chat', baseUrl: 'https://api.openai.com/v1', keyRef: 'env:OA_KEY', pricing: 'openai-2026-10-26' },
        },
        profiles: { p: { provider: 'openai', model } },
        default: 'p',
        limits: { maxTurns: 1, timeoutMinutes: 1, maxUsd: 1 },
      }),
    );
    const urls = [];
    const bodies = [];
    const usage = { input_tokens: 40, input_tokens_details: { cached_tokens: 0 }, output_tokens: 20, total_tokens: 60 };
    const reasoning = { type: 'reasoning', encrypted_content: 'enc-probe', summary: [] };
    const fetchImpl = async (url, init) => {
      urls.push(String(url));
      if (String(url).endsWith('/models')) {
        assert.equal(init.headers.authorization, 'Bearer oa-live');
        return Response.json({ data: ids.map((id) => ({ id })) });
      }
      // Official OpenAI rejects function tools with reasoning on Chat
      // Completions; the probe exercises the Responses route jobs use.
      assert.equal(String(url), 'https://api.openai.com/v1/responses');
      const body = JSON.parse(init.body);
      bodies.push(body);
      assert.equal(body.model, expected);
      assert.equal(body.thinking, undefined);
      assert.equal(body.reasoning_effort, undefined);
      assert.equal(body.messages, undefined);
      assert.equal(body.stream, undefined);
      assert.equal(body.store, false);
      assert.deepEqual(body.include, ['reasoning.encrypted_content']);
      // Jobs send high reasoning with function tools; the probe tests that
      // exact wire, with room for reasoning before the forced call.
      assert.deepEqual(body.reasoning, { effort: 'high' });
      assert.equal(body.max_output_tokens, 1024);
      assert.equal(body.tools.length, 1);
      assert.equal(body.tools[0].type, 'function');
      assert.equal(body.tools[0].name, 'offload_doctor_echo');
      assert.equal(body.tools[0].strict, false);
      if (bodies.length === 1)
        return Response.json({
          id: 'resp_1',
          model: expected,
          status: 'completed',
          output: [
            { id: 'rs_1', ...reasoning, content: [] },
            {
              id: 'fc_1',
              type: 'function_call',
              status: 'completed',
              call_id: 'call_probe',
              name: 'offload_doctor_echo',
              arguments: '{"ok":true}',
            },
          ],
          usage,
        });
      return Response.json({
        id: 'resp_2',
        model: expected,
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Acknowledged.' }] }],
        usage,
      });
    };
    const result = await doctorLive({ maxUsd: 0.02, configPath, env: { OA_KEY: 'oa-live' }, fetchImpl });
    assert.equal(urls[0], 'https://api.openai.com/v1/models');
    assert.equal(urls.length, 3);
    assert.equal(result.requestedModel, expected);
    assert.equal(result.first.toolCall, true);
    assert.equal(result.first.reasoningReturned, true);
    assert.equal(result.followup.toolCall, false);
    assert.equal(result.reasoningReplayed, true);
    // The forced call uses the Responses named-function shape.
    assert.deepEqual(bodies[0].tool_choice, { type: 'function', name: 'offload_doctor_echo' });
    assert.equal(bodies[1].tool_choice, undefined);
    // The follow-up replays the encrypted reasoning, without its id, directly
    // before the function call it produced, then the tool output.
    const callIndex = bodies[1].input.findIndex((item) => item.type === 'function_call');
    assert.deepEqual(bodies[1].input[callIndex - 1], reasoning);
    assert.deepEqual(bodies[1].input[callIndex], {
      type: 'function_call',
      call_id: 'call_probe',
      name: 'offload_doctor_echo',
      arguments: '{"ok":true}',
    });
    assert.deepEqual(bodies[1].input[callIndex + 1], { type: 'function_call_output', call_id: 'call_probe', output: '{"ok":true}' });
  }
});
