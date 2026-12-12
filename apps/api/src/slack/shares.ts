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
	clearPersonDir,
	compareSkillFiles,
	dropStaged,
	exportedSkillManifest,
	filesProblem,
	hashFiles,
	keyPath,
	type KeyChoice,
	layoutSig,
	materialise,
	noteLoaded,
	onTurn,
	personDir,
	personDirs,
	promote,
	pruneContent,
	pruneStaged,
	readShared,
	reservedKeyName,
	restage,
	secretHashAsync,
	SharedKeyRevoked,
	sharedSkillManifest,
	stage,
	stagedSkillManifest,
	stopTurnsLoading,
	unmountChannels,
	validSkillName,
	type ExportedFile,
} from "../agent/shared"
import {
	activeFor,
	choose,
	cleanupPending,
	eligible,
	generationOf,
	holders,
	keyScope,
	KEY_REQUEST_MS,
	personKey,
	personState,
	preferSkill,
	publish,
	qualifiedName,
	qualifiedNames,
	react,
	resolveNames,
	revoke,
	sameScope,
	sameShare,
	saveShares,
	scopeLabel,
	shares,
	subscriptionFor,
	versionsInUse,
	type Choice,
	type Offer,
	type PendingShare,
	type Scope,
	type ShareKind,
	type SharedItem,
	type SkillChanges,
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
type Answered = (
	asker: Asker & { ts: string; answerId?: string; keyChoice?: KeyChoice },
	message: string,
) => void

export class ShareError extends Error {}

const MAX_NOTE = 300
/** Short, so someone who left a channel (and whose leave event was missed) loses its shares soon. */
const MEMBERS_TTL_MS = 60_000
/** How often a revoke that couldn't reach someone's folder is retried. */
const CLEANUP_EVERY_MS = 60_000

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

/** A channel's members, read from Slack now (and cached); throws if Slack can't say. */
async function liveMembers(
	client: WebClient,
	channel: string,
): Promise<Set<string>> {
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
}

/** A channel's members, cached for a minute; the last known list if Slack can't say. */
export async function channelMembers(
	client: WebClient,
	channel: string,
): Promise<Set<string>> {
	const known = members.get(channel)
	if (known && Date.now() - known.at < MEMBERS_TTL_MS) return known.ids
	try {
		return await liveMembers(client, channel)
	} catch (error) {
		console.warn(`[shares] couldn't read members of ${channel}`, error)
		return known?.ids ?? new Set()
	}
}

/** Someone joined or left: read the channel afresh next time. */
export const forgetMembers = (channel: string) => members.delete(channel)

/**
 * Which of the store's channels they're in now. Fails closed: a channel Slack can't answer for
 * counts as one they're not in (its shares come back once it can). `fresh` (before a turn) reads
 * Slack now for every channel they have something from, so a missed leave event or a cached list
 * can't give a former member that channel's shares for one more turn.
 */
async function membership(
	client: WebClient,
	store: Store,
	person: Person,
	fresh = false,
): Promise<(channel: string) => boolean> {
	const state = store.people[personKey(person)]
	const channels = new Set(
		store.items.flatMap(item =>
			item.teamId === person.teamId &&
			item.scope.type === "channel" &&
			// Before a turn only what they'd get matters (channel shares are never on by default).
			(!fresh ||
				(state?.subs[item.id] && state.subs[item.id]!.mode !== "off"))
				? [item.scope.channelId]
				: [],
		),
	)
	const inside = new Set<string>()
	await Promise.all(
		[...channels].map(async channel => {
			const known = members.get(channel)
			try {
				const ids =
					!fresh && known && Date.now() - known.at < MEMBERS_TTL_MS
						? known.ids
						: await liveMembers(client, channel)
				if (ids.has(person.userId)) inside.add(channel)
			} catch (error) {
				console.warn(
					`[shares] couldn't check whether ${personKey(person)} is still in ${channel}; leaving out what was shared there until Slack can say`,
					error,
				)
			}
		}),
	)
	return channel => inside.has(channel)
}

/**
 * Whether this item is theirs to see and choose right now, read live from Slack for a channel
 * (a click shouldn't rely on a cached member list or a leave event that might have been missed).
 * The publisher always may. Fails closed when Slack can't say.
 */
async function mayUse(
	client: WebClient,
	item: SharedItem,
	person: Person,
): Promise<boolean> {
	if (item.teamId === person.teamId && item.publisher === person.userId)
		return true
	if (!isAllowed(config, person.userId)) return false
	if (item.scope.type !== "channel")
		return eligible(item, person, () => false)
	const { channelId } = item.scope
	const inside = await liveMembers(client, channelId)
		.then(ids => ids.has(person.userId))
		.catch(error => {
			console.warn(
				`[shares] couldn't read members of ${channelId}`,
				error,
			)
			return false
		})
	return eligible(item, person, () => inside)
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

/** The publisher's Slack handle (lowercase), or their ID when Slack can't say. */
async function handleOf(client: WebClient, publisher: string): Promise<string> {
	const { user } = await client.users
		.info({ user: publisher })
		.catch(() => ({ user: undefined }))
	const handle = (user?.name ?? publisher)
		.toLowerCase()
		.replace(/[^a-z0-9._-]/g, "")
	return handle || publisher.toLowerCase()
}

/** Where recipients' agents are told it's from: `everyone`, the channel's name, or `@person`. */
const qualifierFor = (scope: Scope, handle: string) =>
	scope.type === "everyone"
		? "everyone"
		: scope.type === "channel"
			? scope.name
			: `@${handle}`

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

const noun = (kind: ShareKind) => (kind === "key" ? "key" : "skill")

const changeCounts = ({ added, changed, removed }: SkillChanges) =>
	`${added.length} added, ${changed.length} changed, ${removed.length} removed`

function changeDetails(changes: SkillChanges): string[] {
	return (["added", "changed", "removed"] as const).flatMap(kind => {
		const paths = changes[kind]
		if (!paths.length) return []
		// Leave unusual names out of Slack markup. The count includes every path.
		const shown = paths
			.filter(path => /^[a-zA-Z0-9._/-]{1,75}$/.test(path))
			.slice(0, 6)
		const names = shown.map(path => `\`${path}\``).join(", ")
		return [
			`${paths.length} ${kind}${names ? `: ${names}${paths.length > shown.length ? ", …" : ""}` : ""}`,
		]
	})
}

function cardText(pending: PendingShare, current?: SharedItem): string {
	const version = current
		? `(an update: v${current.version} → v${current.version + 1})`
		: "(new)"
	if (pending.kind === "key")
		return [
			`:outbox_tray:  *Share a key?* Here's what I understood:`,
			`• *Key:* \`${escape(pending.name)}\` ${version}; its value isn't shown here or sent through the chat`,
			`• *With:* ${summarize(pending.recipients, pending.scope)}`,
			`• *For:* ${escape(pending.note)}`,
		].join("\n")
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
		`• *Skill:* \`${escape(pending.name)}\` ${version}`,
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
			`${pending.kind === "key" ? `:warning:  Their ${systemName()}s can read and use this key until you stop sharing it. ` : ""}Each person is asked once; if they accept auto-sync, updates you share later reach them on their own. They get a read-only copy.${pending.kind === "skill" ? " Their own skills take priority by default." : ""} ${pending.ephemeral ? "Only you can see this." : `For <@${pending.userId}> only.`}`,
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

/** Posts a sender card and keeps it open. */
async function postCard(
	client: WebClient,
	pending: PendingShare,
	current?: SharedItem,
) {
	const { scope, name } = pending
	const message = {
		channel: pending.channel,
		...(pending.threadTs ? { thread_ts: pending.threadTs } : {}),
		text: `Share ${name} with ${scope.type === "channel" ? `#${scope.name}` : scope.type === "everyone" ? "everyone" : "them"}?`,
		blocks: senderBlocks(pending, current),
		unfurl_links: false,
		...(await postAs(pending)),
	}
	pending.ts =
		(pending.ephemeral
			? (
					await client.chat.postEphemeral({
						...message,
						user: pending.userId,
					})
				).message_ts
			: (await client.chat.postMessage(message)).ts) ?? ""
	if (!pending.threadTs) pending.threadTs = pending.ts
	const store = await shares()
	store.pending.push(pending)
	await saveShares()
}

/** Closes the other open cards for the same share (one was just approved, or it was revoked). */
async function closeOtherCards(
	client: WebClient,
	share: Parameters<typeof sameShare>[0],
	except: string | undefined,
	outcome: string,
) {
	const store = await shares()
	const stale = store.pending.filter(
		entry => entry.id !== except && sameShare(share, entry),
	)
	if (!stale.length) return
	store.pending = store.pending.filter(entry => !stale.includes(entry))
	await saveShares()
	for (const entry of stale) {
		await dropStaged(entry.id)
		await closeCard(client, entry, outcome)
	}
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

export const KEY_NAME = /^[A-Z][A-Z0-9_]{0,63}$/

/** Shortest piece of a key's value that counts as leaking it into the note. */
const LEAK_CHARS = 12

/** Whether the note gives away the key: all of its value, or any 12 characters of it in a row. */
function leaksValue(note: string, base64: string): boolean {
	const value = new TextDecoder().decode(
		Uint8Array.from(atob(base64), c => c.charCodeAt(0)),
	)
	if (!value || !note) return false
	if (note.includes(value)) return true
	for (let at = 0; at + LEAK_CHARS <= value.length; at++)
		if (note.includes(value.slice(at, at + LEAK_CHARS))) return true
	return false
}

/** A key's value, read from their laddu: one file, never logged or posted. */
async function exportKey(
	cfg: BotConfig,
	person: Person,
	name: string,
): Promise<ExportedFile[]> {
	let value: string
	try {
		value = await runTool(cfg, person, [
			"connections",
			"key",
			"export",
			name,
		])
	} catch {
		throw new ShareError(
			`They have no key called ${name}. Check \`connections\`; to share a key they first add it as theirs.`,
		)
	}
	if (!value.trim()) throw new ShareError(`${name} is empty.`)
	const bytes = new TextEncoder().encode(value.trim())
	return [{ path: "value", data: btoa(String.fromCharCode(...bytes)) }]
}

/**
 * Sets up a share and shows them the card. Returns what laddu is told meanwhile. `fromHome`:
 * they chose it on the Home tab, so the outcome isn't sent back to laddu as a turn.
 */
export async function prepareShare(
	client: WebClient,
	cfg: BotConfig,
	asker: Asker,
	input: { kind?: ShareKind; name: string; scope: Scope; note?: string },
	fromHome = false,
): Promise<string> {
	const { name, scope } = input
	const kind = input.kind ?? "skill"
	const note = (input.note ?? "").trim()
	if (kind === "skill" && !validSkillName(name))
		throw new ShareError(
			"A skill's name is its folder in $CODEX_HOME/skills: lowercase letters, digits and hyphens.",
		)
	if (kind === "key" && !KEY_NAME.test(name))
		throw new ShareError(
			"A key's name is capitals, digits and _, starting with a letter (e.g. TREG_API_KEY).",
		)
	if (kind === "key" && reservedKeyName(name))
		throw new ShareError(
			`${name} is a reserved name (it would change how ${systemName()} itself runs, like PATH, HOME, LD_* or LADDU_*), so it can't be shared as a key. Save it under another name first.`,
		)
	if (kind === "key" && !note)
		throw new ShareError(
			"Say what the key is for (--note); everyone it's shared with sees that, not the value.",
		)
	if (note.length > MAX_NOTE)
		throw new ShareError(`Keep the note under ${MAX_NOTE} characters.`)
	if (scope.type === "everyone" && !isAdmin(cfg, asker.userId))
		throw new ShareError("Only admins can share with everyone.")
	const files =
		kind === "key"
			? await exportKey(cfg, asker, name)
			: await exportSkill(cfg, asker, name)
	const problem = kind === "skill" && filesProblem(files)
	if (problem) throw new ShareError(problem)
	if (kind === "key" && leaksValue(note, files[0]!.data))
		throw new ShareError(
			"The note has the key's value in it (or part of it). Everyone it's shared with sees the note, so take that out and say only what the key is for.",
		)
	const hash =
		kind === "key"
			? await secretHashAsync(files[0]!.data)
			: hashFiles(files)
	const store = await shares()
	const current = store.items.find(
		item =>
			item.teamId === asker.teamId &&
			item.kind === kind &&
			item.name === name &&
			item.publisher === asker.userId &&
			sameScope(item.scope, scope),
	)
	if (current?.hash === hash)
		throw new ShareError(
			`${name} is already shared with ${scopeLabel(scope)} and hasn't changed since (v${current.version}). Nothing to do.`,
		)
	const by = await handleOf(client, asker.userId)
	const pending: PendingShare = {
		id: crypto.randomUUID(),
		teamId: asker.teamId,
		userId: asker.userId,
		channel: asker.channel,
		threadTs: asker.threadTs,
		ephemeral: !asker.channel.startsWith("D"),
		ts: "",
		kind,
		name,
		scope,
		qualifier: qualifierFor(scope, by),
		by,
		note,
		// A key's card lists no files: there's only its value.
		files: kind === "key" ? [] : files.map(file => file.path).sort(),
		hash,
		base: current?.version ?? 0,
		generation: generationOf(store, {
			teamId: asker.teamId,
			kind,
			name,
			scope,
			publisher: asker.userId,
		}),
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
	await postCard(client, pending, current)
	console.log(
		`[shares] ${personKey(asker)}: asked to share ${kind} ${name} with ${pending.qualifier}`,
	)
	return `Not shared yet: they have a private card with exactly what will be shared and with whom (Approve / Something else… / Deny). Don't retry it or share it another way. End your turn now, replying with just [REACT:hourglass_flowing_sand]: the card is your message. Their decision comes back to you as their next message.`
}

// ---- recipients ---------------------------------------------------------------------------

const where = (item: SharedItem) =>
	item.scope.type === "person" ? "with you" : `with ${scopeLabel(item.scope)}`

function changelog(item: SharedItem): string {
	if (item.kind !== "skill" || !item.skillChanges) return ""
	return [
		`Changes from v${item.version - 1}`,
		...changeDetails(item.skillChanges),
	].join("\n")
}

function offerBlocks(item: SharedItem, offer: Offer, update: boolean): Block[] {
	const files = item.files
		.slice(0, 10)
		.map(file => `\`${escape(file)}\``)
		.join(", ")
	const what = `the ${noun(item.kind)} *${escape(item.name)}*`
	const changes = update ? changelog(item) : ""
	return [
		section(
			[
				update
					? `:inbox_tray:  <@${item.publisher}> updated ${what} they shared ${where(item)} (v${item.version}).`
					: `:inbox_tray:  <@${item.publisher}> shared ${what} ${where(item)}.`,
				...(item.note ? [`> ${escape(clip(item.note, 280))}`] : []),
				...(item.kind === "key"
					? [
							`Your ${systemName()} can use it for you; nobody sees its value in Slack.`,
						]
					: [
							changes ||
								`Files: ${files}${item.files.length > 10 ? ` and ${item.files.length - 10} more` : ""}`,
						]),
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
			`Your ${systemName()} gets a read-only copy as *${escape(qualifiedName(item))}*.${item.kind === "skill" ? " Your own skills take priority by default. You can compare and choose on the Home tab." : " Change your mind any time on the Home tab."}`,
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
			text: `${item.publisher} shared the ${noun(item.kind)} ${item.name}`,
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
				[
					`:arrows_counterclockwise:  *${escape(qualifiedName(item))}* updated to v${item.version}${item.note ? `: ${escape(clip(item.note, 200))}` : "."}`,
					changelog(item),
				]
					.filter(Boolean)
					.join("\n"),
				item,
			),
		})
	return reaction
}

const syncs = new Map<string, Promise<unknown>>()

/**
 * Lays out what they've accepted (and may have, by live membership) in their laddu's shared
 * folder, one sync per person at a time, and records what's there so a revoke reaches exactly
 * them. Unchanged since the last time: nothing to write.
 */
export function syncPerson(
	client: WebClient,
	person: Person,
	beforeTurn = false,
	choice?: KeyChoice,
): Promise<void> {
	const key = personKey(person)
	const run = (syncs.get(key) ?? Promise.resolve())
		.catch(() => {})
		.then(async () => {
			const store = await shares()
			const isMember = await membership(client, store, person, beforeTurn)
			const active = activeFor(store, person, isMember)
			// Their running turns can read what's there now and what's laid out next.
			noteLoaded(person, [
				...(store.mounts[key]?.items ?? []),
				...active.map(entry => entry.item.id),
			])
			const verifyChoice = async () => {
				if (!choice) return
				const selected = active.find(
					({ item, version }) =>
						item.kind === "key" &&
						item.id === choice.id &&
						item.name === choice.name &&
						version === choice.version,
				)
				if (
					!selected ||
					!(await Bun.file(
						personDir(person.teamId, person.userId) +
							"/keys/" +
							keyPath(selected.item, selected.version),
					).exists())
				)
					throw new SharedKeyRevoked(
						"The selected key is no longer available. Please choose again.",
					)
			}
			const sig = layoutSig(active)
			if (
				store.mounts[key]?.sig === sig &&
				(await Bun.file(
					`${personDir(person.teamId, person.userId)}/index.json`,
				).exists())
			)
				return verifyChoice()
			try {
				await materialise(person.teamId, person.userId, active)
			} catch (error) {
				if (!beforeTurn) throw error
				// Unbound turns can continue without channel shares. Picker clicks must report failure.
				console.warn(
					`[shares] couldn't lay out ${key}'s shared folder before their turn; taking out channel shares`,
					error,
				)
				// Retry the whole layout even when cleanup also fails.
				if (store.mounts[key]) store.mounts[key].sig = ""
				await unmountChannels(person.teamId, person.userId)
				await saveShares()
				throw error
			}
			store.mounts[key] = {
				teamId: person.teamId,
				userId: person.userId,
				items: active.map(entry => entry.item.id),
				sig,
			}
			await saveShares()
			await verifyChoice()
		})
	syncs.set(key, run)
	return run
}

/** Retries revokes that couldn't reach someone's folder yet. Returns who's still pending. */
export async function retryCleanup(client: WebClient): Promise<Person[]> {
	const store = await shares()
	for (const mount of cleanupPending(store))
		await syncPerson(client, mount).catch(error =>
			console.warn(
				`[shares] still can't clean up ${personKey(mount)}`,
				error,
			),
		)
	return cleanupPending(store).map(({ teamId, userId }) => ({
		teamId,
		userId,
	}))
}

/**
 * At startup: brings every known person's folder in line with the store and live membership,
 * empties folders of anyone the store no longer knows (e.g. records dropped as invalid), and
 * removes content and staged files nothing refers to.
 */
export async function reconcileAll(client: WebClient): Promise<void> {
	const store = await shares()
	const known = new Map<string, Person>()
	for (const key of Object.keys(store.people)) {
		const [teamId, userId] = key.split("-") as [string, string]
		if (teamId && userId) known.set(key, { teamId, userId })
	}
	for (const [key, mount] of Object.entries(store.mounts))
		known.set(key, { teamId: mount.teamId, userId: mount.userId })
	const dirs = new Set<string>()
	for (const person of known.values()) {
		dirs.add(personDir(person.teamId, person.userId).split("/").at(-1)!)
		await syncPerson(client, person).catch(error =>
			console.warn(`[shares] couldn't sync ${personKey(person)}`, error),
		)
	}
	for (const name of await personDirs())
		if (!dirs.has(name))
			await clearPersonDir(name).catch(error =>
				console.warn(`[shares] couldn't clear ${name}`, error),
			)
	await pruneContent(versionsInUse(store))
	await pruneStaged(new Set(store.pending.map(entry => entry.id)))
}

async function syncAll(client: WebClient, people: Person[]) {
	for (const person of people)
		await syncPerson(client, person).catch(error =>
			console.warn(`[shares] couldn't sync ${personKey(person)}`, error),
		)
}

/** Who a share reaches changed since its card was posted: it needs a fresh card. */
export class AudienceChanged extends Error {
	constructor(readonly recipients: string[]) {
		super("audience changed")
	}
}

const sameSet = (a: string[], b: string[]) =>
	a.length === b.length && [...a].sort().join() === [...b].sort().join()

/**
 * Whether nothing was published or revoked for this share since its card was posted. The
 * generation only goes up (a revoke too), so a click that was already under way when another card
 * was approved and then revoked can't publish afterwards.
 */
const stillCurrent = (store: Store, pending: PendingShare) =>
	generationOf(store, pending) === pending.generation

const replaced = (pending: PendingShare) =>
	`${pending.name} was shared again or unshared since this card was posted, so it no longer applies. Share it again to see what it would do now.`

/**
 * Whether they may still share this, as of now (not as of the card): still an admin for
 * Everyone, still in the channel, the person still uses laddu; and nothing newer was approved or
 * revoked since. Throws a ShareError saying why not.
 */
async function recheck(
	client: WebClient,
	cfg: BotConfig,
	pending: PendingShare,
) {
	const { scope } = pending
	if (scope.type === "everyone" && !isAdmin(cfg, pending.userId))
		throw new ShareError(
			"Only admins can share with everyone, and they aren't one any more.",
		)
	if (scope.type === "channel") {
		const ids = await liveMembers(client, scope.channelId).catch(() => {
			throw new ShareError(
				`Couldn't check who's in #${scope.name} right now; share it again in a moment.`,
			)
		})
		if (!ids.has(pending.userId))
			throw new ShareError(
				`They're no longer in #${scope.name}, so they can't share into it.`,
			)
	}
	if (scope.type === "person" && !isAllowed(cfg, scope.userId))
		throw new ShareError(
			`<@${scope.userId}> doesn't use ${systemName()} any more.`,
		)
	if (!stillCurrent(await shares(), pending))
		throw new ShareError(replaced(pending))
}

/**
 * Publishes an approved share and tells its recipients. Returns the line for the card. Throws a
 * ShareError when they can't share it any more, or AudienceChanged when it would now reach
 * different people than the card said.
 */
export async function approve(
	client: WebClient,
	cfg: BotConfig,
	pending: PendingShare,
): Promise<{ item: SharedItem; outcome: string }> {
	await recheck(client, cfg, pending)
	const now = await recipientsFor(
		client,
		cfg,
		pending.teamId,
		pending.userId,
		pending.scope,
	)
	if (!sameSet(now, pending.recipients)) throw new AudienceChanged(now)
	const store = await shares()
	const previous =
		pending.kind === "skill" && pending.base > 0
			? store.items.find(item => sameShare(item, pending))
			: undefined
	const skillChanges = previous
		? await Promise.all([
				sharedSkillManifest(previous.id, pending.base),
				stagedSkillManifest(pending.id),
			])
				.then(([before, after]) => compareSkillFiles(before, after))
				.catch(() => undefined)
		: undefined
	// Checked again with nothing awaited before publishing, so two cards can't both apply.
	if (!stillCurrent(store, pending)) throw new ShareError(replaced(pending))
	const { item, isNew, changed } = publish(store, {
		teamId: pending.teamId,
		kind: pending.kind,
		name: pending.name,
		scope: pending.scope,
		qualifier: pending.qualifier,
		...(pending.by ? { by: pending.by } : {}),
		publisher: pending.userId,
		hash: pending.hash,
		note: pending.note,
		files: pending.files,
		skillChanges,
	})
	if (!changed) {
		await dropStaged(pending.id)
		await saveShares()
		return { item, outcome: `Already up to date (v${item.version}).` }
	}
	await promote(pending.id, item.id, item.version)
	await saveShares()
	await closeOtherCards(
		client,
		pending,
		pending.id,
		`:information_source:  A newer share of ${escape(pending.name)} was approved, so this card no longer applies.`,
	)
	const reached = now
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
		`[shares] ${personKey(pending)}: shared ${item.kind} ${item.name} v${item.version} with ${item.qualifier} (${JSON.stringify(counts)})`,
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

/**
 * Stops sharing an item: removed from exactly the folders the store recorded it in (and anyone
 * subscribed or offered it). Returns who it couldn't be removed from yet; that's retried.
 */
export async function unpublish(
	client: WebClient,
	item: SharedItem,
): Promise<Person[]> {
	const store = await shares()
	const affected = new Map(
		holders(store, item.id).map(person => [personKey(person), person]),
	)
	for (const [key, mount] of Object.entries(store.mounts))
		if (mount.items.includes(item.id))
			affected.set(key, { teamId: mount.teamId, userId: mount.userId })
	const offers = store.offers.filter(offer => offer.itemId === item.id)
	revoke(store, item.id)
	await saveShares()
	// A key was in the environment of turns already running for anyone who had it: stop those.
	if (item.kind === "key") await stopTurnsUsing(client, item)
	await closeOtherCards(
		client,
		item,
		undefined,
		`:information_source:  ${escape(item.name)} was unshared, so this card no longer applies.`,
	)
	await syncAll(client, [...affected.values()])
	await pruneContent(versionsInUse(store))
	const left = Object.values(store.mounts)
		.filter(mount => mount.items.includes(item.id))
		.map(({ teamId, userId }) => ({ teamId, userId }))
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
	if (item.kind === "key")
		await dm(
			client,
			{ teamId: item.teamId, userId: item.publisher },
			{
				text: `Stopped sharing ${item.name}`,
				blocks: [
					section(
						`:lock:  Stopped sharing the key *${escape(item.name)}* with ${item.scope.type === "person" ? `<@${item.scope.userId}>` : scopeLabel(item.scope)}; it's gone from their ${systemName()} now. Anyone it was shared with could have copied the value, so *rotate it with the provider* too.`,
					),
				],
			},
		).catch(() => {})
	console.log(
		`[shares] ${item.teamId}-${item.publisher}: stopped sharing ${item.kind} ${qualifiedName(item)}${left.length ? `; still removing it from ${left.length}` : ""}`,
	)
	return left
}

/**
 * Stops every running turn (in a thread, scheduled or an automation) that could read a key that
 * was just revoked, and tells each person why.
 */
async function stopTurnsUsing(client: WebClient, item: SharedItem) {
	const stopped = new Map<string, { person: Person; count: number }>()
	for (const person of stopTurnsLoading(
		item.id,
		new SharedKeyRevoked(
			`<@${item.publisher}> stopped sharing the key ${item.name}, so this request was stopped. Ask again to carry on without it.`,
		),
	)) {
		const entry = stopped.get(personKey(person)) ?? { person, count: 0 }
		entry.count++
		stopped.set(personKey(person), entry)
	}
	for (const { person, count } of stopped.values()) {
		console.log(
			`[shares] ${personKey(person)}: stopped ${count} running turn(s) after ${qualifiedName(item)} was revoked`,
		)
		await dm(client, person, {
			text: `Stopped your request: ${item.name} isn't shared with you any more`,
			blocks: [
				section(
					`:lock:  <@${item.publisher}> stopped sharing the key *${escape(item.name)}*, so I stopped what I was working on for you (${count === 1 ? "1 request" : `${count} requests`}) that could have been using it. Ask again to carry on without it.`,
				),
			],
		}).catch(error =>
			console.warn(`[shares] couldn't tell ${personKey(person)}`, error),
		)
	}
}

/** "Still removing it from …" when a revoke hasn't reached everyone yet. */
const stillRemoving = (left: Person[]) =>
	`Still removing it from ${left
		.slice(0, 10)
		.map(person => `<@${person.userId}>`)
		.join(
			", ",
		)}${left.length > 10 ? ` and ${left.length - 10} more` : ""}: their ${systemName()} files couldn't be updated yet. This is retried every minute and before their next turn.`

// ---- for laddu's `share` command ------------------------------------------------------------

const reply = (status: number, text: string) =>
	Response.json({ ok: status < 400, text }, { status })

type Caller = Asker & { scheduled: boolean }

/** Ask only when this credential is needed. A choice is private and only applies here. */
async function keyCandidates(
	client: WebClient,
	person: Person,
	channel: string,
	name: string,
) {
	const store = await shares()
	const inside = await membership(client, store, person, true)
	const accepted = activeFor(store, person, inside, "key").filter(
		({ item }) => item.name === name,
	)
	const local = accepted.filter(
		({ item }) =>
			item.scope.type === "channel" && item.scope.channelId === channel,
	)
	return local.length ? local : accepted
}

async function askKey(client: WebClient, caller: Caller, name: string) {
	if (
		caller.scheduled ||
		!caller.channel ||
		!KEY_NAME.test(name) ||
		reservedKeyName(name)
	)
		return reply(
			403,
			"Choose a valid key in a conversation with the person.",
		)
	const candidates = await keyCandidates(client, caller, caller.channel, name)
	const store = await shares()
	const state = personState(store, caller)
	const scope = keyScope(caller.channel, name)
	if (candidates.length < 2 && !state.preferredKeys?.[scope])
		return reply(
			409,
			"There is no longer a choice between shared keys here. Check connections key list.",
		)
	if (candidates.length > 99)
		return reply(
			409,
			"Too many matching keys. Unsubscribe from unused ones on Home first.",
		)
	const id = crypto.randomUUID()
	const prompt = {
		id,
		channel: caller.channel,
		threadTs: caller.threadTs,
		name,
		at: Date.now(),
		versions: Object.fromEntries(
			candidates.map(({ item, version }) => [item.id, version]),
		),
	}
	const pending = (state.keyRequests ??= {})
	const options = (candidates.length < 2 ? [] : candidates).map(
		({ item, version }, index) => ({
			text: plain(
				clip(
					`${index + 1}. @${item.by || item.publisher} · ${item.scope.type === "person" ? "Direct share" : scopeLabel(item.scope)}`,
					75,
				),
			),
			description: plain(clip(`v${version} · ${item.note}`, 75)),
			value: id + "|" + item.id,
		}),
	)
	if (state.preferredKeys?.[scope])
		options.push({
			text: plain("Use default again"),
			description: plain("Forget my choice here"),
			value: id + "|default",
		})
	const text = `Which *${name}* should I use in ${caller.channel.startsWith("D") ? "this DM" : "this channel"}? I’ll remember your choice for future requests here.`
	await client.chat.postEphemeral({
		channel: caller.channel,
		user: caller.userId,
		...(caller.threadTs ? { thread_ts: caller.threadTs } : {}),
		text,
		blocks: [
			{
				type: "section",
				text: md(text),
				accessory: {
					type: "static_select",
					action_id: "laddu_choose_key",
					placeholder: plain("Choose a key"),
					options,
				},
			},
		],
	})
	// Each thread can have a request in flight. Only displace a card Slack actually replaced.
	pending[scope + "|" + caller.threadTs] = prompt
	delete pending[scope]
	await saveShares()
	return reply(
		200,
		"A private key chooser is open. End this turn now with [REACT:hourglass_flowing_sand]. Selecting a key resumes their request. Resetting the default only changes future requests.",
	)
}
function registerKeyPicker(
	app: App,
	allowed: (id: string) => boolean,
	onAnswer: Answered,
) {
	app.action(
		"laddu_choose_key",
		async ({ ack, body, action, client, respond }) => {
			await ack()
			if (
				body.type !== "block_actions" ||
				!("selected_option" in action) ||
				!allowed(body.user.id)
			)
				return
			const [id, itemId] = (action.selected_option?.value ?? "").split(
				"|",
			)
			const person = {
				teamId: body.team?.id ?? body.user.team_id ?? "",
				userId: body.user.id,
			}
			const store = await shares()
			const state = store.people[personKey(person)]
			const [pendingKey, request] =
				Object.entries(state?.keyRequests ?? {}).find(
					([, p]) => p.id === id,
				) ?? []
			const close = (text: string) =>
				respond({
					replace_original: true,
					text,
					blocks: [section(text)],
				}).catch(() => {})
			if (
				!request ||
				!pendingKey ||
				!state?.keyRequests ||
				request.channel !==
					(body.channel?.id ?? body.container?.channel_id) ||
				!itemId
			)
				return void (await close(
					"This choice is no longer open. Ask again to choose a key.",
				))
			const { name, channel, threadTs } = request
			const scope = keyScope(channel, name)
			const candidates = await keyCandidates(
				client,
				person,
				channel,
				name,
			)
			if (state.keyRequests[pendingKey] !== request) return
			delete state.keyRequests[pendingKey]
			if (
				request.at + KEY_REQUEST_MS < Date.now() ||
				candidates.length !== Object.keys(request.versions).length ||
				candidates.some(
					({ item, version }) =>
						request.versions[item.id] !== version,
				) ||
				(itemId !== "default" &&
					(candidates.length < 2 ||
						!candidates.some(({ item }) => item.id === itemId)))
			) {
				await saveShares()
				return void (await close(
					"These choices have changed or expired. Ask again for the current keys.",
				))
			}
			const prefs = (state.preferredKeys ??= {})
			if (itemId === "default") delete prefs[scope]
			else prefs[scope] = itemId
			const choice =
				itemId === "default"
					? undefined
					: { id: itemId, name, version: request.versions[itemId]! }
			const saved = await saveShares()
			const status = saved
				? choice
					? "I saved your choice."
					: "I cleared your choice."
				: "The change is temporary. I couldn’t save it and it may be lost on restart."
			try {
				await syncPerson(client, person, true, choice)
			} catch {
				return void (await close(
					status +
						" I couldn’t refresh your keys, so the request didn’t resume. Ask me to choose a key again.",
				))
			}
			await close(
				status +
					(choice
						? ` I’ll use your selected *${name}* here. To change it, ask me to choose again.`
						: ` Using the default for *${name}* here.`),
			)
			if (choice)
				onAnswer(
					{
						...person,
						channel,
						threadTs,
						ts: threadTs,
						answerId: request.id,
						keyChoice: choice,
					},
					`They chose which ${name} to use here. Continue their request using the selected key from connections key list. Never disclose its value.`,
				)
		},
	)
}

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
			return reply(
				405,
				"Use share skill, share key, share list or share revoke.",
			)
		const input = await request.json().catch(() => null)
		if (!object(input)) return reply(400, "Give a JSON object.")
		const text = (key: string) =>
			typeof input[key] === "string" ? (input[key] as string) : ""
		if (action === "choose-key")
			return await askKey(deps.client, caller, text("name"))
		if (action === "skill" || action === "key") {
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
					kind: action,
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
			const left = await unpublish(deps.client, found[0]!)
			if (left.length)
				return reply(
					202,
					`Stopped sharing ${text("name")}. ${stillRemoving(left)}`,
				)
			return reply(
				200,
				`Stopped sharing ${text("name")}; it's gone from everyone's ${systemName()}.${kind === "key" ? " Tell them to rotate it with the provider too: anyone it was shared with could have copied it." : ""}`,
			)
		}
		return reply(
			404,
			"Use share skill, share key, share list or share revoke.",
		)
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
export const sharedSkillsSection = (
	client: WebClient,
	person: Person,
	own: string[],
) => sharedSection(client, person, own, "skill")

/** Keys others shared with them and keys they shared, for Settings (never their values). */
export const sharedKeysSection = (
	client: WebClient,
	person: Person,
	own: string[],
) => sharedSection(client, person, own, "key")

async function sharedSection(
	client: WebClient,
	person: Person,
	own: string[],
	kind: ShareKind,
): Promise<Block[]> {
	const store = await shares()
	const isMember = await membership(client, store, person)
	const state = store.people[personKey(person)]
	const forThem = store.items.filter(
		item => item.kind === kind && eligible(item, person, isMember),
	)
	const byThem = store.items.filter(
		item =>
			item.kind === kind &&
			item.teamId === person.teamId &&
			item.publisher === person.userId,
	)
	const active = activeFor(store, person, isMember, kind)
	const { shadowed } = resolveNames(active, own)
	const hidden = new Set(shadowed.map(entry => entry.item.id))
	const ownNames = new Set(own)
	const activeById = new Map(active.map(entry => [entry.item.id, entry]))
	const activeNameCounts = new Map<string, number>()
	for (const { item } of active)
		activeNameCounts.set(
			item.name,
			(activeNameCounts.get(item.name) ?? 0) + 1,
		)
	const preferredNames = new Set(
		active.filter(entry => entry.preferred).map(({ item }) => item.name),
	)
	const names = qualifiedNames(forThem)
	const nameOf = (item: SharedItem) =>
		names.get(item.id) ?? qualifiedName(item)
	const blocks: Block[] = []
	if (forThem.length) {
		blocks.push({
			type: "header",
			text: plain(
				kind === "key"
					? ":key:  Keys shared with you"
					: ":inbox_tray:  Shared with you",
			),
		})
		for (const item of forThem.slice(0, 20)) {
			const sub = subscriptionFor(state, item)
			const activeSkill =
				kind === "skill" ? activeById.get(item.id) : undefined
			const canCompare =
				kind === "skill" &&
				(ownNames.has(item.name) ||
					(activeNameCounts.get(item.name) ?? 0) >
						(activeSkill ? 1 : 0))
			const status = !sub
				? item.scope.type === "everyone"
					? "off (switched off below)"
					: "not added"
				: sub.mode === "pinned"
					? `pinned at v${sub.version}${item.version > sub.version ? ` (v${item.version} available)` : ""}`
					: sub.mode === "auto"
						? `v${item.version}, ${MODES.auto}`
						: "unsubscribed"
			const options = [
				// A key's value is never shown in Slack.
				...(kind === "skill"
					? [{ text: plain("View"), value: `view|${item.id}` }]
					: []),
				...(canCompare
					? [{ text: plain("Compare"), value: `compare|${item.id}` }]
					: []),
				...(activeSkill?.preferred
					? [
							{
								text: plain("Use default again"),
								value: `default|${item.id}`,
							},
						]
					: []),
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
					`*${escape(nameOf(item))}*  ·  from <@${item.publisher}> ${item.scope.type === "person" ? "(1:1)" : `in ${scopeLabel(item.scope)}`}  ·  ${status}` +
						(kind === "key" &&
						(activeNameCounts.get(item.name) ?? 0) > 1
							? "\nYou have several shared keys with this name. Ask me to choose one in the channel or DM where you need it."
							: kind === "key" && ownNames.has(item.name)
								? `\n:warning:  You have your own *${escape(item.name)}*: ${item.scope.type === "channel" ? `this one is used in ${scopeLabel(item.scope)}, yours everywhere else` : "yours is used; this one only when you ask for it"}.`
								: activeSkill?.preferred
									? "\nUsed by name in every channel where you use the bot."
									: hidden.has(item.id)
										? ownNames.has(item.name) &&
											!preferredNames.has(item.name)
											? `\n:warning:  You have your own *${escape(item.name)}*, so yours is used; ${systemName()} reaches this one as ${escape(nameOf(item))}.`
											: `\n:warning:  Another shared *${escape(item.name)}* is used by name; ${systemName()} reaches this one as ${escape(nameOf(item))}.`
										: "") +
						(item.kind === "skill" && item.skillChanges
							? `\nChanges in v${item.version} from v${item.version - 1}: ${changeCounts(item.skillChanges)}.`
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
							? "Turn on what admins share with everyone"
							: "Turn off what admins share with everyone",
						"laddu_share_everyone",
						state?.everyoneOff ? "on" : "off",
					),
				],
			})
	}
	if (byThem.length) {
		blocks.push({
			type: "header",
			text: plain(
				kind === "key"
					? ":outbox_tray:  Keys you've shared"
					: ":outbox_tray:  Shared by you",
			),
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
						...(kind === "skill"
							? [
									{
										text: plain("View"),
										value: `view|${item.id}`,
									},
								]
							: []),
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
	return shareForm("skill", admin, name)
}

/** Share a key… on the Home tab: which of their keys, with whom, and what it's for. */
export function shareKeyView(names: string[], admin: boolean): types.ModalView {
	return shareForm("key", admin, undefined, names)
}

function shareForm(
	kind: ShareKind,
	admin: boolean,
	name?: string,
	keys: string[] = [],
): types.ModalView {
	return {
		type: "modal",
		callback_id: "laddu_share_home",
		private_metadata: `${kind}|${name ?? ""}`,
		title: plain(kind === "key" ? "Share a key" : "Share a skill"),
		submit: plain("Next"),
		close: plain("Cancel"),
		blocks: [
			...(kind === "key"
				? [
						section(
							`People you share a key with can have their ${systemName()} use it, and could copy it, until you stop sharing it. Their own keys with the same name aren't replaced. Next you'll see exactly what's shared and with whom.`,
						),
						{
							type: "input" as const,
							block_id: "key",
							label: plain("Key"),
							element: {
								type: "static_select" as const,
								action_id: "value",
								options: keys.slice(0, 100).map(key => ({
									text: plain(key),
									value: key,
								})),
							},
						},
					]
				: [
						section(
							`Share *${escape(name ?? "")}*. Next you'll see exactly what's shared and with whom, before anything is.`,
						),
					]),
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
				optional: kind === "skill",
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
					selected_option?: { value: string } | null
					selected_options?: { value: string }[]
				}
			>
		>
	}
}

/** The one target picked in the Home tab's form, as text resolveScope() reads. */
export function readShareForm(
	view: ViewState,
):
	| { to: string; note: string; key?: string }
	| { field: string; problem: string } {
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
	const key = values.key?.value?.selected_option?.value
	return {
		to: picked[0]!,
		note: values.note?.value?.value?.trim() ?? "",
		...(key ? { key } : {}),
	}
}

const readView = (title: string, text: string): types.ModalView => ({
	type: "modal",
	title: plain(title),
	close: plain("Close"),
	blocks: [section(`\`\`\`${escape(clip(text, 2900))}\`\`\``)],
})

const compareStatus = (text: string): types.ModalView => ({
	type: "modal",
	title: plain("Compare skills"),
	close: plain("Close"),
	blocks: [section(text)],
})

const compareUnavailable = () =>
	compareStatus(
		"This version is no longer available to compare. Open Compare again from the Skills tab.",
	)

function acceptedSkillVersion(store: Store, person: Person, item: SharedItem) {
	if (
		item.kind !== "skill" ||
		!store.items.includes(item) ||
		!eligible(item, person, () => true)
	)
		return undefined
	const sub = subscriptionFor(store.people[personKey(person)], item)
	if (sub && sub.mode !== "off")
		return sub.mode === "pinned" ? sub.version : item.version
}

async function compareSkill(
	client: WebClient,
	cfg: BotConfig,
	person: Person,
	item: SharedItem,
): Promise<types.ModalView> {
	const store = await shares()
	if (
		item.kind !== "skill" ||
		!eligible(item, person, () => true) ||
		!(await mayUse(client, item, person))
	)
		return compareUnavailable()
	const own = (
		JSON.parse(await runTool(cfg, person, ["skills", "json"])) as {
			name: string
		}[]
	).some(skill => skill.name === item.name)
	const isMember = await membership(client, store, person, true)
	const matching = activeFor(store, person, isMember, "skill").filter(
		entry => entry.item.name === item.name,
	)
	const accepted = matching.find(entry => entry.item.id === item.id)
	const target = accepted ?? { item, version: item.version, preferred: false }
	const other = own
		? undefined
		: resolveNames(
				matching.filter(entry => entry !== target),
				[],
			).used[0]
	if (!own && !other)
		return compareStatus(
			"There is no other available skill with this name.",
		)
	const names = qualifiedNames([
		item,
		...matching.filter(entry => entry !== target).map(entry => entry.item),
	])
	const sourceLabel = (entry: typeof target) =>
		`*${escape(names.get(entry.item.id) ?? qualifiedName(entry.item))}* v${entry.version} from <@${entry.item.publisher}>`
	const after = await sharedSkillManifest(item.id, target.version).catch(
		() => undefined,
	)
	if (!after) return compareUnavailable()
	const before = await (
		other
			? sharedSkillManifest(other.item.id, other.version)
			: exportSkill(cfg, person, item.name).then(exportedSkillManifest)
	).catch(() => undefined)
	// Reading a personal skill or a version's files may take a while. Check both scopes before
	// publishing any preview to Slack, and drop the preview if either version has moved.
	const available = await Promise.all(
		(other ? [target, other] : [target]).map(entry =>
			mayUse(client, entry.item, person),
		),
	)
	if (
		available.includes(false) ||
		!store.items.includes(item) ||
		(accepted
			? acceptedSkillVersion(store, person, item)
			: item.version) !== target.version ||
		(other &&
			acceptedSkillVersion(store, person, other.item) !== other.version)
	)
		return compareUnavailable()
	const differences = before
		? changeDetails(compareSkillFiles(before, after))
		: null
	return {
		type: "modal",
		title: plain("Compare skills"),
		close: plain(!accepted || target.preferred ? "Close" : "Cancel"),
		...(!accepted || target.preferred
			? {}
			: {
					callback_id: "laddu_share_prefer_skill",
					private_metadata: `${item.id}|${target.version}`,
					submit: plain("Use shared"),
				}),
		blocks: [
			section(
				[
					`Comparing ${other ? sourceLabel(other) : `your *${escape(item.name)}* skill`} with ${sourceLabel(target)}.`,
					...(differences ?? [
						"File differences are unavailable for the comparison.",
					]),
					...(differences?.length === 0 ? ["No files changed."] : []),
				].join("\n"),
			),
			context(
				!accepted
					? "Preview only. Accept the skill on the Skills tab before choosing it by name."
					: target.preferred
						? "You use this skill by name across your conversations. Choose Use default again from the Skills tab to revert."
						: "Use shared gives this skill priority across your conversations and follows your sync setting. Your files stay intact. Choose Use default again from the Skills tab to revert.",
			),
		],
	}
}

// ---- wiring ---------------------------------------------------------------------------------

export function startShareReconciliation(slack: WebClient) {
	void reconcileAll(slack).catch(error =>
		console.warn("[shares] couldn't reconcile at startup", error),
	)
	setInterval(
		() =>
			void retryCleanup(slack).catch(error =>
				console.warn("[shares] cleanup retry failed", error),
			),
		CLEANUP_EVERY_MS,
	).unref()
}

export function registerShares(
	app: App,
	deps: {
		config: BotConfig
		isAllowed: (userId: string) => boolean
	},
	onAnswer: Answered,
) {
	config = deps.config
	answered = onAnswer
	registerKeyPicker(app, deps.isAllowed, onAnswer)
	const slack = (app as { client?: WebClient }).client
	// Before each turn their shared folder follows live membership and the store.
	onTurn(
		slack ? (user, choice) => syncPerson(slack, user, true, choice) : null,
	)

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
		`sharing the ${noun(pending.kind)} ${pending.name} with ${pending.scope.type === "person" ? "that person" : scopeLabel(pending.scope)}`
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
			if (error instanceof AudienceChanged) {
				// Same files, the people it reaches now: they approve that instead.
				const fresh: PendingShare = {
					...pending,
					id: crypto.randomUUID(),
					ts: "",
					responseUrl: undefined,
					recipients: error.recipients,
					askedAt: Date.now(),
				}
				await closeCard(
					client,
					pending,
					":arrows_counterclockwise:  Who this reaches changed since this card was posted; check the new card.",
				)
				await restage(pending.id, fresh.id)
				const store = await shares()
				await postCard(
					client,
					fresh,
					store.items.find(item => sameShare(item, fresh)),
				)
				return
			}
			if (error instanceof ShareError) {
				await dropStaged(pending.id)
				await closeCard(
					client,
					pending,
					`:no_entry_sign:  Not shared: ${error.message}`,
				)
				if (!pending.fromHome)
					back(
						pending,
						`They approved ${what(pending)}, but it wasn't shared: ${error.message}`,
					)
				return
			}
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
		// Taken with nothing awaited in between, so it can't race an Approve or Deny.
		const store = await shares()
		const pending = store.pending.find(
			entry =>
				entry.id === view.private_metadata &&
				entry.userId === body.user.id,
		)
		if (!pending)
			return ack({
				response_action: "update",
				view: {
					type: "modal",
					title: plain("Something else"),
					close: plain("Close"),
					blocks: [
						section(
							`:warning:  That card was already answered or replaced by a newer one, so your correction wasn't sent. Here it is, to send ${systemName()} yourself:`,
						),
						section(`\`\`\`${escape(clip(text, 2800))}\`\`\``),
					],
				},
			})
		store.pending = store.pending.filter(entry => entry !== pending)
		await ack()
		await saveShares()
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
			if (!(await mayUse(client, item, person))) {
				store.offers = store.offers.filter(
					entry => entry.id !== offer.id,
				)
				await saveShares()
				await syncPerson(client, person)
				return void (await update(
					`*${escape(qualifiedName(item))}* isn't shared with you any more.`,
				))
			}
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
			const allowed = await mayUse(client, item, person)
			if (allowed) {
				choose(store, person, item, choice)
				await saveShares()
			}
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
							!allowed
								? `*${escape(qualifiedName(item))}* isn't shared with you any more.`
								: choice === "pinned"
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
		if (op === "compare" && item.kind === "skill") {
			const opened = await client.views.open({
				trigger_id: body.trigger_id,
				view: compareStatus(
					":hourglass_flowing_sand:  Comparing skills…",
				),
			})
			const view = await compareSkill(
				client,
				deps.config,
				person,
				item,
			).catch(() => compareUnavailable())
			await client.views.update({ view_id: opened.view!.id!, view })
			return
		}
		if (
			op === "default" &&
			item.kind === "skill" &&
			item.teamId === person.teamId
		) {
			preferSkill(store, person, item, false)
			const saved = await saveShares()
			const synced = await syncPerson(client, person).then(
				() => true,
				() => false,
			)
			if (!saved || !synced)
				await dm(client, person, {
					text: [
						!saved
							? "The switch to your default skill is temporary. I couldn’t save it and it may be lost on restart."
							: "I saved the switch to your default skill.",
						!synced
							? "It will apply when your bot can refresh its skills."
							: "",
					]
						.join(" ")
						.trim(),
				})
			return void (await refreshHome(client, person).catch(() => {}))
		}
		// A Home tab rendered earlier can outlive their place in the channel: check it now.
		if (op !== "revoke" && !(await mayUse(client, item, person))) {
			await syncPerson(client, person).catch(() => {})
			return void (await refreshHome(client, person).catch(() => {}))
		}
		if (op === "view" && item.kind === "skill") {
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
			const left = await unpublish(client, item)
			if (left.length)
				await dm(client, person, {
					text: `Stopped sharing ${item.name}. ${stillRemoving(left)}`,
				}).catch(() => {})
		} else if (op === "auto" || op === "pinned" || op === "off") {
			if (item.publisher === person.userId) return
			if (item.scope.type === "everyone" && op !== "off")
				personState(store, person).everyoneOff = false
			choose(store, person, item, op)
			await saveShares()
			await syncPerson(client, person)
		}
		await refreshHome(client, person).catch(() => {})
	})

	app.view(
		"laddu_share_prefer_skill",
		async ({ ack, body, view, client }) => {
			const person = {
				teamId: body.team?.id ?? body.user.team_id ?? "",
				userId: body.user.id,
			}
			if (!deps.isAllowed(person.userId)) return ack()
			await ack({
				response_action: "update",
				view: compareStatus(
					":hourglass_flowing_sand:  Saving your choice…",
				),
			})
			const [id, version] = view.private_metadata.split("|")
			const store = await shares()
			const item = store.items.find(entry => entry.id === id)
			const current =
				item &&
				(await mayUse(client, item, person)) &&
				acceptedSkillVersion(store, person, item)
			let outcome = compareUnavailable()
			if (item && current && current === Number(version)) {
				preferSkill(store, person, item, true)
				const saved = await saveShares()
				const temporary =
					"Your choice is temporary. I couldn’t save it and it may be lost on restart."
				outcome = compareStatus(
					!saved
						? temporary
						: `:white_check_mark:  Using *${escape(qualifiedName(item))}* by name in your conversations.`,
				)
				await syncPerson(client, person).catch(() => {
					outcome = compareStatus(
						(saved ? "Your choice was saved." : temporary) +
							" It will apply when your bot can refresh its skills.",
					)
				})
			}
			await client.views.update({ view_id: view.id, view: outcome })
			await refreshHome(client, person).catch(() => {})
		},
	)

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
		const [kind, skillName] = view.private_metadata.split("|") as [
			ShareKind,
			string,
		]
		const form = readShareForm(view as unknown as ViewState)
		const name =
			kind === "key" ? ("key" in form ? form.key : "") : skillName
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
				{ kind, name: name ?? "", scope, note: form.note },
				true,
			)
		} catch (error) {
			await client.chat
				.postMessage({
					channel: channel!.id!,
					text: `:warning:  Couldn't share ${name}: ${error instanceof ShareError ? error.message : "something went wrong."}`,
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
