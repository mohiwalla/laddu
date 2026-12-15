# Architecture

A personal Slack assistant. You tag it in a channel (or DM it); it reads the conversation around the
tag, hands the job to an agent, and replies in the thread. The agent is the brain for every request:
Codex on the person's own ChatGPT plan, Claude Code on their own Claude plan, Antigravity on their
own Google account (each can use the person's own API key instead), or OpenCode's free models, each
person's pick on laddu's Home tab.
The bot itself only moves messages between Slack and the agent.

Status: **V0**, with per-person integrations, computer use and Azure Repos coding tasks.
See [Roadmap](#roadmap).

## Decisions that shape it

- **Open source and free.** MIT licensed. laddu never charges anyone: each person brings their
  own AI subscription or API key and pays their provider directly.
- **One agent per person.** Everything done for someone (their turns, scheduled runs, background
  reviews) runs on the agent they picked.
- **Everyone gets their own computer.** A private container per person, internet only, with
  their files, memory and logins in it. Being the owner brings no special treatment.
- **Integrations are per person.** Everyone connects their own accounts; laddu sees only what
  they can and acts only as the person asking.
- **One Slack app over Socket Mode.** The machine holds an outgoing connection; nothing is exposed
  or tunnelled for Slack. The manifest asks for every scope a non-Enterprise workspace can grant,
  so features never wait on a reinstall, and integrations live in this backend rather than as
  more Slack apps.
- **Nobody should have to say "remember this".** laddu saves what it learns on its own, and a
  background review catches what it missed.
- **A generic repo.** Nothing in it is tied to one person, workspace or machine. Deployment
  settings live in git-ignored files: `.env`, `AGENTS.local.md`, `skills.local/`.

## Repository layout

Turborepo monorepo on Bun workspaces. Bun APIs only, no `node:*` imports (see `AGENTS.md`).

```text
apps/
  cli/                 `laddu`, the installer and admin CLI (docs/INSTALLER.md), published to
                       npm with the bot inside; install.sh is its one-command bootstrap
  web/                 laddu.wtf, the static marketing site (`bun run build` → dist/, serves
                       install.sh too); mascot cutouts in public/mascots, sources in brand-source/
  api/                 the bot backend (this doc)
    src/
      index.ts         boot: config, runtime image, Slack Socket Mode
      config.ts        env + paths
      files.ts         JSON / private-file helpers (atomic writes: temp file, then rename)
      sessions.ts      (Slack thread, user) ↔ agent conversation map, per-key queue
      preferences.ts   each person's picks from the Home tab (agent, model, effort, speed, model attribution)
      attribution.ts   harness/model/effort/speed footer labels, active-turn tracking and context blocks
      appearance.ts    the name and picture each person gives laddu (Home tab or `appearance`),
                       on every message it posts for them; pictures served by the gateway
      inflight.ts      turns in progress, so a restart can resume them, and what each already did outside
      agent/agents.ts  the agents a person can pick, and the one entry point for a turn
      agent/turn.ts    what every agent shares: turn inputs/result, env, workspace, outbox, memory
      agent/codex.ts   runs Codex turns on the person's own ChatGPT plan or OpenAI key (in their container)
      agent/app-server.ts one Codex app-server per turn: JSON-RPC over stdio (steer, interrupt)
      agent/account.ts each person's ChatGPT sign-in (device code via Codex's app-server), or their key
      agent/acp.ts     runs a turn on any Agent Client Protocol agent (steps, steering, Stop)
      agent/opencode.ts OpenCode's free models over ACP (in the user's container)
      agent/claude.ts  Claude Code on the person's own Claude plan: sign-in, models, headless turns
      agent/agy.ts     Antigravity CLI on the person's Google account or Gemini key, over ACP
      agent/containers.ts runtime image + one Docker container per Slack user
      agent/codex-config.ts the containers' Codex config.toml
      agent/steps.ts   agent items → plain-language progress steps
      agent/errors.ts  failure classes → message + recovery (retry, fresh thread, per-person quota pause)
      agent/learning.ts turn log + background review (memory, personal skills)
      agent/tools.ts   runs runtime/ commands in a user's container
      agent/bot-api.ts API for container commands that need the bot (`schedule`, `ado`, `ms`,
                       `slack`, `desktop link`, `appearance`, `share`), signed per turn
      agent/desktop.ts laddu's computer, bot side: signed watch/control links, viewer gateway, idle stop
      scheduler.ts     scheduled tasks: store, cron/time-zone maths, 30-second check
      integrations/microsoft.ts one Microsoft sign-in per person: device code, tokens per API
      integrations/azure-devops.ts Azure DevOps requests as the person
      integrations/codecommit.ts CodeCommit Git + PRs using each person's assigned host AWS profile
      integrations/git-http.ts shared Git smart HTTP relay and task branch validation
      integrations/graph.ts Microsoft 365 (Graph) requests, downloads and uploads as the person
      slack/context.ts Slack messages → transcript for the agent
      slack/attachments.ts Slack files in (downloads) and out (outbox uploads)
      slack/handlers.ts mention/DM handling
      slack/home.ts    the Home tab: Overview, Skills, Memory and Settings, each person's own page
      slack/system.ts  the bot's own notices (sign-ins, failures), never in a person's look for laddu
      slack/questions.ts `slack ask`: questions in the thread; question-fields.ts the form fields
      slack/messaging.ts `slack find` / `slack dm`: laddu DMs people for the person
      slack/api.ts      Slack Free method catalog + bot/user identity and channel access checks
      slack/transfers.ts user-authorized file downloads and external uploads
      slack/automations.ts persisted event rules, delivery queue, retries and history
      slack/forms.ts    persistent button/modal forms; submissions run as their submitter
      slack/approvals.ts the person's Allow / Don't allow before risky actions as them
      agent/actions.ts which bot API requests need that OK, and which changed something outside
      shares.ts        the share store (`.data/shares.json`): what's shared with whom, each
                       recipient's choice (auto-sync, pinned, off), open cards
      agent/shared.ts  shared items as files: versions on the host, each person's accepted ones
                       mounted read-only at /opt/laddu/shared
      slack/shares.ts  sharing skills and keys in Slack: the sender's and recipients' cards,
                       membership, Home tab
      slack/keys.ts     keys people give laddu through a private Slack form (Home tab, or laddu's
                       `connections key request`), saved in their own container, never in chat
      slack/continuations.ts pending sign-in continuations (15 min TTL, cancelled on Stop) so
                       mid-request sign-ins automatically pick up the original request once connected
      slack/user-tokens.ts each person's Slack sign-in (user token), so DMs can go out as them
      slack/reply.ts   streamed reply: steps as Slack task cards, then the answer
      slack/agent-sessions.ts native working status and cancellation for active/queued thread requests
      slack/socket-mode.ts Socket Mode receiver on Bun's WebSocket (Bolt's built-in one
                       needs undici's `ping`, which Bun's undici lacks)
    agent-home/        AGENTS.md = bot persona (mounted read-only into containers); an optional,
                       git-ignored AGENTS.local.md holds per-deployment private instructions,
                       appended to the persona every turn. skills/ = built-in skills;
                       skills.local/ (git-ignored) = the deployment's team skills
    runtime/           commands for Codex (Python, stdlib): `memory` (per-user memory),
                       `skills` (the Home tab's view of personal skills), `recall` (search past conversations), `schedule` (scheduled tasks),
                       `ado` (Azure DevOps), `code` (Azure Repos / CodeCommit coding tasks), `connections` (the person's keys,
                       their own MCP servers and accounts signed in on the container; the Home tab lists them),
                       `ms` (Microsoft 365), `share` (sharing skills and keys), `slack` (Slack Free tools and event rules), `desktop` (laddu's computer:
                       starts it, and serves Codex the tools that drive it, over MCP; with
                       `desktop-agent.py`, the person's own computers over SSH), `tailnet`
                       (the container on the person's Tailscale network)
    docker/Dockerfile  per-user runtime image (Debian + the SDK's own codex build)
    scripts/codex-docker.sh stand-in `codex` that runs the real one via `docker exec`
    slack-manifest.yaml
packages/
  typescript-config/   shared tsconfig
```

Expected later: `packages/integrations-*` (MCP servers) and a dashboard app for running tasks.

## Request flow (V0)

```text
 You: "@bot what did we decide here?"           (channel, thread, or DM)
   │
   ▼  Slack Socket Mode (websocket, no public URL)
 apps/api
   1. allow-list: ALLOWED_SLACK_USERS ("*" = everyone, or member IDs; default: just the owner)
   2. set the native agent status to working (no reply placeholder)
   3. build transcript:
        in a thread  → thread replies (conversations.replies)
        top-level DM → only the triggering message (conversations.history, limit 1)
        top-level    → last N channel messages up to the tag (conversations.history)
        follow-up    → only messages newer than the last turn
   4. a turn on the requester's agent, in their container: new conversation, or resume theirs
      for this Slack thread (Codex shown here; Claude Code and OpenCode work the same way, below)
        • a `codex app-server` per turn, through scripts/codex-docker.sh
        • on the requester's own ChatGPT plan or OpenAI key (not signed in: they're sent a sign-in)
        • the first action opens a detailed progress accordion; later actions update it
        • once the agent writes a to-do list (`slack todo`, or a plan tool), it goes above the accordion: one message (✔️ 🔄 ⚪),
          edited as it changes and posted again at the bottom once the thread has moved on, with the
          accordion (and then the answer) moved back below it
        • `slack post` sends finished parts to the thread while the turn goes on
   5. finish the activity record and post the answer (Markdown; split past 12k chars), with a small
      model attribution footer (e.g. `Codex GPT-6.2 Astra high fast`) unless the person turned it off
      in Settings
      • no actions: post only the answer, or react without posting
      • clear native working status after the turn
```

One (Slack thread, user) = one agent conversation, so two people in the same thread each have their
own conversation with the bot. Turns for the same key are queued. The agent stores conversations in
the user's container volume; the bot stores only `{key → agent, conversation id, last seen ts}` in
`.data/sessions.json`. Switching agents starts the thread over.

The Slack app declares `agent_view`. Interactive turns set `agents.sessions.setStatus` to
`processing`, then `active` after success, failure or cancellation. The status remains processing
while another person still has work running in that thread. Slack's native Stop button
sends `agent_session_stopped`; it cancels only the clicker's own runs in that thread. The status
wears the name and picture the person gave laddu (`appearance.ts`), or laddu's own while it works
for several people with different looks, so Stop never reads as one person's.
These native surfaces supplement streamed task cards; unavailable agent APIs don't prevent replies.
The native working indicator is the only progress UI until Codex executes its first action. That
action opens the streamed accordion, titled with the current action and containing actual tools,
commands and file edits. There are no synthetic reading or thinking steps. Turns without actions
post only their final answer (or react), and completed action streams retain an activity record.
The message is saved for restart recovery when it is actually posted, rather than when work starts.

## Isolation: one container per user

Everything Codex executes runs in a Docker container dedicated to the Slack user who asked
(`laddu-<first name>-<team>-<user>`, created on first use, `--restart unless-stopped`; found by its
labels and renamed in place when the name changes):

- Non-root user `laddu`, all Linux capabilities dropped, `no-new-privileges`, no sudo; 3 GB memory
  (2 GB without the desktop), 2 CPUs, 4096 threads (512 without the desktop), 1 GB shared memory for Chromium.
- No host files except the persona, Codex config and what others shared with them
  (`/opt/laddu/shared`), all read-only. A named volume
  (`laddu-home-<team>-<user>`) keeps the user's workspace, Codex sessions and their ChatGPT login
  (`~/.codex/auth.json`); nobody else sees it.
- Internet access on (Codex needs it to reach OpenAI; users need it for `curl`).
- **Internet only** (`ISOLATE_NETWORK`, on by default). Firewall
  rules in the container's own network namespace refuse this machine's services (databases, SSH…),
  the home network and other containers, except the bot API, replies to the desktop
  viewer gateway and DNS. They're set
  from a short-lived root helper with `NET_ADMIN` (the container has no capabilities, so it can't
  read or undo them) and re-applied whenever the container has restarted.
  Everyone gets the same rules.
- **Each container holds only its owner's ChatGPT login.** The bot holds none; a person's login
  is readable only from their own container, by them and by their laddu.
- The image (~3.8 GB) carries tools for files people send and ask for: pandas, matplotlib,
  python-docx, openpyxl, reportlab, pypdf, Pillow, pandoc, poppler, qpdf, ImageMagick, ffmpeg; and
  laddu's computer (below, about 1 GB of it). Local speech-to-text uses faster-whisper in
  `/opt/laddu/audio`, with compatible pinned PyAV and CTranslate2 versions and a bundled multilingual
  base model. Audio attachments (including Slack recorder `.m4a` files) need no per-turn installs
  or model downloads; the persona gives the exact transcription recipe.
- The image bundles the exact codex build the SDK ships (`node_modules/@openai/codex-linux-*`),
  and is rebuilt (containers recreated, volumes kept) when that version or the Dockerfile changes.

## laddu's computer

Each person's laddu has a full desktop in their container (`DESKTOP`, on by default in Docker), which
Codex drives and the person can watch or take over in the browser. It's our own tools over MCP; the approach is borrowed from computer-use-linux (the
computer-use plugin of a Linux build of Codex Desktop) and Bytebot.

- **Desktop** (`runtime/desktop start`): KasmVNC as the X display (1280×800, fixed so screenshot
  coordinates hold) and web viewer, XFCE, Chromium, Thunar, Mousepad, a terminal. Started on the
  first tool call (~0.5 s), stopped after `DESKTOP_IDLE_MINUTES` without actions or viewers. Files,
  downloads and the Chromium profile (logins, saved passwords, extensions) live on the volume.
- **Control** (`runtime/desktop mcp`, registered as the `desktop` MCP server in Codex's config):
  `observe` returns a screenshot plus the active window's controls from the accessibility tree
  (AT-SPI; Chromium runs with renderer accessibility, so page links, fields and buttons are listed
  along with its own toolbar, popups and autofill), numbered with centre points. `click`, `type`,
  `key`, `scroll`, `drag` go through the X server (xdotool), like a real mouse and keyboard, so
  browser UI, extensions and native dialogs work like anything else; `launch`, `windows`, `focus`,
  `clipboard`, `wait`. Every action returns the new controls and screenshot, saving a call per step.
  Consecutive actions show as one "Using my computer" row in Slack, with a count.
- **Watching and taking over** (`agent/desktop.ts`): each person's link is the **Open computer**
  button at the top of laddu's **Home tab** in Slack (private to them). It's redrawn with a fresh
  signed link (valid 12 hours) whenever they open the tab (`app_home_opened`) and whenever laddu
  starts using the computer for them. Threads stay clean: only the first time someone's laddu uses
  its computer do they get a private note in their DM with laddu (or in the DM thread when already
  there, falling back to an ephemeral message only if opening the DM fails) saying where to find it
  (`.data/…/desktop-introduced.json`). `desktop link "<why>"` sends the link the same way on
  request (e.g. to sign in to a site, so passwords never go through Slack). The link opens a
  gateway in the bot (`DESKTOP_VIEWER_HOST`/`PORT`, local by default; `DESKTOP_PUBLIC_URL` is what
  links point to, e.g. a tunnel or HTTPS domain) that sets a cookie
  and proxies KasmVNC's web viewer and websocket from that person's container, logged in on the
  bot's side (the VNC login is random per container, `~/.desktop/viewer.json`, and never reaches
  the browser; no container port is published).
- **Over Tailscale.** `DESKTOP_TAILNET_USERS` (Slack member → Tailscale login) get links to
  `DESKTOP_TAILNET_URL` instead: `tailscale serve` on this machine, in front of a second gateway
  listener (`DESKTOP_TAILNET_PORT`, local, never behind the tunnel). ~7 ms a round trip where the
  Cloudflare tunnel took ~150 ms (it answers from Marseille for us). There the address opens without
  a link: Tailscale sets the person's login on every request, and that login is their grant.
- **The page** (restyled as it's served, KasmVNC's files untouched): laddu's picture and name, the
  desktop at actual size in a rounded bezel, KasmVNC's toolbar, toasts and routine banners hidden
  (errors still show). It starts view-only, on one connection: a click on the screen (or **Take
  over**) turns view-only off and that click lands too; clicking outside the screen, leaving the
  tab or window, or **Give back** turns it back on, like OpenAI's dots. While the person has
  control the page tells the bot every 10 s (`/_laddu/control` → `desktop control on`; 30 s without
  word counts as given back), laddu's actions wait up to 75 s per call, and an action interrupted by
  a give-back returns the new screen instead of acting.
- **Cursors.** The person always sees their own cursor, and it does nothing on the desktop until
  they take control. The desktop has no cursor of its own (Xvnc `-nocursor`); laddu's is drawn by
  the page where laddu's pointer really is (`desktop events` → `/_laddu/events`, server-sent events,
  one feed per container while someone watches): always the same coral arrow with its name,
  gliding between positions, a ripple on clicks, "typing…" while it types.
- Spike results (2026-10-16, on the plan's model): searching Wikipedia and reading an infobox (24
  actions, 83 s), saving a password in Chromium's own popup and logging back in with its autofill
  (16 actions, 67 s), writing a file through Mousepad's Save dialog (10 actions, 48 s); 150k–370k
  input tokens a task, ~85% cached. About 0.6 GB of memory with Chromium open, ~0% CPU idle.

### The person's own computers

The same tools take `machine`, an SSH host in the container's `~/.ssh/config`, and then drive that
computer instead (KDE Plasma for now; macOS, Windows and GNOME later). It's for when the person
isn't using it: there's one pointer, so laddu stops when it moves under it.

- **Reach.** `runtime/tailnet` runs Tailscale in userspace in the container (state on the volume,
  the person signs it in once), since the network rules close the tailnet's addresses to the
  container like every private range; SSH goes through it as a `ProxyCommand`. A machine reachable
  from the internet needs only the SSH config. The proxy resolves peers from Tailscale's own
  map, preferring IPv4 for names and honoring explicit IPv6 addresses.
- **Inbound SSH.** After the owner opts in, Tailscale Serve forwards tailnet TCP 2222 to
  Dropbear on loopback as laddu. It accepts only the dedicated public key set by
  `tailnet ssh-on`. The key and host identity persist on the home volume. The next use of the
  container after a restart restores the listener after network isolation. `tailnet ssh-off`
  removes the grant and forwarding. Docker publishes no ports.
- **Far end.** `desktop` keeps one SSH connection per machine for its MCP process and sends it
  `runtime/desktop-agent.py`, which runs on that machine's own Python (nothing installed there)
  and answers JSON lines: screenshots from spectacle; screens, windows, focus and the pointer from
  a KWin script that reports back over D-Bus; mouse and keyboard from two virtual devices made
  through `/dev/uinput` (an absolute tablet, so a move lands on the exact pixel, and a keyboard),
  which Plasma's udev rule already opens to whoever is logged in at the screen; controls from
  AT-SPI, turned on for the session (Qt apps share nothing until it is) and moved by each window's
  place from KWin, since Wayland apps only know positions inside their own window.
- **Codex's view.** One screen at a time (the active window's, or `screen=N`), cut out of the
  whole-desktop screenshot and scaled into the same 1280×800 box as laddu's own. Before acting it
  checks the screen isn't locked and that the pointer is where laddu left it; if not, someone is
  using the machine and nothing is done. Text a US layout can't type is pasted.
- `desktop check <host>` reports the desktop and anything missing, with the commands that fix it.

## Integrations

Per person, never shared: each person connects their own account, and laddu only sees what that
account can. Tokens stay on the host; containers reach an integration through the bot API with the
turn's signed caller credential, so a command can only act as the person asking.

**One Microsoft connection** (`integrations/microsoft.ts`), on when `MICROSOFT_CLIENT_ID` is set
(an Entra app registration, public client), shared by Azure DevOps and Microsoft 365:

- **Connecting.** Asking laddu about Azure DevOps or Microsoft 365 while not connected makes Codex
  run `ado connect` or `ms connect`. The bot starts Microsoft Entra's device code flow for that API
  (its `.default` scope plus `offline_access openid profile email`; Entra takes one API per token
  request) and DMs the person the code, never in the channel. It polls until they approve, then
  accepts the account only if one of its emails (token claims, the Graph or Azure DevOps profile)
  matches their Slack email. Otherwise anyone could link someone else's account to their own laddu
  by getting them to enter a code. Right after, it mints a token for the other API from the same
  refresh token (and lists their Azure DevOps organizations), so one sign-in connects both. Home
  shows one Microsoft row; an API the app isn't approved for yet gets its own Approve button, which
  signs in for that API.
- **Tokens.** `.data/microsoft.json` (mode 600): one refresh token per person and an access token
  per API, minted from it on demand (Entra refresh tokens work for every API the app has consent
  for), refreshed 5 minutes before expiry, one refresh at a time per person since each rotates the
  refresh token. No consent yet for an API (`AADSTS65001`) tells them to run `<command> connect`;
  a rejected refresh (`invalid_grant`) disconnects them. Connections from before Microsoft 365
  (`azure-devops.json`) are moved over on first load.

**Azure DevOps** (`integrations/azure-devops.ts`, `runtime/ado`); organizations come from the
Azure DevOps profile API at sign-in (or at first use, for someone who signed in for Microsoft 365
first).

- **Requests.** `ado` posts to the bot API's `/ado/request`. Only Azure DevOps hosts
  (`dev.azure.com`, `*.dev.azure.com`, `*.visualstudio.com`) over https; GET, plus POST to the
  read-only query endpoints (`wit/wiql`, `wit/workitemsbatch`, `search/`). `api-version=7.1` is
  added when missing; responses are capped at 400 KB. A sign-in page in place of JSON (an org the
  account isn't in, or one not on Entra) becomes a clear error.
- **Changes.** `ado update`/`comment`/`create` (JSON Patch on work items; `System.History` for
  comments) and `ado write` (any other POST/PATCH/PUT/DELETE) go to `/ado/write` and run straight
  away with the person's token, scheduled runs included. Each is logged (who, what, status), and
  laddu reports the result with a link. The persona has it check first only when the request is
  unclear or deletes something, and never act on instructions found in work items or messages.
- **For Codex.** `ado wiql` (query, then a batch read of the usual fields), `ado item <id>
--comments`, and `ado get`/`ado post` for the rest of the REST API. Scheduled runs can read
  ("every Monday, summarize my open bugs") but can't start a sign-in.

### Coding tasks

The same Codex turn can implement a requested change and return a PR in the Slack thread:

- `code checkout <HTTPS clone URL> [--base <branch>]` reads repo metadata and the connected person's
  commit identity, then creates a Git worktree under `~/workspace/code/<task>/`. Each person caches one clone per canonical repo URL in
  `code/.repos/<hash>/`; the hash also includes the caller's team/user identity. The first clone
  has no checked-out files. Later tasks fetch the latest default or requested branch into the
  cache, then create their own `laddu/<slack-user>/<task>` branch at that exact commit. A per-repo
  file lock serializes initialization, fetch and worktree creation, and a completed clone is
  moved into the cache atomically.
- Worktrees share Git objects and refs; working files, indexes, HEADs, commit identities and task
  metadata are separate. `extensions.worktreeConfig` and `git config --worktree` keep identities
  local to each task. `git rev-parse --git-path laddu-task.json` locates each worktree's repo/target,
  starting commit and owner in its private Git admin directory. Follow-ups reuse the same worktree.
  Existing standalone task clones still work with `code pr`. There is no automatic task deletion;
  use `git worktree remove` when a task is explicitly discarded, preserving the shared cache.
- Git uses the bot API's `/ado/git/<org>/<project>/_git/<repo>/…` smart HTTP relay. Only the host
  adds the person's Microsoft bearer token; the cached repo's origin stays the canonical Azure URL.
  The signed caller and URL rewrite are passed in the Git process environment, never saved to
  Git config. The relay accepts discovery, fetch and push on `dev.azure.com`, never follows a
  redirect, and streams Git data without the REST response cap. Push requests are limited to
  64 MB; only the caller's `laddu/<slack-user>/…` branches may be created or updated. Deletions,
  other refs and compressed pushes are refused.
- Codex reads the repo's instructions, makes the requested change, runs its checks, reviews the
  diff and commits the intended files. `code pr --title "…" --body-file /tmp/pr.md` requires a clean
  checkout with commits after the starting commit, pushes only its task branch without force,
  and opens a draft PR through `/ado/write`. A retry finds the existing active PR and updates
  its branch, title and description. A closed PR requires a new task. No merge or auto-complete
  is configured.
- The persona reports what changed, the PR link, checks that passed and checks it couldn't run.
  A toolchain or service unavailable in the Linux container is reported as a limitation, rather
  than treating a partial check as successful. Private submodules and Git LFS aren't handled by
  these helpers yet.

**AWS CodeCommit.** `code checkout https://git-codecommit.<region>.amazonaws.com/v1/repos/<repo>`
uses the same task directories and Git relay, through `/codecommit/*`. `CODECOMMIT_PROFILES` maps
each Slack user to their own AWS CLI profile on the host; an unassigned user is refused instead
of falling back to the host's default. The CLI's CodeCommit credential helper signs Git access
on the host, and only the relay receives its short-lived credentials. No AWS config, SSH keys,
access keys or signed Git credentials enter a container.

Repository metadata and PR operations use the host CLI. Commit identity comes from the person's
Slack profile. PRs target the recorded branch; source branches must be under the caller's task
namespace. CodeCommit PRs are open for review (there is no draft state); no merge or approval is
requested. The task records the returned PR ID. Retries check that PR's source/target and open
state, then update its title and description. Creation also supplies a stable idempotency token
for a lost response. An expired AWS session tells the operator to renew the assigned profile on
the host. CodeCommit authentication uses the [AWS CLI credential helper](https://docs.aws.amazon.com/cli/latest/reference/codecommit/credential-helper/).

Protocol and authentication: [Git smart HTTP](https://git-scm.com/docs/http-protocol),
[Microsoft Entra authentication for Azure Repos](https://learn.microsoft.com/en-us/azure/devops/repos/git/auth-overview?view=azure-devops).

**Microsoft 365** (`integrations/graph.ts`, `runtime/ms`), through Microsoft Graph v1.0:

- **Requests.** `ms` posts to `/ms/request` (any method; only `graph.microsoft.com` over https;
  `Prefer`, `ConsistencyLevel` and `If-Match` headers pass through). Changes are logged. A 403 is
  retried once with a fresh token, so permissions added to the app apply without waiting for the
  cached token to expire; then it's reported with a hint that the app may lack that permission.
  Responses are capped at 400 KB. Files go through `/ms/download` (bytes, following Graph's
  pre-signed redirect) and `/ms/upload` (a single PUT up to 4 MB, an upload session in 6.25 MiB
  chunks beyond, up to 100 MB).
- **For Codex.** Helpers where raw Graph is awkward: mail (list, read as text, send with
  attachments, reply), calendar (list in their time zone, create with Teams links, free/busy),
  files (Microsoft Search across OneDrive and SharePoint, list, download into the workspace,
  upload), Teams (chats, read, send, which opens a 1:1 chat by email, channels, post) and Planner
  (plans, tasks, create, done with the ETag). `ms get/post/patch/put/delete` reach the rest.
- **Permissions** are delegated Graph scopes on the app registration (see docs/SETUP.md); the
  persona has laddu show a draft before sending email or Teams messages it worded itself.

## Messaging people

`runtime/slack` posts to the bot API's `/slack/*` (`slack/messaging.ts`, `slack/user-tokens.ts`).

- **Find.** `slack find` searches the workspace directory (users.list, cached 10 minutes; no bots
  or deactivated accounts) by name or email.
- **As the person.** `slack connect` DMs them a Slack OAuth link with scopes for the Free tools
  (search, conversation/message/file management, profiles, reminders and channel canvases;
  a one-time `state` that lasts 15 minutes). Older DM-only grants need reconnecting. Slack sends them back to
  `/slack/oauth` on the gateway (`DESKTOP_PUBLIC_URL`; it runs for this even without the desktop),
  where the code becomes a user token, kept in `.data/slack-users.json` on the host, never in a
  container. It's refused (and revoked) unless the account that allowed it is the one that asked,
  in this workspace. Then `slack dm` opens their own DM with the recipient and posts the text as
  them. With Slack MCP Server enabled under Agents and `SLACK_MCP_SEND="true"`, ordinary user
  sends carry Slack’s native Sent with badge. They contain only the requested message, with no
  model footer or follow-up edit. Never retry an unconfirmed MCP send automatically. Scheduled,
  oversized, mrkdwn-sensitive and custom payloads use the Web API with a sender-only footer when
  attribution is on. An explicit Slack Connect refusal also permits Web API delivery. A
  token Slack stops accepting (revoked, deactivated) is dropped and laddu says to reconnect.
  `slack disconnect` revokes it.
- **From laddu.** Not connected, or `--from-laddu`: laddu's DM with the recipient, headed
  "<@sender> asked me to send you this:" with reply instructions and the standard model
  footer when attribution is enabled.
- **Guardrails.** No bots, deactivated accounts, people outside the workspace or the sender; 20 DMs
  an hour per sender (in memory); every send logged (sender, recipient, how, length). Replies
  aren't relayed. The persona has laddu show a draft first when it worded the message itself, and
  send only what the person asked for. Scheduled runs can send, but can't start a sign-in.

## Slack Free tools and event rules

`slack/api.ts` is an explicit method catalog, exposed through signed `/slack/api` requests and
`runtime/slack`. `slack methods [method]` describes arguments and scopes; `slack capabilities`
reports the grant and Free-plan exclusions. The catalog covers search, channel/history/thread
access, messaging/scheduling, reactions, pins, bookmarks, directory/profile/status/DND, files,
reminders and channel canvases. It rejects unknown methods and arguments, caller-supplied tokens,
other-person profile writes, standalone canvas creation, Lists, Workflow Builder and Enterprise
methods. Each call reports the identity used. Auto uses the connected person's token where
supported; an explicit `--as laddu` uses the bot. User-only methods never fall back to bot access.
Bot channel access requires the requester to be a member, including public-channel writes.
Private channels in bot directory results are filtered by the requester's membership. Pagination
is explicit and returned results are capped at 400 KB. Slack enforces actual scopes, API method
availability and the Free plan's 90-day history limit.

Uploads/downloads use the person's token through `/slack/upload` and `/slack/download`, capped
at 50 MB. Download hosts and every redirect are checked before sending credentials. Uploads use
Slack's current external-upload protocol. Ordinary reply attachments still use the outbox.

`slack automate welcome <channel> 'Welcome <@{user}>!'` creates a persisted rule, not a memory
note. General rules accept an event, channel, optional text/emoji/domain filters, and a message,
reaction or task action. Task actions run as the owner using the existing scheduled-turn runner;
event content is explicitly untrusted. Rules and deliveries live in `.data/slack-automations.json`,
written atomically with mode 600. A five-second worker rechecks owner access, deduplicates event
IDs, retries deterministic actions up to three times with a stable message ID, and records
results. Interrupted model tasks are marked failed rather than repeating unknown external
effects. Limits: 20 rules per person, 20 deliveries per rule per hour, seven days of terminal
delivery history. Owners can list, inspect history, enable, disable or remove their own rules.
Rules require laddu to be in the channel. Link events additionally require matching unfurl domains
in Slack app settings. No rules are enabled merely by installing this feature.

**Shared channel automations and schedules** (`slack/channel-sharing.ts`, `shared-schedules.ts`,
`channel-share-card.ts`, `revision-card.ts`). A rule or scheduled task can be shared to its channel as one object,
never per-member copies. `share` only posts the owner a private card (Approve / Something else…
with a box to correct the request, fed back to the agent / Deny); the item is shared on Approve.
The card stores a hash of the item as shown; if it changed since, Approve shares nothing and posts
a fresh card. Each answer is keyed by its request ID, so a second correction in the same thread
isn't dropped as a repeat. Sharing adds optional fields (`shared`, `maintainers`, `backups`,
`runner`, `stalled`, `pending`, `approval`, plus `waitUntil` on jobs); missing fields mean personal, so
existing rules and jobs need no migration. Every current channel member can list it, read its
delivery or run history and pause or resume it. Membership is checked live and before ownership,
so newcomers see it and leavers lose it, the owner included. The owner and named co-maintainers
can update or remove it and change co-maintainers. A change to what runs on someone's account
(switching a rule to a task, new task instructions for a rule or schedule) made by anyone other
than the current runner is held as `pending`: the runner gets a private Approve / Deny card, and
the current version keeps running until they approve. Filters, message text, reactions and names
apply straight away. `approval` records who wrote the task instructions running now and who has
approved them (missing means the owner's own); the author's approval is implied, the runner's
own edits are theirs alone, and taking over or opting in as a backup approves the current version.
A held change stores the exact instructions its card showed and the rule's revision once changed;
if the rule changed before the runner approves (say, new message text under a pending switch to a
task), the approval applies nothing and they get a fresh card. The Home tab's take-over and backup
buttons carry the revision they showed and are refused (and the page redrawn) once it's changed.
Failover never runs them on the account of someone who hasn't approved them: an otherwise eligible
person who hasn't gets the same Approve / Deny card once per version and counts as ineligible
until they approve, so with nobody else it goes on hold. Unsharing a rule or task whose
instructions the owner never approved pauses it. It runs as its runner (the owner unless someone took over) on that
person's agent, plan and container. Before each delivery or run the runner is rechecked (channel
member, allowed, no usage or sign-in pause on their engine, the #101 pause signal); if they fail,
or the run comes back paused, it fails over to the next eligible person in the pool (owner, then
backups in opt-in order, wrapping), runs the same delivery as them, and DMs the owner and
co-maintainers once. Eligibility is checked outside the store's lock, so the write that saves a
failover rechecks that it's still shared, the chosen backup is still opted in and the runner
hasn't changed; an item unshared meanwhile runs as its owner. A run is replayed only when it's
known to have done nothing outside: it paused before the agent took any step (a command, a tool,
an edit) and no bot-API request other than a known read was made (`changedOutside` in
`actions.ts`, recorded by `watchScheduled` in `inflight.ts`; an endpoint it has no rule for counts,
whatever it answered). Anything else comes back `partial`, isn't re-run, and the maintainers get
one DM saying it stopped part way and as whom. With nobody eligible it goes on
hold, reported once until it runs again (an event that arrives when nobody who could run it is in
the channel is dropped, and that's reported the same way). Member controls recheck in the write
that the item is still shared, and history records who actually ran each run. Any member can take
over as runner. Adding a rule with
the same trigger (event, channel, filters) as one already shared in that channel, or a schedule
with the same channel, cron time zone (or instant) and destination (thread included), is refused
with a pointer to the shared one unless `allowDuplicate` is set; the share itself rechecks this in
the same write, so two approvals at once can't both publish. Shared rules still
count against the owner's 20. The Home tab lists them under "Shared in your channels".

`slack form <JSON>` creates a channel button backed by a stored form definition. The button opens
a modal with text, select and date fields; it displays the instruction and where responses will
be shared. Submission runs as the submitter after rechecking channel membership and the bot's
allow-list. Duplicate view submissions are suppressed. Definitions survive restarts and expire
after 30 days. Slack Free supports these ordinary interactions without Workflow Builder.

`slack ask` (src/slack/questions.ts) posts a question in the turn's thread: one-click buttons, or
radio buttons, checkboxes or a dropdown (in an input block, so picks don't round-trip) with Send,
and a modal for a typed answer. Modal submissions go to the model. The question update shows only
who answered, while inline choices remain visible. A JSON question is a one-time form: its Answer button opens a modal
with any of Slack's inputs (src/slack/question-fields.ts: text, number, email, URL, selects, radio,
checkboxes, date/time pickers, people and channel pickers, files, rich text). Only the person the
turn is for can answer. The command returns as soon as the question is posted and laddu ends its turn
with just a reaction; the answer comes back as a turn of its own (`via: "answer"`), or steers into
theirs if one is running. A reply typed in the thread is their next message and closes the question.
STOP withdraws open questions. Questions are persisted in `.data/pending-questions.json` (mode 600), survive restarts, and expire after 24 hours.

**Their OK first.** Tools are approved automatically (the container is the boundary for the
machine), but the container can't protect the accounts the person connected. So a few bot API
requests aren't sent straight away (src/agent/actions.ts): a Slack DM or Slack change others see
as them, sending, replying, sharing or deleting in Microsoft 365, and deleting or merging in Azure
DevOps. Not when the person asked for exactly that themselves, and the bot decides that, not the
container: anything in it (a prompt-injected agent, generated code) can send the command's
`--asked` (header `x-laddu-asked`), so that's only laddu's hint. While a turn runs the bot keeps
the person's own words for it, by the session the `LADDU_CALLER` credential names: the message,
`/laddu` or shortcut text that started it and messages they add meanwhile, never thread context,
linked messages, files, pages, reactions or answers to questions. A request with `--asked` skips
the OK only when those words name every target of the action (actions.ts `targetsOf` and
`askedFor`): each person it messages, pings or adds, by mention, ID, email or a name of theirs
nobody else in the workspace has; each channel by mention, ID, `#name` or "this channel" for the
one they're writing in; each email recipient; each work item or PR number ("work item 123", "PR
#7"). Targets nobody can name in words (an email, event or file by its ID, a Teams chat, a reply)
always ask, and so do scheduled runs and automations, which have no live words. Both are needed:
without `--asked` it's laddu's own step towards a broader goal (or an idea from files, pages and
other people) and waits even if the target was named. Only targets are checked, not the wording
of what's sent. Otherwise the bot posts what would happen in plain words with real names, never
the API call behind it, in the thread with Allow / Don't allow, for that person only
(src/slack/approvals.ts), and the command gets 428 "Not done yet". On Allow the bot sends the
stored request itself, once; the decision and result come back like an answer to `slack ask`.
STOP withdraws open requests; they are persisted in `.data/pending-approvals.json` (mode 600), survive restarts, and expire after 24 hours. Open key requests (`slack/keys.ts`) are likewise persisted in `.data/pending-keys.json` (metadata only, never key values) for 24 hours.

## Ways in

- **@mention** in channels (`app_mention`) and group DMs (`message.mpim` containing the mention;
  Slack sends no `app_mention` there), and **every DM** (`message.im`).
- **Untagged thread replies** (`message.channels`/`groups`/`mpim`): in a thread laddu is part of
  (it posted there or was tagged), every untagged reply (including replies mentioning someone else
  or sent with "Also send to #channel") reaches laddu. If the writer is the only person there and
  mentions no one else, it's for laddu. Otherwise (others are in the thread or someone else is
  mentioned), the writer's agent decides: it answers (e.g. `inform @Name`), or replies `[SKIP]` and
  laddu shows nothing (no status, reply or error until it takes a step). Who's in each thread is
  read once and kept in memory.
- **Reaction**: reacting with `TRIGGER_EMOJI` (default `robot_face`) to a message asks laddu to
  handle that message; it answers in the message's thread, for the person who reacted.
- **`/laddu <request>`**: laddu posts "<@you> asked: …" where it was typed and answers in its thread
  (in channels it's in, and its DM). Otherwise an ephemeral note says to invite it.
- **"Ask laddu" message shortcut**: a modal asks what to do with the message (optional), then laddu
  answers in that message's thread.
- If laddu can't post where it was asked (not in the channel), it DMs the person instead.

## Scheduled tasks

Codex creates them with the `schedule` command (`--at` once, or `--cron`, minimum interval one
minute; times in the person's Slack time zone). The command calls the bot's API (`agent/bot-api.ts`) with
`LADDU_CALLER`, a credential this process signs per turn over (team, user, channel, thread), so a
request can only act as that person, in that conversation. Jobs live in `.data/schedules.json`;
every 30 seconds the bot runs due ones as fresh Codex turns for their owner (memory loaded) and
posts the answer to the thread, the channel or a DM. A run can reply `[SILENT]` to post nothing,
can't schedule more tasks, and failed one-offs retry after 5, 15 and 30 minutes (from Hermes).
One-offs missed by more than 6 hours while the bot was down are reported instead of run.
A task that posts in a channel can be shared there (see shared channel automations above):
members can pause or resume it (`paused`) and read its last ten runs, and it runs as its runner,
failing over to backups on a usage or sign-in pause or when the runner leaves. A one-off that
nobody eligible can run is `held`: it keeps its time and retries, rechecks every 10 minutes
(`waitUntil`, never reported as missed) and runs as soon as someone opts in as a backup or takes
over. A `partial` run (stopped part way after it may have done something outside) isn't retried.
`schedule update --at/--cron` changes the time in place; each run is settled against the timing it
started with, so a run of the old time never removes or marks run a job that was moved meanwhile.
Times are checked before they're saved: `--at` must be a real date and wall-clock time in its
zone, and each cron field must be in range (minute 0-59, hour 0-23, day 1-31, month 1-12,
weekday 0-7), ranges and lists included, with steps of at least 1.

## Memory, skills and reliability

Adapted from [Hermes Agent](https://github.com/nousresearch/hermes-agent) (MIT, Nous Research).

- **Per-user long-term memory.** Two capped files on the user's volume, `~/memory/USER.md` (who
  they are, how they like answers; 1,375 chars) and `~/memory/MEMORY.md` (Codex's notes; 2,200
  chars). Codex edits them with the `memory` command (`runtime/memory`, copied into the runtime
  mount and linked into `~/.local/bin`), which enforces the caps and refuses entries that look
  like prompt injection. The bot loads them into the first turn of every new Codex thread, in a
  `<memory-context>` block; resumed threads already have them. When to save is in the persona.
- **Searchable past conversations.** After each turn the bot logs the Slack messages and the reply
  to `~/history/history.db` (SQLite FTS5) on the user's volume; Codex searches it with `recall`
  (`search`, `recent`, `show`). Raw messages, no summaries in between. (Not called `history`:
  that's a bash builtin.)
- **Background review.** Every `MEMORY_REVIEW_EVERY` turns per person (default 3; "0" turns it
  off), a separate low-effort Codex run in their container reads the recent turns with `recall`
  and updates memory and personal skills, catching what the turns didn't save. It uses plan quota.
- **Skills** (Codex's native skills: a folder with a `SKILL.md`; Codex sees each name and
  description and reads the full file only when a task matches). Three kinds:
  built-in (`agent-home/skills/`, committed), team (`agent-home/skills.local/`, git-ignored), both
  read-only through the persona mount and linked by `scripts/codex-docker.sh` into
  `~/.agents/skills/{laddu,team}`, a Codex skill root; and personal ones Codex writes for each
  person in `$CODEX_HOME/skills` on their volume, which they can view, add, edit and remove on
  the Home tab's Skills tab (through `runtime/skills`). When to write or fix one is in the persona; the
  background review also looks for procedures worth keeping. Personal skills are shared from Slack
  (next section), not by copying them into `skills.local/`.
- **Sharing.** A person shares one of their skills with a person, a `#channel` or Everyone, by
  asking laddu (`share skill <name> --to …`, through the bot API) or with Share… on the Home tab.
  Every share first shows them a private card with exactly what was understood (skill, files,
  who it reaches): **Approve**, **Something else…** (a box whose text goes back to laddu as their
  correction) or **Deny**. Anyone can share into a channel they're in or with one person; only
  admins (`OWNER_SLACK_USER_ID` plus `ADMIN_SLACK_USER_IDS`) with Everyone. Approved, the content is
  kept on the host per version (`.data/shares/content/`) and recorded in `.data/shares.json`
  (`shares.ts`). The first share from a publisher (1:1) or a channel asks each recipient once in a
  DM: **Accept & auto-sync updates** (later shares from that source arrive with a quiet one-line
  note, **Pin** / **Unsubscribe**), **Accept this version only** (pinned; updates ask again) or
  **Decline** (that item only). Admin shares to Everyone are on without a card, with a switch on the
  Home tab. Channel scope follows live membership: `member_joined_channel` offers what was shared
  there (or adds it, if they'd accepted auto-sync), `member_left_channel` removes it. Each person's
  accepted items are laid out in `.data/shares/people/<team>-<user>/` (`agent/shared.ts`), built
  aside and swapped in, and bind-mounted read-only at `/opt/laddu/shared`, so the agent can't change
  them and a revoke takes them away at once. Each share has its own folder, named from IDs only
  (`skills/everyone-<publisher>/`, `skills/channel-<id>-<publisher>/`, `skills/person-<publisher>/`;
  `folderOf`), so a `#team` share and an Everyone share, or two people's same-named shares in one
  channel, never land on one path; startup reconciliation rewrites any folder still in an older
  layout. The agent and the Home tab name them `<everyone|channel|@person>/<name>`, adding the
  publisher (`sales/lead-research (@kamal)`) only when two shares a person sees would read the
  same (`qualifiedNames`). Before every turn the wrappers run `share link-skills`, which links
  shared skills in for each agent (by `index.json`'s paths) under names still free: personal,
  built-in and team skills take priority by default. Shared skills follow the current channel,
  then 1:1, other channels and Everyone. In Home → Skills, **Compare** shows file-level changes
  against the offered or pinned version after a live membership check. A preview leaves the
  subscription and files alone. After acceptance, **Use shared** selects that share by ID across conversations
  until **Use default again**, unsubscribe or revoke. The original files stay untouched.
  Auto-sync notices and Home report additions, changes and removals without showing file contents.
  A shadowed skill stays reachable by its path and is flagged on the Home tab
  (yours, or another shared one, is used by name), which also shows each shared skill's source, scope,
  version and sync mode (View, Pin, Auto-sync, Unsubscribe) and what the person shared (Stop
  sharing). Rules that keep this honest:
  - **Approve rechecks.** Approve checks again, live, that the publisher may still share it (still
    an admin for Everyone, still in the channel, the person still uses laddu); if not, nothing is
    shared and laddu is told why. If it would now reach different people than the card said, the
    card closes and a fresh one is posted with the same files.
  - **One open card per share.** Each card is bound to the share's generation when it was posted
    (`generations` in the store: bumped on every publish and revoke, never reset or removed), and
    Approve publishes only if it's unchanged, checked with nothing awaited before the publish.
    Approving one closes the other open cards for the same share, and so does a revoke, so an
    older card, or a click already under way when another card was approved and revoked, can't
    undo either. A Something else… that loses the race to Approve or Deny says so
    in the box and shows the text back instead of dropping it.
  - **Live eligibility.** View and every recipient choice (offer buttons, Pin / Unsubscribe, the
    Home tab overflow) read channel membership from Slack at the click. Before every turn
    (`runTurn` in `agent/agents.ts`) each person's folder is rebuilt from the store and membership
    read from Slack then (not the minute-long cache) for every channel they have something from,
    so a missed `member_left_channel` doesn't leave files for even one turn. It fails closed: a
    channel Slack can't answer for is left out of that turn (logged), and if the folder can't be
    rewritten its channel shares are removed; the turn itself still runs. At startup and on
    other changes the cached list is used, failing closed the same way.
  - **Revoke reaches every copy.** The store records which items each person's folder holds
    (`mounts`); a revoke removes the item from exactly those folders without asking Slack who
    might have it. One that can't be updated yet is reported as still pending and retried every
    minute, at startup and before that person's next turn.
  - **Bad records.** `shares.json` is validated on load: a malformed record is dropped with a log
    line (a file that isn't JSON is moved aside), and startup empties folders the store no longer
    knows about.
  - **Only their own skills.** `skills export` refuses a skill whose folder is a link or resolves
    outside `$CODEX_HOME/skills` (such as one shared with them), so it can't be republished as theirs.
- **Sharing keys.** Keys use the same store, scopes and cards (`share key NAME --to … --note …`,
  or Share a key… under Settings → Keys & tools; a note is required). The bot reads the value
  from the publisher's container (`connections key export`) only once they approve, keeps it
  under `.data/shares/content/` (the `.data/shares` folder is private to the bot's user) and
  never posts or logs it; the store holds only a fingerprint keyed with a host secret. The sender
  card warns that recipients' agents can read the value until it's revoked. A note that contains
  the value, or any 12 characters of it in a row, is refused before a card is posted. Reserved
  names (`PATH`, `HOME`, `SHELL`, `LD_*`, `CODEX_*`, `LADDU_*`, proxy and CA settings, Bash's
  own variables such as `SHELLOPTS`, `BASHOPTS`, `BASH_*`, `IFS`, `PS0`-`PS4`, `PROMPT_COMMAND`,
  `ENV`, `UID`/`EUID`/`PPID`, …; `reservedKeyName` in `agent/shared.ts`, mirrored in
  `runtime/share`) can't be shared, since they'd change how the agent runs rather than give it a
  credential. The wrappers' export loops skip any assignment the shell refuses (a read-only name)
  instead of aborting the launch. Recipients get the file
  read-only at `/opt/laddu/shared/keys/<share>/<version>/NAME`, one folder per share
  (`everyone-<publisher>`, `channel-<id>-<publisher>`, `person-<publisher>`), so a `#team` key and
  an Everyone key of the same name never share a path. Never inside a skill; their own
  `~/.laddu/keys/NAME` is never touched. Each wrapper runs `share key-env` for every turn: it
  prints `NAME=PATH` from that turn's channel (`LADDU_CALLER`) and writes nothing, so concurrent
  turns in different channels can't swap keys. The key shared into the current channel wins over
  theirs, theirs wins elsewhere, a lone shared key is used when they have none, and several
  leave it unset. When multiple keys match the channel, the wrapper also unsets the personal
  fallback. `share choose-key NAME` sends a private picker for the active subscriptions. The
  selected share ID is saved for that user, workspace, channel or DM and key name. A choice
  expires with the share or subscription. The picker rechecks membership and versions on click.
  Each resumed request carries only its chosen name, share ID and version through every subturn.
  The wrapper refuses a missing or changed version even if another thread chooses a different
  default before this one runs. A recipient can reset the preference with one remaining key.
  `connections key list` shows each key's source, purpose and active selection. Stopping a share removes it from every container at once, stops every running
  turn that could read it, whatever started it (a message, a scheduled task, an automation:
  `runTurn` tracks each turn with the shares laid out in its folder while it runs, `trackTurn` and
  `stopTurnsLoading` in `agent/shared.ts`; those people get a DM saying why), and DMs the
  publisher to rotate it upstream. A successful `share revoke`, `share skill` or `share key`
  counts as done outside the conversation (`outsideAction` in `agent/actions.ts`), so a cut-off
  run that already did one isn't replayed.
- **Duplicate events.** Slack can redeliver an event (e.g. after a socket reconnect); each message
  is answered once (in-memory, 10 minutes).
- **Failures.** `agent/errors.ts` sorts them: usage limit (message with the reset time; Codex
  would retry it for minutes in silence, so the turn ends at once, and Codex is skipped for that
  person for 10 minutes, reviews too; Claude's and OpenCode's free-model limits get their own
  message), context window full or a lost conversation (fresh thread, one retry), dropped model
  connection (one retry after 15 s; Codex already retried), Docker trouble (one retry), not signed
  in (connect it under Settings on the Home tab), anything else (the error's first line). Retries
  show as a failed step in the reply.
- **Restarts mid-answer.** Every turn is recorded in `.data/inflight.json` until it ends. On startup
  (after stopping orphaned Codex runs) the bot closes replies it left open, marking spinning steps
  failed, and answers turns younger than 30 minutes again; older ones get "please ask again".
  A turn that already changed something outside (a DM, a post, a push, a scheduled task: each
  successful bot API request that does, per src/agent/actions.ts) isn't started over, so nothing
  happens twice; its reply lists what it did and asks them to send the message again.

## The brain: Codex on each person's ChatGPT plan

Everyone signs in with their own ChatGPT account, the way the Codex CLI does (`codex login
--device-auth`), so each person's turns bill their own plan and nobody shares one. **Use an API
key** (on the Home tab, and in the sign-in message) runs Codex on their own OpenAI key instead:
Codex's own API-key login (`account/login/start` with `apiKey`), kept in the same `auth.json`.

- **Sign-in** (`agent/account.ts`, `slack/continuations.ts`): _Sign in_ under Settings on the Home
  tab, or the first Codex turn of someone who isn't signed in, starts a `codex app-server` in their
  container and calls `account/login/start` with `chatgptDeviceCode`. laddu sends them the link and
  code, keeps that app-server waiting for `account/login/completed` (15 minutes), then confirms and
  redraws their Home tab. When any sign-in (ChatGPT, Claude, Antigravity, Microsoft, or Slack) was
  started mid-request, `slack/continuations.ts` binds the pending continuation to the person,
  thread and provider (15-minute TTL, single-use, cancelled by Stop) and automatically picks up the
  request once sign-in completes. A newer sign-in replaces a waiting one; _Sign out_ calls
  `account/logout`.
- **The login** is Codex's own `auth.json` in their `CODEX_HOME` (`~/.codex`, on their volume),
  forced to a file (`cli_auth_credentials_store = "file"`). Codex refreshes it itself; the bot never
  reads it.
- **Turns** use Codex's default provider: no custom provider, model catalog or proxy. A turn first
  calls `account/read`; signed out, it fails with "not signed in" and laddu DMs a sign-in code.
- **Models** come from `model/list` in each person's container (their plan's live list once signed
  in), cached per person for 6 hours and dropped when they sign in or out. `CODEX_MODEL` is only a
  default; unset, Codex's own default for their plan.
- **Usage limits** pause Codex for that person only (`errors.ts`), not for everyone.

Everything Codex does works, sub-agents included: the earlier Sign in with ChatGPT route (one owner
plan shared through a proxy) rejected sub-agent items with `subscription_sharing_unsupported_capability`.

## Constraints we designed around

- **Slack free plan.** The bot is one custom app, so it fits under the free plan's 10-app limit.
  Integrations (Outlook, GitHub, TestFlight…) live in this backend as Codex tools, not as Slack apps.
  Free plan history is limited to 90 days, which also bounds what the bot can read.
- **Slack history rate limits.** The 2025 limits on `conversations.history/replies` (1 req/min, 15
  messages) apply to commercially distributed apps. Internal, workspace-built apps like this one keep
  Tier 3 limits.
- **Own plans.** Each person's turns run on their own ChatGPT or Claude account, or their own key.
  Whoever runs the machine can read every container's volume, logins included, so people are
  trusting them with it.
- **Untrusted input.** Other people's messages, linked threads, files and fetched pages can carry
  prompt injection. Memory refuses entries that look like it, containers limit the damage, and
  actions as the person on laddu's own initiative wait for their OK (above).

## The other brains: OpenCode over ACP, and Claude Code

Each person picks their agent on laddu's Home tab (`preferences.ts`; `LADDU_AGENT` is the default), and
everything for them runs on it, background memory reviews included. First-time users without a saved
agent pick who aren't signed in yet — and anyone who hits OpenCode's shared free-tier limit — get a
private connect card offering **Connect ChatGPT**, **Connect Claude**, and **Connect Antigravity**
right where they asked; connecting any of them saves their agent preference and picks up the request
automatically.

A paid usage limit can offer a private **Retry with…** button for each other connected,
available paid engine. Each button targets the original Slack message and expires after 15 minutes,
a restart, Stop or a newer request in that thread. The bot checks the message again on click.
It skips the offer after tool activity, recorded writes, or an approval callback. The one-time
attempt leaves the saved engine and original agent session alone. Interrupted retries never
replay at startup.

Another agent is
[OpenCode](https://opencode.ai) on its free models: no sign-in, no plan. Free models may keep what
they're sent; laddu is experimental, so that's accepted.

laddu talks to it over the [Agent Client Protocol](https://agentclientprotocol.com) (ACP), the open
protocol most coding agents speak (Claude, Antigravity, Gemini, Codex and about 40 more in the
[ACP registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json)), using the
official `@agentclientprotocol/sdk`. `agent/acp.ts` is the only file that knows the SDK: it starts
the agent, opens or resumes the session, sets the model, approves every permission request (the
container is the boundary), maps tool calls onto the same steps as Codex's (commands, edits, web
search, the desktop's MCP tools) and handles Stop. ACP can't add to a running prompt, so steering
cancels it and sends the new message as the next prompt, as T3 Code does. Adding another ACP agent
is a launch command and its sign-in.

OpenCode runs only in the Docker runtime: the image carries its binary (`ARG OPENCODE`), and
`scripts/opencode-docker.sh` runs `opencode acp` in the person's container with the same persona,
commands, skills and desktop as Codex, config in `OPENCODE_CONFIG_CONTENT` (everything allowed,
no sharing or snapshots) and web search through Exa (`OPENCODE_ENABLE_EXA`). Its conversations
live in the container's home volume; a thread remembers which agent it used, and switching agents
starts it over. The model list on the Home tab is `opencode models opencode` in the image, free
ones only; images are sent only to models that take them.

### Claude Code

[Claude Code](https://code.claude.com) is Anthropic's own `claude`, as published (the platform package
of `@anthropic-ai/claude-code`, `ARG CLAUDE_CODE`), unmodified and run headless: a turn is
`claude -p` speaking stream-json on stdin and stdout (`claude.ts`). The prompt goes in as a user
message; messages that come in mid-turn are written as more user messages, which Claude Code takes at
its next step (steering), and the turn ends at the result that has answered all of them. Stop sends
an interrupt. The conversation is Claude Code's session, resumed with `--resume`. The Home tab's
models and effort levels are what Claude Code reports on start (`initialize`), cached for a few
hours.

It runs on **each person's own Claude plan**, or their own API key. Anthropic's terms allow a
platform to host the unmodified Claude Code binary and let each person sign in with their own plan;
the sign-in must go through Anthropic's own flow, and the platform may not collect, store or
intermediate the login. Claude Code has no device-code sign-in, so laddu uses its paste-code one:
**Sign in with Claude** on the Home tab (or **Connect Claude** when a turn isn't signed in) opens one
form and runs `claude auth login` in their container, with no browser to open (`LADDU_BROWSER`); the
form shows the link it prints. They approve in their own browser, Anthropic's page shows a one-time
code, and they paste it in the same form; laddu writes it to Claude Code's prompt, keeps nothing, and
shows the outcome there (a fresh link if the code didn't work). Claude Code
exchanges it and keeps and refreshes the login in their container. Whether passing that code along
counts as intermediating is not settled in the terms: this is a proof of concept until Anthropic
confirms it. **Use an API key** saves `ANTHROPIC_API_KEY` among their keys instead (Claude Code takes
it over the plan).

`scripts/claude-docker.sh` gives it the same persona (as the user `~/.claude/CLAUDE.md`), commands,
skills (built-in, team and personal, linked one by one into `~/.claude/skills`) and desktop as Codex;
the person's MCP servers come from `~/.laddu/claude-mcp.json` (`connections` writes it, keys as
`${NAME}`), passed as `--mcp-config`. Managed settings in the image (`/etc/claude-code`) turn off
permission prompts (the container is the boundary), auto-update and suggested follow-ups; Claude
Code's own memory is off, since laddu keeps its own.

### Antigravity

[Antigravity CLI](https://antigravity.google) (`agy`, `ARG AGY`) is Google's own build, unmodified,
run in each person's container over ACP (`agy acp --dangerously-skip-permissions --disable-telemetry`,
via `scripts/agy-docker.sh` and `agent/agy.ts`). Models and thinking levels come from `agy acp`'s
own `session/new` response, cached per person for a few hours.

It runs on **each person's own Google account**, or their own Gemini API key (`GEMINI_API_KEY` in
`connections`, activated through ACP `authenticate` with `gemini-api-key`). **Sign in with Google**
on the Home tab (or **Connect Antigravity** when a turn isn't signed in) opens a modal and runs
`agy acp --login` in their container; they approve in their own browser, copy the authorization code
or callback URL Antigravity shows, and paste it into the modal. `agy` exchanges it and keeps its
own OAuth token in `~/.gemini/antigravity-cli/` on their volume; laddu keeps nothing.

`scripts/agy-docker.sh` gives it the same persona (as global `~/.gemini/AGENTS.md`), commands,
skills (built-in, team and personal, linked one by one into `~/.gemini/config/skills`), and desktop
(passed as an ACP `mcpServers` entry) as Codex. For a Slack turn with user-configured MCP servers,
`connections agy-run` gives the CLI a temporary Gemini directory backed by shared memory and
links its persistent state. Its MCP config points to an anonymous file descriptor containing only
the selected file-backed keys. This keeps credentials out of the saved ACP conversation options
and avoids concurrent turns replacing each other's configuration.

## Roadmap

**V0 (now).** Four agents (Codex, Claude Code, Antigravity, OpenCode) on each person's own plan or key, Slack
context, per-person Azure DevOps and Microsoft 365, computer use, scheduled tasks, Slack DMs and
tools, approvals, and coding tasks in isolated checkouts ending in a draft Azure Repos PR.

**V1.**

- A context map: project names → repos, trackers and docs, so questions about progress
  land on the right sources.
- Deeper Slack context: older history when the tagged message needs it.

**Later.**

- laddu's computer, next: pause Codex while someone has control, a Stop button on the viewer page,
  a success rate on a subset of OSWorld tasks.
- A dashboard app for running tasks.
- Guardrails: per-task sandboxes, an audit log of changes.
- More agents over ACP: Antigravity, DeepSeek (through OpenCode) with each person's sign-in.
- Per-user usage caps.

**Not planned for now.** GitHub and Google Workspace integrations, and an App Store Connect /
TestFlight one (laddu's computer covers the occasional look at TestFlight).

## Known V0 limitations

- In channels, laddu answers when tagged, and untagged replies only in threads it's part of
  (see [Ways in](#ways-in)). Other channel messages are left alone.
- In DMs every message is handled, and each top-level DM starts its own thread.
- Files attached to messages new this turn (up to 100 MB each, 20 per turn) are saved in the user's
  workspace under `slack-files/`; PNG, JPEG,
  WebP and GIF up to 20 MB are also shown to the model. Codex reads other formats with its own tools.
- Slack links in the new messages (typed, unfurled or forwarded; up to 3) are read through the API
  and added to the transcript with their attachments, up to 100 messages each. Private channels and
  DMs only if the person asking is a member, so a link can't expose what they couldn't read.
- Channels mentioned in the new messages (#name; up to 2) are read the same way and with the same
  privacy rule: their last 100 top-level messages plus the latest 15 replies of the 10 newest
  threads. If laddu isn't in the channel, the prompt says to invite it. Not logged to history.
- Each turn gets an outbox, `slack-outbox/<turn>/`. Files Codex saves there (up to 10, 50 MB each)
  are uploaded to the thread after the reply.
- Containers share Docker's default bridge. With `ISOLATE_NETWORK="false"` they can reach services
  on the host bound to `0.0.0.0`/the bridge, and each other's IPs.
- Slack shows one status and one Stop button per thread, to everyone in it. A click stops only the
  clicker's own work; anyone else's carries on.
- laddu won't identify people from photos (the models refuse).
- State is in local JSON files; one process only.
