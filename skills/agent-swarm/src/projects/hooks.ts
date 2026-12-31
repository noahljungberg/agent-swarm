import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomic, json, locked, readText } from './storage.ts';

const quoted = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const tag = ' # swarm-project capture v1';
const events = ['PostToolUse', 'Stop', 'SessionEnd'];
type Group = { matcher?: string; hooks: Record<string, unknown>[] };
function mine(hook: Record<string, unknown>) {
  return hook.type === 'command' && typeof hook.command === 'string' && hook.command.endsWith(tag);
}
// The CLI installer is optional. Plugin installations already ship the same lifecycle hooks.
export function setupHooks(action: string) {
  if (!['status', 'install', 'remove'].includes(action)) throw Error('Use hooks status, install or remove.');
  const dir = resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
  const settings = join(dir, 'settings.json');
  function apply() {
    const input = existsSync(settings) ? readText(settings) : '{}';
    let obj;
    try {
      obj = JSON.parse(input);
    } catch {
      throw Error('Claude settings are not plain JSON. Register hooks/hooks.json manually or run capture on demand.');
    }
    if (
      !obj ||
      Array.isArray(obj) ||
      typeof obj !== 'object' ||
      (obj.hooks && (typeof obj.hooks !== 'object' || Array.isArray(obj.hooks)))
    )
      throw Error('Unexpected Claude settings structure.');
    const hooks = obj.hooks ?? {};
    const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
    const command = quoted(process.execPath) + ' ' + quoted(cli) + ' hook' + tag;
    const present: string[] = [];
    for (const event of events) {
      const current: Group[] = hooks[event] ?? [];
      if (!Array.isArray(current) || current.some((g) => !Array.isArray(g.hooks)))
        throw Error('Unexpected Claude hook settings. No change made.');
      if (current.some((g) => g.hooks.some(mine))) present.push(event);
      if (action === 'status') continue;
      const clean = current.flatMap((g) => {
        if (!g.hooks.some(mine)) return [g];
        const other = g.hooks.filter((h) => !mine(h));
        return other.length ? [{ ...g, hooks: other }] : [];
      });
      if (action === 'install')
        clean.push({
          ...(event === 'PostToolUse' ? { matcher: '^mcp__hearthbot__.*' } : {}),
          hooks: [{ type: 'command', command, timeout: 30, ...(event === 'SessionEnd' ? {} : { async: true }) }],
        });
      if (clean.length) hooks[event] = clean;
      else delete hooks[event];
    }
    const installed = action === 'status' ? present : action === 'install' ? events : [];
    if (action !== 'status' && (present.length || action === 'install')) {
      obj.hooks = hooks;
      if ((existsSync(settings) ? readText(settings) : '{}') !== input) throw Error('Claude settings changed. Retry.');
      if (JSON.stringify(obj) !== JSON.stringify(JSON.parse(input))) atomic(settings, json(obj));
    }
    return {
      settings,
      installed,
      scope: 'Only linked local Claude Projects in notebooks connected with --follow. No file bodies unless requested manually with --assets.',
      restart: action !== 'status',
    };
  }
  return action === 'status' ? apply() : locked(join(dir, '.swarm-project-hooks.lock'), apply);
}
