#!/usr/bin/env node
// Run the native Claude Remote Control server as the signed-in user. No inbound port or proxy.
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const darwin = process.platform === 'darwin';
const uid = process.getuid?.();
const domain = 'gui/' + uid;
const name = 'org.agent-swarm.projects';
const unit = 'swarm-project-home.service';
const entry = join(homedir(), 'SwarmProjects');
const binary = join(homedir(), '.local/bin/swarm-home');
const file = darwin
  ? join(homedir(), 'Library/LaunchAgents', name + '.plist')
  : join(homedir(), '.config/systemd/user', unit);
const marker = 'Managed by swarm-home v1';
const label = 'Project home · ' + hostname().split('.')[0];
const flags = [
  'remote-control',
  '--name',
  label,
  '--spawn',
  'same-dir',
  '--capacity',
  '4',
  '--no-create-session-in-dir',
];
const xml = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const systemd = `# ${marker}
[Unit]
Description=Claude Projects Remote Control
After=network-online.target
StartLimitIntervalSec=600
StartLimitBurst=8

[Service]
Type=simple
WorkingDirectory=%h/SwarmProjects
ExecStart="%h/.local/bin/swarm-home" serve
Restart=always
RestartSec=45
TimeoutStopSec=30
KillMode=mixed
UMask=0077
StandardOutput=null
StandardError=journal

[Install]
WantedBy=default.target
`;
const launchd = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${marker} -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${name}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(binary)}</string><string>serve</string></array>
  <key>WorkingDirectory</key><string>${xml(entry)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>45</integer>
  <key>ProcessType</key><string>Background</string>
</dict>
</plist>
`;
const run = (bin, args, opts = {}) => spawnSync(bin, args, { encoding: 'utf8', timeout: 8500, ...opts });
function must(bin, args, interactive = false) {
  const r = run(bin, args, interactive ? { stdio: 'inherit', timeout: 0 } : {});
  if (r.status !== 0)
    throw Error(
      'Could not run ' +
        bin +
        ' ' +
        args.slice(0, 2).join(' ') +
        '. ' +
        (interactive ? 'Check the terminal above.' : 'Check the user session and permissions.')
    );
}
function info() {
  const v = run('claude', ['--version'])
    .stdout?.trim()
    .match(/\b(\d+)\.(\d+)\.(\d+)/);
  const supported = !!v && (+v[1] > 2 || (+v[1] === 2 && (+v[2] > 1 || (+v[2] === 1 && +v[3] >= 302))));
  let signedIn = false;
  if (supported) {
    try {
      signedIn = JSON.parse(run('claude', ['auth', 'status', '--json']).stdout).loggedIn === true;
    } catch {}
  }
  const linger =
    !darwin && run('loginctl', ['show-user', String(uid), '-p', 'Linger', '--value']).stdout?.trim() === 'yes';
  const unitActive = darwin
    ? run('launchctl', ['print', domain + '/' + name]).stdout?.includes('state = running') === true
    : run('systemctl', ['--user', 'is-active', unit]).status === 0;
  const enabled = darwin ? existsSync(file) : run('systemctl', ['--user', 'is-enabled', unit]).status === 0;
  return {
    folder: entry,
    managed: existsSync(file),
    serviceActive: unitActive,
    enabled,
    linger: darwin ? undefined : linger,
    claude: v?.[0] ?? null,
    supported,
    signedIn,
    start: darwin
      ? 'On user login. The computer must stay awake.'
      : linger
        ? 'User services can start at boot.'
        : 'Check user lingering before relying on startup after a reboot.',
    notice:
      'A running service does not confirm the phone connection. Verify the folder in the intended Claude Project.',
  };
}
function owned() {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink !== 1 || !readFileSync(file, 'utf8').includes(marker)))
    throw Error('Keeping the existing unrelated service at ' + file);
}
function directory() {
  if (!lstatSync(entry, { throwIfNoEntry: false })?.isDirectory())
    throw Error('Expected the dedicated SwarmProjects directory.');
}
function check() {
  directory();
  const status = info();
  if (!status.supported)
    throw Error('Install Claude Code 2.1.302 or newer on this host. See https://code.claude.com/docs/en/setup');
  if (!status.signedIn) throw Error('Sign in on this host with claude auth login, then run swarm-home setup.');
  return status;
}
async function install() {
  const status = check();
  owned();
  if (status.serviceActive)
    throw Error('The managed server is already running. Stop it explicitly before replacing it.');
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + process.pid;
  writeFileSync(tmp, darwin ? launchd : systemd, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
  if (darwin) {
    if (run('launchctl', ['print', domain + '/' + name]).status === 0)
      must('launchctl', ['bootout', domain + '/' + name]);
    must('launchctl', ['bootstrap', domain, file]);
  } else {
    must('systemctl', ['--user', 'daemon-reload']);
    must('systemctl', ['--user', 'enable', '--now', unit]);
  }
  await sleep(3500);
  const result = info();
  if (!result.serviceActive)
    throw Error(
      'The service did not stay up. Check swarm-home status and try swarm-home foreground to inspect the native error.'
    );
  console.log(JSON.stringify(result, null, 2));
}
function stop(remove) {
  owned();
  if (!existsSync(file)) return;
  if (darwin) {
    if (run('launchctl', ['print', domain + '/' + name]).status === 0)
      must('launchctl', ['bootout', domain + '/' + name]);
  } else must('systemctl', ['--user', 'disable', '--now', unit]);
  if (remove || darwin) unlinkSync(file);
  if (!darwin && remove) must('systemctl', ['--user', 'daemon-reload']);
  console.log('Remote Control stopped. Notebook and worker files are unchanged.');
}
async function serve(interactive) {
  directory();
  const child = spawn('claude', flags, { cwd: entry, stdio: interactive ? 'inherit' : 'ignore' });
  const forward = (signal) => {
    if (!child.killed) child.kill(signal);
  };
  const interrupt = () => forward('SIGINT');
  const end = () => forward('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', end);
  try {
    await new Promise((ok, fail) => {
      child.once('error', () => fail(Error('Claude Code CLI could not start.')));
      child.once('close', (code, signal) => {
        if (code === 0 || (interactive && (code === 130 || signal === 'SIGINT'))) ok();
        else
          fail(
            Error(
              'Claude Remote Control stopped. Use swarm-home foreground to check folder trust, sign-in and account availability.'
            )
          );
      });
    });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', end);
  }
}
async function yes(prompt) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(prompt + ' [y/N] ')).trim());
  } finally {
    rl.close();
  }
}
async function setup() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('Run setup in an interactive terminal on this host.');
  directory();
  let initial = info();
  if (initial.serviceActive) {
    console.log(JSON.stringify(initial, null, 2));
    return;
  }
  if (!initial.supported) {
    if (
      !(await yes(
        'Claude Code 2.1.302+ is required. Install the official Claude CLI on this host from https://claude.ai/install.sh?'
      ))
    )
      throw Error('Install Claude Code, then rerun setup. See https://code.claude.com/docs/en/setup');
    const temp = mkdtempSync(join(tmpdir(), 'swarm-claude-'));
    try {
      const path = join(temp, 'install.sh');
      must(
        'curl',
        [
          '--max-time',
          '90',
          '--proto',
          '=https',
          '--proto-redir',
          '=https',
          '-fsSL',
          'https://claude.ai/install.sh',
          '-o',
          path,
        ],
        true
      );
      must('bash', [path], true);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    initial = info();
    if (!initial.supported) throw Error('Check claude --version in this account and rerun setup.');
  }
  if (!initial.signedIn) must('claude', ['auth', 'login'], true);
  check();
  console.log(
    'Review the Claude folder trust prompt for ' +
      entry +
      '. In the Claude Project, choose Work locally and confirm this folder appears. Then press Ctrl-C here to finish setup.'
  );
  await serve(true);
  if (!(await yes('Did you see the folder and want Remote Control to keep running under this user?'))) return;
  if (
    !darwin &&
    !initial.linger &&
    (await yes('Allow this user’s services to keep running after logout and start at boot?'))
  ) {
    must('loginctl', ['enable-linger', String(uid)], true);
  }
  await install();
}
try {
  const cmd = process.argv[2] ?? 'status';
  if (cmd === 'print-systemd') process.stdout.write(systemd);
  else if (cmd === 'print-launchd') process.stdout.write(launchd);
  else if (cmd === 'status') console.log(JSON.stringify(info(), null, 2));
  else if (cmd === 'setup') await setup();
  else if (cmd === 'serve') await serve(false);
  else if (cmd === 'foreground') {
    check();
    await serve(true);
  } else if (cmd === 'install') await install();
  else if (cmd === 'stop' || cmd === 'remove') stop(cmd === 'remove');
  else throw Error('Use swarm-home status, setup, foreground, install, stop or remove.');
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
