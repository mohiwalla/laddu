import { expect, test } from "bun:test"
import {
	activeFor,
	choose,
	emptyStore,
	holders,
	publish,
	qualifiedNames,
	react,
	resolveNames,
	resetShares,
	revoke,
	saveShares,
	shares,
	validStore,
	versionsInUse,
	type Scope,
	type Store,
} from "./shares"

const team = "T1"
const kamal = { teamId: team, userId: "UKAMAL" }
const ashima = { teamId: team, userId: "UASHIMA" }
const channel: Scope = { type: "channel", channelId: "CSALES", name: "sales" }
const nobodyIn = () => false
const everyoneIn = () => true

function share(
	store: Store,
	name: string,
	scope: Scope,
	hash = "h1",
	publisher = kamal.userId,
) {
	return publish(store, {
		teamId: team,
		kind: "skill",
		name,
		scope,
		qualifier:
			scope.type === "channel"
				? scope.name
				: scope.type === "everyone"
					? "everyone"
					: "@kamal",
		publisher,
		hash,
		note: "",
		files: ["SKILL.md"],
	})
}

test("sharing the same content again is a no-op; changed content bumps the version", () => {
	const store = emptyStore()
	const first = share(store, "lead-research", channel)
	expect(first).toMatchObject({ isNew: true, changed: true })
	expect(first.item.version).toBe(1)
	expect(share(store, "lead-research", channel)).toMatchObject({
		isNew: false,
		changed: false,
	})
	const second = share(store, "lead-research", channel, "h2")
	expect(second).toMatchObject({ isNew: false, changed: true })
	expect(second.item.version).toBe(2)
	const changes = { added: [], removed: [], changed: ["SKILL.md"] }
	second.item.skillChanges = changes
	const { id, version, publishedAt, updatedAt, ...draft } = second.item
	const duplicate = publish(store, {
		...draft,
		skillChanges: { added: [], removed: [], changed: [] },
	})
	expect(duplicate.changed).toBe(false)
	expect(duplicate.item.skillChanges).toEqual(changes)
	// The same skill shared elsewhere is its own item.
	expect(share(store, "lead-research", { type: "everyone" }).isNew).toBe(true)
	expect(store.items).toHaveLength(2)
})

test("a channel share reaches only current members; a 1:1 share only its person", () => {
	const store = emptyStore()
	const { item } = share(store, "lead-research", channel)
	choose(store, ashima, item, "auto")
	expect(activeFor(store, ashima, everyoneIn)).toHaveLength(1)
	// Left the channel: gone on the next sync, though they had accepted it.
	expect(activeFor(store, ashima, nobodyIn)).toHaveLength(0)
	// Never their own share.
	choose(store, kamal, item, "auto")
	expect(activeFor(store, kamal, everyoneIn)).toHaveLength(0)

	const direct = share(store, "notes", {
		type: "person",
		userId: "USOMEONE",
	}).item
	choose(store, ashima, direct, "auto")
	expect(
		activeFor(store, ashima, everyoneIn).map(entry => entry.item.name),
	).toEqual(["lead-research"])
})

test("first share asks; accepting auto-sync makes later shares from that source arrive on their own", () => {
	const store = emptyStore()
	const first = share(store, "lead-research", channel).item
	expect(react(store, ashima, first)).toBe("offer")
	choose(store, ashima, first, "auto")
	// Another skill into the same channel: no card this time.
	const second = share(store, "outreach", channel).item
	expect(react(store, ashima, second)).toBe("added")
	// An update to an auto-synced item: a quiet changelog, once.
	const updated = share(store, "lead-research", channel, "h2").item
	expect(react(store, ashima, updated)).toBe("updated")
	expect(react(store, ashima, updated)).toBe("none")
	// A different channel is a different source: asked again.
	const other = share(store, "x", {
		type: "channel",
		channelId: "COTHER",
		name: "other",
	}).item
	expect(react(store, ashima, other)).toBe("offer")
})

test("pinned stays on its version and asks again about updates; declined hears nothing", () => {
	const store = emptyStore()
	const item = share(store, "lead-research", channel).item
	choose(store, ashima, item, "pinned")
	share(store, "lead-research", channel, "h2")
	expect(react(store, ashima, item)).toBe("offer")
	expect(activeFor(store, ashima, everyoneIn)[0]).toMatchObject({
		version: 1,
		mode: "pinned",
	})
	choose(store, ashima, item, "off")
	share(store, "lead-research", channel, "h3")
	expect(react(store, ashima, item)).toBe("none")
	expect(activeFor(store, ashima, everyoneIn)).toHaveLength(0)
	// Declining one item doesn't silence the channel.
	expect(react(store, ashima, share(store, "next", channel).item)).toBe(
		"offer",
	)
})

test("admin shares to Everyone are on by default, without a card, and the switch turns them off", () => {
	const store = emptyStore()
	const item = share(store, "house-style", { type: "everyone" }).item
	expect(react(store, ashima, item)).toBe("none")
	expect(activeFor(store, ashima, nobodyIn)).toHaveLength(1)
	store.people[`${team}-${ashima.userId}`]!.everyoneOff = true
	expect(activeFor(store, ashima, nobodyIn)).toHaveLength(0)
})

test("personal wins on a name clash; of shared ones, this channel's wins", () => {
	const store = emptyStore()
	const team1 = share(store, "lead-research", { type: "everyone" }).item
	const sales = share(store, "lead-research", channel).item
	const notes = share(store, "notes", { type: "everyone" }).item
	const entries = [team1, sales, notes].map(item => ({ item }))
	const inSales = resolveNames(entries, [], "CSALES")
	expect(inSales.used.map(entry => entry.item.id)).toEqual([
		sales.id,
		notes.id,
	])
	expect(inSales.shadowed.map(entry => entry.item.id)).toEqual([team1.id])
	const own = resolveNames(entries, ["notes", "lead-research"], "CSALES")
	expect(own.used).toHaveLength(0)
	expect(own.shadowed).toHaveLength(3)
})

test("revoke removes the item from every subscription and open offer", () => {
	const store = emptyStore()
	const item = share(store, "lead-research", channel).item
	choose(store, ashima, item, "pinned")
	share(store, "lead-research", channel, "h2")
	expect(versionsInUse(store).get(item.id)).toEqual(new Set([2, 1]))
	store.offers.push({
		id: "o1",
		itemId: item.id,
		version: 2,
		teamId: team,
		userId: "UOTHER",
		channel: "D1",
		ts: "1.1",
		offeredAt: Date.now(),
	})
	expect(
		holders(store, item.id)
			.map(person => person.userId)
			.sort(),
	).toEqual(["UASHIMA", "UOTHER"])
	revoke(store, item.id)
	expect(store.items).toHaveLength(0)
	expect(store.offers).toHaveLength(0)
	expect(store.people[`${team}-${ashima.userId}`]!.subs).toEqual({})
	expect(versionsInUse(store).size).toBe(0)
})

test("the store survives a restart", async () => {
	await resetShares(true)
	const store = await shares()
	const item = share(store, "lead-research", channel).item
	choose(store, ashima, item, "auto")
	await saveShares()
	await resetShares()
	const again = await shares()
	expect(again.items.map(entry => entry.name)).toEqual(["lead-research"])
	expect(activeFor(again, ashima, everyoneIn)).toHaveLength(1)
	await resetShares(true)
})

test("shared names stay readable and tell same-named shares apart only when they clash", () => {
	const store = emptyStore()
	const team: Scope = { type: "channel", channelId: "CTEAM", name: "team" }
	const fromKamal = share(store, "lead-research", channel).item
	const fromAshima = share(
		store,
		"lead-research",
		channel,
		"h1",
		ashima.userId,
	).item
	fromAshima.by = "ashima"
	const inTeam = share(store, "lead-research", team).item
	const forAll = share(store, "lead-research", { type: "everyone" }).item
	const names = qualifiedNames([fromKamal, fromAshima, inTeam, forAll])
	expect(names.get(fromKamal.id)).toBe("sales/lead-research (@ukamal)")
	expect(names.get(fromAshima.id)).toBe("sales/lead-research (@ashima)")
	expect(names.get(inTeam.id)).toBe("team/lead-research")
	expect(names.get(forAll.id)).toBe("everyone/lead-research")
	expect(qualifiedNames([fromKamal]).get(fromKamal.id)).toBe(
		"sales/lead-research",
	)
	// A renamed channel's old name taken by another: the channel's ID settles it.
	const renamed = share(store, "lead-research", {
		type: "channel",
		channelId: "CSALES2",
		name: "sales",
	}).item
	expect(new Set(qualifiedNames([fromKamal, renamed]).values()).size).toBe(2)
})

test("an Everyone share saved under the old `team` name reads back as `everyone`", () => {
	const store = emptyStore()
	const { item } = share(store, "lead-research", { type: "everyone" })
	const saved = JSON.parse(JSON.stringify(store))
	saved.items[0].qualifier = "team"
	expect(validStore(saved).items[0]).toMatchObject({
		id: item.id,
		qualifier: "everyone",
	})
})
