/**
 * Turns in progress, on disk, so a restart can pick up what it cut off (idea from Hermes Agent's
 * gateway). An entry is written when a turn starts, gets its reply message once posted, and is
 * removed when the turn ends, however it ends.
 */
import { paths } from "./config"
import { readJson, writeJsonPrivate } from "./files"
import { sessionKey } from "./sessions"
import type { Trigger } from "./slack/context"

export type Inflight = {
	trigger: Trigger
	startedAt: number
	/** The reply message, once posted; `streaming` says whether it's a Slack stream. */
	reply?: { ts: string; streaming: boolean }
	/** Its to-do list message, if it wrote one. */
	list?: string
	/** Set once it's this session's running turn (queued ones wait for it). */
	running?: boolean
	/** What it already changed outside the conversation: a restart won't start it over. */
	actions?: string[]
	/** Explicit one-time retries are never started again during restart recovery. */
	retryOnRestart?: false
}

const file = `${paths.dataDir}/inflight.json`
let entries: Record<string, Inflight> | null = null
let chain: Promise<unknown> = Promise.resolve()

/** Applies a change and saves, one at a time so concurrent turns don't lose each other's writes. */
function change(apply: (all: Record<string, Inflight>) => void): Promise<void> {
	const next = chain.then(async () => {
		entries ??= (await readJson<Record<string, Inflight>>(file)) ?? {}
		apply(entries)
		await writeJsonPrivate(file, entries)
	})
	chain = next.catch(error =>
		console.error("[inflight] couldn't save:", error),
	)
	return next
}

export const markStarted = (
	key: string,
	trigger: Trigger,
	retryOnRestart?: false,
) =>
	change(
		all =>
			void (all[key] = {
				trigger,
				startedAt: Date.now(),
				retryOnRestart,
			}),
	)

export const markReply = (
	key: string,
	{ ts, streaming, list }: { ts: string; streaming: boolean; list?: boolean },
) =>
	change(all => {
		const entry = all[key]
		if (!entry) return
		if (list) entry.list = ts
		else entry.reply = { ts, streaming }
	})

export const markRunning = (key: string) =>
	change(all => void (all[key] && (all[key].running = true)))

/** Notes what the running turn of this session (channel:thread:user) just did outside it. */
export const markAction = (session: string, action: string) =>
	change(all => {
		for (const entry of Object.values(all)) {
			const { channel, threadTs, ts, userId } = entry.trigger
			if (
				entry.running &&
				sessionKey(channel, threadTs ?? ts, userId) === session
			)
				(entry.actions ??= []).push(action)
		}
	})

export const markDone = (key: string) => change(all => void delete all[key])

/** Retry only when this turn is tracked and has recorded no writes outside the conversation. */
export async function recordedNoActions(key: string): Promise<boolean> {
	await chain
	const entry = entries?.[key]
	return Boolean(entry?.running && !entry.actions?.length)
}

/** Every turn a previous process left unfinished; clears the record. */
export async function takeInterrupted(): Promise<Inflight[]> {
	let taken: Inflight[] = []
	await change(all => {
		taken = Object.values(all)
		for (const key of Object.keys(all)) delete all[key]
	})
	return taken
}

/**
 * What scheduled runs and automation tasks running now did outside, by session. They aren't
 * resumed after a restart, so this lives in memory: it only tells a run that hit a usage limit
 * part way whether starting it again (as someone else) could repeat something.
 */
const scheduledRuns = new Map<string, Set<string[]>>()

/** Starts recording a scheduled run's outside actions; `stop` when the run ends. */
export function watchScheduled(session: string) {
	const actions: string[] = []
	const watching = scheduledRuns.get(session) ?? new Set<string[]>()
	watching.add(actions)
	scheduledRuns.set(session, watching)
	return {
		actions,
		stop: () => {
			watching.delete(actions)
			if (!watching.size) scheduledRuns.delete(session)
		},
	}
}

/** Notes what a scheduled run in this session (channel:thread:runner) just did outside it. */
export function markScheduledAction(session: string, action: string) {
	// Two runs sharing a session can't be told apart: both count it, which errs on not repeating.
	for (const actions of scheduledRuns.get(session) ?? []) actions.push(action)
}
