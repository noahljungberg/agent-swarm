---
name: swarm-projects
description: Use for Claude Projects, travel between an always-on home and a laptop, persistent named specialists, GPT-6.3 Astra delegation, local project memory, account handoffs, independent agents and research relays through Claude, Codex, Grok or Antigravity. Use the existing host as coordinator and call the local swarm-project CLI.
---

# Swarm Projects

Keep the user in their current conversation. Use `swarm-project` on PATH, then `~/.local/bin/swarm-project` if needed. Run `swarm-project help` for exact options. The CLI returns JSON. An MCP host may expose equivalent scoped tools such as `project_status` and `worker_start`.

## Start in Claude Projects

1. Use a Claude Project thread running on the user's computer. A cloud-only coordinator should delegate to that local thread using the native project tools available to it. Never claim access to local files from the cloud.
2. Run `swarm-project list` first. For a new link use a short stable project ID and `swarm-project connect ID --preview`. On approval to record this project, run `swarm-project connect ID`. Include `--follow` if the user requested ongoing automatic capture. The flag enables capture for this notebook and its linked projects, including when the plugin supplies hooks. Older notebooks need the flag once to resume automatic capture. If the current thread is not detectable, use `sources` and match the actual project ID. Never guess based on a similar name.
   To share an existing notebook with a second Claude Project, on approval run `swarm-project link ID auto` from its local thread, then `connect ID`. The first project stays linked. Read the second archive with `--channel chan_ID`.
3. For an independent project outside Claude use `swarm-project init ID`. Reuse an existing project instead of resetting it. Read `status ID` to see ownership and pending work. Read `brief ID` only if the task needs the project context. A named owner or later generation requires `--writer OWNER@N` on writes. Stop when frozen or if the expected generation changed. Never obtain a more recent writer just to bypass that check.
4. For a cloud memory handoff, ask the coordinator to supply an authorized copy of `MEMORY.md` and its linked Markdown notes in a dedicated local folder. Include `INSTRUCTIONS.md` if available. Inspect `swarm-project memory ID --from DIR --preview` and use `--expect REV` to import the reviewed folder. The index and instructions become shared. Read supporting files with `memory ID --file NAME`. Use `memory ID --to NEW_DIR --at REV` to recover an older version.
5. Save the user-approved goal, constraints and known instructions with `note ID goal` and `note ID instructions`. Use stdin for multi-line content. Record decisions, rejected directions, evidence, external job identifiers and verification steps when they change. Do not copy passwords, private keys or login material.
6. Where Claude provides native tools, read the project chat and needed threads with full bodies, then follow pagination until the requested scope is covered. Read approved project files through the native interface. Run `capture ID` and inspect `coverage ID`. Use `capture ID --assets` only for approved file bodies. Read `messages ID`, `files ID` and `threads ID` as needed. Report gaps, especially unavailable cloud memory. Only the local Claude thread can call its native project tools. Post verified results back through that thread.

## Work from a phone or another computer

- Keep the Claude Project as coordinator. When the user has chosen a project home, direct its local thread to `~/SwarmProjects` on that machine. The travel laptop may be asleep. Reuse an existing connected thread when possible. A remote thread may need a selected note from the notebook because native project memory is not loaded there automatically.
- Run `swarm-project home ID` to see whether this computer is the owner or a client. Use `catchup ID` or `project_catchup` for next steps, active jobs, recent results and uncertain runs. A response with `offline: true` is a dated snapshot. Do not start or change work on the strength of a snapshot.
- Use the existing machine policy. `local` in a routed notebook means its home. Keep persistent roles on their original host. Let fresh tasks use the configured fallback order. Do not move a notebook, add providers, start a laptop offer, pair devices or enable automatic retries without the user's approval.
- For each distinct launch, use a unique lowercase `--request` such as `baseline-dec30-1`, or the MCP `request` field. Check `runs ID` after an interruption. If delivery was uncertain, repeat only with that same key and identical arguments. For an interrupted worker use `receipt ID W`. Review a recovered answer before accepting it. Check real external jobs independently.
- Local capture hooks run on the authoritative computer. Use `connect` or `capture` from the correct Claude Project thread there. When the notebook moves, review the project links and the capture coverage again. Never choose a different account automatically.

## Reuse a specialist for ongoing work

When asked to delegate ordinary work, keep a small team of persistent provider chats. Check `swarm-project chats ID` or `project_chats` first, especially after compaction or a coordinator change. Match the task to an existing responsibility and respect the user's requested model. Use the same name even if the chat is busy. One chat works in order. Separate owners can work concurrently.

- Create a specialist only for a gap in ownership. Give it a stable lowercase name and a short responsibility. A request for 6.3 Astra means Codex with `--model gpt-6.3-astra`. Multiple specialists may use that same model. The project starts empty and has room for four across all providers by default. Never fill unused slots just because they exist.
- On follow-ups send only the new question, constraints and relevant changes. The provider retains the conversation and private working directory. Do not resend the whole brief, a transcript or the role on every turn. Add `--mode shared` on creation only if the specialist needs the approved brief. For one approved peer answer use `--include NAME` or `--include W`, optionally with `--artifact PATH`. Use `--preview` to see the new material.
- If an owner is busy, an additional request to it queues behind the earlier turn. Check `status ID` before submitting duplicate work. Use the worker ID when you need a specific result. A name selects the latest request at read time. Tell the user which role handled the task and whether it resumed.
- If full, prefer the existing responsible owner. Never evade the limit by dispatching unrelated unnamed workers. Change the limit via `chats ID --set-limit N` or release an idle role with `retire ID NAME` only if requested. For `needs-review` inspect the failed run and external effects before sending a new message with `--recover`. Do not replay a failed task automatically. For `needs-restart` or a different model, use `--restart` only for an intentional replacement. After a transfer use a reviewed summary or selected result to restore context as needed.

```bash
swarm-project chats ID
swarm-project chat ID performance --model gpt-6.3-astra --owns 'Benchmarks and bottlenecks' -- 'Check the baseline.'
swarm-project wait ID performance
swarm-project chat ID performance -- 'Which measurement should we repeat?'
swarm-project wait ID performance
swarm-project chat ID reviewer --engine claude --owns 'Review evidence' --include performance -- 'Check for confounders.'
```

With MCP, call `worker_start` with `chat`, `engine`, `model` if requested, `owns` and `task` on first use. Later send only `chat` and `task`. `worker_result` accepts the name in `id`. Use `include` for one approved result. MCP supports only authorized providers and text chats.

## Choose context explicitly for independent work

- `fresh` starts a new conversation with just the task and selected input files. Keep the prompt neutral. Exclude prior solutions, preferred architectures, scores, team opinions and project notes when asking for an independent idea.
- `relay --from W` starts a new conversation with a selected answer. Add `--artifact PATH` to pass a single collected file instead. Relay can cross providers.
- `shared` adds the approved brief, jobs and board. Use `--at REV` to pin an older snapshot. New publications are available to later shared runs.
- `continue --from W` resumes an unnamed one-off worker by ID. Use `chat ID NAME` for an ongoing specialist.

Preview sensitive context with `--preview`. Use only approved providers, data and budgets. Provider policies and system instructions still apply. The private directory isolates project inputs but does not sandbox an arbitrary installed executable.

```bash
swarm-project run ID --engine codex --mode fresh -- 'Propose a design given only these requirements ...'
swarm-project wait ID W --timeout 120
swarm-project run ID --engine agy --mode relay --from W -- 'Find one counterexample and propose a correction.'
swarm-project run ID --engine claude --mode shared --at REV -- 'Check the proposal against the recorded constraints.'
```

Use `--tools files --input PATH --collect OUTPUT` for named UTF-8 files, or `--tools web` for web search on supported providers. Source folders are never passed automatically. Inspect `show ID W --prompt` to audit the exact new input. A wait timeout leaves the run active. Use `stop ID W` or `stop ID R` for cancellation.

## Compare and collaborate

Include `--publish TASK` on a run to reserve the task and publish its result to future shared workers. A confirmed failure or cancellation releases the claim. Interrupted or unconfirmed work stays claimed until reviewed. Use the original worker ID as the claimant when publishing or releasing it. For manual collaboration use `claim ID TASK --by NAME -- DESCRIPTION`, then `publish ID TASK --by NAME -- RESULT` or `release ID TASK --by NAME`. Read existing claims before scheduling collaborators. Share reports explicitly. Worker answers remain separate until published.

For a clean slate or blind comparison, use unnamed `run --mode fresh` or `research`. Never give these tasks to a specialist with existing context. For a blind comparison run one round, collect each answer, then compare. For relays, use a registered local grader when possible. A judge gives a model preference. The coordinator is recreated each round with the goal, recent metrics and capacity. It never needs a candidate. Keep one fresh slot for exploration when useful.

```bash
swarm-project research ID --engines codex,claude,agy,grok --budget 4 -- 'Independent task'
swarm-project research ID --engines claude,codex --grader quality --samples 3 --rounds 4 --fresh 1 --coordinator agy --budget 12 --timeout 1800 -- 'Return one candidate.'
swarm-project wait ID R --timeout 120
swarm-project show ID W
```

Use named graders only after the user has configured and approved them. Never execute generated candidates as part of scoring. Inspect each failure and the stopping reason. Distill selected evidence with `distill ID W1 W2 --engine claude`, review the proposal with `show` and use `promote ID W` only after approval. Keep the user-facing project coordinator's own context distinct from disposable workers.

## Handoff

When asked to change accounts, record what is running, what is waiting and what requires approval. Use `job ID JOB running --check 'How to verify' -- 'Description'`. Capture the final project state and review `handoff ID --to LABEL --preview`. Resolve active tool runs. Freeze via `handoff ID --to LABEL -- 'Next steps'`. Return the exact checkpoint revision and destination prompt. Leave live external jobs alone.

The user controls account sign-in, permission to transfer data, pausing old native threads and automatic usage-limit resumption. Never switch logins, copy session data or route around a service limit. Read the checkpoint in a new authorized local thread. Accept the exact frozen revision only on authorization. Reconcile external jobs before doing new work. Subsequent writes require the new writer generation. Use a reviewed brief export for a smaller transfer. A snapshot is independent and cannot lock its source.
