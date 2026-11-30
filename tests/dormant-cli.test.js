// Dormant mode ("dormant": true in drill.config.json): the scripts cycle the existing bank and
// never call Claude on their own. Runs the real CLIs against a stand-in Claude API that counts
// requests and answers each one the way the API does when the account is out of credits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, CONFIG_DEFAULTS } from '../scripts/lib/config.mjs';

const run = promisify(execFile);
const DATE = '2027-03-01';

async function outOfCreditsClaude() {
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    req.resume();
    req.on('end', () => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests: () => requests, close: () => new Promise((r) => server.close(r)) };
}

/** Runs a script with a temporary config and Claude credentials pointed at `claude`. */
async function runScript(script, args, { dormant, claude }) {
  const dir = mkdtempSync(join(tmpdir(), 'drill-dormant-'));
  const config = join(dir, 'drill.config.json');
  writeFileSync(config, JSON.stringify({ dormant }));
  const output = join(dir, 'github-output');
  writeFileSync(output, '');
  const env = {
    ...process.env,
    DRILL_CONFIG: config,
    GITHUB_OUTPUT: output,
    ANTHROPIC_API_KEY: 'sk-ant-test',
    ANTHROPIC_BASE_URL: claude.url,
    PUBLIC_POSTHOG_PROJECT_TOKEN: '',
    PUBLIC_POSTHOG_HOST: '',
  };
  for (const k of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID', 'ANTHROPIC_IDENTITY_TOKEN', 'ANTHROPIC_IDENTITY_TOKEN_FILE']) delete env[k];
  let code = 0;
  let stdout = '';
  let stderr = '';
  try {
    ({ stdout, stderr } = await run(process.execPath, [script, ...args, '--body', join(dir, 'body.md')], { env }));
  } catch (e) {
    ({ code, stdout, stderr } = e);
  }
  const outputs = Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
  return { code, stdout, stderr, outputs, body: existsSync(join(dir, 'body.md')) };
}

test('dormant is off unless the config turns it on', () => {
  assert.equal(CONFIG_DEFAULTS.dormant, false);
  const dir = mkdtempSync(join(tmpdir(), 'drill-config-'));
  writeFileSync(join(dir, 'on.json'), '{"dormant": true}');
  assert.equal(loadConfig(join(dir, 'on.json')).dormant, true);
  assert.equal(loadConfig(join(dir, 'missing.json')).dormant, false);
});

test('a dormant planner cycles the bank without calling Claude, even with credentials and --generate', async () => {
  const claude = await outOfCreditsClaude();
  try {
    const r = await runScript('scripts/plan-puzzle.mjs', ['--date', DATE, '--generate', '--dry-run'], { dormant: true, claude });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(claude.requests(), 0, 'no request reached Claude');
    assert.equal(r.outputs.dormant, 'true');
    assert.equal(r.outputs.date, DATE);
    assert.match(r.outputs.title, /^Puzzle #\d+ for /);
  } finally {
    await claude.close();
  }
});

test('an active planner asks Claude for prompts when the fresh pool is low (control)', async () => {
  const claude = await outOfCreditsClaude();
  try {
    const r = await runScript('scripts/plan-puzzle.mjs', ['--date', DATE, '--generate', '--dry-run'], { dormant: false, claude });
    assert.ok(claude.requests() > 0, 'the stand-in Claude API was called');
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /credit balance is too low/);
  } finally {
    await claude.close();
  }
});

test('the scheduled growth run sits out while dormant; a manual run still calls Claude', async () => {
  const claude = await outOfCreditsClaude();
  try {
    const scheduled = await runScript('scripts/grow-bank.mjs', ['--skip-dormant', '--dry-run'], { dormant: true, claude });
    assert.equal(scheduled.code, 0, scheduled.stderr);
    assert.equal(scheduled.outputs.changed, 'false');
    assert.equal(claude.requests(), 0, 'no request reached Claude');

    const manual = await runScript('scripts/grow-bank.mjs', ['--propose', '1', '--expand', '0', '--dry-run'], { dormant: true, claude });
    assert.ok(claude.requests() > 0, 'a manual run went to Claude');
    assert.notEqual(manual.code, 0);
  } finally {
    await claude.close();
  }
});

test('--skip-dormant changes nothing while the project is active', async () => {
  const claude = await outOfCreditsClaude();
  try {
    const r = await runScript('scripts/grow-bank.mjs', ['--skip-dormant', '--propose', '1', '--expand', '0', '--dry-run'], { dormant: false, claude });
    assert.ok(claude.requests() > 0, 'the growth run went to Claude');
    assert.notEqual(r.code, 0);
  } finally {
    await claude.close();
  }
});
