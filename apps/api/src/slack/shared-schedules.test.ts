import { beforeEach, expect, mock, test } from "bun:test"
import { addJob, teamJobs, type Job, type RunOutcome } from "../scheduler"
import type { SlackClient } from "./api"
import {
	jobShareable,
	listForPerson,
	manageJob,
	shareJob,
	sharedScheduleRunner,
	visibleSharedJobs,
} from "./shared-schedules"

const postMessage = mock(async (_args: unknown) => ({ ok: true }))
let channelMembers: string[] = []
const client = {
	chat: { postMessage },
	conversations: {
		info: async () => ({ channel: { id: "C_PIPE", is_member: true } }),
		members: async () => ({ members: channelMembers }),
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
	expect(await runner.run(await stored(id))).toBe("paused")
	expect(await runner.run(await stored(id))).toBe("paused")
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
