/**
 * Scheduled tasks shared to their channel (#106): who may do what with them, and the runner
 * failover around each run. The sharing rules themselves live in channel-sharing.ts; the job list
 * in scheduler.ts.
 */
import type { BotConfig } from "../config"
import { usagePause } from "../agent/errors"
import { agentFor, preferences } from "../preferences"
import {
	describeWhen,
	editJob,
	removeJob,
	teamJobs,
	type Job,
	type RunOutcome,
} from "../scheduler"
import {
	requireMember,
	SlackToolError,
	type Person,
	type SlackClient,
} from "./api"
import {
	applyFailover,
	canMaintain,
	failoverText,
	memberCheck,
	membership,
	nextRunner,
	notifyMaintainers,
	runnerOf,
	sameSchedule,
	type RunnerCheck,
} from "./channel-sharing"

/** Membership, the allow-list, and no usage or sign-in pause on the engine they use. */
export function runnerCheck(
	client: SlackClient,
	config: BotConfig,
	allowed?: (userId: string) => boolean,
): RunnerCheck {
	const member = memberCheck(client, allowed)
	return async (person, channel) => {
		const problem = await member(person, channel)
		if (problem) return problem
		const agent = agentFor(config, await preferences(person))
		return usagePause(person, agent)
			? "is paused on a usage or sign-in limit"
			: null
	}
}

/** Shared schedules in channels this person is in now (newcomers see them, leavers don't). */
export async function visibleSharedJobs(
	client: SlackClient,
	person: Person,
): Promise<Job[]> {
	const member = membership(client, person)
	const visible: Job[] = []
	for (const job of await teamJobs(person.teamId))
		if (job.shared && (await member(job.channel))) visible.push(job)
	return visible
}

/** The job this person may act on: their own, or a shared one in a channel they're in. */
async function reachable(
	client: SlackClient,
	person: Person,
	id: string,
): Promise<Job> {
	const job = (await teamJobs(person.teamId)).find(job => job.id === id)
	if (
		job &&
		(job.userId === person.userId ||
			(job.shared && (await membership(client, person)(job.channel))))
	)
		return job
	throw new SlackToolError(
		`No scheduled task ${id} of yours or shared in a channel you're in.`,
		404,
	)
}

/** Changes the stored job after `allowed` passes against it; throws when it's gone or refused. */
function edit<T>(
	id: string,
	allowed: (job: Job) => string | null,
	apply: (job: Job, all: Job[]) => T,
): Promise<T> {
	return editJob(id, (job, all) => {
		if (!job) throw new SlackToolError(`No scheduled task ${id}.`, 404)
		const problem = allowed(job)
		if (problem) throw new SlackToolError(problem, 403)
		return apply(job, all)
	})
}

const anyone = () => null

/** What sharing this job would do; throws when it can't be shared. */
export async function jobShareable(
	client: SlackClient,
	person: Person,
	id: string,
): Promise<Job> {
	const job = await reachable(client, person, id)
	if (job.userId !== person.userId)
		throw new SlackToolError(
			`Only <@${job.userId}> can share it; it's already shared.`,
			403,
		)
	if (job.shared)
		throw new SlackToolError(
			`It's already shared in <#${job.channel}>.`,
			409,
		)
	if (!/^[CG]/.test(job.channel) || job.post === "dm")
		throw new SlackToolError(
			"Only a task that posts in a channel (or a thread in one) can be shared to it; this one posts in a DM.",
			409,
		)
	await requireMember(client, person, job.channel)
	const twin = (await teamJobs(person.teamId)).find(
		other =>
			other.shared && other.id !== job.id && sameSchedule(other, job),
	)
	if (twin)
		throw new SlackToolError(
			`<#${twin.channel}> already has a shared scheduled task for this: "${twin.name}" (${twin.id}), set up by <@${twin.userId}>. Suggest using it instead: opt in as its backup runner, take over as runner, or ask <@${twin.userId}> to make them a co-maintainer.`,
			409,
		)
	return structuredClone(job)
}

/** Shares the job once they approved it on the confirmation card. */
export async function shareJob(
	client: SlackClient,
	person: Person,
	id: string,
) {
	await jobShareable(client, person, id)
	return edit(
		id,
		job =>
			job.userId === person.userId
				? null
				: `Only <@${job.userId}> can share it.`,
		job => {
			job.shared = true
			return structuredClone(job)
		},
	)
}

const listed = (job: Job) =>
	`${job.id}  ${job.name}${job.paused ? "  [paused]" : ""}  (${describeWhen(job)}; posts to ${job.post})${
		job.shared
			? `\n    shared in <#${job.channel}>; owner <@${job.userId}>; runs as <@${runnerOf(job)}>${job.backups?.length ? `; backups ${job.backups.map(id => `<@${id}>`).join(" ")}` : ""}${job.maintainers?.length ? `; co-maintainers ${job.maintainers.map(id => `<@${id}>`).join(" ")}` : ""}`
			: ""
	}\n    ${job.task}`

/** Their own jobs and the shared ones in channels they're in, as `schedule list` prints them. */
export async function listForPerson(client: SlackClient, person: Person) {
	const jobs = (await teamJobs(person.teamId)).filter(
		job => job.userId === person.userId,
	)
	for (const job of await visibleSharedJobs(client, person))
		if (job.userId !== person.userId) jobs.push(job)
	return jobs.map(listed).join("\n")
}

/**
 * pause | resume | remove | history | maintainers | backup | takeover | unshare, on their own job
 * or a shared one in a channel they're in. Returns what to tell them.
 */
export async function manageJob(
	client: SlackClient,
	person: Person,
	id: string,
	input: Record<string, unknown>,
	check: RunnerCheck = memberCheck(client),
): Promise<string> {
	const job = await reachable(client, person, id)
	const operation = String(input.operation)
	const maintainer = (stored: Job) =>
		canMaintain(stored, person.userId)
			? null
			: `Only <@${stored.userId}>${stored.maintainers?.length ? " and its co-maintainers" : ""} can change this shared scheduled task. Anyone in <#${stored.channel}> can pause or resume it, opt in as a backup runner or take over as its runner.`
	switch (operation) {
		case "pause":
		case "resume":
			await edit(id, anyone, stored => {
				if (operation === "pause") stored.paused = true
				else delete stored.paused
			})
			return `${operation === "pause" ? "Paused" : "Resumed"} ${id}.`
		case "remove":
			if (job.userId === person.userId)
				return (await removeJob(person.teamId, person.userId, id))
					? `Removed ${id}.`
					: `No task ${id}.`
			await edit(id, maintainer, (stored, all) => {
				all.splice(all.indexOf(stored), 1)
			})
			return `Removed ${id}.`
		case "history":
			return job.runs?.length
				? job.runs
						.map(
							run =>
								`${run.at.slice(0, 16).replace("T", " ")} UTC  ${run.outcome}  as <@${run.runner}>`,
						)
						.join("\n")
				: "No runs recorded yet."
		case "unshare":
			await edit(
				id,
				stored =>
					stored.userId === person.userId
						? null
						: `Only <@${stored.userId}> can stop sharing it.`,
				stored => {
					for (const key of [
						"shared",
						"maintainers",
						"backups",
						"runner",
						"stalled",
						"runs",
					] as const)
						delete stored[key]
				},
			)
			return `${id} is personal again and runs as its owner.`
	}
	if (!job.shared)
		throw new SlackToolError(
			"Share it to its channel first: co-maintainers and backup runners are for shared scheduled tasks.",
			409,
		)
	if (operation === "maintainers") {
		const ids = (key: "add" | "remove") => {
			const given = input[key] ?? []
			if (
				!Array.isArray(given) ||
				!given.every(
					user =>
						typeof user === "string" &&
						/^[UW][A-Z0-9_]+$/.test(user),
				)
			)
				throw new SlackToolError(
					`${key} must be a list of Slack user IDs.`,
				)
			return given as string[]
		}
		const add = ids("add")
		const remove = ids("remove")
		for (const userId of add)
			if (
				!(await membership(client, { teamId: person.teamId, userId })(
					job.channel,
				))
			)
				throw new SlackToolError(
					`<@${userId}> isn't in <#${job.channel}>; co-maintainers must be channel members.`,
					409,
				)
		const saved = await edit(id, maintainer, stored => {
			stored.maintainers = [
				...new Set([...(stored.maintainers ?? []), ...add]),
			].filter(user => !remove.includes(user) && user !== stored.userId)
			if (!stored.maintainers.length) delete stored.maintainers
			return structuredClone(stored)
		})
		return `Co-maintainers of ${id}: ${saved.maintainers?.map(user => `<@${user}>`).join(" ") || "none"}.`
	}
	if (operation === "backup") {
		const on = input.on !== false
		await edit(id, anyone, stored => {
			if (on && person.userId !== stored.userId)
				stored.backups = [
					...new Set([...(stored.backups ?? []), person.userId]),
				]
			else if (!on) {
				stored.backups = stored.backups?.filter(
					user => user !== person.userId,
				)
				if (!stored.backups?.length) delete stored.backups
			}
		})
		return on
			? `<@${person.userId}> is now a backup runner of ${id}.`
			: `<@${person.userId}> is no longer a backup runner of ${id}.`
	}
	if (operation === "takeover") {
		const problem = await check(person, job.channel)
		if (problem)
			throw new SlackToolError(
				`You can't run it right now: you ${problem.replace(/^is /, "are ")}.`,
				409,
			)
		const { before, saved } = await edit(id, anyone, stored => {
			const before = runnerOf(stored)
			stored.runner =
				person.userId === stored.userId ? undefined : person.userId
			delete stored.stalled
			return { before, saved: structuredClone(stored) }
		})
		if (before !== person.userId)
			await notifyMaintainers(
				client,
				saved,
				`:arrows_counterclockwise: <@${person.userId}> took over as runner of shared scheduled task "${saved.name}" in <#${saved.channel}> (it ran as <@${before}>).`,
				person.userId,
			)
		return `${id} now runs as <@${person.userId}>.`
	}
	throw new SlackToolError(
		"Use pause, resume, remove, history, maintainers, backup, takeover, unshare or share.",
	)
}

/**
 * Wraps the scheduled-task runner: a shared task runs as its runner, and when they can't (a usage
 * or sign-in pause, not allowed, left the channel) it hands over to the next eligible backup and
 * runs as them, telling the owner and co-maintainers once. Personal tasks run unchanged.
 */
export function sharedScheduleRunner(
	client: SlackClient,
	base: {
		run: (job: Job) => Promise<RunOutcome>
		missed: (job: Job) => Promise<void>
	},
	check: RunnerCheck,
) {
	const failover = async (job: Job, from: string, reason: string) => {
		const to = await nextRunner(job, from, check)
		const { outcome, saved } = await editJob(job.id, stored => {
			if (!stored) return { outcome: null, saved: null }
			return {
				outcome: applyFailover(stored, from, to),
				saved: structuredClone(stored),
			}
		})
		console.info(
			`[scheduler] ${job.id} runner ${from} ${reason}; ${to ? `failover to ${to}` : "no backup"}`,
		)
		if (outcome && saved)
			await notifyMaintainers(
				client,
				saved,
				failoverText("scheduled task", saved, from, reason, outcome),
			)
		return saved && runnerOf(saved) !== from ? saved : null
	}
	const run = async (job: Job): Promise<RunOutcome> => {
		if (!job.shared) return base.run(job)
		let current: Job = job
		// Each pass either runs or moves to a different runner; the pool bounds it.
		for (let pass = 0; pass <= (job.backups?.length ?? 0) + 1; pass++) {
			const runner = runnerOf(current)
			let reason = await check(
				{ teamId: current.teamId, userId: runner },
				current.channel,
			)
			if (!reason) {
				const outcome = await base.run({ ...current, runner })
				if (outcome !== "paused") {
					if (outcome === "done" && current.stalled)
						await editJob(
							current.id,
							stored => void (stored && delete stored.stalled),
						)
					return outcome
				}
				reason = "is paused on a usage or sign-in limit"
			}
			const next = await failover(current, runner, reason)
			if (!next) return "paused"
			current = next
		}
		return "paused"
	}
	return { run, missed: base.missed }
}
