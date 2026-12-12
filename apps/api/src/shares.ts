/**
 * The share store (`.data/shares.json`, mode 600): what people have shared from their laddu (skills
 * now; keys build on the same records) with a person, a #channel or Everyone, and what each
 * recipient chose: auto-sync, a pinned version, or off. Opt-in is per source (a publisher's 1:1
 * shares, a channel, Everyone): once someone accepts auto-sync from a source, later shares from it
 * arrive without asking again. Admin shares to Everyone are on by default, with a per-person
 * switch. Also keeps the open sender confirmations and recipient offers, so cards survive
 * restarts. Only pure rules and the file live here; Slack is in slack/shares.ts and the files each
 * container sees in agent/shared.ts.
 */
import { paths } from "./config"
import { readJson, writeJsonPrivate } from "./files"

export type ShareKind = "skill" | "key"

export type SkillChanges = {
	added: string[]
	changed: string[]
	removed: string[]
}

export type Scope =
	| { type: "person"; userId: string }
	| { type: "channel"; channelId: string; name: string }
	| { type: "everyone" }

export type SharedItem = {
	id: string
	teamId: string
	kind: ShareKind
	/** The skill's folder name (or a key's NAME). */
	name: string
	scope: Scope
	/**
	 * How recipients' agents name where it's from: `everyone`, the channel's name, or
	 * `@<publisher>`. Display only: files live in one folder per share (agent/shared.ts `folderOf`).
	 */
	qualifier: string
	publisher: string
	/** The publisher's Slack handle when it was shared, to tell two people's same-named shares apart. */
	by?: string
	version: number
	/** Content hash of the current version, so sharing it unchanged is a no-op. */
	hash: string
	/** What it's for, or what changed in this version. */
	note: string
	/** Paths inside the shared folder, for the cards. */
	files: string[]
	/** File paths that changed in the latest version of a skill. */
	skillChanges?: SkillChanges
	publishedAt: number
	updatedAt: number
}

export type SyncMode = "auto" | "pinned" | "off"
export type Subscription = { mode: SyncMode; version: number }

export type KeyRequest = {
	id: string
	channel: string
	threadTs: string
	name: string
	at: number
	versions: Record<string, number>
}
export type PersonShares = {
	keyRequests?: Record<string, KeyRequest>
	/** Sources they accepted auto-sync from: `everyone`, `channel:<id>`, `person:<publisher>`. */
	consent: Record<string, "auto">
	/** Admin shares to Everyone switched off. */
	everyoneOff?: boolean
	subs: Record<string, Subscription>
	/** Only explicit choices, never credential values. Key choices are scoped to a Slack conversation. */
	preferredSkills?: Record<string, string>
	preferredKeys?: Record<string, string>
}

/** A share laddu set up, waiting for its publisher's Approve. */
export type PendingShare = {
	id: string
	teamId: string
	userId: string
	channel: string
	threadTs: string
	/** In a channel the card is only visible to them; it's then updated through `responseUrl`. */
	ephemeral: boolean
	ts: string
	responseUrl?: string
	kind: ShareKind
	name: string
	scope: Scope
	qualifier: string
	by?: string
	note: string
	files: string[]
	hash: string
	/** The version already shared this way when the card was posted (0: none). */
	base: number
	/**
	 * The share's generation when the card was posted (`generationOf`). It only ever goes up, on
	 * every publish and revoke, so a card approved later applies only if nothing happened between.
	 */
	generation: number
	/** Who it reaches (people who use laddu, minus the publisher) when the card was posted. */
	recipients: string[]
	askedAt: number
	/** Started from the Home tab: the outcome isn't sent back to laddu as a turn. */
	fromHome?: boolean
}

/** A recipient's open Accept / Accept this version only / Decline card. */
export type Offer = {
	id: string
	itemId: string
	version: number
	teamId: string
	userId: string
	channel: string
	ts: string
	offeredAt: number
}

/** What's laid out in someone's shared folder right now, so a revoke removes it from exactly them. */
export type Mount = {
	teamId: string
	userId: string
	/** Items in their folder. */
	items: string[]
	/** Fingerprint of what was written, to skip rewriting it unchanged before each turn. */
	sig: string
}

export type Store = {
	items: SharedItem[]
	people: Record<string, PersonShares>
	pending: PendingShare[]
	offers: Offer[]
	/** By personKey(). */
	mounts: Record<string, Mount>
	/**
	 * By `shareKey()`: bumped on every publish and revoke of that share and never reset or
	 * removed, so a revoke can't bring an old card's binding back to life.
	 */
	generations: Record<string, number>
}

type Person = { teamId: string; userId: string }

/** How long sender cards and offers stay open. */
const PENDING_MS = 24 * 3600_000
export const KEY_REQUEST_MS = PENDING_MS
const OFFER_MS = 14 * 24 * 3600_000

export const personKey = (person: Person) => `${person.teamId}-${person.userId}`

export const sourceOf = (item: Pick<SharedItem, "scope" | "publisher">) =>
	item.scope.type === "everyone"
		? "everyone"
		: item.scope.type === "channel"
			? `channel:${item.scope.channelId}`
			: `person:${item.publisher}`

export const sameScope = (a: Scope, b: Scope) =>
	a.type === b.type &&
	(a.type === "everyone" ||
		(a.type === "channel" &&
			b.type === "channel" &&
			a.channelId === b.channelId) ||
		(a.type === "person" && b.type === "person" && a.userId === b.userId))

/** "#sales-navigator", "Everyone", or the person as a Slack mention. */
export const scopeLabel = (scope: Scope) =>
	scope.type === "everyone"
		? "Everyone"
		: scope.type === "channel"
			? `#${scope.name}`
			: `<@${scope.userId}>`

/** `sales-navigator/lead-research`: how the agent and the Home tab name a shared item. */
export const qualifiedName = (item: Pick<SharedItem, "qualifier" | "name">) =>
	`${item.qualifier}/${item.name}`

type Named = Pick<
	SharedItem,
	"id" | "qualifier" | "name" | "publisher" | "by" | "scope"
>

/**
 * Names for the items one person sees, by item ID: `sales/lead-research`, plus who shared it
 * (`sales/lead-research (@kamal)`) when two people shared the same name there, plus the channel's
 * ID in the rare case that still clashes (a renamed channel's old name reused).
 */
export function qualifiedNames(items: Named[]): Map<string, string> {
	const who = (item: Named) => `@${item.by || item.publisher.toLowerCase()}`
	const steps = [
		(item: Named) => qualifiedName(item),
		(item: Named) => `${qualifiedName(item)} (${who(item)})`,
		(item: Named) =>
			`${qualifiedName(item)} (${who(item)}${item.scope.type === "channel" ? `, ${item.scope.channelId}` : ""})`,
	]
	const names = new Map<string, string>()
	let left = items
	for (const [index, step] of steps.entries()) {
		const counts = new Map<string, number>()
		for (const item of left)
			counts.set(step(item), (counts.get(step(item)) ?? 0) + 1)
		const last = index === steps.length - 1
		left = left.filter(item => {
			if (counts.get(step(item))! > 1 && !last) return true
			names.set(item.id, step(item))
			return false
		})
	}
	return names
}

export const emptyStore = (): Store => ({
	items: [],
	people: {},
	pending: [],
	offers: [],
	mounts: {},
	generations: {},
})

type ShareId = Pick<SharedItem, "teamId" | "kind" | "name" | "scope"> &
	({ publisher: string } | { userId: string })

/** One share (this thing, from this publisher, shared this way), across its versions and revokes. */
export function shareKey(share: ShareId): string {
	const { scope } = share
	const publisher = "publisher" in share ? share.publisher : share.userId
	const where =
		scope.type === "everyone"
			? "everyone"
			: scope.type === "channel"
				? `channel:${scope.channelId}`
				: `person:${scope.userId}`
	return [share.teamId, share.kind, publisher, where, share.name].join("|")
}

export const generationOf = (store: Store, share: ShareId) =>
	store.generations[shareKey(share)] ?? 0

const bump = (store: Store, share: ShareId) => {
	store.generations[shareKey(share)] = generationOf(store, share) + 1
}

export const personState = (store: Store, person: Person): PersonShares =>
	(store.people[personKey(person)] ??= { consent: {}, subs: {} })

/** Whether this item is meant for them right now (channel scope follows live membership). */
export function eligible(
	item: SharedItem,
	person: Person,
	isMember: (channelId: string) => boolean,
): boolean {
	if (item.teamId !== person.teamId || item.publisher === person.userId)
		return false
	if (item.scope.type === "everyone") return true
	if (item.scope.type === "person") return item.scope.userId === person.userId
	return isMember(item.scope.channelId)
}

/** Their subscription to an item: explicit, or on by default for admin shares to Everyone. */
export function subscriptionFor(
	state: PersonShares | undefined,
	item: SharedItem,
): Subscription | undefined {
	if (item.scope.type === "everyone" && state?.everyoneOff) return undefined
	const sub = state?.subs[item.id]
	if (sub) return sub
	if (item.scope.type === "everyone")
		return { mode: "auto", version: item.version }
	return undefined
}

export type Active = {
	item: SharedItem
	version: number
	mode: SyncMode
	preferred?: boolean
	preferredIn?: string[]
}

export function preferSkill(
	store: Store,
	person: Person,
	item: SharedItem,
	enabled: boolean,
) {
	const state = personState(store, person)
	if (item.kind !== "skill") return
	if (enabled) (state.preferredSkills ??= {})[item.name] = item.id
	else if (state.preferredSkills?.[item.name] === item.id)
		delete state.preferredSkills[item.name]
}

function forgetPreference(state: PersonShares, item: SharedItem) {
	if (state.preferredSkills?.[item.name] === item.id)
		delete state.preferredSkills[item.name]
	for (const [scope, id] of Object.entries(state.preferredKeys ?? {}))
		if (id === item.id) delete state.preferredKeys![scope]
}

export const keyScope = (channel: string, name: string) => channel + "|" + name

/** What their laddu should have: each eligible item they've accepted, at the version they get. */
export function activeFor(
	store: Store,
	person: Person,
	isMember: (channelId: string) => boolean,
	kind?: ShareKind,
): Active[] {
	const state = store.people[personKey(person)]
	return store.items
		.filter(item => !kind || item.kind === kind)
		.filter(item => eligible(item, person, isMember))
		.flatMap(item => {
			const sub = subscriptionFor(state, item)
			if (!sub || sub.mode === "off") return []
			return [
				{
					item,
					version: sub.mode === "auto" ? item.version : sub.version,
					mode: sub.mode,
					...(item.kind === "skill" &&
					state?.preferredSkills?.[item.name] === item.id
						? { preferred: true }
						: {}),
					...(item.kind === "key" && state?.preferredKeys
						? {
								preferredIn: Object.entries(
									state.preferredKeys,
								).flatMap(([scope, id]) =>
									id === item.id &&
									scope.endsWith("|" + item.name)
										? [scope.split("|")[0]!]
										: [],
								),
							}
						: {}),
				},
			]
		})
}

/**
 * Personal wins unless the recipient explicitly chose a shared skill: a shared item whose name they already have (their own, or a built-in or
 * team one) stays reachable by its qualified name, but isn't the one used. Of several shared ones
 * with the same name, the one shared into the current channel wins, then 1:1, then other
 * channels, then Everyone.
 */
export function resolveNames<
	T extends { item: SharedItem; preferred?: boolean },
>(
	shared: T[],
	own: Iterable<string>,
	channel?: string,
): { used: T[]; shadowed: T[] } {
	const rank = ({ item, preferred }: T) =>
		preferred
			? -1
			: item.scope.type === "channel" && item.scope.channelId === channel
				? 0
				: item.scope.type === "person"
					? 1
					: item.scope.type === "channel"
						? 2
						: 3
	const taken = new Set(own)
	const used: T[] = []
	const shadowed: T[] = []
	for (const entry of [...shared].sort(
		(a, b) =>
			rank(a) - rank(b) ||
			b.item.updatedAt - a.item.updatedAt ||
			a.item.qualifier.localeCompare(b.item.qualifier),
	)) {
		if (!entry.preferred && taken.has(entry.item.name)) shadowed.push(entry)
		else {
			taken.add(entry.item.name)
			used.push(entry)
		}
	}
	return { used, shadowed }
}

/** What a recipient gets when an item is shared or updated. */
export type Reaction =
	/** A card: Accept & auto-sync / Accept this version only / Decline. */
	| "offer"
	/** Arrived on its own (they auto-sync this source): a quiet one-line note. */
	| "added"
	/** A new version they auto-sync: a quiet one-line changelog. */
	| "updated"
	| "none"

/** Decides (and records, for an auto-synced source) what a recipient gets for this version. */
export function react(
	store: Store,
	person: Person,
	item: SharedItem,
): Reaction {
	const state = personState(store, person)
	if (item.scope.type === "everyone") {
		if (state.everyoneOff) return "none"
		const sub = state.subs[item.id]
		if (sub?.mode === "off") return "none"
		if (sub?.mode === "pinned")
			return item.version > sub.version ? "offer" : "none"
		// On by default: no card, no note to the whole workspace; the Home tab shows it.
		return "none"
	}
	const sub = state.subs[item.id]
	if (sub?.mode === "off") return "none"
	if (sub?.mode === "pinned")
		return item.version > sub.version ? "offer" : "none"
	if (sub?.mode === "auto") {
		if (item.version <= sub.version) return "none"
		sub.version = item.version
		return "updated"
	}
	if (state.consent[sourceOf(item)] === "auto") {
		state.subs[item.id] = { mode: "auto", version: item.version }
		return "added"
	}
	return "offer"
}

export type Choice = "auto" | "pinned" | "off"

/** Their answer on an offer, or a Pin / Auto-sync / Unsubscribe click. */
export function choose(
	store: Store,
	person: Person,
	item: SharedItem,
	choice: Choice,
	version = item.version,
): void {
	const state = personState(store, person)
	if (choice === "auto") {
		state.consent[sourceOf(item)] = "auto"
		state.subs[item.id] = { mode: "auto", version: item.version }
	} else if (choice === "pinned") {
		state.subs[item.id] = { mode: "pinned", version }
	} else {
		forgetPreference(state, item)
		state.subs[item.id] = {
			mode: "off",
			version: state.subs[item.id]?.version ?? 0,
		}
	}
}

/** Adds a share, or a new version of the same thing shared the same way; unchanged content is a no-op. */
export function publish(
	store: Store,
	draft: Omit<SharedItem, "id" | "version" | "publishedAt" | "updatedAt">,
	now = Date.now(),
): { item: SharedItem; isNew: boolean; changed: boolean } {
	const existing = store.items.find(
		item =>
			item.teamId === draft.teamId &&
			item.kind === draft.kind &&
			item.name === draft.name &&
			item.publisher === draft.publisher &&
			sameScope(item.scope, draft.scope),
	)
	if (existing) {
		const changed = existing.hash !== draft.hash
		if (changed) bump(store, existing)
		Object.assign(existing, {
			...draft,
			skillChanges: changed ? draft.skillChanges : existing.skillChanges,
			// A note says what it's for; an update without one keeps it.
			note: draft.note || existing.note,
			...(changed
				? { version: existing.version + 1, updatedAt: now }
				: {}),
		})
		return { item: existing, isNew: false, changed }
	}
	const item: SharedItem = {
		...draft,
		id: crypto.randomUUID(),
		version: 1,
		publishedAt: now,
		updatedAt: now,
	}
	store.items.push(item)
	bump(store, item)
	return { item, isNew: true, changed: true }
}

/** Stops sharing it: gone from the store, from every subscription and open offer. */
export function revoke(store: Store, itemId: string): SharedItem | undefined {
	const item = store.items.find(item => item.id === itemId)
	if (!item) return undefined
	bump(store, item)
	store.items = store.items.filter(other => other.id !== itemId)
	for (const state of Object.values(store.people)) {
		delete state.subs[itemId]
		forgetPreference(state, item)
	}
	store.offers = store.offers.filter(offer => offer.itemId !== itemId)
	return item
}

/** Pending cards for the same thing shared the same way (to close when one of them is decided). */
export const sameShare = (
	a: Pick<PendingShare, "teamId" | "kind" | "name" | "scope"> & {
		userId?: string
		publisher?: string
	},
	b: Pick<PendingShare, "teamId" | "kind" | "name" | "scope" | "userId">,
) =>
	a.teamId === b.teamId &&
	a.kind === b.kind &&
	a.name === b.name &&
	(a.publisher ?? a.userId) === b.userId &&
	sameScope(a.scope, b.scope)

/** People whose folder still has an item that's no longer shared: their cleanup is pending. */
export function cleanupPending(store: Store): Mount[] {
	const ids = new Set(store.items.map(item => item.id))
	return Object.values(store.mounts).filter(mount =>
		mount.items.some(id => !ids.has(id)),
	)
}

/** Everyone with a subscription or an open offer for this item (for re-syncing after a change). */
export function holders(store: Store, itemId: string): Person[] {
	const found = new Map<string, Person>()
	for (const [key, state] of Object.entries(store.people))
		if (state.subs[itemId]) {
			const [teamId, userId] = key.split("-") as [string, string]
			found.set(key, { teamId, userId })
		}
	for (const offer of store.offers)
		if (offer.itemId === itemId)
			found.set(personKey(offer), {
				teamId: offer.teamId,
				userId: offer.userId,
			})
	return [...found.values()]
}

/** Versions of each item someone still needs (current, plus pinned ones). */
export function versionsInUse(store: Store): Map<string, Set<number>> {
	const used = new Map<string, Set<number>>()
	for (const item of store.items) used.set(item.id, new Set([item.version]))
	for (const state of Object.values(store.people))
		for (const [itemId, sub] of Object.entries(state.subs))
			if (sub.mode === "pinned") used.get(itemId)?.add(sub.version)
	return used
}

export function prune(store: Store, now = Date.now()): boolean {
	const before = store.pending.length + store.offers.length
	store.pending = store.pending.filter(p => p.askedAt + PENDING_MS > now)
	const ids = new Set(store.items.map(item => item.id))
	store.offers = store.offers.filter(
		offer => offer.offeredAt + OFFER_MS > now && ids.has(offer.itemId),
	)
	let cleared = false
	for (const state of Object.values(store.people)) {
		for (const [scope, request] of Object.entries(
			state.keyRequests ?? {},
		)) {
			if (
				request.at + KEY_REQUEST_MS <= now ||
				Object.keys(request.versions).some(id => !ids.has(id))
			) {
				delete state.keyRequests![scope]
				cleared = true
			}
		}
	}
	return cleared || store.pending.length + store.offers.length !== before
}

// ---- reading it back ------------------------------------------------------------------------

const isString = (value: unknown): value is string => typeof value === "string"
const isNumber = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value)
const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value)
const strings = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every(isString)
const isKind = (value: unknown): value is ShareKind =>
	value === "skill" || value === "key"

function isScope(value: unknown): value is Scope {
	if (!isRecord(value)) return false
	if (value.type === "everyone") return true
	if (value.type === "person") return isString(value.userId)
	return (
		value.type === "channel" &&
		isString(value.channelId) &&
		isString(value.name)
	)
}

const isOptionalString = (value: unknown) =>
	value === undefined || isString(value)

const isItem = (value: unknown): value is SharedItem =>
	isRecord(value) &&
	isOptionalString(value.by) &&
	[value.id, value.teamId, value.name, value.qualifier, value.publisher]
		.concat([value.hash, value.note])
		.every(isString) &&
	isKind(value.kind) &&
	isScope(value.scope) &&
	[value.version, value.publishedAt, value.updatedAt].every(isNumber) &&
	strings(value.files) &&
	(value.skillChanges === undefined ||
		(value.kind === "skill" &&
			isRecord(value.skillChanges) &&
			strings(value.skillChanges.added) &&
			strings(value.skillChanges.changed) &&
			strings(value.skillChanges.removed)))

const isSub = (value: unknown): value is Subscription =>
	isRecord(value) &&
	(value.mode === "auto" ||
		value.mode === "pinned" ||
		value.mode === "off") &&
	isNumber(value.version)

const isPerson = (value: unknown): value is PersonShares =>
	isRecord(value) &&
	[value.preferredKeys, value.preferredSkills].every(
		field =>
			field === undefined ||
			(isRecord(field) && Object.values(field).every(isString)),
	) &&
	(value.keyRequests === undefined ||
		(isRecord(value.keyRequests) &&
			Object.values(value.keyRequests).every(
				p =>
					isRecord(p) &&
					[p.id, p.channel, p.threadTs, p.name].every(isString) &&
					isNumber(p.at) &&
					isRecord(p.versions) &&
					Object.values(p.versions).every(isNumber),
			))) &&
	isRecord(value.consent) &&
	Object.values(value.consent).every(mode => mode === "auto") &&
	isRecord(value.subs) &&
	Object.values(value.subs).every(isSub) &&
	(value.everyoneOff === undefined || typeof value.everyoneOff === "boolean")

const isPending = (value: unknown): value is PendingShare =>
	isRecord(value) &&
	isOptionalString(value.by) &&
	[value.id, value.teamId, value.userId, value.channel, value.threadTs]
		.concat([value.ts, value.name, value.qualifier, value.note, value.hash])
		.every(isString) &&
	typeof value.ephemeral === "boolean" &&
	isKind(value.kind) &&
	isScope(value.scope) &&
	strings(value.files) &&
	strings(value.recipients) &&
	isNumber(value.base) &&
	(value.generation === undefined || isNumber(value.generation)) &&
	isNumber(value.askedAt)

const isOffer = (value: unknown): value is Offer =>
	isRecord(value) &&
	[value.id, value.itemId, value.teamId, value.userId, value.channel]
		.concat([value.ts])
		.every(isString) &&
	isNumber(value.version) &&
	isNumber(value.offeredAt)

const isMount = (value: unknown): value is Mount =>
	isRecord(value) &&
	isString(value.teamId) &&
	isString(value.userId) &&
	strings(value.items) &&
	isString(value.sig)

/**
 * The store from what was saved, keeping only well-formed records. A bad record (edited by hand,
 * or from an older shape) is dropped with a log line rather than stopping the bot; startup
 * reconciliation then removes any files it had given someone.
 */
export function validStore(saved: unknown): Store {
	const store = emptyStore()
	if (!isRecord(saved)) return store
	const dropped: string[] = []
	const keep = <T>(
		what: string,
		list: unknown,
		valid: (value: unknown) => value is T,
	): T[] => {
		if (list === undefined) return []
		if (!Array.isArray(list)) {
			dropped.push(what)
			return []
		}
		return list.filter((entry, index): entry is T => {
			if (valid(entry)) return true
			dropped.push(`${what}[${index}]`)
			return false
		})
	}
	const keepAll = <T>(
		what: string,
		map: unknown,
		valid: (value: unknown) => value is T,
	): Record<string, T> => {
		if (map === undefined) return {}
		if (!isRecord(map)) {
			dropped.push(what)
			return {}
		}
		return Object.fromEntries(
			Object.entries(map).filter(([key, entry]) => {
				if (valid(entry)) return true
				dropped.push(`${what}.${key}`)
				return false
			}),
		) as Record<string, T>
	}
	store.items = keep("items", saved.items, isItem)
	store.pending = keep("pending", saved.pending, isPending)
	store.offers = keep("offers", saved.offers, isOffer)
	store.people = keepAll("people", saved.people, isPerson)
	store.mounts = keepAll("mounts", saved.mounts, isMount)
	store.generations = keepAll("generations", saved.generations, isNumber)
	// A card from before generations were kept can't tell what happened since: it no longer applies.
	for (const pending of store.pending) pending.generation ??= -1
	// Everyone shares used to be filed under `team`, the same as a #team channel's.
	for (const entry of [...store.items, ...store.pending])
		if (entry.scope.type === "everyone" && entry.qualifier === "team")
			entry.qualifier = "everyone"
	if (dropped.length)
		console.warn(
			`[shares] dropped invalid records from shares.json: ${dropped.join(", ")}`,
		)
	return store
}

// ---- the file -------------------------------------------------------------------------------

const file = () => `${paths.dataDir}/shares.json`
let cache: Store | null = null
let loading: Promise<Store> | null = null
let writeChain: Promise<unknown> = Promise.resolve()

/** The store, loaded once; callers change it in place and then `saveShares()`. */
export async function shares(): Promise<Store> {
	if (cache) return cache
	loading ??= (async () => {
		await writeChain
		const store = validStore(await readJson<unknown>(file()))
		prune(store)
		cache = store
		return store
	})().finally(() => {
		loading = null
	})
	return loading
}

export function saveShares(): Promise<boolean> {
	const store = cache
	if (!store) return Promise.resolve(false)
	prune(store)
	const next = writeChain
		.then(() => writeJsonPrivate(file(), store))
		.then(() => true)
		.catch(error => {
			console.warn("[shares] couldn't save", error)
			return false
		})
	writeChain = next
	return next
}

/** For tests: forget the in-memory copy (simulating a restart), optionally starting empty. */
export async function resetShares(empty = false): Promise<void> {
	await writeChain
	cache = null
	loading = null
	if (empty) await writeJsonPrivate(file(), emptyStore())
}
