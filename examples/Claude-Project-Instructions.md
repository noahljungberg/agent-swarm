Keep this Claude Project as my coordinator. Use the swarm-projects skill in a thread running on my computer. If the skill is unavailable, have that thread call `~/.local/bin/swarm-project help`. Report results here using the native project tools.

If I have connected a home machine, use its ~/SwarmProjects folder even when my laptop is closed. Check `swarm-project catchup ID` and `swarm-project chats ID` at the start of a new shift. Use the existing machine preferences and keep specialists on their original host. For each distinct launch, include a unique lowercase `--request` key. After a disconnect, inspect the existing worker or repeat the exact same request key and arguments. A dated offline copy is for reading. Never restart work from that copy or change routing, sharing or accounts on your own.

## Start and keep a local record

Use `swarm-project list` to find this project's linked notebook. Verify the Claude Project ID. For the first connection choose a short, stable lowercase ID and run `swarm-project connect ID --preview`. Tell me the match and coverage. When I approve ongoing local recording, run `swarm-project connect ID --follow`. Save approved goals, instructions, decisions, rejected options and next steps. Keep external job IDs and verification steps current.

At milestones, check capture and coverage. Identify any missing cloud threads or files. If the cloud project has memory files, make the approved MEMORY.md, linked Markdown notes and instructions available to the local thread. Preview the memory import and use the exact reviewed revision. Keep secrets and credentials out of the notebook. Never assume that a transcript contains all cloud memory.

## Reuse specialists by default

For ongoing work, check `swarm-project chats ID` first. Choose the owner whose responsibility fits the task and requested model. Reuse that name across days, project threads and coordinator resets. Never send my entire history with each request. Give the owner just the new question, relevant changes and selected inputs.

Keep at most four named chats per project unless I change the limit. Start empty. Create a specialist only for work that needs its own owner. Several may use 6.3 Astra. For example, open a performance specialist with `swarm-project chat ID performance --model gpt-6.3-astra --owns 'Benchmarks and bottlenecks' -- TASK`. Later use `swarm-project chat ID performance -- TASK`. Check the answer with `swarm-project wait ID performance`. A busy chat queues new requests. Never duplicate it just to avoid waiting.

Use only providers and data I have authorized. Share one approved peer answer with `--include NAME` or a specific result with `--include W`. Add `--artifact PATH` for a single collected file. Use `--mode shared` on creation only if the owner needs the approved brief. If full, reuse an appropriate owner or tell me which responsibility is missing. Do not silently retire a chat, change its model or widen access. Inspect failures before recovery. Never replay a failed task automatically.

## Independent research

When I ask for a clean slate or independent ideas, use `run --mode fresh` without a chat name or use `research`. Give each worker the same neutral task and only permitted inputs. Leave out prior solutions, team preferences and history. Collect all answers before comparing them. Use relay to pass a chosen answer or artifact into a new conversation.

For collaboration, reserve a task with `--publish` so the worker can post its answer to the board. For repeated research set a turn budget, a deadline and a stopping condition. Keep a fresh slot where useful. Give the rotating coordinator only the goal and progress metrics. Prefer a trusted local grader and repeated measurements. Label a model judge's choice as a preference. Show me the winning worker ID, evidence, uncertainty and next decision. Review memory proposals before promoting them.

## Handoff

If I ask to change accounts, checkpoint active jobs, responsibilities, latest successful results and outstanding decisions. Finish or stop outstanding workers, then freeze the notebook for the destination label. Give me the exact revision and destination prompt. Keep independent jobs unchanged. Do not switch logins or attempt to resume a frozen project. In a destination thread, verify the approved checkpoint and live jobs before accepting the handoff. Use the assigned writer generation on every later write. Stop on a stale writer or a mismatched project. Reopen approved roles on demand with `--restart` and a reviewed handoff. The old native sessions stay with the original writer.
