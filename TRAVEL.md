# Keep a Claude Project running while your Mac is closed

Use an **always-on machine as the home**. Replace `HOST` with its SSH alias and `CLIENT` and `BACKUP` with the aliases of any optional workers. Claude Projects still takes your instructions. A thread in the home’s `~/SwarmProjects` folder runs the project tools. Its four specialist slots stay available across trips. The laptop and other machines can help with independent work. There’s one writable notebook, so a sleeping Mac cannot wake up and start a second copy of the queue.

This uses [Claude Projects with threads](https://code.claude.com/docs/en/claude-projects) and [Remote Control](https://code.claude.com/docs/en/remote-control). You can do it without Anthropic’s organization runner pools. Classic chat projects lack the local thread feature. Your account must allow Remote Control. The computer serving that folder must be awake and connected.

## First connection

1. On the Mac, run `bash scripts/travel-setup.sh HOST` from this checkout. You can append `--preview` to see the plan without connecting. Complete Tailscale’s own SSH check if it appears. Keep normal SSH host verification on.
2. On the home machine, review the sign-in and folder trust prompts. Use the Claude account that owns the Project. The helper offers the [official Claude Code installer](https://code.claude.com/docs/en/setup) only if needed. No login is copied from the Mac.
3. In the Claude Project, choose **Work locally** and look for `~/SwarmProjects` on the home machine. When the folder appears, press Control-C in the setup terminal to end the trial. Confirm the user service if you want it to keep running. On Linux, enabling user lingering lets services survive logout and start at boot. On macOS the LaunchAgent needs a logged-in user. Neither keeps a sleeping host awake.
4. **Leave the notebook selection blank for the first check.** You can run setup again to choose a project after proving the phone connection. The installer will list the saved data before asking you to type a notebook ID again.

The installer needs Bash, Git and tar. It uses an installed Node 22.18+ or downloads a private [Node 24.24.0 runtime](https://nodejs.org/dist/v24.24.0/SHASUMS256.txt) with a pinned checksum. It installs versioned tools under `~/.local/share/swarm-project`, links commands in `~/.local/bin` and adds the skill where it has no conflict. It keeps existing instructions. Only the native Claude server runs continuously when enabled. The other providers use their own sign-ins on the machines that run them.

## Test from your phone

Create a throwaway notebook from the Mac. Replace `trip-check` with a fresh name if it exists.

```sh
swarm-project on HOST init trip-check
swarm-project home trip-check --use HOST
swarm-project note trip-check handoff -- 'Ready for the phone test.'
swarm-project mirror trip-check enable
swarm-project sync trip-check
```

Close the Mac. In the [Claude mobile app](https://code.claude.com/docs/en/mobile), open the same Project in the Code tab. Send this to its coordinator.

> Use the local folder ~/SwarmProjects on the home machine. Run `~/.local/bin/swarm-project catchup trip-check`. Tell me the handoff note and the host you used. If it says “Ready for the phone test”, append “Read at home” using `~/.local/bin/swarm-project note trip-check handoff -- 'Read at home'`. Do not start a worker or change a job.

Approve the folder or command in that thread if Claude asks. After reopening the Mac, run `swarm-project catchup trip-check` and verify the second line. Run `swarm-project catchup trip-check --offline` to check the saved revision. The test uses Claude for the project message and makes no additional worker calls.

A service process alone cannot prove that a Claude account can use the folder. Check `ssh HOST '~/.local/bin/swarm-home status'` if it is missing. For an interactive diagnostic use `ssh -t HOST '~/.local/bin/swarm-home foreground'` when the managed server is stopped. An approval waiting in a Claude thread still needs your response.

## Move a real notebook

Use the setup command again or review one existing notebook manually. In the commands below, replace `example` with its actual ID. For a named owner or a later generation, add your approved `--writer OWNER@N` to each write, including the move. Check external jobs before changing anything.

```sh
swarm-project list
swarm-project status example
swarm-project home example --move HOST --preview
# After reviewing the list and pausing competing native threads
swarm-project home example --move HOST --checksum SHA256
swarm-project catchup example
swarm-project chats example
```

Replace `SHA256` with the checksum from the preview. The installer passes it automatically. If the snapshot changed, review a new preview before trying again. A move requires a quiet notebook. The destination must be unused. The current snapshot includes captured messages, selected files, instructions, memory, jobs, chat roles, results and research history. It can contain sensitive work. Only move data approved for that host and account. The transfer is limited to 80 MiB of file contents. Old Git history, live provider handles, settings, credentials and workspaces stay on their original computer. The old notebook is fenced against writes through this tool. Native provider sessions cannot be transferred. Use a reviewed result and `--restart` once for an imported role when you need it.

If the connection drops during the move, repeat the same move command. The receipt resolves it without overwriting an existing notebook. Use `swarm-project home example --cancel` only for a pending move. The destination must confirm revocation. A completed move stays bound to its home.

From another computer with the tools installed, `swarm-project home example --use HOST` connects to an existing notebook if there is no conflicting local copy. The usual CLI and project-scoped MCP tools then use the home over SSH. Local capture, folder imports and exports must run directly on the authoritative machine.

In the project conversation, give Claude the [project instructions](examples/Claude-Project-Instructions.md) and tell it the exact notebook ID and folder. For ongoing capture, use `connect example --preview` in the correct thread on the home machine, then `connect example --follow` if approved. Recheck `coverage example` there. Remote Control threads inherit project instructions, but Claude does not automatically load the cloud memory files into those threads. Use the [reviewed memory and account handoff](PROJECTS.md) for missing context. Moving a notebook does not transfer a hosted Claude Project, account access or usage allowances.

## Choose where work runs

`local` means the computer holding the writable notebook. For a notebook on the home machine, that is the home machine even when you type on the Mac. The default keeps all work there. Choose only machines allowed to see the selected prompts and files.

| What you want | What to use |
| --- | --- |
| Keep ongoing specialists on the home machine | `swarm-project machines example --specialists local` |
| Try an SSH-reachable Mac first | `swarm-project machines example --prefer CLIENT,local --check` |
| Offer the Mac without incoming SSH | `swarm-project machines example --prefer +laptop,local` then `swarm-project offer example --engines codex,claude --budget 4` on the Mac |
| Add a backup when it is available | From this checkout, `bash scripts/install-home.sh BACKUP --worker`. Then `swarm-project machines example --prefer +laptop,local,BACKUP --check` |
| Return to home-only work | `swarm-project machines example --prefer local --specialists local` |

A direct SSH worker needs an alias, trusted host key, project CLI and native providers reachable **from the home machine**. The setup checks the returning machine ID before suggesting the Mac. A successful `--check` shows executables. Verify login, model availability and quotas with each provider separately. Another host of yours or a rented one can be added in the same way once authorized. No machine is rented automatically.

The foreground `offer` uses one outbound SSH connection and is limited to independent text tasks for that notebook and the named providers. Tool-enabled runs and persistent chats stay elsewhere. Press Control-C after in-flight tasks finish. Reopen the offer after a disconnect. If you skip it, eligible tasks use the next machine. A persistent native chat remains pinned to the machine that created it.

## Save a copy on the Mac

The initial move enables an SSH snapshot. `catchup` refreshes an existing SSH copy on return. `sync` explicitly fetches changes. For automatic updates, start Syncthing on both machines under the same users who run the project CLI, then run these on the Mac.

```sh
swarm-project mirror example
swarm-project pair example --preview
# Check the devices and the two dedicated paths
swarm-project pair example
swarm-project catchup example --offline
```

If the mirror is off, enable it explicitly with `swarm-project mirror example enable` on an approved notebook. `pair` uses [Syncthing’s send-only and receive-only modes](https://docs.syncthing.net/users/foldertypes.html). Look for `verified: true`. Otherwise synchronization is still pending. The offline result names the directory and last checked revision. Open `RETURN.md` there to see next steps, active jobs to verify, specialists and recent answers.

Only the generated offline view is shared. It includes notes, the board, job records, worker answers and collected outputs. Those can contain sensitive content. Never share the entire `~/.agent-swarm` tree, live checkout, queues, session directories or login folders. A receive-only copy can still receive deletions. It is not a historical backup. Do not edit it or restart work from it. `pair example --disconnect` removes the dedicated folder configuration on both sides and retains files and device registrations. `mirror example disable` stops publishing new changes. An owner change also stops publication pending review.

## Recover after a disconnect

```sh
swarm-project catchup example
swarm-project runs example
swarm-project chat example review --model '6.3 Astra' --request review-01 -- 'Check the reported evidence.'
swarm-project wait example review
```

Use a distinct `--request` for each new task. Repeating the exact key and arguments under the same writer returns the same receipt. Changed input or a different kind of launch with the same key is rejected. Remote launches detach before a wait, so closing the client does not cancel accepted work. If the machine disappears before dispatch, the next eligible host is tried. After dispatch, assume the job may still be running.

- Inspect `swarm-project receipt example W` using the exact worker ID. If a standalone turn finished remotely but the home missed it, review the answer. Use `receipt example W --accept` to record it without another call when eligible. Published or superseded turns cannot be adopted this way.
- A remote worker remembers a cancellation even if it arrives before the task. If the home cannot confirm cancellation, `show example W` reports `deliveryUncertain`. Check the receipt before releasing any claim.
- An optional `--retry-safe` permits another call when delivery is uncertain for independent, text-only native tasks. This can spend usage twice. It is off by default. Never use it to repeat an external action.
- If the home itself is down, the offline copy remains readable. Work waits for that home to return. Check `status` and `reconcile` for interrupted workers. Verify any external job against its original system. A worker host is not a second writable notebook.

To stop Remote Control, run `ssh HOST '~/.local/bin/swarm-home stop'`. To remove the managed service definition, use `remove` instead of `stop`. Stop after checking active native threads. The server starts without an idle chat. [Claude archives those server sessions when it stops](https://code.claude.com/docs/en/remote-control). Specialist records and notebook files remain on disk.
