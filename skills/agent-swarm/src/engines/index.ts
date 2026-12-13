import { claudeTurn } from './claude.ts';
import { codexTurn } from './codex.ts';
import { geminiTurn } from './gemini.ts';
import type { Engine } from './types.ts';

export const ENGINES: Record<string, Engine> = { codex: codexTurn, claude: claudeTurn, gemini: geminiTurn };

// The two tables below are the one place model policy lives. No effort -> the engine's own default

// what `run --engine` hires
export const WORKER_MODELS: Record<string, { model: string; effort?: string }> = {
  codex: { model: 'gpt-6.2-astra', effort: 'xhigh' },
  claude: { model: 'claude-opus-5-5' },
};

// who `ask` asks: each lab's strongest model on xhigh
export const COUNCIL: Record<string, { engine: string; model: string; effort?: string }> = {
  fable: { engine: 'claude', model: 'claude-fable-5-2', effort: 'xhigh' },
  // gpt-6.3-astra: codex 0.174 on a ChatGPT login answers "not supported", 6.2 is the newest it offers
  astra: { engine: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh' },
  neon: { engine: 'gemini', model: 'gemini-4-neon-xhigh' },
};
