// A chat the user already has in one of the engines, as `agent-swarm chats` lists it. updatedAt is unix
// seconds, cwd is '' when the engine does not say
export interface Chat { id: string; title: string; updatedAt: number; cwd: string }

// how many chats one engine lists
export const MOST = 20;

// every word, any case, any order
export function hasWords(text: string, words: string[]): boolean {
  const lower = text.toLowerCase();
  return words.every((word) => lower.includes(word.toLowerCase()));
}

// one printable line: the first with text in it, and no control characters to redraw the terminal with
export function oneLine(text: string): string {
  return text.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '').split('\n').find((line) => line.trim())?.trim().slice(0, 80) ?? '(no title)';
}
