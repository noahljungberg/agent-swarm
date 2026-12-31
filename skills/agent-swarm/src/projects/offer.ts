// An optional foreground laptop connection. The home end only relays worker packets over its existing SSH stdio.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { workerRequest } from './compute.ts';
import { localInfo, plan } from './fleet.ts';
import { type Binding } from './home.ts';
import { engines, normalize, type Control } from './providers.ts';
import { Project, atomic, authorize, digest, json, key, readText, redact, uid, writerID } from './storage.ts';
import { type Packet, PeerRefused, Unreachable, machine, protocol, sshArgs } from './transport.ts';

export const laptop = '+laptop';
const marker = (p: Project) => join(p.live, 'offer.json');
const encode = (value: unknown) => JSON.stringify(value) + '\n';
const max = 16 * 1024 * 1024;
function line(text: string) {
  if (text.length > max) throw Error('Oversized laptop message.');
  return JSON.parse(text);
}
function channel(p: Project) {
  const { dir } = JSON.parse(readText(marker(p), 1024));
  if (typeof dir !== 'string' || !/^\/tmp\/swarm-offer-[a-zA-Z0-9]{6}$/.test(dir))
    throw Error('Invalid laptop connection.');
  const s = lstatSync(dir);
  if (!s.isDirectory() || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0)
    throw Error('Invalid laptop directory.');
  return join(dir, 'worker');
}
// Only the home user's processes can reach this temporary Unix socket. It never binds a network address.
export function contact<T>(p: Project, packet: Packet, timeout: number, control?: Control): Promise<T> {
  return new Promise((resolve, reject) => {
    let path: string;
    try {
      path = channel(p);
    } catch {
      return reject(new Unreachable('Laptop is not offering work.'));
    }
    const socket = createConnection(path);
    let response = '';
    const fail = () => {
      socket.destroy();
      reject(new Unreachable('Laptop disconnected.'));
    };
    const timer = setTimeout(fail, timeout);
    const poll =
      control &&
      setInterval(() => {
        if (control.cancelled() || Date.now() >= control.deadline) fail();
      }, 150);
    socket.once('close', () => {
      clearTimeout(timer);
      clearInterval(poll);
    });
    socket.on('error', fail);
    socket.setEncoding('utf8');
    socket.on('data', (data) => {
      response += data;
      if (response.length > max) fail();
    });
    socket.on('end', () => {
      try {
        const r = line(response);
        if (!r.ok) return reject(new PeerRefused(String(r.error ?? 'Laptop declined this request.')));
        resolve(r.value);
      } catch {
        fail();
      }
    });
    socket.end(encode(packet));
  });
}
export async function receiveOffer() {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const iterator = input[Symbol.asyncIterator]();
  const first = await iterator.next();
  if (first.done) throw Error('Missing laptop registration.');
  const hello = line(first.value);
  if (hello.protocol !== protocol || hello.target !== machine().id || !/^([a-f0-9]{16})$/.test(hello.client))
    throw Error('Wrong laptop destination.');
  const p = new Project(key(hello.project, 'project'));
  const writer = p.transaction(hello.writer, (m) => {
    if (!plan(p).prefer.includes(laptop)) throw Error('Enable +laptop in machines ' + p.name + ' --prefer first.');
    return writerID(m);
  });
  const dir = mkdtempSync('/tmp/swarm-offer-');
  const pending = new Map<string, Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    const seq = uid();
    const fail = () => socket.destroy();
    socket.on('error', fail);
    socket.once('close', () => pending.delete(seq));
    socket.setTimeout(30000, fail);
    socket.setEncoding('utf8');
    let body = '';
    socket.on('data', (data) => {
      body += data;
      if (body.length > max) fail();
    });
    socket.on('end', () => {
      try {
        p.assertLocal();
        authorize(p.meta(), writer);
        if (pending.size >= 64 || channel(p) !== join(dir, 'worker') || !plan(p).prefer.includes(laptop)) return fail();
        const packet = line(body);
        if (packet.project !== p.name) return fail();
        pending.set(seq, socket);
        process.stdout.write(encode({ seq, packet, at: Date.now() }));
      } catch {
        fail();
      }
    });
  });
  const stop = () => {
    input.close();
    process.stdin.destroy();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    server.listen(join(dir, 'worker'));
    await once(server, 'listening');
    p.transaction(writer, () => {
      if (existsSync(marker(p))) {
        const old = JSON.parse(readText(marker(p), 1024));
        if (old.client !== hello.client) throw Error('Another laptop is registered for this notebook.');
      }
      atomic(marker(p), json({ dir, client: hello.client }));
    });
    process.stdout.write(encode({ ready: true, home: machine().id, writer }));
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      const response = line(next.value);
      pending.get(response.seq)?.end(encode(response));
      pending.delete(response.seq);
    }
  } finally {
    for (const s of pending.values()) s.destroy();
    server.close();
    try {
      p.lock(() => {
        if (existsSync(marker(p)) && channel(p) === join(dir, 'worker')) unlinkSync(marker(p));
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
export async function offer(p: Project, b: Binding, writer: string | undefined, selected: string, budget: number) {
  const me = localInfo();
  const providers = [...new Set(selected.split(',').map(normalize))];
  if (!providers.length || providers.some((e) => !engines.includes(e) || !me.providers.includes(e)))
    throw Error('Choose installed native providers for --engines.');
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 512)
    throw Error('Choose a turn budget between 1 and 512.');
  const link = spawn('ssh', sshArgs(b.host, true));
  let diagnostic = '';
  link.stderr.setEncoding('utf8');
  link.stderr.on('data', (s: string) => {
    diagnostic = (diagnostic + s).slice(-4096);
    if (/tailscale ssh requires|login\.tailscale\.com\/a\//i.test(diagnostic)) {
      diagnostic = 'Approve Tailscale SSH with ssh ' + b.host + ' and retry.';
      link.kill();
    }
  });
  const closed = once(link, 'close').catch(() => [1]);
  link.stdin.on('error', () => {});
  const stop = () => link.stdin.end();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const input = createInterface({ input: link.stdout, crlfDelay: Infinity });
  const spent = new Set<string>();
  let registered = false;
  async function answer({ seq, packet, at }: { seq: string; packet: Packet; at: number }) {
    try {
      if (!registered || packet.project !== p.name || !['info', 'submit', 'result', 'cancel'].includes(packet.op))
        throw Error('Unsupported laptop operation.');
      if (packet.op === 'info') {
        link.stdin.write(
          encode({
            seq,
            ok: true,
            value: { ...me, providers: spent.size < budget ? providers : [], remaining: budget - spent.size },
          })
        );
        return;
      }
      if (packet.target !== me.id || typeof packet.group !== 'string' || !/^[a-f0-9]{64}$/.test(packet.group))
        throw Error('Invalid laptop receipt.');
      const group = digest(json([b.machine, p.name, writer ?? 'local@1', packet.group]));
      if (packet.op === 'submit') {
        if (!Number.isSafeInteger(at) || Math.abs(Date.now() - at) > 10000)
          throw Error('Expired offer. Check both clocks.');
        if (
          packet.chat ||
          packet.previous ||
          packet.tools !== 'none' ||
          !providers.includes(String(packet.engine)) ||
          packet.disposable !== true
        )
          throw Error('Laptop offers accept only independent text tasks on selected providers.');
        const ticket = group + '/' + packet.id;
        if (!spent.has(ticket) && spent.size >= budget) throw Error('Laptop turn budget exhausted.');
        spent.add(ticket);
      }
      const value = await workerRequest({ ...packet, group });
      link.stdin.write(encode({ seq, ok: true, value }));
    } catch (e) {
      link.stdin.write(encode({ seq, ok: false, error: redact((e as Error).message).slice(0, 1000) }));
    }
  }
  link.stdin.write(encode({ protocol, target: b.machine, project: p.name, client: me.id, writer }));
  try {
    for await (const raw of input) {
      const item = line(raw);
      if (!registered) {
        if (!item.ready || item.home !== b.machine || item.writer !== (writer ?? 'local@1'))
          throw Error('Check the approved home and writer.');
        registered = true;
        process.stderr.write(
          'Offering ' +
            providers.join(', ') +
            ' to ' +
            b.host +
            ' for ' +
            p.name +
            ' · ' +
            budget +
            ' text turns. Ctrl-C to disconnect.\n'
        );
      } else void answer(item);
    }
    const [code] = await closed;
    if (!registered || code !== 0) {
      let message = 'Laptop connection ended. Verify the home, writer and SSH access.';
      if (diagnostic.startsWith('Approve Tailscale')) message = diagnostic;
      else
        try {
          message = String(JSON.parse(diagnostic).error || message);
        } catch {}
      throw Error(message);
    }
    return { project: p.name, turns: spent.size, disconnected: true };
  } finally {
    link.kill();
  }
}
