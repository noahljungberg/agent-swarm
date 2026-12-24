// The contract between the worker loop and an engine. Types only

export interface TurnRequest {
  session: string | null;       // the engine's own conversation id, null -> start a fresh one
  prompt: string;
  advisor: boolean;             // answers only: read-only tools + web search, none of the user's hooks or plugins
  attached: boolean;            // the session is a chat the user already had, not one we started
  rules: string;                // standing worker rules, goes in the engine's system-level slot. Not sent for an advisor
  cwd: string;
  model: string;                // a family (astra, opus) -> its newest model, or a full id
  effort?: string | undefined;  // unset -> the engine's own default
  onSession(id: string): void;  // called as soon as the id is known, so a killed turn stays resumable
  onModel(id: string): void;    // the full id this turn runs on
  onLog(line: string): void;    // one line per thing the worker did
}

// One turn = one engine process. It resumes req.session, runs the prompt, exits. Resolves with the reply
export type Engine = (req: TurnRequest) => Promise<string>;

// The engine no longer has the saved session (pruned transcript, wiped home) -> caller starts over fresh
export class SessionLostError extends Error {}
