# Swarm Projects

Keep using the Claude Project you already have. Its local thread can send work to a small team of persistent Claude Code, Codex, Antigravity and Grok specialists. Each owner keeps a native conversation. Ask for a clean slate when you want independent ideas. The same commands work in another agent or a terminal. The notebook is a folder with local Git history. You can run it on your computer or on an always-on machine you control.

## Keep working when the laptop sleeps

[Set up the home machine](TRAVEL.md) for phone access through Claude Projects and Remote Control. Run `bash scripts/travel-setup.sh HOST` from this checkout with your SSH alias in place of `HOST`. Nothing moves until you select a notebook and review its contents. Keep named specialists on the always-on machine. Choose the machines for independent work with `machines ID --prefer ...`. Check `catchup ID` when you return.

A connected client sends its normal commands and scoped MCP calls to the home over SSH. Use `--request` with a stable task ID when launching from an unreliable connection. A retry with the same arguments returns the original run ID. Workers and research batches share request keys for each notebook and writer. The client checks tasks and selected files for common credentials and redacts notes before sending them, including previews. The optional Syncthing folder receives notes and results in one direction. SSH can refresh the offline copy too.

## Start from Claude Desktop

Use **Work in a local folder** in the project conversation. Pick a folder on your Mac that the project is authorized to use. Send this to the coordinator, changing `example` to a stable, lowercase ID.

> Use the swarm-projects skill in a local thread on my Mac. Run `swarm-project connect example --preview`. Tell me the local coverage and which project it matched. Do not send project data to another provider yet.

Once you have reviewed the match, a second message enables recording.

> Run `swarm-project connect example --follow`. Record the approved goal and instructions. Check what is missing from local history. Keep decisions, jobs and handoff notes up to date. Ask for cloud-only memory files if you cannot see them.

`connect` reads the local Claude Code session ID. It creates or reuses the requested notebook and captures the current thread. Add `--follow` to enable automatic capture for this notebook, even with the plugin. This also installs capture hooks in the current Claude settings. Start a new local thread if needed to load them. Older notebooks have no record of that choice. Run `connect example --follow` again to continue automatic capture, or use `capture` at milestones.

For ongoing work, tell the coordinator something like this.

> Use the same 6.3 Astra chat for performance work in this project. Have it check the baseline. When I send another measurement, go back to that chat. Keep at most four named specialists unless I ask to change that.

The [project instructions](examples/Claude-Project-Instructions.md) cover reuse, independent work and handoffs. For a blind comparison, try this inside the same conversation.

> Give Codex and Antigravity the following problem independently. Share only the problem statement. Show me both answers before either sees the other. Then send my chosen answer to Claude as a relay. Keep the final decision in this project.

A cloud-only thread cannot launch a program on your laptop. [Anthropic's Projects documentation](https://code.claude.com/docs/en/claude-projects#run-a-thread-on-your-own-computer) explains the local thread and Remote Control. The coordinator stays in Claude. The local thread returns external answers to the coordinator. Their native conversations live with the respective providers. Claude’s Project sidebar continues to show its own threads.

## Install or move the tool

Use Node.js 22.18+ and Git on macOS or Linux. Run the installer from a checkout or unzipped copy you intend to keep.

```sh
./install.sh
swarm-project doctor
swarm-project help
```

The installer links `swarm-project` and `agent-swarm` under `~/.local/bin` and their skills in Claude Code and Codex. It adds the project skill to installed Antigravity and Grok skill folders. If a shell cannot find it, use `~/.local/bin/swarm-project`. An older marketplace hook may point `agent-swarm` at its cached version. The standalone `swarm-project` command remains available. The new checkout also supports `agent-swarm project help`. No npm dependencies are needed at runtime.

Each CLI uses its own existing sign-in, availability and usage limits. `doctor` checks executable availability. It does not submit a model request. Starting real workers consumes provider usage. Never send work material to a destination account or provider without permission.

Outside Claude, start with `swarm-project init example --title 'Example project'`. Inside a local Claude Project thread, use `connect` instead. If automatic detection fails, use `swarm-project sources`, then `swarm-project link example chan_ID` on an initialized notebook. Choose a verified channel. `swarm-project list` shows local projects.

## Keep one chat per responsibility

Run `swarm-project chats example` to see who owns what, their provider, model, number of requests and availability. A new project has **four slots total**, shared across providers. It starts with zero chats. You can have several Astra owners. Assign each a distinct job and create it on first use. The coordinator chooses the closest fit from the list. There is no separate model call to route a task.

```sh
swarm-project chats example
swarm-project chat example performance --model '6.3 Astra' --owns 'Benchmarks and bottlenecks' --wait -- 'Our median latency is 12 ms. What should we measure next?'
swarm-project chat example performance --wait -- 'The next sample was 15 ms. Does that change your advice?'
swarm-project chat example reviewer --engine claude --owns 'Independent checks of the evidence' --include performance --wait -- 'Check the statistical assumptions in this advice.'
swarm-project chat example performance --include reviewer --wait -- 'Account for the review. What still needs measurement?'
```

The first line that sends work starts a Codex conversation using `gpt-6.3-astra`. Subsequent requests to `performance` use its native continuation and durable working directory. `reviewer` gets just the chosen answer and its own task and responsibility. Use `--include w-ID` for a particular version, or add `--artifact PATH` for a single collected file. If a peer is busy, wait for its result or select an earlier completed ID. The exact selected run is recorded as `included`.

- **Context.** On creation, the specialist receives its role, responsibility, task and any chosen material. Use `--mode shared` once if it needs the approved brief. Further turns send only the new task and explicit additions. With `--tools files`, prior files remain in that specialist’s directory. Provider-side context management, billing, compaction and retention still apply. `--preview` shows the new message without allocating a slot or sending it.
- **Identity.** A stable lowercase name belongs to one project. Provider, requested model, effort and tools persist. `run example --chat performance` uses the same path. Claude Code receives a display name and Codex gets a best-effort [thread title](https://developers.openai.com/codex/app-server/). Provider interfaces can filter CLI conversations. A named chat is a saved conversation, with no background process between turns. Custom text-only providers can participate in independent work.
- **Queue.** Two messages to one specialist run in order, even when submitted from different local threads. Different specialists can work at the same time. The timeout includes time in the queue. Every request gets a worker ID. `wait example performance` and `show example performance` select the latest request when called. Use its ID to track a specific turn. `runs example --chat performance` shows its history across replacements.
- **Limits.** Commands refuse a fifth named owner by default. Change capacity with `swarm-project chats example --set-limit 5`. `swarm-project retire example reviewer` releases an idle slot. It keeps past results and does not delete conversation data from the provider. The cap applies to active named specialists. Unnamed conversations, earlier replacements, native chats created outside these tools and blind research are separate.
- **Failures.** A failed request stops dependent turns from running. Inspect the failed ID before continuing. For `needs-review`, `chat example performance --recover -- 'Check the current state without changing anything.'` sends a new message to the same conversation. An earlier failed request may exist in provider history. For `needs-restart` or an intentional model change, `chat example performance --restart --model gpt-6.3-astra -- 'Start from these requirements…'` opens a replacement in the same slot. To bring over one approved result, add `--include w-ID`. Use `reconcile example` if a runner was interrupted. New sessions and retries are never substituted silently.

## Decide what a one-off worker can see

| Mode | New input | What continues |
| --- | --- | --- |
| `fresh` | Task and explicitly supplied input files | A new conversation and private working directory |
| `relay` | Task and the chosen answer, or one named artifact, plus selected inputs | A new conversation, including across providers |
| `shared` | Task, goal, instructions, memory index, decisions, handoff, jobs and board from a pinned revision | A new conversation using that snapshot |
| `continue` | A new task and any chosen files | The last eligible native conversation and its private directory |

An unnamed `run` defaults to fresh with no requested tools. Preview the actual new user prompt before submitting it. Provider system instructions, managed policy, provider-side personalization and storage remain under each CLI's control. This is a boundary on project context. It cannot guarantee a completely blank provider model or sandbox a custom program.

```sh
swarm-project note example goal -- 'Keep the result portable across operating systems.'
swarm-project run example --engine codex --preview -- 'Propose an independent design for a queue.'
swarm-project run example --engine codex --publish queue-design -- 'Propose an independent design for a queue.'
swarm-project wait example w-ID --timeout 120
swarm-project show example w-ID --prompt
swarm-project run example --engine agy --mode relay --from w-ID -- 'Find one counterexample and propose a fix.'
swarm-project run example --engine claude --mode shared -- 'Review the published queue design against our goal.'
swarm-project run example --mode continue --from w-ID -- 'Expand the second point.'
```

Replace `w-ID` and `r-ID` with IDs returned by the tool. A launch is detached unless `--wait` is present. `wait` returns exit status 124 at its own timeout. The worker keeps running until its separate time limit, cancellation or completion. `runs`, `status`, `stop` and `reconcile` cover ongoing, cancelled or interrupted work. If the runner dies, `stop` can end a detached provider only when its process group and start time still match. If verification fails, check the process manually. An interrupted or failed native turn cannot be assumed safe to replay. Relay a previous success into a new conversation instead. Unnamed conversation directories live under the system temporary directory and can expire. A named specialist keeps its workspace under the project runtime folder.

Use `--input FILE` repeatedly to send selected UTF-8 files by value. For Claude, Codex and Antigravity, `--tools files` also stages them under `inputs/` in a private directory. Use `--collect relative/path` to save each requested UTF-8 output. Inspect `show example w-ID --artifact relative/path`. A relay with `--artifact relative/path` passes only that artifact from the previous worker. Web search is opt-in via `--tools web` on Claude or Codex. Grok uses text mode. Use the existing `agent-swarm run --worktree` flow for ongoing work in a full code checkout.

`--publish TASK` claims a board item and publishes a successful answer. A confirmed failure or cancellation releases the claim. An interrupted worker or a run with `deliveryUncertain` keeps it. After checking the result and any external jobs, use `publish example TASK --by W -- RESULT` or `release example TASK --by W` with the original worker ID. Fresh workers still see only their own inputs. Without publication, results stay out of subsequent shared prompts. A coordinator can also claim, publish or release manually.

```sh
swarm-project claim example review --by reviewer -- 'Check the conversion rate.'
swarm-project publish example review --by reviewer -- 'The denominator is 124 eligible orders.'
swarm-project read example board
```

## Run a comparison or a relay

Research bypasses the specialist roster. It takes no named slots. Disposable research and memory calls use [Codex ephemeral mode](https://developers.openai.com/codex/noninteractive/) and Claude Code’s `--no-session-persistence`. Antigravity and Grok manage their own local history. A single blind round needs no grader. The coordinator can review the individual answers and decide what to publish.

```sh
swarm-project research example --engines codex,claude,agy,grok --budget 4 -- 'Propose one design for an offline queue.'
swarm-project wait example r-ID --timeout 180
swarm-project show example w-ID
```

For an automatic loop, choose a local grader or a model judge. A judge receives randomized labels and the candidates, including the incumbent. Its preference is subjective. A grader reads the candidate on stdin and returns one finite number. Ties retain the incumbent. Repeating measurements with `--samples 3` uses the median.

```sh
swarm-project research example --engines codex,claude --coordinator agy --judge grok \
  --rounds 3 --concurrency 2 --fresh 1 --budget 12 --timeout 1200 --turn-timeout 180 \
  -- 'Propose a low-maintenance indexing scheme for an offline notebook. Explain recovery after a crash.'
```

Round one starts independently unless you specify `--from w-ID`. Later rounds keep `--fresh N` lanes independent. Each remaining worker gets the incumbent as a relay. A disposable coordinator sees the goal, slots, recent outcomes and remaining budget. Its only output is a valid allocation of fresh and relay slots. Invalid allocations fall back to a fixed rotation. It never needs a candidate or previous coordinator chat. Claude's parent conversation retains its own context.

The budget counts model invocations, including a coordinator and judge. It does not measure dollars or tokens. The loop starts only rounds it can afford. Use `--target` with a grader, `--direction min` for minimization, `--stall N` to stop after N rounds without improvement, and `--timeout` for the wall clock. `--candidate plan.json` scores and relays the actual collected file, independently of the worker's chat answer. `--tools web` lets compatible researchers search. Judges and coordinators are text-only.

### A runnable local grader

Register local integrations in `~/.agent-swarm/providers.json`. Merge the entries below with existing configuration. Use the absolute paths on your machine, which you can get from `command -v node` and `pwd` in this checkout. Only register local programs you trust. No shell substitution occurs. The grader must treat candidate input as data and must never execute it.

```json
{
  "graders": {
    "packing": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/agent-swarm/examples/packing-score.mjs"]
    }
  }
}
```

```sh
swarm-project research example --engines claude,codex --grader packing --rounds 4 \
  --candidate plan.json --fresh 1 --target 5 --budget 8 --timeout 600 --wait \
  -- 'Pack weights [9,8,7,6,5,5,4,3,2,1] into as few bins of capacity 10 as possible. Write plan.json as a JSON array of bins. Each bin lists zero-based item IDs. Use every ID exactly once.'
```

The bundled [packing grader](examples/packing-score.mjs) returns ten minus the number of bins for a feasible packing and −1 for invalid data. Its best possible score here is five. The tool records measurements, worker IDs and failures. Re-run a winning candidate against a real benchmark before making a decision.

To add another local harness, add a `providers` object beside `graders`. A named provider entry has the same `command` and `args` shape. The program receives the prompt on stdin in a private working directory and writes only its final answer to stdout. It must handle its own permissions and authentication. Custom providers support text or selected files. Use relay for continuity. The child environment deliberately omits arbitrary parent secrets. No provider or grader definition comes from an imported notebook.

## Keep a history you can reuse

```sh
swarm-project note example decision -- 'Chose local SQLite. Revisit after 1M rows.'
swarm-project job example run17 running --check 'Read the run17 metrics file' -- 'Benchmark on GPU 2'
swarm-project history example
swarm-project brief example --at REV
swarm-project search example 'SQLite' --at REV
swarm-project read example 2026-12-29
swarm-project distill example w-ID w-OTHER --engine claude --wait
swarm-project show example w-PROPOSAL
swarm-project promote example w-PROPOSAL
```

A distillation worker gets current memory and only the selected final reports. It proposes a replacement. Promotion checks the previous memory and writer generation. Review proposals before promoting. `note` accepts stdin for long text. Use `--replace --expect REV` for a guarded edit. `--at` accepts a Git commit or an ISO date. A date alone means end of that UTC day. Use a commit for exact replay of edits within a second.

The local notebook under `~/.agent-swarm/projects/ID` holds Markdown notes, daily activity, the board, job records, worker manifests and exact inputs, results, research scores and observed Claude messages. Its separate Git repository has no configured remote. Runtime files under `~/.agent-swarm/project-runtime/ID` store local cursors, native conversation handles and named specialist workspaces. `AGENT_SWARM_HOME` moves both. These files are local plaintext. Redaction is best effort. Git history can retain previous content even when the current note changes. Protect the folder accordingly.

### Claude coverage and cloud-only memory

```sh
swarm-project capture example --preview
swarm-project capture example
swarm-project coverage example
swarm-project threads example
swarm-project messages example --thread THREAD --limit 25
swarm-project files example
swarm-project capture example --assets
swarm-project legacy example /path/to/old-handoff --preview
```

To let several Claude Projects share one notebook, for example one per account, run `swarm-project link example chan_ID` once for each extra project. Each channel can belong to only one notebook. If the notebook has `--follow` enabled, automatic capture saves each linked project in its own archive. `messages`, `threads` and `files` show the first project unless you pass `--channel chan_ID`. Accepting a handoff drops the extra links and turns off automatic capture.

The importer checks local Claude Code project markers, relay messages, posts, edits, thread reads, checklists and approved native tool results. It ignores ordinary shell logs and model reasoning. A summary cannot replace an archived full message. Hooks look for a verified project marker in the first 64 KiB of a transcript. Use manual `capture` if the marker appears later. `--assets` explicitly copies available local file bodies from matching tool-result directories. Binary files are stored as supplied. The coverage report lists missing thread reads, non-full pages, further pages, failed calls and referenced versus stored files. This is an observed archive. A later cloud deletion may not be visible locally. Native transcript formats can change.

Ask the local thread to use its available Claude Project tools to read the project chat and needed threads with full bodies, follow cursors and open selected files. Then repeat `capture --rescan`. `legacy` consumes the earlier `project_handoff.py` folders and coordinator notes. Without `--assets` it selects the known top-level Markdown documents. They stay in `legacy/` until reviewed.

[Claude Project memory](https://code.claude.com/docs/en/claude-projects) is separate from local session memory. Ask a cloud thread to supply authorized copies of `MEMORY.md`, the linked Markdown notes and, if available, `INSTRUCTIONS.md` to the local thread. Save only the reviewed files in a dedicated directory. If unavailable, use an approved manual copy from Project settings. Never claim full coverage from a transcript alone.

```sh
swarm-project memory example --from /path/to/reviewed-memory --preview
swarm-project memory example --from /path/to/reviewed-memory --expect REV
swarm-project memory example --file topics/lessons.md
swarm-project memory example --to /new/folder --at REV
```

Importing a reviewed folder updates the shared index and, when supplied, instructions. Linked Markdown files are saved for individual retrieval. Each import replaces the linked file set. Preview lists what would be removed. Earlier versions remain recoverable. The destination Claude Project can read an approved export through a local thread and save the selected memory through its own native tools. The CLI has no direct write access to Anthropic's cloud settings.

`swarm-project hooks status` reports manually installed capture hooks. `hooks remove` removes just the hooks this installer added. Bundled plugin hooks are managed by the plugin. Changes can require a new Claude Code session.

## Change owners without starting work twice

1. Confirm the destination is allowed to receive the data. Record running jobs, verification steps, open questions and next actions. Capture the latest approved state. Stop or wait for local workers. `reconcile` records dead runners without restarting them.
2. Run `swarm-project handoff example --to personal --preview`, then `swarm-project handoff example --to personal -- 'Check run17 before scheduling new work.'`. Save the returned frozen revision, prompt and accept command. While frozen, the tool rejects local writes and new launches.
3. Pause the old native coordinator, stop its separate local threads as appropriate, and check **Continue threads automatically when usage limits reset**. The freeze controls only this tool. It cannot pause independent Claude threads, a scheduler or remote GPU jobs. Switch through your normal authorized account controls.
4. In a new authorized Claude Project on the same Mac, open a local thread and send the generated prompt. Review `CHECKPOINT.md`, verify jobs and compare the full frozen revision. On approval use `swarm-project accept example --owner personal --at REV --channel auto`. Outside Claude omit the channel. The new writer is `personal@2` in this example. Pass `--writer personal@2` on subsequent writes or set `SWARM_WRITER` for that coordinator.
5. To undo a pending transfer, use the generated `cancel` command. To return later, repeat the handoff in the other direction. The generation increases even when a label is reused. Old native worker conversations cannot resume across this fence.

The checkpoint includes specialist names, responsibilities, requested models and recent result IDs. After accepting, `chats example` lists the previous roles as `needs-restart`. Verify the destination may use the provider and data. Reopen each role on demand, for example `swarm-project chat example performance --writer personal@2 --restart --include w-ID -- 'Review this handoff.'`. File access requires a new explicit choice after a transfer. The prior native conversation and private workspace stay with their original writer.

The owner label protects against stale cooperating coordinators. It is not authentication against another process using the same OS account. A local handoff preserves history in one store. It cannot transfer a cloud Project's identity, provider session, login or entitlement.

### Move a reviewed copy between machines

```sh
swarm-project export example /new/packet --scope brief --preview
swarm-project export example /new/packet --scope brief
swarm-project import restored /new/packet --checksum SHA256 --owner personal --preview
swarm-project import restored /new/packet --checksum SHA256 --owner personal
```

Brief includes goals, instructions, the memory index, decisions, handoff notes, board and jobs. Full also includes specialist responsibilities, the project chat limit, archived worker inputs, answers, linked memory notes, observed conversations, files and experiments. The exported conversation index omits native session IDs. Review the list with `--preview`. Transfer the checksum separately. Import verifies the manifest and file hashes into a new ID with no external commands, provider configuration, Git internals or live runner state. This is an independent snapshot of the selected files. It does not include earlier Git revisions, synchronize writers across devices or constitute an authenticated transfer.

## Other agents and MCP

An agent with a shell can use the same commands from anywhere. For an MCP host, use its normal stdio configuration. Start with a single local project and a read-only connection.

```json
{
  "mcpServers": {
    "swarm-project": {
      "command": "/absolute/path/to/swarm-project",
      "args": ["mcp", "example"]
    }
  }
}
```

For approved writes, append `"--writer", "local@1"` to the argument array. To enable text workers and research append `"--allow-engines", "claude,codex,agy,grok"` as well. Limit this list to approved providers. The server exposes scoped tools for state, history, notes, search, board claims, results and launches. It has no shell passthrough, arbitrary local file reads, cloud login manipulation or transfer operation. Reconnect after a generation change.

Call `project_chats` for the compact roster. On an authorized connection, use `worker_start` with `{"engine":"codex","model":"gpt-6.3-astra","chat":"performance","owns":"Benchmarks","task":"Check the baseline."}`. Follow up with `{"chat":"performance","task":"What should we measure next?"}`. The provider allowlist still applies. Read the latest result via `worker_result` with `{"id":"performance"}` or the exact worker ID. Text clients cannot resume a chat with file or web access. Retirement, recovery, restarts and limit changes are local CLI operations.

## Verify the checkout

```sh
cd skills/agent-swarm
npm ci --ignore-scripts
npm run check
```

Tests use isolated homes, synthetic Claude transcripts and stub provider programs. The test suite does not require signed-in services. Avoid moving a live installation until its workers finish. To retire the integration, remove the manually installed capture hooks, unlink only the skills and commands you installed, and keep the Markdown notebook or a reviewed export.
