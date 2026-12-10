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
	/**
	 * New instructions someone other than the runner asked for: they'd run on the runner's account,
	 * so they wait for the runner's OK on a private card, and the current ones keep running.
	 */
	pending?: Revision
}
/** A held change to what a shared item runs. */
export type Revision = {
	id: string
	/** Who asked for it. */
	by: string
	/** The runner who was asked; only the runner at the time of approval can approve. */
	runner: string
	/** The fields to change, as given. */
	changes: Record<string, unknown>
	at: string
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

/** Who may act on an item: a shared one only through channel membership (owners who leave lose it too); a personal one only its owner. */
export async function mayReach(
	item: Sharing & { userId: string; channel: string },
	person: Person,
	member: (channel: string) => Promise<boolean>,
): Promise<boolean> {
	return item.shared ? member(item.channel) : item.userId === person.userId
}

type Schedule = {
	channel: string
	cron?: string
	at?: string
	timezone?: string
	post: string
	threadTs?: string
}
/** Canonical zone name, so aliases ("Asia/Calcutta", "Asia/Kolkata") compare equal where the runtime knows them. */
function zone(timezone = "UTC") {
	try {
		return new Intl.DateTimeFormat("en-US", {
			timeZone: timezone,
		}).resolvedOptions().timeZone
	} catch {
		return timezone
	}
}
/**
 * Two schedules that would post the same thing in the same place at the same times: a cron in a
 * different time zone, or a post into a different thread, is a different schedule.
 */
export function sameSchedule(a: Schedule, b: Schedule): boolean {
	const when = (job: Schedule) =>
		job.cron
			? `cron ${job.cron.trim().split(/\s+/).join(" ")} ${zone(job.timezone)}`
			: `at ${new Date(job.at ?? "").getTime()}`
	const where = (job: Schedule) =>
		`${job.channel} ${job.post}${job.post === "thread" ? ` ${job.threadTs ?? ""}` : ""}`
	return where(a) === where(b) && when(a) === when(b)
}

/** A short hash of the fields that say what an item does, so a card can tell it's been changed since. */
export function revisionOf(item: object, keys: readonly string[]): string {
	const fields = item as Record<string, unknown>
	return Bun.hash(
		JSON.stringify(keys.map(key => [key, fields[key] ?? null])),
	).toString(36)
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

/**
 * Applies a failover decided by `nextRunner` to the stored item, inside the same serialized write
 * that saves it, so it rechecks what may have changed while eligibility was being checked. What to
 * tell maintainers, if anything; "stale" when `to` withdrew meanwhile (decide again).
 */
export function applyFailover(
	item: Shareable,
	from: string,
	to: string | null,
): "moved" | "stalled" | "stale" | null {
	// Unshared meanwhile: it's personal and runs as its owner, never as a backup.
	if (!item.shared) return null
	// Someone else already moved it (another delivery, or a take-over): nothing more to say.
	if (runnerOf(item) !== from) return null
	// The chosen backup withdrew (or was the owner's pool changing) while they were being checked.
	if (to && !runnerPool(item).includes(to)) return "stale"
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

export function partialText(
	kind: "automation" | "scheduled task",
	item: Shareable,
	runner: string,
): string {
	return `:warning: Shared ${kind} "${item.name}" in <#${item.channel}> stopped part way while running as <@${runner}>: they hit a usage or sign-in limit after it had already done something outside the conversation. It wasn't re-run as a backup, so nothing happens twice; check what it did before running it again.`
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
