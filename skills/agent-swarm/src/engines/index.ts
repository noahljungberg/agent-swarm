import type { Chat } from './chats.ts';
import { claudeChats, claudeTurn } from './claude.ts';
import { codexChats, codexTurn } from './codex.ts';
import { geminiChats, geminiTurn } from './gemini.ts';
import type { Engine } from './types.ts';

export const ENGINES: Record<string, Engine> = { codex: codexTurn, claude: claudeTurn, gemini: geminiTurn };

// the chats the user already has in each engine, for `chats` and `ask --chat`
export const CHATS: Record<string, (words: string[]) => Chat[] | Promise<Chat[]>> = { codex: codexChats, claude: claudeChats, gemini: geminiChats };

// The two tables below are the one place model policy lives. They name families, never versions: every turn
// runs on the newest one the engine's CLI offers. No effort -> the engine's own default

// what `run --engine` hires
export const WORKER_MODELS: Record<string, { model: string; effort?: string }> = {
  codex: { model: 'astra', effort: 'xhigh' },
  claude: { model: 'opus' },
};

// who `ask` asks: each lab's strongest model on xhigh
export const COUNCIL: Record<string, { engine: string; model: string; effort?: string }> = {
  fable: { engine: 'claude', model: 'fable', effort: 'xhigh' },
  astra: { engine: 'codex', model: 'astra', effort: 'xhigh' },
  neon: { engine: 'gemini', model: 'neon', effort: 'xhigh' },
};
