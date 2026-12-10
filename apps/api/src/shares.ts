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
	/** Folder it's filed under for recipients: `team`, the channel's name, or `@<publisher>`. */
	qualifier: string
	publisher: string
	version: number
	/** Content hash of the current version, so sharing it unchanged is a no-op. */
	hash: string
	/** What it's for, or what changed in this version. */
	note: string
	/** Paths inside the shared folder, for the cards. */
	files: string[]
	publishedAt: number
	updatedAt: number
}

export type SyncMode = "auto" | "pinned" | "off"
export type Subscription = { mode: SyncMode; version: number }

export type PersonShares = {
	/** Sources they accepted auto-sync from: `everyone`, `channel:<id>`, `person:<publisher>`. */
	consent: Record<string, "auto">
	/** Admin shares to Everyone switched off. */
	everyoneOff?: boolean
	subs: Record<string, Subscription>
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
	note: string
	files: string[]
	hash: string
	/** How many people it would reach, and a few of them, when the card was posted. */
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

export type Store = {
	items: SharedItem[]
	people: Record<string, PersonShares>
	pending: PendingShare[]
	offers: Offer[]
}

type Person = { teamId: string; userId: string }

/** How long sender cards and offers stay open. */
const PENDING_MS = 24 * 3600_000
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

export const emptyStore = (): Store => ({
	items: [],
	people: {},
	pending: [],
	offers: [],
})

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

export type Active = { item: SharedItem; version: number; mode: SyncMode }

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
				},
			]
		})
}

/**
 * Personal always wins: a shared item whose name they already have (their own, or a built-in or
 * team one) stays reachable by its qualified name, but isn't the one used. Of several shared ones
 * with the same name, the one shared into the current channel wins, then 1:1, then other
 * channels, then Everyone.
 */
export function resolveNames<T extends { item: SharedItem }>(
	shared: T[],
	own: Iterable<string>,
	channel?: string,
): { used: T[]; shadowed: T[] } {
	const rank = ({ item }: T) =>
		item.scope.type === "channel" && item.scope.channelId === channel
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
		if (taken.has(entry.item.name)) shadowed.push(entry)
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
		Object.assign(existing, {
			...draft,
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
	return { item, isNew: true, changed: true }
}

/** Stops sharing it: gone from the store, from every subscription and open offer. */
export function revoke(store: Store, itemId: string): SharedItem | undefined {
	const item = store.items.find(item => item.id === itemId)
	if (!item) return undefined
	store.items = store.items.filter(other => other.id !== itemId)
	for (const state of Object.values(store.people)) delete state.subs[itemId]
	store.offers = store.offers.filter(offer => offer.itemId !== itemId)
	return item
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
	return store.pending.length + store.offers.length !== before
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
		const saved = await readJson<Partial<Store>>(file())
		const store = emptyStore()
		if (saved && typeof saved === "object") {
			if (Array.isArray(saved.items))
				store.items = saved.items.filter(
					item => item && typeof item.id === "string",
				)
			if (saved.people && typeof saved.people === "object")
				store.people = saved.people
			if (Array.isArray(saved.pending)) store.pending = saved.pending
			if (Array.isArray(saved.offers)) store.offers = saved.offers
		}
		prune(store)
		cache = store
		return store
	})().finally(() => {
		loading = null
	})
	return loading
}

export function saveShares(): Promise<void> {
	const store = cache
	if (!store) return Promise.resolve()
	prune(store)
	const next = writeChain
		.then(() => writeJsonPrivate(file(), store))
		.catch(error => console.warn("[shares] couldn't save", error))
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
