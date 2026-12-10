/**
 * Scheduled tasks shared to their channel (#106): who may do what with them, and the runner
 * failover around each run. The sharing rules themselves live in channel-sharing.ts; the job list
 * in scheduler.ts.
 */
import type { BotConfig } from "../config"
import { usagePause } from "../agent/errors"
import { agentFor, preferences } from "../preferences"
import {
	cronProblem,
	describeWhen,
	editJob,
	validTimezone,
	zonedToUtc,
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
	approve,
	approves,
	canMaintain,
	failoverText,
	mayReach,
	memberCheck,
	membership,
	newInstructions,
	nextRunner,
	notifyMaintainers,
	partialText,
	revisionOf,
	runnerOf,
	runnerPool,
	sameSchedule,
	staleView,
	stillShared,
	toAsk,
	withApproval,
	type RunnerCheck,
} from "./channel-sharing"
import { ShareChanged } from "./channel-share-card"
import { askApproval, askRunner } from "./revision-card"

/** What a schedule does, for binding a confirmation card to the version it showed. */
export const jobRevision = (job: Job) =>
	revisionOf(job, [
		"name",
		"task",
		"cron",
		"at",
		"timezone",
		"post",
		"channel",
		"threadTs",
	])

/** What sharing this schedule means, as the confirmation card states it. */
export const jobShareSummary = (job: Job) =>
	[
		`*${job.name}* (${describeWhen(job)}), posting in <#${job.channel}>${job.post === "thread" ? " (in the thread it was set up in)" : ""}.`,
		`*Who:* everyone in <#${job.channel}>, now and as people join, can see it and its run history and pause or resume it. You, and co-maintainers you name, can change or remove it; people who leave lose access.`,
		`*Runs as:* you, on your own plan. Teammates can opt in as backup runners; if you hit a usage or sign-in limit or leave the channel, it moves to the next backup and you're told privately. Anyone in the channel can take over as runner.`,
	].join("\n")

/** The shared schedule already in this job's channel doing the same thing, if any. */
const twinOf = (job: Job, all: Job[]) =>
	all.find(
		other =>
			other.shared &&
			other.id !== job.id &&
			other.teamId === job.teamId &&
			sameSchedule(other, job),
	)
const twinError = (twin: Job) =>
	new SlackToolError(
		`<#${twin.channel}> already has a shared scheduled task for this: "${twin.name}" (${twin.id}), set up by <@${twin.userId}>. Suggest using it instead: opt in as its backup runner, take over as runner, or ask <@${twin.userId}> to make them a co-maintainer.`,
		409,
	)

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

/**
 * The job this person may act on: their own personal one, or a shared one in a channel they're in
 * now. Membership comes first for shared ones, so an owner who left loses it like anyone else.
 */
async function reachable(
	client: SlackClient,
	person: Person,
	id: string,
): Promise<Job> {
	const job = (await teamJobs(person.teamId)).find(job => job.id === id)
	if (job && (await mayReach(job, person, membership(client, person))))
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
	const twin = twinOf(job, await teamJobs(person.teamId))
	if (twin) throw twinError(twin)
	return structuredClone(job)
}

/**
 * Shares the job once they approved it on the confirmation card, if it's still the version the
 * card showed (`revision`). Uniqueness is checked again in the same write that shares it, so two
 * approvals at once can't both publish the same schedule.
 */
export async function shareJob(
	client: SlackClient,
	person: Person,
	id: string,
	revision?: string,
) {
	await jobShareable(client, person, id)
	return edit(
		id,
		job =>
			job.userId === person.userId
				? null
				: `Only <@${job.userId}> can share it.`,
		(job, all) => {
			if (revision !== undefined && jobRevision(job) !== revision)
				throw new ShareChanged(jobShareSummary(job), jobRevision(job))
			if (job.shared)
				throw new SlackToolError(
					`It's already shared in <#${job.channel}>.`,
					409,
				)
			const twin = twinOf(job, all)
			if (twin) throw twinError(twin)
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
		job => job.userId === person.userId && !job.shared,
	)
	jobs.push(...(await visibleSharedJobs(client, person)))
	return jobs.map(listed).join("\n")
}

/** Shared ones run on the runner's account: new task text from anyone else waits for their OK. */
const heldTask = (job: Job, userId: string, task: string | undefined) =>
	job.shared &&
	task !== undefined &&
	task !== job.task &&
	runnerOf(job) !== userId

/**
 * The card in revision-card.ts: the runner approves or denies a held change to the task text, or
 * someone who could run it approves or denies the task it runs now.
 */
export async function decideJobRevision(
	client: SlackClient,
	person: Person,
	id: string,
	revisionId: string,
	approved: boolean,
): Promise<string> {
	await reachable(client, person, id)
	const sharedOnly = (stored: Job) => stillShared(stored, person.userId, true)
	// Someone who could run it approving (or not) what it runs now.
	const current = await edit(id, sharedOnly, stored => {
		if (
			stored.pending?.id === revisionId ||
			stored.approval?.id !== revisionId
		)
			return null
		if (!runnerPool(stored).includes(person.userId))
			throw new SlackToolError(
				"Only its owner and backup runners approve what it runs on their account.",
				403,
			)
		if (approved) {
			approve(stored, person.userId)
			// A one-off held for want of a runner gets another try now.
			if (stored.waitUntil) stored.waitUntil = new Date().toISOString()
		}
		return structuredClone(stored)
	})
	if (current)
		return approved
			? `:white_check_mark: Approved; "${current.name}" can run as you when it's your turn.`
			: `:no_entry_sign: Denied; "${current.name}" won't run as you with this task.`
	const result = await edit(id, sharedOnly, stored => {
		const revision = stored.pending
		if (!revision || revision.id !== revisionId)
			throw new SlackToolError(
				"That change isn't waiting any more: it was approved, denied or replaced by a newer one.",
				409,
			)
		if (runnerOf(stored) !== person.userId)
			throw new SlackToolError(
				`Only its runner, <@${runnerOf(stored)}>, can approve it: it runs on their account. Ask <@${revision.by}> to send the change again so they're asked.`,
				403,
			)
		delete stored.pending
		if (approved) {
			if (
				typeof revision.changes.task === "string" &&
				revision.changes.task !== stored.task
			)
				newInstructions(stored, revision.by, [person.userId])
			if (typeof revision.changes.task === "string")
				stored.task = revision.changes.task
			if (typeof revision.changes.name === "string")
				stored.name = revision.changes.name
		}
		return { revision, saved: structuredClone(stored) }
	})
	const verdict = approved ? "approved" : "denied"
	if (result.revision.by !== person.userId)
		await client.chat
			.postMessage({
				channel: result.revision.by,
				text: `<@${person.userId}> ${verdict} your change to shared scheduled task "${result.saved.name}" in <#${result.saved.channel}>${approved ? "; it runs the new task from now on" : "; it keeps its current task"}.`,
			})
			.catch(() => {})
	return approved
		? `:white_check_mark: Approved; "${result.saved.name}" runs the new task from now on.`
		: `:no_entry_sign: Denied; "${result.saved.name}" keeps its current task.`
}

/** A validated new --at or --cron for `update` (the same rules as `schedule add`), or null. */
function newTime(
	input: Record<string, unknown>,
	current: string,
): Pick<Job, "cron" | "at" | "timezone"> | null {
	const cron = typeof input.cron === "string" ? input.cron.trim() : ""
	const at = typeof input.at === "string" ? input.at.trim() : ""
	if (!cron && !at) return null
	if (cron && at)
		throw new SlackToolError(
			"Give one of --cron (recurring) or --at (once), not both.",
		)
	const timezone =
		typeof input.timezone === "string" && validTimezone(input.timezone)
			? input.timezone
			: current
	if (cron) {
		const problem = cronProblem(cron)
		if (problem) throw new SlackToolError(`Bad cron: ${problem}.`)
		return { cron: cron.split(/\s+/).join(" "), timezone }
	}
	const when = zonedToUtc(at, timezone)
	if (!when)
		throw new SlackToolError(
			'Give --at as "YYYY-MM-DD HH:MM" in the person\'s time zone.',
		)
	if (when.getTime() < Date.now() - 60_000)
		throw new SlackToolError(`That time is in the past (${timezone}).`)
	return { at: when.toISOString(), timezone }
}

/**
 * pause | resume | remove | update | history | maintainers | backup | takeover | unshare, on their own job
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
	// Rechecked in the write: a member's control stops working once the owner unshares it.
	const sharedOnly = (stored: Job) => stillShared(stored, person.userId, true)
	switch (operation) {
		case "pause":
		case "resume":
			await edit(
				id,
				stored => stillShared(stored, person.userId),
				stored => {
					if (operation === "pause") stored.paused = true
					else delete stored.paused
				},
			)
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
		case "update": {
			const task =
				typeof input.task === "string" ? input.task.trim() : undefined
			const name =
				typeof input.name === "string" ? input.name.trim() : undefined
			const when = newTime(input, job.timezone)
			if (task === undefined && name === undefined && !when)
				throw new SlackToolError(
					"Give a new task, name, time or a mix.",
				)
			if (task === "" || (task?.length ?? 0) > 4000 || name === "")
				throw new SlackToolError(
					"The task needs 1–4000 characters and the name can't be empty.",
				)
			const result = await edit(id, maintainer, stored => {
				// When it runs isn't what it does: a new time applies at once, without the runner's OK.
				if (when) {
					delete stored.cron
					delete stored.at
					delete stored.waitUntil
					delete stored.failures
					if (when.at) delete stored.lastRun
					Object.assign(stored, when)
				}
				if (heldTask(stored, person.userId, task)) {
					stored.pending = {
						id: crypto.randomUUID(),
						by: person.userId,
						runner: runnerOf(stored),
						changes: { task, ...(name ? { name } : {}) },
						at: new Date().toISOString(),
					}
					return { held: true, saved: structuredClone(stored) }
				}
				// The runner's own new task: theirs alone until someone else approves it.
				if (stored.shared && task !== undefined && task !== stored.task)
					newInstructions(stored, person.userId)
				if (task !== undefined) stored.task = task
				if (name) stored.name = name
				return { held: false, saved: structuredClone(stored) }
			})
			if (!result.held) return `Updated ${id}.`
			await askRunner(
				client,
				"schedule",
				result.saved,
				result.saved.pending!,
				task!,
			)
			return `The new task waits for <@${runnerOf(result.saved)}>, who runs it on their account: they got a private card to approve it. Until then it keeps running its current task.`
		}
		case "history":
			return job.runs?.length
				? job.runs
						.map(
							run =>
								`${run.at.slice(0, 16).replace("T", " ")} UTC  ${run.outcome}  as <@${run.runner}>`,
						)
						.join("\n")
				: "No runs recorded yet."
		case "unshare": {
			const by = await edit(
				id,
				stored =>
					stored.userId === person.userId
						? null
						: `Only <@${stored.userId}> can stop sharing it.`,
				stored => {
					// Personal again, it runs as its owner: never a task they didn't approve.
					const review = !approves(stored, stored.userId)
						? stored.approval?.by
						: undefined
					if (review) stored.paused = true
					for (const key of [
						"shared",
						"maintainers",
						"backups",
						"runner",
						"stalled",
						"pending",
						"approval",
						"runs",
					] as const)
						delete stored[key]
					return review
				},
			)
			return by
				? `${id} is personal again, and paused: its task was written by <@${by}> and you haven't approved it, so it won't run on your account until you check it and resume it.`
				: `${id} is personal again and runs as its owner.`
		}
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
	// Consent from a page that showed an older version isn't consent to this one.
	const shown = (stored: Job) =>
		sharedOnly(stored) ?? staleView(jobRevision(stored), input.revision)
	if (operation === "backup") {
		const on = input.on !== false
		await edit(id, on ? shown : sharedOnly, stored => {
			// A one-off held for want of a runner gets another try now.
			if (on && stored.waitUntil)
				stored.waitUntil = new Date().toISOString()
			// Opting in to run it is their OK for the task it runs now.
			if (on && person.userId !== stored.userId) {
				stored.backups = [
					...new Set([...(stored.backups ?? []), person.userId]),
				]
				approve(stored, person.userId)
			} else if (!on) {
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
		const { before, saved } = await edit(id, shown, stored => {
			const before = runnerOf(stored)
			stored.runner =
				person.userId === stored.userId ? undefined : person.userId
			delete stored.stalled
			// Taking over is their OK for the task it runs now.
			approve(stored, person.userId)
			if (stored.waitUntil) stored.waitUntil = new Date().toISOString()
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
		"Use pause, resume, update, remove, history, maintainers, backup, takeover, unshare or share.",
	)
}

/**
 * Wraps the scheduled-task runner: a shared task runs as its runner, and when they can't (a usage
 * or sign-in pause, not allowed, left the channel) it hands over to the next eligible backup and
 * runs as them, telling the owner and co-maintainers once. With nobody eligible it's "held" (the
 * scheduler keeps a one-off for later). A run that stopped part way after it may have done something outside
 * ("partial") isn't replayed as anyone else. Personal tasks run unchanged.
 */
export function sharedScheduleRunner(
	client: SlackClient,
	base: {
		run: (job: Job) => Promise<RunOutcome>
		missed: (job: Job) => Promise<void>
	},
	check: RunnerCheck,
) {
	const latest = async (job: Job) => {
		const found = (await teamJobs(job.teamId)).find(
			stored => stored.id === job.id,
		)
		return found && structuredClone(found)
	}
	/** Who last actually ran each job, for its history (a take-over during the run doesn't change it). */
	const ran = new Map<string, string>()
	/**
	 * Moves it off `from`, never onto someone who hasn't approved the task it runs now (they get a
	 * card instead, once); the stored job afterwards, or undefined when it's gone.
	 */
	const failover = async (
		job: Job,
		from: string,
		reason: string,
		unapproved: Set<string>,
	) => {
		// Eligibility is checked outside the write; if the pick withdrew meanwhile, decide again.
		for (let attempt = 0; attempt < 3; attempt++) {
			const current = await latest(job)
			if (!current) return undefined
			const to = current.shared
				? await nextRunner(
						current,
						from,
						withApproval(current, check, true, unapproved),
					)
				: null
			const { outcome, saved, ask } = await editJob(job.id, stored => {
				if (!stored)
					return {
						outcome: null,
						saved: undefined,
						ask: [] as string[],
					}
				const outcome = applyFailover(stored, from, to)
				return {
					outcome,
					ask:
						stored.shared &&
						outcome !== "moved" &&
						outcome !== "stale"
							? toAsk(stored, unapproved)
							: [],
					saved: structuredClone(stored),
				}
			})
			if (outcome === "stale") continue
			if (saved?.approval)
				for (const userId of ask)
					await askApproval(
						client,
						"schedule",
						saved,
						saved.approval,
						userId,
						saved.task,
					)
			console.info(
				`[scheduler] ${job.id} runner ${from} ${reason}; ${!saved?.shared ? "not shared any more" : to ? `failover to ${to}` : "no backup"}`,
			)
			if ((outcome === "moved" || outcome === "stalled") && saved)
				await notifyMaintainers(
					client,
					saved,
					failoverText(
						"scheduled task",
						saved,
						from,
						reason,
						outcome,
						ask,
					),
				)
			return saved
		}
		return latest(job)
	}
	const run = async (job: Job): Promise<RunOutcome> => {
		if (!job.shared) return base.run(job)
		// Each pass either runs or moves to a different runner; the pool bounds it.
		for (let pass = 0; pass <= (job.backups?.length ?? 0) + 2; pass++) {
			const current = await latest(job)
			if (!current) return "failed"
			// Unshared meanwhile: it's personal again and runs as its owner (unless that paused it).
			if (!current.shared)
				return current.paused ? "held" : base.run(current)
			const runner = runnerOf(current)
			// It runs only on the account of someone who approved the task it runs now.
			const unapproved = new Set<string>()
			let reason = await withApproval(
				current,
				check,
				true,
				unapproved,
			)({ teamId: current.teamId, userId: runner }, current.channel)
			if (!reason) {
				// It may have changed while they were checked: run only what's stored, as who's stored.
				const now = await latest(job)
				if (!now) return "failed"
				if (
					!now.shared ||
					runnerOf(now) !== runner ||
					!approves(now, runner)
				)
					continue
				ran.set(job.id, runner)
				const outcome = await base.run({ ...now, runner })
				if (outcome === "partial") {
					await notifyMaintainers(
						client,
						now,
						partialText("scheduled task", now, runner),
					)
					return "partial"
				}
				if (outcome !== "paused") {
					if (outcome === "done" && now.stalled)
						await editJob(
							now.id,
							stored => void (stored && delete stored.stalled),
						)
					return outcome
				}
				reason = "is paused on a usage or sign-in limit"
			}
			const saved = await failover(current, runner, reason, unapproved)
			if (!saved) return "failed"
			if (saved.shared && runnerOf(saved) === runner) return "held"
		}
		return "held"
	}
	return {
		run,
		missed: base.missed,
		/** Who actually ran this job's last run (read once, when it's settled). */
		ranAs: (id: string) => {
			const runner = ran.get(id)
			ran.delete(id)
			return runner
		},
	}
}
