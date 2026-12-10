/**
 * The private card that confirms sharing an automation or scheduled task to its channel (#106,
 * agreed design in #18): what laddu understood, with Approve, Something else… (a box to correct
 * the request, passed back to laddu) and Deny. Only the person who asked can answer it; nothing is
 * shared until they approve. Open requests live in `.data/channel-share-requests.json` for a day.
 */
import type { App, types } from "@slack/bolt"
import { paths } from "../config"
import { readJson, writeJsonPrivate } from "../files"
import type { Person } from "./api"
import { systemName } from "./system"

type WebClient = App["client"]
export type ShareKind = "automation" | "schedule"
export type ShareAsker = Person & { channel: string; threadTs: string }
type Pending = ShareAsker & {
	id: string
	kind: ShareKind
	itemId: string
	summary: string
	/** Hash of the item as the card shows it; approving refuses if it changed since. */
	revision?: string
	askedAt: number
}
/**
 * Shares the item for them once they approve, if it's still the revision they saw; returns what
 * was done. Throws `ShareChanged` when it changed since the card was posted.
 */
export type Sharer = (
	kind: ShareKind,
	person: Person,
	itemId: string,
	revision: string | undefined,
) => Promise<string>
/**
 * Tells laddu what they decided, as their next message in that thread. `answerId` (the request's
 * own ID) tells answers apart, so a second answer in the same thread isn't taken for a repeat.
 */
export type ShareDecided = (
	asker: ShareAsker & { ts: string; answerId: string },
	message: string,
) => void

/** The item changed since its card was posted: what it is now, for a fresh card. */
export class ShareChanged extends Error {
	constructor(
		readonly summary: string,
		readonly revision: string,
	) {
		super("It changed since the card was posted.")
	}
}

const OPEN_MS = 24 * 3600_000
const file = () => `${paths.dataDir}/channel-share-requests.json`
let chain: Promise<unknown> = Promise.resolve()

function change<T>(apply: (all: Pending[]) => T): Promise<T> {
	const next = chain.then(async () => {
		const all = ((await readJson<Pending[]>(file())) ?? []).filter(
			pending => pending.askedAt + OPEN_MS > Date.now(),
		)
		const result = apply(all)
		await writeJsonPrivate(file(), all)
		return result
	})
	chain = next.catch(() => {})
	return next
}

const plain = (text: string) => ({
	type: "plain_text" as const,
	text,
	emoji: true,
})
const what = (kind: ShareKind) =>
	kind === "automation" ? "automation" : "scheduled task"

function cardBlocks(pending: Pending, outcome?: string): types.KnownBlock[] {
	return [
		{
			type: "section",
			text: {
				type: "mrkdwn",
				text: `:busts_in_silhouette: *Share this ${what(pending.kind)} with its channel?* Here's what ${systemName()} understood:\n${pending.summary}`,
			},
		},
		outcome
			? { type: "context", elements: [{ type: "mrkdwn", text: outcome }] }
			: {
					type: "actions",
					elements: [
						{
							type: "button",
							action_id: "channel_share_approve",
							text: plain("Approve"),
							style: "primary",
							value: pending.id,
						},
						{
							type: "button",
							action_id: "channel_share_other",
							text: plain("Something else…"),
							value: pending.id,
						},
						{
							type: "button",
							action_id: "channel_share_deny",
							text: plain("Deny"),
							style: "danger",
							value: pending.id,
						},
					],
				},
		{
			type: "context",
			elements: [
				{
					type: "mrkdwn",
					text: `Only <@${pending.userId}> can see and answer this`,
				},
			],
		},
	]
}

/** Posts the card privately in their thread. Returns what laddu's turn is told meanwhile. */
export async function requestShare(
	client: WebClient,
	asker: ShareAsker,
	kind: ShareKind,
	itemId: string,
	summary: string,
	revision: string,
): Promise<string> {
	const pending: Pending = {
		teamId: asker.teamId,
		userId: asker.userId,
		channel: asker.channel,
		threadTs: asker.threadTs,
		id: crypto.randomUUID(),
		kind,
		itemId,
		summary,
		revision,
		askedAt: Date.now(),
	}
	await change(all => void all.push(pending))
	await client.chat.postEphemeral({
		channel: asker.channel,
		user: asker.userId,
		...(asker.threadTs ? { thread_ts: asker.threadTs } : {}),
		text: `Share this ${what(kind)} with its channel?`,
		blocks: cardBlocks(pending),
	})
	return `Not shared yet: a private card with what you understood and Approve / Something else… / Deny is in the thread now. Don't share it another way. End your turn now, replying with just [REACT:hourglass_flowing_sand]; their decision comes back to you as their next message.`
}

/** Takes the open request behind a click so a double click can't act twice; null if it's not theirs or gone. */
async function take(
	id: string,
	userId: string,
): Promise<Pending | null | "not theirs"> {
	return change(all => {
		const index = all.findIndex(pending => pending.id === id)
		if (index < 0) return null
		if (all[index]!.userId !== userId) return "not theirs"
		return all.splice(index, 1)[0]!
	})
}

/** Looks without taking (the Something else… box opens first, then takes it on submit). */
async function peek(id: string) {
	return change(all => all.find(pending => pending.id === id) ?? null)
}

export function registerShareCard(
	app: App,
	share: Sharer,
	decided: ShareDecided,
) {
	type Respond = (message: Record<string, unknown>) => Promise<unknown>
	const close = (respond: Respond, pending: Pending, outcome: string) =>
		respond({
			replace_original: true,
			text: outcome,
			blocks: cardBlocks(pending, outcome),
		}).catch(error =>
			console.warn("[share card] couldn't update the card", error),
		)
	const answer = (pending: Pending, message: string) =>
		decided(
			{ ...pending, ts: pending.threadTs, answerId: pending.id },
			message,
		)
	const gone = (
		respond: Respond,
		taken: null | "not theirs",
	): Promise<unknown> =>
		respond({
			response_type: "ephemeral",
			replace_original: false,
			text:
				taken === null
					? "This request isn't open any more (it expired or was already answered)."
					: "Only the person who asked can answer this.",
		}).catch(() => {})

	app.action(
		"channel_share_approve",
		async ({ ack, body, action, respond, client }) => {
			await ack()
			if (body.type !== "block_actions" || !("value" in action)) return
			const pending = await take(action.value ?? "", body.user.id)
			if (!pending || pending === "not theirs") {
				await gone(respond, pending)
				return
			}
			const label = `${what(pending.kind)} ${pending.itemId}`
			try {
				const done = await share(
					pending.kind,
					{ teamId: pending.teamId, userId: pending.userId },
					pending.itemId,
					// A card from before revisions were stored can't prove what it showed: re-ask.
					pending.revision ?? "",
				)
				await close(
					respond,
					pending,
					`:white_check_mark: Approved by <@${pending.userId}>; shared`,
				)
				answer(
					pending,
					`They approved sharing ${label} with its channel. Done: ${done}`,
				)
			} catch (error) {
				if (error instanceof ShareChanged) {
					// Approving shares what the card showed or nothing: show them what it is now.
					await close(
						respond,
						pending,
						":arrows_counterclockwise: It changed since this card was posted, so it wasn't shared. A fresh card with what it is now is below.",
					)
					await requestShare(
						client,
						pending,
						pending.kind,
						pending.itemId,
						error.summary,
						error.revision,
					).catch(failure =>
						console.warn(
							"[share card] couldn't post a fresh card",
							failure,
						),
					)
					return
				}
				const message =
					error instanceof Error ? error.message : String(error)
				await close(
					respond,
					pending,
					`:warning: Approved, but it couldn't be shared: ${message}`,
				)
				answer(
					pending,
					`They approved sharing ${label}, but it failed: ${message}`,
				)
			}
		},
	)

	app.action("channel_share_deny", async ({ ack, body, action, respond }) => {
		await ack()
		if (body.type !== "block_actions" || !("value" in action)) return
		const pending = await take(action.value ?? "", body.user.id)
		if (!pending || pending === "not theirs") {
			await gone(respond, pending)
			return
		}
		await close(
			respond,
			pending,
			`:no_entry_sign: Denied by <@${pending.userId}>; not shared`,
		)
		answer(
			pending,
			`They denied sharing ${what(pending.kind)} ${pending.itemId} with its channel. It stays personal; don't share it another way.`,
		)
	})

	app.action("channel_share_other", async ({ ack, body, action, client }) => {
		await ack()
		if (body.type !== "block_actions" || !("value" in action)) return
		const pending = await peek(action.value ?? "")
		if (!pending || pending.userId !== body.user.id) return
		await client.views.open({
			trigger_id: body.trigger_id,
			view: {
				type: "modal",
				callback_id: "channel_share_other_view",
				private_metadata: JSON.stringify({
					id: pending.id,
					responseUrl: (body as { response_url?: string })
						.response_url,
				}),
				title: plain("Something else"),
				submit: plain("Send"),
				close: plain("Cancel"),
				blocks: [
					{
						type: "input",
						block_id: "correction",
						label: plain(`What should ${systemName()} do instead?`),
						element: {
							type: "plain_text_input",
							action_id: "text",
							multiline: true,
							max_length: 2000,
							placeholder: plain(
								"e.g. share it, but make Piyush a co-maintainer",
							),
						},
					},
				],
			},
		})
	})

	app.view("channel_share_other_view", async ({ ack, body, view }) => {
		await ack()
		const { id, responseUrl } = JSON.parse(
			view.private_metadata || "{}",
		) as {
			id?: string
			responseUrl?: string
		}
		const pending = await take(id ?? "", body.user.id)
		if (!pending || pending === "not theirs") return
		const correction =
			view.state.values.correction?.text?.value?.trim() ?? ""
		const outcome = `:pencil2: <@${pending.userId}> asked for something else; not shared as described`
		if (responseUrl)
			await fetch(responseUrl, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					replace_original: true,
					text: outcome,
					blocks: cardBlocks(pending, outcome),
				}),
			}).catch(() => {})
		answer(
			pending,
			`They didn't approve sharing ${what(pending.kind)} ${pending.itemId} as you described it; nothing was shared. Instead they said (their own words): ${correction || "(nothing)"}`,
		)
	})
}

/** For tests. */
export const openShareRequests = () => change(all => structuredClone(all))
