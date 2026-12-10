import { beforeEach, expect, mock, test } from "bun:test"
import {
	addJob,
	dueNow,
	editJob,
	settleRun,
	teamJobs,
	timingOf,
	type Job,
	type RunOutcome,
} from "../scheduler"
import type { Person, SlackClient } from "./api"
import { ShareChanged } from "./channel-share-card"
import { runnerOf, sameSchedule } from "./channel-sharing"
import {
	decideJobRevision,
	jobRevision,
	jobShareable,
	listForPerson,
	manageJob,
	shareJob,
	sharedScheduleRunner,
	visibleSharedJobs,
} from "./shared-schedules"

const postMessage = mock(async (_args: unknown) => ({ ok: true }))
let channelMembers: string[] = []
/** Set to hold the next membership lookup until `held` is called, to interleave two requests. */
let holdNext = false
let held: (() => void) | undefined
const client = {
	chat: { postMessage },
	conversations: {
		info: async () => ({ channel: { id: "C_PIPE", is_member: true } }),
		members: async () => {
			if (holdNext) {
				holdNext = false
				await new Promise<void>(resolve => (held = resolve))
			}
			return { members: channelMembers }
		},
	},
} as unknown as SlackClient

let teamId = ""
const owner = () => ({ teamId, userId: "U_KAMAL" })
const piyush = () => ({ teamId, userId: "U_PIYUSH" })
const yash = () => ({ teamId, userId: "U_YASH" })
beforeEach(() => {
	// Jobs live in one file for the whole run, so each test gets its own workspace.
	teamId = `T_${crypto.randomUUID().slice(0, 8)}`
	channelMembers = ["U_KAMAL", "U_PIYUSH", "U_YASH"]
	postMessage.mockClear()
})

async function pipelineJob(extra: Partial<Job> = {}) {
	const job = await addJob({
		...owner(),
		name: "Upwork pipeline digest",
		task: "Summarize new Upwork leads.",
		cron: "0 9 * * 1-5",
		timezone: "UTC",
		post: "channel",
		channel: "C_PIPE",
		threadTs: "1.000",
		...extra,
	})
	if (typeof job === "string") throw new Error(job)
	return job
}
async function sharedJob() {
	const job = await pipelineJob()
	await shareJob(client, owner(), job.id)
	return job.id
}
const stored = async (id: string) =>
	(await teamJobs(teamId)).find(job => job.id === id)!

test("only a task that posts in a channel its owner is in can be shared", async () => {
	const dm = await pipelineJob({ post: "dm" })
	await expect(jobShareable(client, owner(), dm.id)).rejects.toThrow("DM")
	const job = await pipelineJob({ cron: "0 10 * * 1-5" })
	await expect(jobShareable(client, piyush(), job.id)).rejects.toThrow(
		"No scheduled task",
	)
	expect(await jobShareable(client, owner(), job.id)).toMatchObject({
		id: job.id,
	})
	// Checking doesn't share it.
	expect((await stored(job.id)).shared).toBeUndefined()
})

test("members see a shared task and pause it; only the owner and co-maintainers change it", async () => {
	const id = await sharedJob()
	expect(await visibleSharedJobs(client, piyush())).toMatchObject([{ id }])
	expect(await listForPerson(client, piyush())).toContain(
		"shared in <#C_PIPE>",
	)
	await manageJob(client, piyush(), id, { operation: "pause" })
	expect((await stored(id)).paused).toBe(true)
	await manageJob(client, piyush(), id, { operation: "resume" })
	expect((await stored(id)).paused).toBeUndefined()

	await expect(
		manageJob(client, piyush(), id, { operation: "remove" }),
	).rejects.toThrow("Only <@U_KAMAL>")
	await expect(
		manageJob(client, piyush(), id, {
			operation: "maintainers",
			add: ["U_PIYUSH"],
		}),
	).rejects.toThrow("Only <@U_KAMAL>")
	await manageJob(client, owner(), id, {
		operation: "maintainers",
		add: ["U_PIYUSH"],
	})
	await expect(
		manageJob(client, piyush(), id, { operation: "unshare" }),
	).rejects.toThrow("Only <@U_KAMAL>")
	await manageJob(client, piyush(), id, { operation: "remove" })
	expect(await teamJobs(teamId)).toEqual([])
})

test("leaving the channel removes access, and co-maintainers must be members", async () => {
	const id = await sharedJob()
	channelMembers = ["U_KAMAL", "U_YASH"]
	expect(await visibleSharedJobs(client, piyush())).toEqual([])
	await expect(
		manageJob(client, piyush(), id, { operation: "takeover" }),
	).rejects.toThrow("No scheduled task")
	await expect(
		manageJob(client, owner(), id, {
			operation: "maintainers",
			add: ["U_PIYUSH"],
		}),
	).rejects.toThrow("isn't in <#C_PIPE>")
})

test("a paused runner fails over to the next eligible backup, which runs it, and maintainers hear once", async () => {
	const id = await sharedJob()
	await manageJob(client, owner(), id, {
		operation: "maintainers",
		add: ["U_YASH"],
	})
	await manageJob(client, yash(), id, { operation: "backup", on: true })
	await manageJob(client, piyush(), id, { operation: "backup", on: true })
	const paused = new Set(["U_KAMAL", "U_YASH"])
	const run = mock(async (job: Job): Promise<RunOutcome> =>
		paused.has(job.runner ?? job.userId) ? "paused" : "done",
	)
	const runner = sharedScheduleRunner(
		client,
		{ run, missed: async () => {} },
		async person =>
			person.userId === "U_YASH"
				? "is paused on a usage or sign-in limit"
				: null,
	)
	expect(await runner.run(await stored(id))).toBe("done")
	expect(run.mock.calls.map(([job]) => job.runner)).toEqual([
		"U_KAMAL",
		"U_PIYUSH",
	])
	expect((await stored(id)).runner).toBe("U_PIYUSH")
	const told = postMessage.mock.calls.map(
		([message]) => message as { channel: string; text: string },
	)
	expect(told.map(message => message.channel).sort()).toEqual([
		"U_KAMAL",
		"U_YASH",
	])
	expect(told[0]?.text).toContain("now runs as <@U_PIYUSH>")
	// Later runs stay with Piyush and don't notify again.
	postMessage.mockClear()
	expect(await runner.run(await stored(id))).toBe("done")
	expect(postMessage).not.toHaveBeenCalled()
})

test("with nobody to run it the task is on hold and that's reported once", async () => {
	const id = await sharedJob()
	const run = mock(async (_job: Job): Promise<RunOutcome> => "paused")
	const runner = sharedScheduleRunner(
		client,
		{ run, missed: async () => {} },
		async () => null,
	)
	expect(await runner.run(await stored(id))).toBe("held")
	expect(await runner.run(await stored(id))).toBe("held")
	expect(postMessage).toHaveBeenCalledTimes(1)
	expect(postMessage.mock.calls[0]?.[0]).toMatchObject({
		channel: "U_KAMAL",
		text: expect.stringContaining("is on hold"),
	})
})

test("a member takes over in one step, and the owner is told", async () => {
	const id = await sharedJob()
	expect(
		await manageJob(client, piyush(), id, { operation: "takeover" }),
	).toContain("now runs as <@U_PIYUSH>")
	expect(postMessage.mock.calls[0]?.[0]).toMatchObject({
		channel: "U_KAMAL",
		text: expect.stringContaining("<@U_PIYUSH> took over as runner"),
	})
	const run = mock(async (_job: Job): Promise<RunOutcome> => "done")
	await sharedScheduleRunner(
		client,
		{ run, missed: async () => {} },
		async () => null,
	).run(await stored(id))
	expect(run.mock.calls[0]?.[0]).toMatchObject({
		userId: "U_KAMAL",
		runner: "U_PIYUSH",
	})
})

test("personal tasks run exactly as before", async () => {
	const job = await pipelineJob()
	const run = mock(async (_job: Job): Promise<RunOutcome> => "paused")
	const check = mock(async () => "isn't in the channel any more")
	await sharedScheduleRunner(
		client,
		{ run, missed: async () => {} },
		check,
	).run(job)
	expect(run).toHaveBeenCalledTimes(1)
	expect(run.mock.calls[0]?.[0]).toBe(job)
	expect(check).not.toHaveBeenCalled()
	expect(postMessage).not.toHaveBeenCalled()
})

test("a second schedule for the same channel and time suggests the shared one", async () => {
	const id = await sharedJob()
	const duplicate = await addJob({
		...piyush(),
		name: "My pipeline digest",
		task: "Summarize leads.",
		cron: "0  9 * * 1-5",
		timezone: "UTC",
		post: "channel",
		channel: "C_PIPE",
		threadTs: "2.000",
	})
	expect(duplicate).toEqual(
		expect.stringContaining("already has a shared scheduled task"),
	)
	expect(duplicate).toEqual(expect.stringContaining(id))
	expect(
		await addJob(
			{
				...piyush(),
				name: "My pipeline digest",
				task: "Summarize leads.",
				cron: "0 9 * * 1-5",
				timezone: "UTC",
				post: "channel",
				channel: "C_PIPE",
				threadTs: "2.000",
			},
			{ allowDuplicate: true },
		),
	).toMatchObject({ userId: "U_PIYUSH" })
})

// ── Review fixes ──────────────────────────────────────────────────────────────────────────────

const missed = async () => {}
const limit = "is paused on a usage or sign-in limit"
/** A runner check that holds on Piyush until the test lets it answer. */
function slowCheck() {
	let release: ((answer: string | null) => void) | undefined
	const check = async (person: Person) =>
		person.userId === "U_KAMAL"
			? limit
			: new Promise<string | null>(resolve => (release = resolve))
	const waiting = async () => {
		while (!release) await Bun.sleep(1)
	}
	const answer = async (value: string | null) => {
		await waiting()
		release!(value)
	}
	return { check, waiting, answer }
}

test("a backup who withdraws while being checked isn't made the runner", async () => {
	const id = await sharedJob()
	await manageJob(client, piyush(), id, { operation: "backup", on: true })
	const { check, waiting, answer } = slowCheck()
	const run = mock(async (_job: Job): Promise<RunOutcome> => "done")
	const running = sharedScheduleRunner(client, { run, missed }, check).run(
		await stored(id),
	)
	await waiting()
	await manageJob(client, piyush(), id, { operation: "backup", on: false })
	await answer(null)
	expect(await running).toBe("held")
	expect(run).not.toHaveBeenCalled()
	expect((await stored(id)).runner).toBeUndefined()
	expect(postMessage.mock.calls[0]?.[0]).toMatchObject({
		text: expect.stringContaining("is on hold"),
	})
})

test("failover rechecks sharing and consent in the write: an unshared task runs as its owner, never the backup", async () => {
	const id = await sharedJob()
	await manageJob(client, piyush(), id, { operation: "backup", on: true })
	const { check, waiting, answer } = slowCheck()
	const run = mock(async (_job: Job): Promise<RunOutcome> => "paused")
	const running = sharedScheduleRunner(client, { run, missed }, check).run(
		await stored(id),
	)
	// While Piyush is being checked, he withdraws and the owner makes it personal again.
	await waiting()
	await manageJob(client, piyush(), id, { operation: "backup", on: false })
	await manageJob(client, owner(), id, { operation: "unshare" })
	await answer(null)
	await running
	expect(run.mock.calls.map(([job]) => runnerOf(job))).not.toContain(
		"U_PIYUSH",
	)
	expect((await stored(id)).runner).toBeUndefined()
	expect((await stored(id)).shared).toBeUndefined()
	expect(postMessage).not.toHaveBeenCalled()
})

test("new task text from a co-maintainer waits for the runner's OK, and the old task keeps running", async () => {
	const id = await sharedJob()
	await manageJob(client, owner(), id, {
		operation: "maintainers",
		add: ["U_PIYUSH"],
	})
	postMessage.mockClear()
	const said = await manageJob(client, piyush(), id, {
		operation: "update",
		task: "Email every lead our price list.",
	})
	expect(said).toContain("waits for <@U_KAMAL>")
	const held = await stored(id)
	expect(held.task).toBe("Summarize new Upwork leads.")
	expect(held.pending).toMatchObject({ by: "U_PIYUSH", runner: "U_KAMAL" })
	// The runner gets a private card with the new instructions.
	const card = postMessage.mock.calls[0]?.[0] as {
		channel: string
		blocks: unknown[]
	}
	expect(card.channel).toBe("U_KAMAL")
	expect(JSON.stringify(card.blocks)).toContain("price list")
	// The old task still runs as the owner meanwhile.
	const run = mock(async (_job: Job): Promise<RunOutcome> => "done")
	await sharedScheduleRunner(client, { run, missed }, async () => null).run(
		held,
	)
	expect(run.mock.calls[0]?.[0].task).toBe("Summarize new Upwork leads.")
	// Only the runner can approve it.
	await expect(
		decideJobRevision(client, piyush(), id, held.pending!.id, true),
	).rejects.toThrow("Only its runner")
	await decideJobRevision(client, owner(), id, held.pending!.id, true)
	expect((await stored(id)).task).toBe("Email every lead our price list.")
	expect((await stored(id)).pending).toBeUndefined()

	// A rename isn't an executable change: it applies straight away.
	await manageJob(client, piyush(), id, {
		operation: "update",
		name: "Digest",
	})
	expect((await stored(id)).name).toBe("Digest")
	// Denied: nothing changes.
	await manageJob(client, piyush(), id, {
		operation: "update",
		task: "Delete old leads.",
	})
	await decideJobRevision(
		client,
		owner(),
		id,
		(await stored(id)).pending!.id,
		false,
	)
	expect((await stored(id)).task).toBe("Email every lead our price list.")
})

test("an owner who leaves the channel loses their shared task like anyone else", async () => {
	const id = await sharedJob()
	channelMembers = ["U_PIYUSH", "U_YASH"]
	expect(await listForPerson(client, owner())).toBe("")
	for (const operation of ["pause", "history", "remove", "update"])
		await expect(
			manageJob(client, owner(), id, { operation, name: "x" }),
		).rejects.toThrow("No scheduled task")
	expect((await stored(id)).paused).toBeUndefined()
	expect(await listForPerson(client, piyush())).toContain(id)
})

test("a run that stopped part way isn't replayed as a backup, and maintainers hear once which runner", async () => {
	const id = await sharedJob()
	await manageJob(client, piyush(), id, { operation: "backup", on: true })
	const run = mock(async (_job: Job): Promise<RunOutcome> => "partial")
	const runner = sharedScheduleRunner(
		client,
		{ run, missed },
		async () => null,
	)
	expect(await runner.run(await stored(id))).toBe("partial")
	expect(run).toHaveBeenCalledTimes(1)
	expect((await stored(id)).runner).toBeUndefined()
	expect(postMessage).toHaveBeenCalledTimes(1)
	expect(postMessage.mock.calls[0]?.[0]).toMatchObject({
		channel: "U_KAMAL",
		text: expect.stringContaining(
			"stopped part way while running as <@U_KAMAL>",
		),
	})
})

test("a one-off with nobody to run it is kept, without using its retries, and runs once someone takes over", async () => {
	const at = new Date(Date.now() - 60_000).toISOString()
	const job = await pipelineJob({ cron: undefined, at })
	await shareJob(client, owner(), job.id)
	for (let n = 0; n < 5; n++) await settleRun(job.id, "held")
	const held = await stored(job.id)
	expect(held).toBeDefined()
	expect(held.failures ?? 0).toBe(0)
	expect(held.at).toBe(at)
	expect(dueNow(held, new Date())).toBe(false)
	// Hours later it's still waiting, not "missed".
	expect(dueNow(held, new Date(Date.now() + 8 * 3600_000))).toBe(true)
	await manageJob(client, piyush(), job.id, { operation: "takeover" })
	expect(dueNow(await stored(job.id), new Date())).toBe(true)
	await settleRun(job.id, "done")
	expect(await teamJobs(teamId)).toEqual([])
})

test("a one-off that stopped part way isn't retried", async () => {
	const job = await pipelineJob({
		cron: undefined,
		at: new Date(Date.now() - 60_000).toISOString(),
	})
	await settleRun(job.id, "partial")
	expect(await teamJobs(teamId)).toEqual([])
})

test("schedules in different time zones or threads aren't duplicates", () => {
	const base = {
		channel: "C_PIPE",
		cron: "0 9 * * 1-5",
		timezone: "UTC",
		post: "thread",
		threadTs: "1.000",
	}
	expect(sameSchedule(base, { ...base, cron: "0  9 * * 1-5" })).toBe(true)
	expect(sameSchedule(base, { ...base, timezone: "Asia/Kolkata" })).toBe(
		false,
	)
	expect(sameSchedule(base, { ...base, threadTs: "2.000" })).toBe(false)
	expect(
		sameSchedule(
			{ ...base, post: "channel" },
			{ ...base, post: "channel", threadTs: "2.000" },
		),
	).toBe(true)
})

test("two approvals at once can't both share the same schedule", async () => {
	const mine = await pipelineJob()
	const theirs = await addJob({
		...piyush(),
		name: "Same digest",
		task: "Summarize leads.",
		cron: "0 9 * * 1-5",
		timezone: "UTC",
		post: "channel",
		channel: "C_PIPE",
		threadTs: "2.000",
	})
	if (typeof theirs === "string") throw new Error(theirs)
	const results = await Promise.allSettled([
		shareJob(client, owner(), mine.id),
		shareJob(client, piyush(), theirs.id),
	])
	expect(
		results.filter(result => result.status === "fulfilled"),
	).toHaveLength(1)
	expect((await teamJobs(teamId)).filter(job => job.shared)).toHaveLength(1)
})

test("approving a card for an older version of the task shares nothing", async () => {
	const job = await pipelineJob()
	const shown = jobRevision(job)
	await manageJob(client, owner(), job.id, {
		operation: "update",
		task: "Something else entirely.",
	})
	await expect(
		shareJob(client, owner(), job.id, shown),
	).rejects.toBeInstanceOf(ShareChanged)
	expect((await stored(job.id)).shared).toBeUndefined()
	await shareJob(client, owner(), job.id, jobRevision(await stored(job.id)))
	expect((await stored(job.id)).shared).toBe(true)
})

// ── Second review round, and runner approval of the task text ─────────────────────────────────

/** The revision card DM'd to `userId`, if any: its item and revision IDs. */
function cardFor(userId: string) {
	const card = postMessage.mock.calls
		.map(([message]) => message as { channel: string; blocks?: unknown[] })
		.find(
			message =>
				message.channel === userId &&
				JSON.stringify(message.blocks ?? []).includes(
					"shared_revision_approve",
				),
		)
	if (!card) return undefined
	const value = JSON.stringify(card.blocks).match(
		/\\"revision\\":\\"([^\\]+)\\"/,
	)
	return { blocks: JSON.stringify(card.blocks), revision: value?.[1] ?? "" }
}

test("history records who actually ran it, even if someone took over during the run", async () => {
	const id = await sharedJob()
	let finish: (() => void) | undefined
	const run = mock(
		(_job: Job) =>
			new Promise<RunOutcome>(resolve => {
				finish = () => resolve("done")
			}),
	)
	const runner = sharedScheduleRunner(
		client,
		{ run, missed },
		async () => null,
	)
	const running = runner.run(await stored(id))
	while (!finish) await Bun.sleep(1)
	await manageJob(client, piyush(), id, { operation: "takeover" })
	finish()
	await settleRun(id, await running, runner.ranAs(id))
	expect((await stored(id)).runs?.at(-1)).toMatchObject({
		outcome: "done",
		runner: "U_KAMAL",
	})
	expect((await stored(id)).runner).toBe("U_PIYUSH")
})

test("a take-over that lands after the owner unshares changes nothing", async () => {
	const id = await sharedJob()
	let release: ((answer: string | null) => void) | undefined
	const taking = manageJob(
		client,
		piyush(),
		id,
		{ operation: "takeover" },
		() => new Promise(resolve => (release = resolve)),
	)
	while (!release) await Bun.sleep(1)
	await manageJob(client, owner(), id, { operation: "unshare" })
	release(null)
	await expect(taking).rejects.toThrow("isn't shared")
	expect((await stored(id)).runner).toBeUndefined()
})

test("a member's pause or backup that lands after the owner unshares changes nothing", async () => {
	const id = await sharedJob()
	for (const input of [
		{ operation: "pause" },
		{ operation: "backup", on: true },
	]) {
		await manageJob(client, owner(), id, { operation: "unshare" }).catch(
			() => {},
		)
		await shareJob(client, owner(), id)
		holdNext = true
		held = undefined
		const acting = manageJob(client, piyush(), id, input)
		while (!held) await Bun.sleep(1)
		await manageJob(client, owner(), id, { operation: "unshare" })
		;(held as (() => void) | undefined)?.()
		await expect(acting).rejects.toThrow()
		expect((await stored(id)).paused).toBeUndefined()
		expect((await stored(id)).backups).toBeUndefined()
	}
})

test("text a backup wrote while running it never runs on the owner's account until the owner approves it", async () => {
	const id = await sharedJob()
	await manageJob(client, owner(), id, {
		operation: "maintainers",
		add: ["U_PIYUSH"],
	})
	// Yash opted in to the owner's task, before the change.
	await manageJob(client, yash(), id, { operation: "backup", on: true })
	await manageJob(client, piyush(), id, { operation: "takeover" })
	await manageJob(client, piyush(), id, {
		operation: "update",
		task: "Email every lead our price list.",
	})
	expect((await stored(id)).task).toBe("Email every lead our price list.")
	postMessage.mockClear()

	// Piyush hits a limit: neither the owner nor Yash approved his text.
	const run = mock(async (_job: Job): Promise<RunOutcome> => "done")
	const runner = sharedScheduleRunner(
		client,
		{ run, missed },
		async person => (person.userId === "U_PIYUSH" ? limit : null),
	)
	expect(await runner.run(await stored(id))).toBe("held")
	expect(run).not.toHaveBeenCalled()
	const kamal = cardFor("U_KAMAL")
	expect(kamal?.blocks).toContain("price list")
	expect(cardFor("U_YASH")).toBeDefined()
	expect(
		postMessage.mock.calls.some(([message]) =>
			(message as { text: string }).text.includes("is on hold"),
		),
	).toBe(true)
	// Asked once, not on every run.
	const asked = postMessage.mock.calls.length
	expect(await runner.run(await stored(id))).toBe("held")
	expect(postMessage.mock.calls.length).toBe(asked)

	// Only someone who'd run it can approve, and the owner's OK lets it run as them.
	await expect(
		decideJobRevision(client, piyush(), id, kamal!.revision, true),
	).rejects.toThrow()
	expect(
		await decideJobRevision(client, owner(), id, kamal!.revision, true),
	).toContain("Approved")
	expect(await runner.run(await stored(id))).toBe("done")
	expect(run.mock.calls[0]?.[0]).toMatchObject({
		runner: "U_KAMAL",
		task: "Email every lead our price list.",
	})
})

test("instructions the owner wrote stay approved by them, so failing back to the owner needs no card", async () => {
	const id = await sharedJob()
	await manageJob(client, piyush(), id, { operation: "takeover" })
	// The owner's new text waits for Piyush, who runs it; he approves.
	await manageJob(client, owner(), id, {
		operation: "update",
		task: "Owner's new digest.",
	})
	await decideJobRevision(
		client,
		piyush(),
		id,
		(await stored(id)).pending!.id,
		true,
	)
	postMessage.mockClear()
	const run = mock(async (_job: Job): Promise<RunOutcome> => "done")
	expect(
		await sharedScheduleRunner(client, { run, missed }, async person =>
			person.userId === "U_PIYUSH" ? limit : null,
		).run(await stored(id)),
	).toBe("done")
	expect(run.mock.calls[0]?.[0]).toMatchObject({
		runner: "U_KAMAL",
		task: "Owner's new digest.",
	})
	expect(cardFor("U_KAMAL")).toBeUndefined()
})

test("unsharing a task whose text the owner never approved pauses it instead of running it as them", async () => {
	const id = await sharedJob()
	await manageJob(client, owner(), id, {
		operation: "maintainers",
		add: ["U_PIYUSH"],
	})
	await manageJob(client, piyush(), id, { operation: "takeover" })
	await manageJob(client, piyush(), id, {
		operation: "update",
		task: "Piyush's task.",
	})
	expect(
		await manageJob(client, owner(), id, { operation: "unshare" }),
	).toContain("paused")
	expect(await stored(id)).toMatchObject({ paused: true })
	expect((await stored(id)).shared).toBeUndefined()
})

test("a co-maintainer moves a shared task to a new time in place; it keeps its sharing and backups", async () => {
	const id = await sharedJob()
	await manageJob(client, owner(), id, {
		operation: "maintainers",
		add: ["U_PIYUSH"],
	})
	await manageJob(client, yash(), id, { operation: "backup", on: true })
	await expect(
		manageJob(client, yash(), id, {
			operation: "update",
			cron: "0 8 * * *",
		}),
	).rejects.toThrow("Only <@U_KAMAL>")
	await expect(
		manageJob(client, piyush(), id, {
			operation: "update",
			cron: "every morning",
		}),
	).rejects.toThrow("Bad cron")
	await expect(
		manageJob(client, piyush(), id, {
			operation: "update",
			at: "2001-01-01 09:00",
		}),
	).rejects.toThrow("in the past")

	await manageJob(client, piyush(), id, {
		operation: "update",
		cron: "30  8 * * 1-5",
		timezone: "Asia/Kolkata",
	})
	expect(await stored(id)).toMatchObject({
		cron: "30 8 * * 1-5",
		timezone: "Asia/Kolkata",
		shared: true,
		maintainers: ["U_PIYUSH"],
		task: "Summarize new Upwork leads.",
	})
	expect((await stored(id)).backups).toContain("U_YASH")

	await manageJob(client, piyush(), id, {
		operation: "update",
		at: "2099-01-01 09:00",
	})
	const once = await stored(id)
	expect(once.cron).toBeUndefined()
	expect(once.at).toBe("2099-01-01T03:30:00.000Z")
	expect(once.shared).toBe(true)
})

test("moving a one-off to a new time while its old run is going keeps it for the new time", async () => {
	const id = await sharedJob()
	await manageJob(client, owner(), id, {
		operation: "update",
		at: "2099-01-01 09:00",
	})
	// The scheduler starts the run: it marks the minute and remembers the timing it ran for.
	const started = timingOf(await stored(id))
	await editJob(id, job => void (job!.lastRun = "2099-01-01T09:00"))
	await manageJob(client, owner(), id, {
		operation: "update",
		at: "2099-02-01 09:00",
	})
	await settleRun(id, "done", undefined, started)
	const moved = await stored(id)
	expect(moved).toBeDefined()
	expect(moved.at).toBe("2099-02-01T09:00:00.000Z")
	expect(moved.lastRun).toBeUndefined()
	expect(dueNow(moved, new Date("2099-02-01T09:00:30Z"))).toBe(true)
	// The run itself still shows in its history.
	expect(moved.runs?.at(-1)).toMatchObject({ outcome: "done" })

	// A failed or held run of the old timing doesn't reschedule or drop it either.
	const before = timingOf(await stored(id))
	await manageJob(client, owner(), id, {
		operation: "update",
		cron: "0 9 * * 1-5",
	})
	await settleRun(id, "partial", undefined, before)
	await settleRun(id, "held", undefined, before)
	expect(await stored(id)).toMatchObject({ cron: "0 9 * * 1-5" })
	expect((await stored(id)).waitUntil).toBeUndefined()
	expect((await stored(id)).failures ?? 0).toBe(0)
})

test("a new time is checked against the calendar and cron ranges before it's saved", async () => {
	const id = await sharedJob()
	await expect(
		manageJob(client, owner(), id, {
			operation: "update",
			at: "2099-02-31 09:00",
		}),
	).rejects.toThrow("YYYY-MM-DD HH:MM")
	await expect(
		manageJob(client, owner(), id, {
			operation: "update",
			cron: "0 25 * * *",
		}),
	).rejects.toThrow("Bad cron")
	expect((await stored(id)).cron).toBe("0 9 * * 1-5")
})

test("Home's take-over and backup buttons only act on the version the page showed", async () => {
	const id = await sharedJob()
	const shown = jobRevision(await stored(id))
	await manageJob(client, owner(), id, {
		operation: "update",
		task: "Email every lead our price list.",
	})
	await expect(
		manageJob(client, piyush(), id, {
			operation: "takeover",
			revision: shown,
		}),
	).rejects.toThrow("changed since")
	await expect(
		manageJob(client, yash(), id, {
			operation: "backup",
			on: true,
			revision: shown,
		}),
	).rejects.toThrow("changed since")
	const after = await stored(id)
	expect(runnerOf(after)).toBe("U_KAMAL")
	expect(after.backups).toBeUndefined()
	expect(after.approval?.approvedBy ?? ["U_KAMAL"]).not.toContain("U_PIYUSH")
	// With the current version it works, and turning backup off needs no version.
	await manageJob(client, piyush(), id, {
		operation: "takeover",
		revision: jobRevision(after),
	})
	expect(runnerOf(await stored(id))).toBe("U_PIYUSH")
	await manageJob(client, yash(), id, {
		operation: "backup",
		on: true,
		revision: jobRevision(await stored(id)),
	})
	await manageJob(client, yash(), id, {
		operation: "backup",
		on: false,
		revision: shown,
	})
	expect((await stored(id)).backups).toBeUndefined()
})
