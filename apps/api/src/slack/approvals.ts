/**
 * The person's OK before laddu does something risky as them (agent/actions.ts says which): a
 * message in the thread with Allow and Don't allow, for them only. The request isn't sent until
 * they allow it; then the bot sends it itself, exactly once, and their decision with the result
 * comes back to laddu as a turn, like an answer to `slack ask`. Tools are otherwise approved
 * automatically, so this is what stands between a prompt injection and their accounts.
 * Persisted in `.data/pending-approvals.json` so open requests survive restarts, and expire after
 * 24 hours.
 */
import type { App, types } from "@slack/bolt"
import { postAs } from "../appearance"
import { paths } from "../config"
import { readJson, writeJsonPrivate } from "../files"
import { sessionKey } from "../sessions"
import type { Asker } from "./questions"
import { systemName } from "./system"
import type { Risky } from "../agent/actions"

type WebClient = App["client"]
export type ApprovalOutcome = { ok: boolean; text: string }

/** Serializable bot-API request replayed when the person clicks Allow, even after a restart. */
export type ApprovalPayload = {
	url: string
	method: string
	headers: [string, string][]
	raw?: string
	caller: Asker & { scheduled: boolean }
	attribution?: string
}

export type ApprovalRunner = (
	payload: ApprovalPayload,
) => Promise<ApprovalOutcome>

type StoredApproval = Asker &
	Risky & {
		id: string
		key: string
		ts: string
		askedAt: number
		payload: ApprovalPayload
	}

type Approval = Asker &
	Risky & {
		id: string
		key: string
		ts: string
		askedAt: number
		run?: () => Promise<ApprovalOutcome>
		payload?: ApprovalPayload
		live?: (allow: boolean) => void
	}

/** How long a request stays open. */
const OPEN_MS = 24 * 3600_000

const file = `${paths.dataDir}/pending-approvals.json`
const approvals = new Map<string, Approval>()
let loaded = false
let loading: Promise<void> | null = null
let generation = 0
let writeChain: Promise<unknown> = Promise.resolve()

type Decided = (approval: Asker & { ts: string }, request: string) => void
let decided: Decided = () => {}
let runner: ApprovalRunner | null = null

/** Registers the executor (bot-api.ts) that replays persisted approval payloads after a restart. */
export function registerApprovalRunner(run: ApprovalRunner | null) {
	runner = run
}

function prune(): boolean {
	const now = Date.now()
	let changed = false
	for (const [id, approval] of approvals)
		if (approval.askedAt + OPEN_MS < now) {
			approvals.delete(id)
			changed = true
		}
	return changed
}

function persist(): Promise<void> {
	prune()
	const snapshot: StoredApproval[] = []
	for (const approval of approvals.values()) {
		if (!approval.payload) continue
		const { run: _run, ...rest } = approval
		snapshot.push({ ...rest, payload: approval.payload })
	}
	const next = writeChain
		.then(() => writeJsonPrivate(file, snapshot))
		.catch(error =>
			console.warn("[approval] couldn't save pending approvals", error),
		)
	writeChain = next
	return next
}

function clearFile(): Promise<void> {
	const next = writeChain
		.then(async () => {
			if (await Bun.file(file).exists()) await writeJsonPrivate(file, [])
		})
		.catch(error =>
			console.warn("[approval] couldn't clear pending approvals", error),
		)
	writeChain = next
	return next
}

/** Loads persisted open approvals from disk once (safe to call repeatedly). */
export async function loadApprovals(): Promise<void> {
	if (loaded) return
	loading ??= (async () => {
		const gen = generation
		await writeChain
		const saved = await readJson<StoredApproval[]>(file)
		if (gen !== generation) return
		const now = Date.now()
		let pruned = false
		if (Array.isArray(saved)) {
			for (const approval of saved) {
				if (
					!approval ||
					typeof approval.id !== "string" ||
					typeof approval.askedAt !== "number" ||
					!approval.payload ||
					typeof approval.payload.url !== "string" ||
					typeof approval.payload.method !== "string" ||
					!approval.payload.caller
				) {
					pruned = true
					continue
				}
				if (approval.askedAt + OPEN_MS < now) {
					pruned = true
					continue
				}
				if (!approvals.has(approval.id))
					approvals.set(approval.id, approval)
			}
		}
		loaded = true
		if (pruned) await persist()
	})().finally(() => {
		loading = null
	})
	return loading
}

const plain = (text: string) => ({ type: "plain_text" as const, text })
const heading = (approval: Approval) =>
	`:raised_hand: *Needs your OK.* ${systemName()} wants to:\n${approval.detail}`

function openBlocks(approval: Approval): types.KnownBlock[] {
	return [
		{ type: "section", text: { type: "mrkdwn", text: heading(approval) } },
		{
			type: "actions",
			elements: [
				{
					type: "button",
					action_id: "laddu_ok_allow",
					text: plain("Allow"),
					style: "primary",
					value: approval.id,
				},
				{
					type: "button",
					action_id: "laddu_ok_deny",
					text: plain("Don't allow"),
					style: "danger",
					value: approval.id,
				},
			],
		},
		{
			type: "context",
			elements: [
				{ type: "mrkdwn", text: `For <@${approval.userId}> only` },
			],
		},
	]
}

/** The request with its outcome in place of the buttons. */
async function close(client: WebClient, approval: Approval, outcome: string) {
	await client.chat
		.update({
			channel: approval.channel,
			ts: approval.ts,
			text: approval.label,
			blocks: [
				{
					type: "section",
					text: { type: "mrkdwn", text: heading(approval) },
				},
				{
					type: "context",
					elements: [{ type: "mrkdwn", text: outcome }],
				},
			],
		})
		.catch(error =>
			console.warn("[approval] couldn't update the request", error),
		)
}

/**
 * Posts the request in the thread; `action` (a serializable bot-API payload, or an inline callback
 * in tests) sends it once they allow it. Returns what the turn is told meanwhile.
 */
export async function requestOk(
	client: WebClient,
	asker: Asker,
	risky: Risky,
	action: (() => Promise<ApprovalOutcome>) | ApprovalPayload,
): Promise<string> {
	await postApproval(
		client,
		asker,
		risky,
		typeof action === "function" ? { run: action } : { payload: action },
	)
	return `Not done yet: this needs their OK, so Allow / Don't allow buttons are in the thread now. Don't retry it or do it another way. End your turn now, replying with just [REACT:hourglass_flowing_sand]: the request in the thread is your message, so don't say it's waiting or repeat it. Their decision (and the result, if they allow it) comes back to you as their next message.`
}

// Git needs the original connection for its binary response. Never persist the pack or
// replay it in a new turn. A disconnect, Stop, restart or timeout requires a new push.
export async function confirmGitPush(
	client: WebClient,
	asker: Asker,
	repo: string,
	updates: string[],
	signal: AbortSignal,
): Promise<boolean> {
	const decision = Promise.withResolvers<boolean>()
	const approval = await postApproval(
		client,
		asker,
		{
			label: "push commits to " + repo,
			detail:
				"Push to \`" +
				repo +
				"\` as you? You have 2 minutes to decide.\n" +
				updates.map(update => "\`" + update + "\`").join("\n"),
		},
		{ live: decision.resolve },
	)
	const cancel = () => {
		if (!approvals.delete(approval.id)) return
		decision.resolve(false)
		void close(
			client,
			approval,
			":no_entry_sign: Push expired or disconnected. Nothing sent.",
		)
	}
	const timer = setTimeout(cancel, 120_000)
	signal.addEventListener("abort", cancel, { once: true })
	if (signal.aborted) cancel()
	try {
		return await decision.promise
	} finally {
		clearTimeout(timer)
		signal.removeEventListener("abort", cancel)
	}
}

async function postApproval(
	client: WebClient,
	asker: Asker,
	risky: Risky,
	action: Pick<Approval, "run" | "payload" | "live">,
) {
	await loadApprovals()
	const pruned = prune()
	const approval: Approval = {
		...asker,
		...risky,
		id: crypto.randomUUID(),
		key: sessionKey(asker.channel, asker.threadTs, asker.userId),
		ts: "",
		askedAt: Date.now(),
		...action,
	}
	const posted = await client.chat.postMessage({
		channel: asker.channel,
		thread_ts: asker.threadTs,
		text: `Needs your OK: ${risky.label}`,
		blocks: openBlocks(approval),
		unfurl_links: false,
		unfurl_media: false,
		...(await postAs(asker)),
	})
	approval.ts = posted.ts ?? ""
	approvals.set(approval.id, approval)
	if (approval.payload || pruned) await persist()
	console.log(
		`[approval] ${asker.teamId}-${asker.userId}: asked to ${risky.label}`,
	)
	return approval
}

/** Whether any approval request opened during or after `since` is still open for this session. */
export function hasOpenApproval(key: string, since = 0): boolean {
	if (prune()) void persist()
	for (const approval of approvals.values())
		if (approval.key === key && approval.askedAt >= since) return true
	return false
}

/** They stopped laddu's work in this thread: its open requests there are withdrawn. Whether any were open. */
export function withdrawApprovals(client: WebClient, key: string): boolean {
	let any = false
	for (const approval of approvals.values()) {
		if (approval.key !== key) continue
		approvals.delete(approval.id)
		approval.live?.(false)
		void close(client, approval, ":no_entry_sign: Stopped; not sent")
		any = true
	}
	if (any) void persist()
	return any
}

export function registerApprovals(app: App, onDecision: Decided) {
	decided = onDecision
	void loadApprovals()
	/** The request behind a click, taken so a double click can't run it twice; null after telling the clicker why not. */
	const take = async (
		client: WebClient,
		id: string,
		user: string,
		channel: string | undefined,
	) => {
		await loadApprovals()
		if (prune()) await persist()
		const approval = approvals.get(id)
		const tell = (text: string) =>
			channel &&
			client.chat
				.postEphemeral({
					channel,
					user,
					text,
					...(approval ? { thread_ts: approval.threadTs } : {}),
				})
				.catch(() => {})
		if (!approval) {
			await tell(
				"This request isn't open any more (it expired or was already handled). Ask again if you still want it.",
			)
			return null
		}
		if (approval.userId !== user) {
			await tell(`Only <@${approval.userId}> can answer this one.`)
			return null
		}
		approvals.delete(id)
		if (!approval.live) await persist()
		return approval
	}

	app.action("laddu_ok_allow", async ({ ack, body, action, client }) => {
		await ack()
		if (body.type !== "block_actions" || !("value" in action)) return
		const approval = await take(
			client,
			action.value ?? "",
			body.user.id,
			body.channel?.id,
		)
		if (!approval) return
		if (approval.live) {
			approval.live(true)
			await close(
				client,
				approval,
				":white_check_mark: Push authorized by <@" +
					approval.userId +
					">",
			)
			return
		}
		await close(
			client,
			approval,
			`:hourglass_flowing_sand: Allowed by <@${approval.userId}>; doing it…`,
		)
		const execute = approval.run
			? () => approval.run!()
			: approval.payload
				? async () => {
						if (!runner)
							return {
								ok: false,
								text: "Approval runner isn't ready yet.",
							}
						return runner(approval.payload!)
					}
				: async () => ({
						ok: false,
						text: "Approval has no executable action.",
					})
		const outcome = await execute().catch(error => ({
			ok: false,
			text: String(error),
		}))
		console.log(
			`[approval] ${approval.teamId}-${approval.userId}: allowed ${approval.label} → ${outcome.ok ? "done" : "failed"}`,
		)
		await close(
			client,
			approval,
			outcome.ok
				? `:white_check_mark: Allowed by <@${approval.userId}> and done`
				: `:warning: Allowed by <@${approval.userId}>, but it failed`,
		)
		decided(
			approval,
			`They allowed you to ${approval.label}. ${outcome.ok ? "Done" : "It failed"}: ${outcome.text}`,
		)
	})

	app.action("laddu_ok_deny", async ({ ack, body, action, client }) => {
		await ack()
		if (body.type !== "block_actions" || !("value" in action)) return
		const approval = await take(
			client,
			action.value ?? "",
			body.user.id,
			body.channel?.id,
		)
		if (!approval) return
		approval.live?.(false)
		console.log(
			`[approval] ${approval.teamId}-${approval.userId}: refused ${approval.label}`,
		)
		await close(
			client,
			approval,
			`:no_entry_sign: Not allowed by <@${approval.userId}>`,
		)
		if (approval.live) return
		decided(
			approval,
			`They didn't allow you to ${approval.label}. It wasn't done; don't do it another way. Ask what they'd like instead if it isn't clear.`,
		)
	})
}

/**
 * What the person wrote themselves in their running turn, by session: the message (or /laddu or
 * shortcut request) that started it, and messages added while it runs. Never thread context,
 * linked messages, files, pages or answers to questions. A risky request skips their OK only when
 * these name everyone and everything it acts on (actions.ts askedFor); scheduled runs have none.
 */
const turnWords = new Map<string, string[]>()

/** Their own words for the turn running in this session (handlers.ts: as it starts, steered). */
export function hearWords(key: string, words: string | undefined) {
	if (!words?.trim()) return
	turnWords.set(key, [...(turnWords.get(key) ?? []), words])
}

/** The turn in this session ended (or a new one starts): its words no longer count. */
export function forgetWords(key: string) {
	turnWords.delete(key)
}

export const wordsFor = (key: string): string[] => turnWords.get(key) ?? []

/** For tests: drop the in-memory cache without touching disk, simulating a restart. */
export function resetApprovalsCache() {
	generation++
	approvals.clear()
	loaded = false
	loading = null
}

/** For tests. */
export function clearApprovals(): Promise<void> {
	generation++
	approvals.clear()
	turnWords.clear()
	loaded = true
	loading = null
	return clearFile()
}
