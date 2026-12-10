/**
 * Sharing from one person's laddu with a person, a #channel or Everyone (store in ../shares.ts,
 * files in ../agent/shared.ts). Three cards:
 *
 * - **Sender**: every share (laddu's `share skill …`, or Share… on the Home tab) first shows the
 *   person exactly what was understood: the skill, its files, who it reaches. Approve publishes it;
 *   Something else… opens a box to correct the request, which goes back to laddu; Deny drops it.
 * - **Recipient**: the first share from a publisher or channel asks each recipient once: Accept &
 *   auto-sync updates, Accept this version only, Decline. Once they auto-sync a source, later
 *   shares from it arrive with a quiet one-line note (Pin / Unsubscribe).
 * - **Home tab**: where each shared skill came from, its version and sync mode, with controls; what
 *   they've shared, with Revoke; and a switch for admins' shares to Everyone.
 *
 * Channel scope follows live membership: joining offers what was shared there, leaving removes it.
 */
import type { App, types } from "@slack/bolt"
import { postAs } from "../appearance"
import type { BotConfig } from "../config"
import { runTool } from "../agent/tools"
import {
	dropStaged,
	filesProblem,
	hashFiles,
	materialise,
	promote,
	pruneContent,
	readShared,
	stage,
	validSkillName,
	type ExportedFile,
} from "../agent/shared"
import {
	activeFor,
	choose,
	eligible,
	holders,
	personKey,
	personState,
	publish,
	qualifiedName,
	react,
	resolveNames,
	revoke,
	sameScope,
	saveShares,
	scopeLabel,
	shares,
	subscriptionFor,
	versionsInUse,
	type Choice,
	type Offer,
	type PendingShare,
	type Scope,
	type SharedItem,
	type Store,
} from "../shares"
import { object, requireMember, resolveChannel } from "./api"
import { refreshHome } from "./home"
import { people, recipient } from "./messaging"
import { systemName } from "./system"

type WebClient = App["client"]
type Block = types.KnownBlock
type Person = { teamId: string; userId: string }
export type Asker = Person & { channel: string; threadTs: string }
type Answered = (asker: Asker & { ts: string }, message: string) => void

export class ShareError extends Error {}

const MAX_NOTE = 300
const MEMBERS_TTL_MS = 5 * 60_000

let config: BotConfig | null = null
let answered: Answered = () => {}

const plain = (text: string) => ({
	type: "plain_text" as const,
	text,
	emoji: true,
})
const md = (text: string) => ({ type: "mrkdwn" as const, text })
const escape = (text: string) =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
const clip = (text: string, max: number) =>
	text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
const section = (text: string): Block => ({ type: "section", text: md(text) })
const context = (text: string): Block => ({
	type: "context",
	elements: [md(text)],
})
const button = (
	text: string,
	action_id: string,
	value: string,
	style?: "primary" | "danger",
) => ({
	type: "button" as const,
	text: plain(text),
	action_id,
	value,
	...(style ? { style } : {}),
})

const isAllowed = (cfg: BotConfig | null, userId: string) =>
	!cfg || cfg.allowedUsers === "*" || cfg.allowedUsers.has(userId)
export const isAdmin = (cfg: BotConfig, userId: string) =>
	cfg.adminUserIds.has(userId)

// ---- who's in a channel ---------------------------------------------------------------------

const members = new Map<string, { ids: Set<string>; at: number }>()

/** A channel's members, cached for a few minutes; the last known list if Slack can't say. */
export async function channelMembers(
	client: WebClient,
	channel: string,
): Promise<Set<string>> {
	const known = members.get(channel)
	if (known && Date.now() - known.at < MEMBERS_TTL_MS) return known.ids
	try {
		const ids = new Set<string>()
		let cursor: string | undefined
		do {
			const page = await client.conversations.members({
				channel,
				cursor,
				limit: 200,
			})
			for (const id of page.members ?? []) ids.add(id)
			cursor = page.response_metadata?.next_cursor || undefined
		} while (cursor)
		members.set(channel, { ids, at: Date.now() })
		return ids
	} catch (error) {
		console.warn(`[shares] couldn't read members of ${channel}`, error)
		return known?.ids ?? new Set()
	}
}

/** Someone joined or left: read the channel afresh next time. */
export const forgetMembers = (channel: string) => members.delete(channel)

/** Which of the store's channels they're in now. */
async function membership(
	client: WebClient,
	store: Store,
	person: Person,
): Promise<(channel: string) => boolean> {
	const channels = new Set(
		store.items.flatMap(item =>
			item.teamId === person.teamId && item.scope.type === "channel"
				? [item.scope.channelId]
				: [],
		),
	)
	const inside = new Set<string>()
	await Promise.all(
		[...channels].map(async channel => {
			if ((await channelMembers(client, channel)).has(person.userId))
				inside.add(channel)
		}),
	)
	return channel => inside.has(channel)
}

/** Who a share reaches now: people who use laddu, minus its publisher. */
export async function recipientsFor(
	client: WebClient,
	cfg: BotConfig,
	teamId: string,
	publisher: string,
	scope: Scope,
): Promise<string[]> {
	if (scope.type === "person")
		return isAllowed(cfg, scope.userId) ? [scope.userId] : []
	const humans = (await people(client, teamId)).map(person => person.id)
	const pool =
		scope.type === "everyone"
			? humans
			: [...(await channelMembers(client, scope.channelId))].filter(id =>
					humans.includes(id),
				)
	return pool.filter(id => id !== publisher && isAllowed(cfg, id))
}

// ---- reading what they asked for ------------------------------------------------------------

/** `@person`, `#channel` or `everyone`, as a scope they may share into. */
export async function resolveScope(
	client: WebClient,
	cfg: BotConfig,
	person: Person,
	to: string,
): Promise<Scope> {
	const target = to.trim()
	if (!target)
		throw new ShareError(
			"Say who to share it with: @person, #channel or everyone.",
		)
	if (
		/^(everyone|team|all|@?everyone|@?channel|<!everyone>)$/i.test(target)
	) {
		if (!isAdmin(cfg, person.userId))
			throw new ShareError(
				"Only admins can share with everyone. Share it with a channel or a person instead.",
			)
		return { type: "everyone" }
	}
	if (/^(<#|#|[CG][A-Z0-9]{6,}$)/.test(target)) {
		let id: string
		try {
			id = await resolveChannel(client, person, target)
			await requireMember(client, person, id)
		} catch (error) {
			throw new ShareError(
				`They can only share into a channel they're in, and ${target} isn't one (or ${systemName()} can't see it; invite it there first). ${error instanceof Error ? error.message : ""}`.trim(),
			)
		}
		const { channel } = (await client.conversations.info({
			channel: id,
		})) as { channel?: { name?: string; is_im?: boolean } }
		if (!channel?.name || channel.is_im)
			throw new ShareError(`${target} isn't a channel.`)
		return { type: "channel", channelId: id, name: channel.name }
	}
	// A Slack ID, mention or email; else a name or @handle one person in the workspace goes by.
	const byId = /^<?@?[UW][A-Z0-9]{5,}(\|[^>]*)?>?$/.test(target)
	const byEmail = !byId && /^[^@\s]+@[^@\s]+$/.test(target)
	let found: { id: string }
	if (byId || byEmail) {
		const result = await recipient(client, person.teamId, target)
		if ("problem" in result) throw new ShareError(result.problem)
		found = result
	} else {
		const name = target.replace(/^@/, "").toLowerCase()
		const matches = (await people(client, person.teamId)).filter(other =>
			[other.name, other.realName, other.email.split("@")[0] ?? ""]
				.map(value => value.toLowerCase())
				.includes(name),
		)
		if (matches.length !== 1)
			throw new ShareError(
				matches.length
					? `More than one person goes by ${target}; use their Slack ID (\`slack find\`).`
					: `Nobody here goes by ${target}. Look them up with \`slack find\` and use their Slack ID.`,
			)
		found = { id: matches[0]!.id }
	}
	if (found.id === person.userId)
		throw new ShareError("That's them; it's already theirs.")
	if (!isAllowed(cfg, found.id))
		throw new ShareError(
			`<@${found.id}> doesn't use ${systemName()} here, so there's nobody to share it with.`,
		)
	return { type: "person", userId: found.id }
}

/** The folder name recipients find it under. */
async function qualifierFor(
	client: WebClient,
	publisher: string,
	scope: Scope,
): Promise<string> {
	if (scope.type === "everyone") return "team"
	if (scope.type === "channel") return scope.name
	const { user } = await client.users
		.info({ user: publisher })
		.catch(() => ({ user: undefined }))
	const handle = (user?.name ?? publisher)
		.toLowerCase()
		.replace(/[^a-z0-9._-]/g, "")
	return `@${handle || publisher.toLowerCase()}`
}

// ---- the sender's card ----------------------------------------------------------------------

const summarize = (ids: string[], scope: Scope) => {
	if (scope.type === "person") return `<@${ids[0] ?? scope.userId}>`
	if (!ids.length)
		return `${scopeLabel(scope)}: nobody there uses ${systemName()} yet; people who join later are asked`
	const named = ids
		.slice(0, 5)
		.map(id => `<@${id}>`)
		.join(", ")
	const more = ids.length > 5 ? ` and ${ids.length - 5} more` : ""
	return `${scopeLabel(scope)}: ${ids.length} ${ids.length === 1 ? "person" : "people"} (${named}${more})`
}

function cardText(pending: PendingShare, current?: SharedItem): string {
	const files = pending.files
		.slice(0, 15)
		.map(file => `\`${escape(file)}\``)
		.join(", ")
	const moreFiles =
		pending.files.length > 15
			? ` and ${pending.files.length - 15} more`
			: ""
	return [
		`:outbox_tray:  *Share a skill?* Here's what I understood:`,
		`• *Skill:* \`${escape(pending.name)}\` ${current ? `(an update: v${current.version} → v${current.version + 1})` : "(new)"}`,
		`• *Files:* ${files}${moreFiles}`,
		`• *With:* ${summarize(pending.recipients, pending.scope)}`,
		...(pending.note ? [`• *Note:* ${escape(pending.note)}`] : []),
	].join("\n")
}

function senderBlocks(pending: PendingShare, current?: SharedItem): Block[] {
	return [
		section(cardText(pending, current)),
		{
			type: "actions",
			elements: [
				button("Approve", "laddu_share_approve", pending.id, "primary"),
				button("Something else…", "laddu_share_other", pending.id),
				button("Deny", "laddu_share_deny", pending.id, "danger"),
			],
		},
		context(
			`Each person is asked once; if they accept auto-sync, updates you share later reach them on their own. They get a read-only copy, and their own skills with the same name always win. ${pending.ephemeral ? "Only you can see this." : `For <@${pending.userId}> only.`}`,
		),
	]
}

async function closeCard(
	client: WebClient,
	pending: PendingShare,
	outcome: string,
	current?: SharedItem,
) {
	const update = {
		text: outcome,
		blocks: [section(cardText(pending, current)), context(outcome)],
	}
	await (
		!pending.ephemeral
			? client.chat.update({
					channel: pending.channel,
					ts: pending.ts,
					...update,
				})
			: pending.responseUrl
				? fetch(pending.responseUrl, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							replace_original: true,
							...update,
						}),
					})
				: Promise.resolve()
	).catch(error => console.warn("[shares] couldn't update the card", error))
}

/** The skill's files, read from their laddu. */
async function exportSkill(
	cfg: BotConfig,
	person: Person,
	name: string,
): Promise<ExportedFile[]> {
	let output: string
	try {
		output = await runTool(cfg, person, ["skills", "export", name])
	} catch (error) {
		const said = String((error as { stderr?: unknown }).stderr ?? "")
			.trim()
			.replace(/^error:\s*/, "")
		throw new ShareError(said || `Couldn't read the skill ${name}.`)
	}
	const parsed = JSON.parse(output) as { files?: ExportedFile[] }
	return parsed.files ?? []
}

/**
 * Sets up a share and shows them the card. Returns what laddu is told meanwhile. `fromHome`:
 * they chose it on the Home tab, so the outcome isn't sent back to laddu as a turn.
 */
export async function prepareShare(
	client: WebClient,
	cfg: BotConfig,
	asker: Asker,
	input: { name: string; scope: Scope; note?: string },
	fromHome = false,
): Promise<string> {
	const { name, scope } = input
	const note = (input.note ?? "").trim()
	if (!validSkillName(name))
		throw new ShareError(
			"A skill's name is its folder in $CODEX_HOME/skills: lowercase letters, digits and hyphens.",
		)
	if (note.length > MAX_NOTE)
		throw new ShareError(`Keep the note under ${MAX_NOTE} characters.`)
	if (scope.type === "everyone" && !isAdmin(cfg, asker.userId))
		throw new ShareError("Only admins can share with everyone.")
	const files = await exportSkill(cfg, asker, name)
	const problem = filesProblem(files)
	if (problem) throw new ShareError(problem)
	const hash = hashFiles(files)
	const store = await shares()
	const current = store.items.find(
		item =>
			item.teamId === asker.teamId &&
			item.kind === "skill" &&
			item.name === name &&
			item.publisher === asker.userId &&
			sameScope(item.scope, scope),
	)
	if (current?.hash === hash)
		throw new ShareError(
			`${name} is already shared with ${scopeLabel(scope)} and hasn't changed since (v${current.version}). Nothing to do.`,
		)
	const pending: PendingShare = {
		id: crypto.randomUUID(),
		teamId: asker.teamId,
		userId: asker.userId,
		channel: asker.channel,
		threadTs: asker.threadTs,
		ephemeral: !asker.channel.startsWith("D"),
		ts: "",
		kind: "skill",
		name,
		scope,
		qualifier: await qualifierFor(client, asker.userId, scope),
		note,
		files: files.map(file => file.path).sort(),
		hash,
		recipients: await recipientsFor(
			client,
			cfg,
			asker.teamId,
			asker.userId,
			scope,
		),
		askedAt: Date.now(),
		...(fromHome ? { fromHome } : {}),
	}
	await stage(pending.id, files)
	const message = {
		channel: asker.channel,
		...(asker.threadTs ? { thread_ts: asker.threadTs } : {}),
		text: `Share ${name} with ${scope.type === "channel" ? `#${scope.name}` : scope.type === "everyone" ? "everyone" : "them"}?`,
		blocks: senderBlocks(pending, current),
		unfurl_links: false,
		...(await postAs(asker)),
	}
	pending.ts =
		(pending.ephemeral
			? (
					await client.chat.postEphemeral({
						...message,
						user: asker.userId,
					})
				).message_ts
			: (await client.chat.postMessage(message)).ts) ?? ""
	if (!pending.threadTs) pending.threadTs = pending.ts
	store.pending.push(pending)
	await saveShares()
	console.log(
		`[shares] ${personKey(asker)}: asked to share skill ${name} with ${pending.qualifier}`,
	)
	return `Not shared yet: they have a private card with exactly what will be shared and with whom (Approve / Something else… / Deny). Don't retry it or share it another way. End your turn now, replying with just [REACT:hourglass_flowing_sand]: the card is your message. Their decision comes back to you as their next message.`
}

// ---- recipients ---------------------------------------------------------------------------

const where = (item: SharedItem) =>
	item.scope.type === "person" ? "with you" : `with ${scopeLabel(item.scope)}`

function offerBlocks(item: SharedItem, offer: Offer, update: boolean): Block[] {
	const files = item.files
		.slice(0, 10)
		.map(file => `\`${escape(file)}\``)
		.join(", ")
	return [
		section(
			[
				update
					? `:inbox_tray:  <@${item.publisher}> updated the skill *${escape(item.name)}* they shared ${where(item)} (v${item.version}).`
					: `:inbox_tray:  <@${item.publisher}> shared the skill *${escape(item.name)}* ${where(item)}.`,
				...(item.note ? [`> ${escape(clip(item.note, 280))}`] : []),
				`Files: ${files}${item.files.length > 10 ? ` and ${item.files.length - 10} more` : ""}`,
			].join("\n"),
		),
		{
			type: "actions",
			elements: [
				button(
					"Accept & auto-sync updates",
					"laddu_share_auto",
					offer.id,
					"primary",
				),
				button(
					"Accept this version only",
					"laddu_share_pinned",
					offer.id,
				),
				button("Decline", "laddu_share_decline", offer.id),
			],
		},
		context(
			`Your ${systemName()} gets a read-only copy as *${escape(qualifiedName(item))}*; a skill of your own with the same name always wins. Change your mind any time on the Home tab.`,
		),
	]
}

const noticeBlocks = (text: string, item: SharedItem): Block[] => [
	section(text),
	{
		type: "actions",
		elements: [
			button("Pin this version", "laddu_share_pin", item.id),
			button("Unsubscribe", "laddu_share_unsub", item.id),
		],
	},
]

async function dm(client: WebClient, person: Person, message: object) {
	const posted = await client.chat.postMessage({
		channel: person.userId,
		unfurl_links: false,
		...(await postAs(person)),
		...message,
	} as Parameters<WebClient["chat"]["postMessage"]>[0])
	return { channel: posted.channel ?? person.userId, ts: posted.ts ?? "" }
}

/** Tells one recipient about this version of an item, as their choices so far say. */
async function deliver(
	client: WebClient,
	store: Store,
	person: Person,
	item: SharedItem,
	isNew: boolean,
): Promise<"offered" | "added" | "updated" | "none"> {
	const reaction = react(store, person, item)
	if (reaction === "offer") {
		// One open card per item: an older one is replaced.
		store.offers = store.offers.filter(
			offer =>
				!(offer.itemId === item.id && offer.userId === person.userId),
		)
		const offer: Offer = {
			id: crypto.randomUUID(),
			itemId: item.id,
			version: item.version,
			teamId: person.teamId,
			userId: person.userId,
			channel: "",
			ts: "",
			offeredAt: Date.now(),
		}
		const posted = await dm(client, person, {
			text: `${item.publisher} shared the skill ${item.name}`,
			blocks: offerBlocks(item, offer, !isNew),
		})
		Object.assign(offer, posted)
		store.offers.push(offer)
		return "offered"
	}
	if (reaction === "added")
		await dm(client, person, {
			text: `Added ${qualifiedName(item)}`,
			blocks: noticeBlocks(
				`:inbox_tray:  Your ${systemName()} now has *${escape(qualifiedName(item))}* from <@${item.publisher}> (v${item.version}, auto-sync).${item.note ? ` ${escape(clip(item.note, 200))}` : ""}`,
				item,
			),
		})
	if (reaction === "updated")
		await dm(client, person, {
			text: `Updated ${qualifiedName(item)}`,
			blocks: noticeBlocks(
				`:arrows_counterclockwise:  *${escape(qualifiedName(item))}* updated to v${item.version}${item.note ? `: ${escape(clip(item.note, 200))}` : "."}`,
				item,
			),
		})
	return reaction
}

/** Lays out what they've accepted in their laddu's shared folder. */
export async function syncPerson(
	client: WebClient,
	person: Person,
): Promise<void> {
	const store = await shares()
	const isMember = await membership(client, store, person)
	await materialise(
		person.teamId,
		person.userId,
		activeFor(store, person, isMember),
	)
}

async function syncAll(client: WebClient, people: Person[]) {
	for (const person of people)
		await syncPerson(client, person).catch(error =>
			console.warn(`[shares] couldn't sync ${personKey(person)}`, error),
		)
}

/** Publishes an approved share and tells its recipients. Returns the line for the card. */
export async function approve(
	client: WebClient,
	cfg: BotConfig,
	pending: PendingShare,
): Promise<{ item: SharedItem; outcome: string }> {
	const store = await shares()
	const { item, isNew, changed } = publish(store, {
		teamId: pending.teamId,
		kind: pending.kind,
		name: pending.name,
		scope: pending.scope,
		qualifier: pending.qualifier,
		publisher: pending.userId,
		hash: pending.hash,
		note: pending.note,
		files: pending.files,
	})
	if (!changed) {
		await dropStaged(pending.id)
		await saveShares()
		return { item, outcome: `Already up to date (v${item.version}).` }
	}
	await promote(pending.id, item.id, item.version)
	const reached = await recipientsFor(
		client,
		cfg,
		pending.teamId,
		pending.userId,
		pending.scope,
	)
	const counts = { offered: 0, added: 0, updated: 0, none: 0 }
	for (const userId of reached) {
		const person = { teamId: pending.teamId, userId }
		const done = await deliver(client, store, person, item, isNew).catch(
			error => {
				console.warn(`[shares] couldn't tell ${userId}`, error)
				return "none" as const
			},
		)
		counts[done]++
	}
	await saveShares()
	await syncAll(
		client,
		pending.scope.type === "everyone"
			? reached.map(userId => ({ teamId: pending.teamId, userId }))
			: holders(store, item.id),
	)
	console.log(
		`[shares] ${personKey(pending)}: shared skill ${item.name} v${item.version} with ${item.qualifier} (${JSON.stringify(counts)})`,
	)
	const parts =
		pending.scope.type === "everyone"
			? [
					`on for ${reached.length} ${reached.length === 1 ? "person" : "people"} (they can switch it off)`,
				]
			: [
					counts.offered && `${counts.offered} asked`,
					counts.added && `${counts.added} got it automatically`,
					counts.updated && `${counts.updated} updated`,
				].filter(Boolean)
	return {
		item,
		outcome: `:white_check_mark:  Shared ${escape(qualifiedName(item))} v${item.version}${parts.length ? `: ${parts.join(", ")}` : "."}`,
	}
}

/** Stops sharing an item: every copy goes at once. */
export async function unpublish(
	client: WebClient,
	item: SharedItem,
): Promise<void> {
	const store = await shares()
	const affected = holders(store, item.id)
	// Admin shares to Everyone are on without anyone choosing, so everyone may have a copy.
	if (item.scope.type === "everyone" && config)
		for (const userId of await recipientsFor(
			client,
			config,
			item.teamId,
			item.publisher,
			item.scope,
		).catch(() => []))
			affected.push({ teamId: item.teamId, userId })
	const offers = store.offers.filter(offer => offer.itemId === item.id)
	revoke(store, item.id)
	await saveShares()
	await syncAll(client, affected)
	await pruneContent(versionsInUse(store))
	for (const offer of offers)
		await client.chat
			.update({
				channel: offer.channel,
				ts: offer.ts,
				text: "No longer shared",
				blocks: [
					section(
						`:wastebasket:  <@${item.publisher}> stopped sharing *${escape(item.name)}*.`,
					),
				],
			})
			.catch(() => {})
	console.log(
		`[shares] ${item.teamId}-${item.publisher}: stopped sharing ${item.kind} ${qualifiedName(item)}`,
	)
}

// ---- for laddu's `share` command ------------------------------------------------------------

const reply = (status: number, text: string) =>
	Response.json({ ok: status < 400, text }, { status })

type Caller = Asker & { scheduled: boolean }

export async function handleShareApi(
	request: Request,
	caller: Caller,
	action: string | undefined,
	deps: { config: BotConfig; client: WebClient },
): Promise<Response> {
	const person = { teamId: caller.teamId, userId: caller.userId }
	try {
		if (action === "list" && request.method === "GET") {
			const store = await shares()
			const mine = store.items.filter(
				item =>
					item.teamId === caller.teamId &&
					item.publisher === caller.userId,
			)
			if (!mine.length) return reply(200, "They haven't shared anything.")
			return reply(
				200,
				[
					"Shared by them:",
					...mine.map(
						item =>
							`  ${item.kind} ${item.name} with ${item.scope.type === "person" ? "a person" : scopeLabel(item.scope)} (v${item.version})`,
					),
				].join("\n"),
			)
		}
		if (request.method !== "POST")
			return reply(405, "Use share skill, share list or share revoke.")
		const input = await request.json().catch(() => null)
		if (!object(input)) return reply(400, "Give a JSON object.")
		const text = (key: string) =>
			typeof input[key] === "string" ? (input[key] as string) : ""
		if (action === "skill") {
			if (caller.scheduled)
				return reply(
					403,
					"A scheduled run can't share; nobody is there to approve it. Ask in a conversation with them.",
				)
			const scope = await resolveScope(
				deps.client,
				deps.config,
				person,
				text("to"),
			)
			return reply(
				200,
				await prepareShare(deps.client, deps.config, caller, {
					name: text("name"),
					scope,
					note: text("note"),
				}),
			)
		}
		if (action === "revoke") {
			const kind = text("kind") || "skill"
			const store = await shares()
			let found = store.items.filter(
				item =>
					item.teamId === caller.teamId &&
					item.publisher === caller.userId &&
					item.kind === kind &&
					item.name === text("name"),
			)
			if (text("to")) {
				const scope = await resolveScope(
					deps.client,
					deps.config,
					person,
					text("to"),
				).catch(() => null)
				found = found.filter(
					item =>
						(scope && sameScope(item.scope, scope)) ||
						item.qualifier === text("to").replace(/^#/, ""),
				)
			}
			if (!found.length)
				return reply(
					404,
					`They haven't shared a ${kind} ${text("name")}.`,
				)
			if (found.length > 1)
				return reply(
					409,
					`They've shared ${text("name")} more than once: ${found.map(item => scopeLabel(item.scope)).join(", ")}. Say which with --to.`,
				)
			await unpublish(deps.client, found[0]!)
			return reply(
				200,
				`Stopped sharing ${text("name")}; it's gone from everyone's ${systemName()}.`,
			)
		}
		return reply(404, "Use share skill, share list or share revoke.")
	} catch (error) {
		if (error instanceof ShareError) return reply(400, error.message)
		console.warn("[shares] request failed", error)
		return reply(502, `Sharing failed: ${String(error)}`)
	}
}

// ---- the Home tab ---------------------------------------------------------------------------

const MODES: Record<string, string> = {
	auto: "auto-sync",
	pinned: "pinned",
	off: "off",
}

/** "Shared with you" and "Shared by you", for the Skills tab. */
export async function sharedSkillsSection(
	client: WebClient,
	person: Person,
	own: string[],
): Promise<Block[]> {
	const store = await shares()
	const isMember = await membership(client, store, person)
	const state = store.people[personKey(person)]
	const forThem = store.items.filter(
		item => item.kind === "skill" && eligible(item, person, isMember),
	)
	const byThem = store.items.filter(
		item =>
			item.kind === "skill" &&
			item.teamId === person.teamId &&
			item.publisher === person.userId,
	)
	const { shadowed } = resolveNames(
		activeFor(store, person, isMember, "skill"),
		own,
	)
	const hidden = new Set(shadowed.map(entry => entry.item.id))
	const blocks: Block[] = []
	if (forThem.length) {
		blocks.push({
			type: "header",
			text: plain(":inbox_tray:  Shared with you"),
		})
		for (const item of forThem.slice(0, 20)) {
			const sub = subscriptionFor(state, item)
			const status = !sub
				? item.scope.type === "everyone"
					? "off (team skills are switched off)"
					: "not added"
				: sub.mode === "pinned"
					? `pinned at v${sub.version}${item.version > sub.version ? ` (v${item.version} available)` : ""}`
					: sub.mode === "auto"
						? `v${item.version}, ${MODES.auto}`
						: "unsubscribed"
			const options = [
				{ text: plain("View"), value: `view|${item.id}` },
				...(sub?.mode !== "auto"
					? [
							{
								text: plain("Accept & auto-sync"),
								value: `auto|${item.id}`,
							},
						]
					: []),
				...(sub?.mode !== "pinned"
					? [
							{
								text: plain("Pin this version"),
								value: `pinned|${item.id}`,
							},
						]
					: []),
				...(sub && sub.mode !== "off"
					? [{ text: plain("Unsubscribe"), value: `off|${item.id}` }]
					: []),
			]
			blocks.push({
				type: "section",
				text: md(
					`*${escape(qualifiedName(item))}*  ·  from <@${item.publisher}> ${item.scope.type === "person" ? "(1:1)" : `in ${scopeLabel(item.scope)}`}  ·  ${status}` +
						(hidden.has(item.id)
							? `\n:warning:  You have your own *${escape(item.name)}*, so yours is used; ${systemName()} reaches this one as ${escape(qualifiedName(item))}.`
							: "") +
						(item.note ? `\n${escape(clip(item.note, 160))}` : ""),
				),
				accessory: {
					type: "overflow",
					action_id: "laddu_share_manage",
					options,
				},
			} as Block)
		}
		if (
			store.items.some(
				item =>
					item.scope.type === "everyone" &&
					item.teamId === person.teamId,
			)
		)
			blocks.push({
				type: "actions",
				elements: [
					button(
						state?.everyoneOff
							? "Turn on skills admins share with everyone"
							: "Turn off skills admins share with everyone",
						"laddu_share_everyone",
						state?.everyoneOff ? "on" : "off",
					),
				],
			})
	}
	if (byThem.length) {
		blocks.push({
			type: "header",
			text: plain(":outbox_tray:  Shared by you"),
		})
		for (const item of byThem.slice(0, 20)) {
			const users = Object.values(store.people).filter(
				other =>
					other.subs[item.id] && other.subs[item.id]!.mode !== "off",
			).length
			blocks.push({
				type: "section",
				text: md(
					`*${escape(item.name)}* with ${item.scope.type === "person" ? `<@${item.scope.userId}>` : scopeLabel(item.scope)}  ·  v${item.version}${item.scope.type === "everyone" ? "" : `  ·  ${users} using it`}`,
				),
				accessory: {
					type: "overflow",
					action_id: "laddu_share_manage",
					options: [
						{ text: plain("View"), value: `view|${item.id}` },
						{
							text: plain("Stop sharing"),
							value: `revoke|${item.id}`,
						},
					],
				},
			} as Block)
		}
	}
	return blocks
}

/** Share… on one of their skills, from the Home tab. */
export function shareView(name: string, admin: boolean): types.ModalView {
	return {
		type: "modal",
		callback_id: "laddu_share_home",
		private_metadata: name,
		title: plain("Share a skill"),
		submit: plain("Next"),
		close: plain("Cancel"),
		blocks: [
			section(
				`Share *${escape(name)}*. Next you'll see exactly what's shared and with whom, before anything is.`,
			),
			{
				type: "input",
				block_id: "person",
				optional: true,
				label: plain("With a person"),
				element: { type: "users_select", action_id: "value" },
			},
			{
				type: "input",
				block_id: "channel",
				optional: true,
				label: plain("Or a channel you're in"),
				element: {
					type: "conversations_select",
					action_id: "value",
					filter: {
						include: ["public", "private"],
						exclude_bot_users: true,
					},
				},
			},
			...(admin
				? [
						{
							type: "input" as const,
							block_id: "everyone",
							optional: true,
							label: plain("Or everyone"),
							element: {
								type: "checkboxes" as const,
								action_id: "value",
								options: [
									{
										text: plain("Everyone who uses me"),
										value: "everyone",
									},
								],
							},
						},
					]
				: []),
			{
				type: "input",
				block_id: "note",
				optional: true,
				label: plain("What it's for (or what changed)"),
				element: {
					type: "plain_text_input",
					action_id: "value",
					multiline: true,
					max_length: MAX_NOTE,
				},
			},
		],
	}
}

type ViewState = {
	state: {
		values: Record<
			string,
			Record<
				string,
				{
					value?: string | null
					selected_user?: string | null
					selected_conversation?: string | null
					selected_options?: { value: string }[]
				}
			>
		>
	}
}

/** The one target picked in the Home tab's form, as text resolveScope() reads. */
export function readShareForm(
	view: ViewState,
): { to: string; note: string } | { field: string; problem: string } {
	const values = view.state.values
	const picked = [
		values.person?.value?.selected_user ?? "",
		values.channel?.value?.selected_conversation ?? "",
		values.everyone?.value?.selected_options?.length ? "everyone" : "",
	].filter(Boolean)
	if (picked.length !== 1)
		return {
			field: "person",
			problem: "Pick one: a person, a channel or everyone.",
		}
	return {
		to: picked[0]!,
		note: values.note?.value?.value?.trim() ?? "",
	}
}

const readView = (title: string, text: string): types.ModalView => ({
	type: "modal",
	title: plain(title),
	close: plain("Close"),
	blocks: [section(`\`\`\`${escape(clip(text, 2900))}\`\`\``)],
})

// ---- wiring ---------------------------------------------------------------------------------

export function registerShares(
	app: App,
	deps: { config: BotConfig; isAllowed: (userId: string) => boolean },
	onAnswer: Answered,
) {
	config = deps.config
	answered = onAnswer

	/** The pending share behind a click, taken (so a double click can't run it twice). */
	const take = async (
		client: WebClient,
		id: string,
		user: string,
		channel: string | undefined,
	): Promise<PendingShare | null> => {
		const store = await shares()
		const pending = store.pending.find(entry => entry.id === id)
		const tell = (text: string) =>
			channel &&
			client.chat.postEphemeral({ channel, user, text }).catch(() => {})
		if (!pending) {
			await tell(
				"This isn't open any more (it expired or was already handled).",
			)
			return null
		}
		if (pending.userId !== user) {
			await tell(`Only <@${pending.userId}> can answer this one.`)
			return null
		}
		store.pending = store.pending.filter(entry => entry.id !== id)
		await saveShares()
		return pending
	}
	const back = (pending: PendingShare, message: string) =>
		answered(
			{
				teamId: pending.teamId,
				userId: pending.userId,
				channel: pending.channel,
				threadTs: pending.threadTs,
				ts: pending.ts,
			},
			message,
		)
	const what = (pending: PendingShare) =>
		`sharing the skill ${pending.name} with ${pending.scope.type === "person" ? "that person" : scopeLabel(pending.scope)}`
	const responseUrl = (body: unknown) =>
		(body as { response_url?: string }).response_url

	app.action("laddu_share_approve", async ({ ack, body, action, client }) => {
		await ack()
		if (body.type !== "block_actions" || !("value" in action)) return
		const pending = await take(
			client,
			action.value ?? "",
			body.user.id,
			body.channel?.id,
		)
		if (!pending) return
		pending.responseUrl = responseUrl(body) ?? pending.responseUrl
		await closeCard(client, pending, ":hourglass_flowing_sand:  Sharing…")
		try {
			const { outcome } = await approve(client, deps.config, pending)
			await closeCard(client, pending, outcome)
			void refreshHome(client, pending).catch(() => {})
			if (!pending.fromHome)
				back(
					pending,
					`They approved ${what(pending)}. ${outcome.replace(/^:\w+:\s+/, "")}`,
				)
		} catch (error) {
			console.warn("[shares] couldn't share", error)
			await closeCard(
				client,
				pending,
				":warning:  Couldn't share it. Please try again.",
			)
			if (!pending.fromHome)
				back(
					pending,
					`They approved ${what(pending)}, but it failed: ${String(error)}`,
				)
		}
	})

	app.action("laddu_share_deny", async ({ ack, body, action, client }) => {
		await ack()
		if (body.type !== "block_actions" || !("value" in action)) return
		const pending = await take(
			client,
			action.value ?? "",
			body.user.id,
			body.channel?.id,
		)
		if (!pending) return
		pending.responseUrl = responseUrl(body) ?? pending.responseUrl
		await dropStaged(pending.id)
		await closeCard(
			client,
			pending,
			`:no_entry_sign:  Not shared; <@${pending.userId}> denied it.`,
		)
		if (!pending.fromHome)
			back(
				pending,
				`They denied ${what(pending)}. It wasn't shared; don't share it another way.`,
			)
	})

	app.action("laddu_share_other", async ({ ack, body, action, client }) => {
		await ack()
		if (body.type !== "block_actions" || !("value" in action)) return
		const store = await shares()
		const pending = store.pending.find(entry => entry.id === action.value)
		if (!pending || pending.userId !== body.user.id) return
		pending.responseUrl = responseUrl(body) ?? pending.responseUrl
		await saveShares()
		await client.views.open({
			trigger_id: body.trigger_id,
			view: {
				type: "modal",
				callback_id: "laddu_share_other",
				private_metadata: pending.id,
				title: plain("Something else"),
				submit: plain("Send"),
				close: plain("Cancel"),
				blocks: [
					section(`What should ${systemName()} do instead?`),
					{
						type: "input",
						block_id: "text",
						label: plain("Your correction"),
						element: {
							type: "plain_text_input",
							action_id: "value",
							multiline: true,
							max_length: 2000,
							placeholder: plain(
								"Share it with #sales-navigator instead, and leave out the scripts folder",
							),
						},
					},
				],
			},
		})
	})

	app.view("laddu_share_other", async ({ ack, body, view, client }) => {
		const text = view.state.values.text?.value?.value?.trim() ?? ""
		if (!text)
			return ack({
				response_action: "errors",
				errors: { text: "Say what you'd like instead." },
			})
		await ack()
		const pending = await take(
			client,
			view.private_metadata,
			body.user.id,
			undefined,
		)
		if (!pending) return
		await dropStaged(pending.id)
		await closeCard(
			client,
			pending,
			`:pencil2:  <@${pending.userId}> asked for something else.`,
		)
		back(
			pending,
			`They didn't approve ${what(pending)} as you set it up. Instead they said: "${text}". Do what they asked; if it's still a share, run share again so they can confirm it.`,
		)
	})

	/** A recipient's answer on an offer. */
	const answer = (actionId: string, choice: Choice) =>
		app.action(actionId, async ({ ack, body, action, client }) => {
			await ack()
			if (body.type !== "block_actions" || !("value" in action)) return
			const store = await shares()
			const offer = store.offers.find(entry => entry.id === action.value)
			const item =
				offer && store.items.find(entry => entry.id === offer.itemId)
			const person = { teamId: offer?.teamId ?? "", userId: body.user.id }
			const update = (text: string) =>
				client.chat
					.update({
						channel: body.channel?.id ?? offer?.channel ?? "",
						ts:
							(body as { message?: { ts?: string } }).message
								?.ts ??
							offer?.ts ??
							"",
						text,
						blocks: [section(text)],
					})
					.catch(() => {})
			if (!offer || !item)
				return void (await update("This isn't shared any more."))
			if (offer.userId !== body.user.id) return
			choose(store, person, item, choice, offer.version)
			store.offers = store.offers.filter(entry => entry.id !== offer.id)
			await saveShares()
			await syncPerson(client, person)
			await update(
				choice === "auto"
					? `:white_check_mark:  Added *${escape(qualifiedName(item))}*; updates from <@${item.publisher}> ${item.scope.type === "channel" ? `in ${scopeLabel(item.scope)}` : ""} arrive on their own.`
					: choice === "pinned"
						? `:pushpin:  Added *${escape(qualifiedName(item))}* v${offer.version}; you'll be asked about updates.`
						: `Declined *${escape(qualifiedName(item))}*.`,
			)
			void refreshHome(client, person).catch(() => {})
		})
	answer("laddu_share_auto", "auto")
	answer("laddu_share_pinned", "pinned")
	answer("laddu_share_decline", "off")

	/** Pin / Unsubscribe on a quiet update note. */
	const adjust = (actionId: string, choice: Choice) =>
		app.action(actionId, async ({ ack, body, action, client }) => {
			await ack()
			if (body.type !== "block_actions" || !("value" in action)) return
			const store = await shares()
			const item = store.items.find(entry => entry.id === action.value)
			const person = {
				teamId: body.team?.id ?? body.user.team_id ?? "",
				userId: body.user.id,
			}
			if (!item) return
			choose(store, person, item, choice)
			await saveShares()
			await syncPerson(client, person)
			await client.chat
				.update({
					channel: body.channel?.id ?? "",
					ts:
						(body as { message?: { ts?: string } }).message?.ts ??
						"",
					text: "Done",
					blocks: [
						section(
							choice === "pinned"
								? `:pushpin:  Pinned *${escape(qualifiedName(item))}* at v${item.version}.`
								: `Unsubscribed from *${escape(qualifiedName(item))}*.`,
						),
					],
				})
				.catch(() => {})
			void refreshHome(client, person).catch(() => {})
		})
	adjust("laddu_share_pin", "pinned")
	adjust("laddu_share_unsub", "off")

	// Home tab: the overflow on a shared skill, and the Everyone switch.
	app.action("laddu_share_manage", async ({ ack, body, action, client }) => {
		await ack()
		if (body.type !== "block_actions" || !deps.isAllowed(body.user.id))
			return
		const value =
			"selected_option" in action
				? (action.selected_option?.value ?? "")
				: ""
		const [op, id] = value.split("|") as [string, string]
		const person = {
			teamId: body.team?.id ?? body.user.team_id ?? "",
			userId: body.user.id,
		}
		const store = await shares()
		const item = store.items.find(entry => entry.id === id)
		if (!item) return void refreshHome(client, person).catch(() => {})
		if (op === "view") {
			const sub = subscriptionFor(store.people[personKey(person)], item)
			const version =
				item.publisher === person.userId ||
				!sub ||
				sub.mode !== "pinned"
					? item.version
					: sub.version
			await client.views.open({
				trigger_id: body.trigger_id,
				view: readView(
					clip(item.name, 24),
					(await readShared(item.id, version)) ?? "(not available)",
				),
			})
			return
		}
		if (op === "revoke") {
			if (item.publisher !== person.userId) return
			await unpublish(client, item)
		} else if (op === "auto" || op === "pinned" || op === "off") {
			if (!eligible(item, person, () => true)) return
			if (item.scope.type === "everyone" && op !== "off")
				personState(store, person).everyoneOff = false
			choose(store, person, item, op)
			await saveShares()
			await syncPerson(client, person)
		}
		await refreshHome(client, person).catch(() => {})
	})

	app.action(
		"laddu_share_everyone",
		async ({ ack, body, action, client }) => {
			await ack()
			if (body.type !== "block_actions" || !("value" in action)) return
			const person = {
				teamId: body.team?.id ?? body.user.team_id ?? "",
				userId: body.user.id,
			}
			const store = await shares()
			personState(store, person).everyoneOff = action.value === "off"
			await saveShares()
			await syncPerson(client, person)
			await refreshHome(client, person).catch(() => {})
		},
	)

	app.view("laddu_share_home", async ({ ack, body, view, client }) => {
		const person = {
			teamId: body.team?.id ?? body.user.team_id ?? "",
			userId: body.user.id,
		}
		const form = readShareForm(view as unknown as ViewState)
		if ("problem" in form)
			return ack({
				response_action: "errors",
				errors: { [form.field]: form.problem },
			})
		let scope: Scope
		try {
			scope = await resolveScope(
				client,
				deps.config,
				person,
				form.to.startsWith("C") || form.to.startsWith("G")
					? form.to
					: form.to === "everyone"
						? "everyone"
						: `<@${form.to}>`,
			)
		} catch (error) {
			const field =
				form.to.startsWith("U") || form.to.startsWith("W")
					? "person"
					: form.to === "everyone"
						? "everyone"
						: "channel"
			return ack({
				response_action: "errors",
				errors: {
					[field]:
						error instanceof Error ? error.message : String(error),
				},
			})
		}
		await ack()
		const { channel } = await client.conversations.open({
			users: person.userId,
		})
		try {
			await prepareShare(
				client,
				deps.config,
				{ ...person, channel: channel!.id!, threadTs: "" },
				{ name: view.private_metadata, scope, note: form.note },
				true,
			)
		} catch (error) {
			await client.chat
				.postMessage({
					channel: channel!.id!,
					text: `:warning:  Couldn't share ${view.private_metadata}: ${error instanceof ShareError ? error.message : "something went wrong."}`,
				})
				.catch(() => {})
		}
	})

	// Channel scope follows membership.
	app.event("member_joined_channel", async ({ event, client, context }) => {
		forgetMembers(event.channel)
		if (!deps.isAllowed(event.user)) return
		const teamId = context.teamId ?? event.team ?? ""
		const person = { teamId, userId: event.user }
		const store = await shares()
		const here = store.items.filter(
			item =>
				item.teamId === teamId &&
				item.scope.type === "channel" &&
				item.scope.channelId === event.channel &&
				item.publisher !== event.user,
		)
		if (!here.length) return
		for (const item of here)
			await deliver(client, store, person, item, true).catch(error =>
				console.warn("[shares] couldn't offer on join", error),
			)
		await saveShares()
		await syncPerson(client, person).catch(() => {})
	})

	app.event("member_left_channel", async ({ event, client, context }) => {
		forgetMembers(event.channel)
		const teamId = context.teamId ?? event.team ?? ""
		const store = await shares()
		if (
			!store.items.some(
				item =>
					item.teamId === teamId &&
					item.scope.type === "channel" &&
					item.scope.channelId === event.channel,
			)
		)
			return
		await syncPerson(client, { teamId, userId: event.user }).catch(() => {})
	})
}

/** For tests. */
export function resetMembers() {
	members.clear()
}
