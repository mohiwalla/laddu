/**
 * What people share, as files. Each share's content is kept on the host per version
 * (`.data/shares/content/<item>/<version>/`), and each person's accepted items are laid out in
 * their own folder (`.data/shares/people/<team>-<user>/`), mounted read-only into their container
 * at /opt/laddu/shared (containers.ts). Writing there needs no running container, the agent can't
 * change what it was given, and removing a folder takes it away from the container at once.
 *
 *   /opt/laddu/shared/index.json                      what's there, for `share list` and the wrappers
 *   /opt/laddu/shared/skills/<share>/<name>/…         a shared skill; <share>: everyone-<publisher>,
 *                                                     channel-<id>-<publisher> or person-<publisher>,
 *                                                     one folder per share, so a #team share and an
 *                                                     Everyone share (or two people's shares of one
 *                                                     name in a channel) never land on one path
 *   /opt/laddu/shared/keys/<share>/<version>/<NAME>             a shared key's value (never bundled with a skill)
 */
import { paths } from "../config"
import { writePrivate } from "../files"
import type { Active, SharedItem, SkillChanges } from "../shares"
import { qualifiedName, qualifiedNames, scopeLabel } from "../shares"

export const SHARED_MOUNT = "/opt/laddu/shared"

/** A file of a skill, as `skills export` prints it. */
export type ExportedFile = { path: string; data: string; executable?: boolean }

export const MAX_FILES = 200
export const MAX_BYTES = 2 * 1024 * 1024
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/

const root = () => `${paths.dataDir}/shares`
const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "")
export const personDir = (teamId: string, userId: string) =>
	`${root()}/people/${slug(teamId)}-${slug(userId)}`
const contentDir = (itemId: string, version: number) =>
	`${root()}/content/${itemId}/${version}`
const stagedDir = (id: string) => `${root()}/staged/${id}`

export const validSkillName = (name: string) => SKILL_NAME.test(name)

/** Why these files can't be shared, or null. Paths stay inside the folder. */
export function filesProblem(files: ExportedFile[]): string | null {
	if (!files.some(file => file.path === "SKILL.md"))
		return "It has no SKILL.md."
	if (files.length > MAX_FILES)
		return `It has more than ${MAX_FILES} files; share a smaller skill.`
	let bytes = 0
	for (const file of files) {
		const parts = file.path.split("/")
		if (
			!file.path ||
			file.path.startsWith("/") ||
			parts.some(part => !part || part === "." || part === "..")
		)
			return `It has a file with an unsafe path (${file.path}).`
		bytes += Math.ceil((file.data.length * 3) / 4)
	}
	if (bytes > MAX_BYTES)
		return `It's over ${MAX_BYTES / 1024 / 1024} MB; share a smaller skill.`
	return null
}

/**
 * Fingerprint of a key's value, to tell an unchanged re-share: keyed with a secret only this host
 * has, so the stored fingerprint says nothing about the value.
 */
export async function secretHashAsync(data: string): Promise<string> {
	const file = Bun.file(`${root()}/secret`)
	if (!(await file.exists())) {
		await ensureRoot()
		await writePrivate(
			`${root()}/secret`,
			crypto.randomUUID() + crypto.randomUUID(),
		)
	}
	const hasher = new Bun.CryptoHasher("sha256", await file.text())
	return hasher.update(data).digest("hex").slice(0, 16)
}

/** Content hash of a skill's files, independent of their order. */
export function hashFiles(files: ExportedFile[]): string {
	const hasher = new Bun.CryptoHasher("sha256")
	for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path)))
		hasher.update(
			`${file.path}\0${file.executable ? 1 : 0}\0${file.data}\0`,
		)
	return hasher.digest("hex").slice(0, 16)
}

async function ensureRoot() {
	await Bun.$`mkdir -p ${root()}/people ${root()}/content ${root()}/staged`.quiet()
	// Only the bot's user gets in on the host; containers see their own folder through the mount.
	await Bun.$`chmod 700 ${root()}`.quiet()
}

/** Their folder exists before their container is created, so Docker doesn't make it as root. */
export async function ensurePersonDir(
	teamId: string,
	userId: string,
): Promise<string> {
	await ensureRoot()
	const dir = personDir(teamId, userId)
	await Bun.$`mkdir -p ${dir}`.quiet()
	await Bun.$`chmod 755 ${dir}`.quiet()
	return dir
}

async function writeFiles(dir: string, files: ExportedFile[]) {
	for (const file of files) {
		const path = `${dir}/${file.path}`
		const bytes = Uint8Array.from(atob(file.data), c => c.charCodeAt(0))
		await Bun.write(path, bytes, {
			createPath: true,
		})
		if (file.executable) await Bun.$`chmod 755 ${path}`.quiet()
	}
}

/** Keeps the files a pending share would publish, exactly as shown on its card. */
export async function stage(id: string, files: ExportedFile[]) {
	await ensureRoot()
	await Bun.$`rm -rf ${stagedDir(id)}`.quiet()
	await writeFiles(stagedDir(id), files)
}

/** The same staged files, under a new card. */
export async function restage(from: string, to: string) {
	await Bun.$`mv ${stagedDir(from)} ${stagedDir(to)}`.quiet()
}

export async function dropStaged(id: string) {
	await Bun.$`rm -rf ${stagedDir(id)}`.quiet().nothrow()
}

/** Removes staged files no open card refers to. */
export async function pruneStaged(open: Set<string>) {
	for (const id of (
		await Bun.$`ls -1 ${`${root()}/staged`}`.quiet().nothrow().text()
	)
		.split("\n")
		.filter(Boolean))
		if (!open.has(id)) await dropStaged(id)
}

/** The approved files become this version of the item. */
export async function promote(id: string, itemId: string, version: number) {
	const target = contentDir(itemId, version)
	await Bun.$`rm -rf ${target}`.quiet()
	await Bun.$`mkdir -p ${`${root()}/content/${itemId}`}`.quiet()
	await Bun.$`mv ${stagedDir(id)} ${target}`.quiet()
}

/** Removes versions nobody uses any more (all of an item's, once it's revoked). */
export async function pruneContent(inUse: Map<string, Set<number>>) {
	const base = `${root()}/content`
	for (const itemId of (await Bun.$`ls -1 ${base}`.quiet().nothrow().text())
		.split("\n")
		.filter(Boolean)) {
		const keep = inUse.get(itemId)
		if (!keep) {
			await Bun.$`rm -rf ${`${base}/${itemId}`}`.quiet().nothrow()
			continue
		}
		for (const version of (
			await Bun.$`ls -1 ${`${base}/${itemId}`}`.quiet().nothrow().text()
		)
			.split("\n")
			.filter(Boolean))
			if (!keep.has(Number(version)))
				await Bun.$`rm -rf ${`${base}/${itemId}/${version}`}`
					.quiet()
					.nothrow()
	}
}

/** A shared skill's SKILL.md at a version, for the Home tab. */
export async function readShared(
	itemId: string,
	version: number,
	path = "SKILL.md",
): Promise<string | null> {
	const file = Bun.file(`${contentDir(itemId, version)}/${path}`)
	return (await file.exists()) ? file.text() : null
}

type SkillManifest = Map<string, string>

const fileFingerprint = (bytes: Uint8Array, executable: boolean) =>
	`${executable}:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`

export const exportedSkillManifest = (files: ExportedFile[]): SkillManifest =>
	new Map(
		files.map(({ path, data, executable }) => [
			path,
			fileFingerprint(Uint8Array.fromBase64(data), Boolean(executable)),
		]),
	)

async function skillManifest(dir: string): Promise<SkillManifest> {
	// A missing version is different from a skill with no additional files.
	if (!(await Bun.file(`${dir}/SKILL.md`).exists()))
		throw new Error("Skill files are unavailable")
	const manifest: SkillManifest = new Map()
	for await (const path of new Bun.Glob("**/*").scan({
		cwd: dir,
		dot: true,
	})) {
		const file = Bun.file(`${dir}/${path}`)
		const [bytes, stat] = await Promise.all([file.bytes(), file.stat()])
		manifest.set(path, fileFingerprint(bytes, Boolean(stat.mode & 0o111)))
	}
	if (!manifest.has("SKILL.md"))
		throw new Error("Skill files are unavailable")
	return manifest
}

export const sharedSkillManifest = (id: string, version: number) =>
	skillManifest(contentDir(id, version))

export const stagedSkillManifest = (id: string) => skillManifest(stagedDir(id))

export function compareSkillFiles(
	before: SkillManifest,
	after: SkillManifest,
): SkillChanges {
	const priorPaths = [...before.keys()].sort()
	const paths = [...after.keys()].sort()
	return {
		added: paths.filter(path => !before.has(path)),
		changed: paths.filter(
			path => before.has(path) && before.get(path) !== after.get(path),
		),
		removed: priorPaths.filter(path => !after.has(path)),
	}
}

/** Metadata only. Each resumed request keeps the version its recipient selected. */
export type KeyChoice = { name: string; id: string; version: number }

/** One entry of index.json, which the container's `share` command reads. */
export type IndexEntry = {
	id: string
	preferred?: boolean
	preferredIn?: string[]
	kind: string
	name: string
	qualified: string
	qualifier: string
	scope: string
	channel?: string
	publisher: string
	version: number
	mode: string
	note: string
	path: string
}

/**
 * The folder a shared item is under: its share's own, from IDs only (never a channel's or
 * person's display name), so two items of one name never land on one path.
 */
export function folderOf(
	item: Pick<SharedItem, "scope" | "publisher">,
): string {
	const publisher = slug(item.publisher)
	return item.scope.type === "everyone"
		? `everyone-${publisher}`
		: item.scope.type === "channel"
			? `channel-${slug(item.scope.channelId)}-${publisher}`
			: `person-${publisher}`
}

/**
 * Names a shared key can't have: setting them would change how the agent, its shell or its tools
 * run (or where their traffic goes), not give it a credential. Checked at share time and again by
 * `share key-env` (runtime/share keeps the same list).
 */
const RESERVED_KEYS = new Set([
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"PWD",
	"OLDPWD",
	"TERM",
	"LANG",
	"TZ",
	"TMPDIR",
	"IFS",
	"ENV",
	"BASH_ENV",
	"CDPATH",
	"PS1",
	"PS2",
	"PS4",
	"PROMPT_COMMAND",
	"HOSTNAME",
	"DISPLAY",
	"RUST_LOG",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"CURL_CA_BUNDLE",
	"REQUESTS_CA_BUNDLE",
	// Bash's own variables: read-only ones (SHELLOPTS, UID…) abort an export, the rest change
	// how the shell behaves.
	"SHELLOPTS",
	"BASHOPTS",
	"BASH",
	"BASHPID",
	"PS0",
	"PS3",
	"UID",
	"EUID",
	"PPID",
	"GROUPS",
	"SHLVL",
	"OPTIND",
	"OPTARG",
	"OPTERR",
	"PIPESTATUS",
	"FUNCNAME",
	"LINENO",
	"RANDOM",
	"SRANDOM",
	"SECONDS",
	"EPOCHSECONDS",
	"EPOCHREALTIME",
	"DIRSTACK",
	"HOSTTYPE",
	"MACHTYPE",
	"OSTYPE",
	"POSIXLY_CORRECT",
	"GLOBIGNORE",
	"FIGNORE",
	"EXECIGNORE",
	"TIMEFORMAT",
	"TMOUT",
	"INPUTRC",
	"MAIL",
	"MAILPATH",
	"MAILCHECK",
	"COLUMNS",
	"LINES",
	"CHILD_MAX",
	"PROMPT_DIRTRIM",
	"HOSTFILE",
	"HISTFILE",
	"HISTSIZE",
	"HISTFILESIZE",
	"HISTCONTROL",
	"HISTIGNORE",
	"HISTTIMEFORMAT",
	"HISTCMD",
])
const RESERVED_PREFIXES = [
	"LD_",
	"DYLD_",
	"LADDU_",
	"CODEX_",
	"OPENCODE_",
	"CLAUDE_",
	"BASH_",
	"COMP_",
	"READLINE_",
	"LC_",
	"XDG_",
	"SSH_",
	"GIT_",
	"NODE_",
	"NPM_CONFIG_",
	"PYTHON",
	"PERL",
	"RUBY",
	"DOCKER_",
]

export const reservedKeyName = (name: string) =>
	RESERVED_KEYS.has(name) ||
	RESERVED_PREFIXES.some(prefix => name.startsWith(prefix))

// A later sync can replace the keys directory between key-env and the wrapper's read.
// A rotated or republished key must never occupy the path of a previously selected version.
export const keyPath = (item: SharedItem, version: number) =>
	`${folderOf(item)}/${slug(item.id)}-v${version}/${item.name}`

export function indexEntry(
	{ item, version, mode, preferred, preferredIn }: Active,
	qualified = qualifiedName(item),
): IndexEntry {
	return {
		id: item.id,
		kind: item.kind,
		name: item.name,
		qualified,
		...(preferred ? { preferred } : {}),
		...(preferredIn?.length ? { preferredIn } : {}),
		qualifier: item.qualifier,
		scope:
			item.scope.type === "person" ? "you (1:1)" : scopeLabel(item.scope),
		...(item.scope.type === "channel"
			? { channel: item.scope.channelId }
			: {}),
		publisher: item.publisher,
		version,
		mode,
		note: item.note,
		path:
			item.kind === "key"
				? `${SHARED_MOUNT}/keys/${keyPath(item, version)}`
				: `${SHARED_MOUNT}/skills/${folderOf(item)}/${item.name}`,
	}
}

/** index.json's entries for one person: each named so they can tell same-named ones apart. */
export function indexEntries(active: Active[]): IndexEntry[] {
	const names = qualifiedNames(active.map(entry => entry.item))
	return active.map(entry => indexEntry(entry, names.get(entry.item.id)))
}

/** Every person folder on disk, by its folder name (`<team>-<user>`, lowercased). */
export async function personDirs(): Promise<string[]> {
	return (await Bun.$`ls -1 ${`${root()}/people`}`.quiet().nothrow().text())
		.split("\n")
		.filter(name => name && !name.startsWith("."))
}

/** Empties a person folder nobody is known for any more (its container may still mount it). */
export async function clearPersonDir(name: string) {
	const dir = `${root()}/people/${name}`
	const index = `${dir}/.index-${crypto.randomUUID()}.json`
	await Bun.write(index, JSON.stringify({ items: [] }, null, 2))
	await Bun.$`chmod 644 ${index}`.quiet()
	await Bun.$`mv -f ${index} ${`${dir}/index.json`}`.quiet()
	for (const kind of ["skills", "keys"])
		await Bun.$`rm -rf ${`${dir}/${kind}`}`.quiet().nothrow()
}

/** Fingerprint of what a folder would hold, so an unchanged one isn't rewritten each turn. */
export const layoutSig = (active: Active[]) =>
	new Bun.CryptoHasher("sha256")
		.update(JSON.stringify(indexEntries(active)))
		.digest("hex")
		.slice(0, 16)

type TurnHook = (
	user: { teamId: string; userId: string },
	choice?: KeyChoice,
) => Promise<void>
let turnHook: TurnHook | null = null

/** Set by slack/shares.ts: brings someone's shared folder up to date before their turn. */
export const onTurn = (hook: TurnHook | null) => {
	turnHook = hook
}

/** Runs before every turn (agents.ts); a bound key must still be available. */
export async function beforeTurn(
	user: {
		teamId: string
		userId: string
	},
	choice?: KeyChoice,
): Promise<void> {
	if (choice) {
		if (!turnHook)
			throw new SharedKeyRevoked(
				"The selected key could not be checked. Please choose again.",
			)
		return turnHook(user, choice)
	}
	await turnHook?.(user).catch(error =>
		console.warn(
			`[shares] couldn't refresh ${user.teamId}-${user.userId}'s shared folder`,
			error,
		),
	)
}

/**
 * Removes every channel share from their folder, as a last resort when it can't be laid out
 * before a turn (a channel share is the one kind that depends on membership checked then).
 */
export async function unmountChannels(teamId: string, userId: string) {
	const dir = personDir(teamId, userId)
	for (const kind of ["skills", "keys"])
		for (const name of (
			await Bun.$`ls -1 ${`${dir}/${kind}`}`.quiet().nothrow().text()
		)
			.split("\n")
			.filter(name => name.startsWith("channel-")))
			await Bun.$`rm -rf ${`${dir}/${kind}/${name}`}`.quiet()
}

const chains = new Map<string, Promise<unknown>>()

/**
 * Lays out exactly these items in their folder: built aside, then swapped in, so their agent
 * never sees half a skill. Anything not listed (revoked, unsubscribed, left the channel) is gone.
 */
export function materialise(
	teamId: string,
	userId: string,
	active: Active[],
): Promise<void> {
	const key = `${teamId}-${userId}`
	const run = (chains.get(key) ?? Promise.resolve())
		.catch(() => {})
		.then(async () => {
			const dir = await ensurePersonDir(teamId, userId)
			for (const kind of ["skill", "key"] as const) {
				const temp = `${dir}/.${kind}s-${crypto.randomUUID()}`
				await Bun.$`mkdir -p ${temp}`.quiet()
				for (const { item, version } of active) {
					if (item.kind !== kind) continue
					const source = contentDir(item.id, version)
					if (kind === "key") {
						const value = Bun.file(`${source}/value`)
						if (!(await value.exists())) continue
						await Bun.write(
							`${temp}/${keyPath(item, version)}`,
							value,
							{ createPath: true },
						)
						continue
					}
					if (!(await Bun.file(`${source}/SKILL.md`).exists()))
						continue
					const target = `${temp}/${folderOf(item)}/${item.name}`
					await Bun.$`mkdir -p ${target}`.quiet()
					await Bun.$`cp -R ${`${source}/.`} ${target}`.quiet()
				}
				// Readable by the container's user whatever its ID; nobody there can change it
				// (read-only mount). The host side stays private: .data/shares is the bot's alone.
				await Bun.$`chmod -R u+rwX,go+rX,go-w ${temp}`.quiet()
				const old = `${dir}/.${kind}s-old-${crypto.randomUUID()}`
				await Bun.$`mv ${`${dir}/${kind}s`} ${old}`.quiet().nothrow()
				await Bun.$`mv ${temp} ${`${dir}/${kind}s`}`.quiet()
				await Bun.$`rm -rf ${old}`.quiet().nothrow()
			}
			const index = `${dir}/.index-${crypto.randomUUID()}.json`
			await Bun.write(
				index,
				JSON.stringify({ items: indexEntries(active) }, null, 2),
			)
			await Bun.$`chmod 644 ${index}`.quiet()
			await Bun.$`mv -f ${index} ${`${dir}/index.json`}`.quiet()
		})
	chains.set(key, run)
	return run
}

/** Why a turn was stopped: a key it could read stopped being shared with them. */
export class SharedKeyRevoked extends Error {}

type RunningTurn = {
	teamId: string
	userId: string
	/** Shares that were in their folder at some point during the turn, so it could have read them. */
	loaded: Set<string>
	controller: AbortController
}

/** Every turn running now, whatever started it (a message, a scheduled task, an automation). */
const running = new Set<RunningTurn>()

/** Notes shares in their folder against each of their running turns: those turns can read them. */
export function noteLoaded(
	user: { teamId: string; userId: string },
	ids: Iterable<string>,
) {
	for (const turn of running)
		if (turn.teamId === user.teamId && turn.userId === user.userId)
			for (const id of ids) turn.loaded.add(id)
}

/** Stops every running turn that could have read this share. Returns whose, once per turn. */
export function stopTurnsLoading(
	itemId: string,
	reason: SharedKeyRevoked,
): { teamId: string; userId: string }[] {
	const stopped = []
	for (const turn of running)
		if (turn.loaded.has(itemId) && !turn.controller.signal.aborted) {
			turn.controller.abort(reason)
			stopped.push({ teamId: turn.teamId, userId: turn.userId })
		}
	return stopped
}

/**
 * Runs a turn so a revoke can stop it (`stopTurnsLoading`): registered before its shared folder
 * is brought up to date, so whatever that lays out is noted against it. Stopped that way, it
 * fails with the SharedKeyRevoked reason; the caller's own `signal` still stops it as before.
 */
export async function trackTurn<T>(
	user: { teamId: string; userId: string },
	signal: AbortSignal | undefined,
	run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const controller = new AbortController()
	const turn = { ...user, loaded: new Set<string>(), controller }
	const forward = () => controller.abort(signal?.reason)
	if (signal?.aborted) forward()
	else signal?.addEventListener("abort", forward, { once: true })
	running.add(turn)
	const revoked = () => controller.signal.reason instanceof SharedKeyRevoked
	try {
		const result = await run(controller.signal)
		if (revoked()) throw controller.signal.reason
		return result
	} catch (error) {
		throw revoked() ? controller.signal.reason : error
	} finally {
		running.delete(turn)
		signal?.removeEventListener("abort", forward)
	}
}
