/**
 * Shared channel automations and schedules (#106): one rule or schedule per channel that every
 * member can see, pause and resume, that its owner and named co-maintainers can change, and that
 * runs as one person (the runner: the owner unless someone took over) on their own agent, plan and
 * container. Members can opt in as backup runners; when the runner hits a usage or sign-in pause,
 * can't use laddu, or leaves the channel, it fails over to the next eligible one and tells the
 * owner and co-maintainers once, privately. Missing fields mean personal, so nothing migrates.
 */
import { requireMember, type Person, type SlackClient } from "./api"

/** The sharing fields a rule (automations.ts) or a job (scheduler.ts) carries. */
export type Sharing = {
	/** Shared to its channel; missing means personal. */
	shared?: boolean
	/** Named co-maintainers: they can change and remove it, like the owner. */
	maintainers?: string[]
	/** Members who opted in to run it when the runner can't, in the order they opted in. */
	backups?: string[]
	/** Who it runs as now; missing means the owner. */
	runner?: string
	/** The runner it's stuck on with no backup available, so that's only reported once. */
	stalled?: string
}
type Shareable = Sharing & {
	teamId: string
	userId: string
	channel: string
	name: string
}

export const runnerOf = (item: Sharing & { userId: string }) =>
	item.runner ?? item.userId

/** Owner or co-maintainer (membership is checked separately, at the time they act). */
export const canMaintain = (
	item: Sharing & { userId: string },
	userId: string,
) => item.userId === userId || !!item.maintainers?.includes(userId)

/** Who may run it, in failover order: the owner, then backups in the order they opted in. */
export const runnerPool = (item: Sharing & { userId: string }) => [
	...new Set([item.userId, ...(item.backups ?? [])]),
]

/** Two schedules that would post the same thing in the same place at the same times. */
export function sameSchedule(
	a: { channel: string; cron?: string; at?: string; post: string },
	b: { channel: string; cron?: string; at?: string; post: string },
): boolean {
	const when = (job: { cron?: string; at?: string }) =>
		job.cron
			? `cron ${job.cron.trim().split(/\s+/).join(" ")}`
			: `at ${job.at}`
	return a.channel === b.channel && a.post === b.post && when(a) === when(b)
}

/**
 * Why this person can't run a shared item in this channel right now, or null when they can.
 * Checked before every delivery, so a runner who left or hit a limit is skipped.
 */
export type RunnerCheck = (
	person: Person,
	channel: string,
) => Promise<string | null>

/** Membership and the allow-list only: the default, and what tests use. */
export function memberCheck(
	client: SlackClient,
	allowed?: (userId: string) => boolean,
): RunnerCheck {
	return async (person, channel) => {
		if (allowed && !allowed(person.userId))
			return "can't use laddu any more"
		try {
			await requireMember(client, person, channel)
			return null
		} catch {
			return "isn't in the channel any more"
		}
	}
}

/** The next eligible runner after `from` (wrapping round the pool), or null when there's none. */
export async function nextRunner(
	item: Shareable,
	from: string,
	check: RunnerCheck,
): Promise<string | null> {
	const pool = runnerPool(item)
	const start = pool.indexOf(from)
	for (let step = 1; step <= pool.length; step++) {
		const candidate = pool[(start + step) % pool.length]!
		if (candidate === from) continue
		if (
			!(await check(
				{ teamId: item.teamId, userId: candidate },
				item.channel,
			))
		)
			return candidate
	}
	return null
}

/** Applies a failover decided by `nextRunner` to the stored item; what to tell maintainers, if anything. */
export function applyFailover(
	item: Shareable,
	from: string,
	to: string | null,
): "moved" | "stalled" | null {
	// Someone else already moved it (another delivery, or a take-over): nothing more to say.
	if (runnerOf(item) !== from) return null
	if (to) {
		item.runner = to === item.userId ? undefined : to
		delete item.stalled
		return "moved"
	}
	if (item.stalled === from) return null
	item.stalled = from
	return "stalled"
}

/** Tells the owner and co-maintainers, by DM (never in the channel). */
export async function notifyMaintainers(
	client: SlackClient,
	item: Shareable,
	text: string,
	except?: string,
) {
	for (const userId of new Set([item.userId, ...(item.maintainers ?? [])])) {
		if (userId === except) continue
		await client.chat
			.postMessage({ channel: userId, text })
			.catch(error =>
				console.warn(`[sharing] couldn't tell ${userId}`, error),
			)
	}
}

export function failoverText(
	kind: "automation" | "scheduled task",
	item: Shareable,
	from: string,
	reason: string,
	outcome: "moved" | "stalled",
): string {
	return outcome === "moved"
		? `:arrows_counterclockwise: Shared ${kind} "${item.name}" in <#${item.channel}> now runs as <@${runnerOf(item)}>, because <@${from}> ${reason}. Anyone in the channel can take over as runner from laddu's Home tab.`
		: `:double_vertical_bar: Shared ${kind} "${item.name}" in <#${item.channel}> is on hold: <@${from}> ${reason} and no backup runner can take over. Someone in the channel can opt in as a backup or take over as runner from laddu's Home tab.`
}

/** Members of a channel the person is in, memoised for one page or listing. */
export function membership(client: SlackClient, person: Person) {
	const seen = new Map<string, Promise<boolean>>()
	return (channel: string) => {
		if (!seen.has(channel))
			seen.set(
				channel,
				requireMember(client, person, channel).then(
					() => true,
					() => false,
				),
			)
		return seen.get(channel)!
	}
}
