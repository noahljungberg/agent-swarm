// SSH is a transport for fixed operations. User text and file contents only travel on stdin.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { HOME } from '../store.ts';
import { atomic, json, key, locked, readText, redact, uid } from './storage.ts';
import type { Control } from './providers.ts';

export const protocol = 1;
export class Unreachable extends Error {}
export class PeerRefused extends Error {}
export const maxPacket = 128 * 1024 * 1024;
export const sshOptions = [
  '-T',
  '-o',
  'BatchMode=yes',
  '-o',
  'StrictHostKeyChecking=yes',
  '-o',
  'ClearAllForwardings=yes',
  '-o',
  'ForwardAgent=no',
  '-o',
  'ForwardX11=no',
  '-o',
  'ConnectTimeout=5',
  '-o',
  'ConnectionAttempts=1',
  '-o',
  'ServerAliveInterval=8',
  '-o',
  'ServerAliveCountMax=2',
];
// Use an existing SSH alias. No shell fragments, user names, identity files, jump commands or addresses from a prompt.
export function alias(name: string) {
  key(name, 'SSH alias');
  if (name === 'local' || name === 'auto') throw Error('Use an SSH host alias other than local or auto.');
  return name;
}
export function machine() {
  const file = join(HOME, 'machine.json');
  if (!existsSync(file))
    locked(join(HOME, 'machine.lock'), () => {
      if (!existsSync(file)) atomic(file, json({ id: uid() }));
    });
  const { id } = JSON.parse(readText(file, 1024));
  if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) throw Error('Invalid local machine ID.');
  return {
    id: id as string,
    name: hostname().split('.')[0]!,
    os: process.platform,
    arch: process.arch,
    node: process.version,
  };
}
export const endpoint =
  'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; exec "$HOME/.local/bin/swarm-project" _wire';
export function sshArgs(host: string, offer = false) {
  return [...sshOptions, '--', alias(host), offer ? endpoint.replace('_wire', '_offer') : endpoint];
}
export type Packet = { op: string; target?: string; [key: string]: unknown };
export function request<T>(host: string, command: Packet, timeout = 12000, control?: Control): Promise<T> {
  const input = JSON.stringify({ protocol, ...command }) + '\n';
  if (Buffer.byteLength(input) > maxPacket) throw Error('Request too large for a single transfer.');
  return new Promise<T>((resolve, reject) => {
    const child = spawn('ssh', sshArgs(host), { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let err = '',
      size = 0,
      failed = false;
    const end = (reason: string) => {
      if (failed) return;
      failed = true;
      child.kill('SIGKILL');
      reject(new Unreachable(host + ' · ' + reason));
    };
    const timer = setTimeout(() => end('SSH timed out. Check the device and any Tailscale approval.'), timeout);
    const poll =
      control &&
      setInterval(() => {
        if (control.cancelled() || Date.now() >= control.deadline) end('Request interrupted.');
      }, 150);
    child.once('error', () => end('SSH is unavailable.'));
    child.stdin.on('error', () => {
      /* report the transport error from close */
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (s: string) => {
      err = (err + s).slice(-4096);
      if (/tailscale ssh requires|login\.tailscale\.com\/a\//i.test(err))
        end('Tailscale requires interactive approval. Run ssh ' + host + ' on this computer.');
    });
    child.stdout.on('data', (data: Buffer) => {
      size += data.length;
      if (size > maxPacket) end('Reply exceeds the transfer limit.');
      else chunks.push(data);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      clearInterval(poll);
      if (failed) return;
      if (code !== 0) {
        const diagnostic = /host key verification|identification has changed/i.test(err)
          ? 'Verify the SSH host key before continuing.'
          : /permission denied/i.test(err)
            ? 'SSH access denied.'
            : /not found|no such file|no such directory/i.test(err)
              ? 'Install swarm-project on this host first.'
              : 'SSH failed. Check the machine, network and sign-in.';
        return end(diagnostic);
      }
      try {
        const response = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (response?.protocol !== protocol || typeof response?.ok !== 'boolean')
          return end('Unrecognized project protocol.');
        if (command.target && response.machine !== command.target)
          return reject(
            new PeerRefused('The machine behind ' + host + ' changed. Verify its identity before sending work.')
          );
        if (!response.ok) return reject(new PeerRefused(redact(String(response.error)).slice(0, 2000)));
        resolve(response.value as T);
      } catch {
        end('Incomplete response. Check the receipt before retrying.');
      }
    });
    child.stdin.end(input);
  });
}
export async function exchange(handler: (packet: Packet) => Promise<unknown>) {
  const id = machine().id;
  let size = 0;
  try {
    const chunks: Buffer[] = [];
    for await (const b of process.stdin) {
      size += b.length;
      if (size > maxPacket) throw Error('Request exceeds the transfer limit.');
      chunks.push(b);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (input?.protocol !== protocol || typeof input.op !== 'string') throw Error('Incompatible project protocol.');
    if (input.target !== undefined && input.target !== id) throw Error('Wrong destination machine.');
    const value = await handler(input);
    const out = JSON.stringify({ protocol, ok: true, machine: id, value });
    if (Buffer.byteLength(out) > maxPacket) throw Error('Reply exceeds the transfer limit.');
    process.stdout.write(out + '\n');
  } catch (e) {
    const error = redact(e instanceof Error ? e.message : String(e)).slice(0, 2000);
    process.stdout.write(JSON.stringify({ protocol, ok: false, machine: id, error }) + '\n');
  }
}
