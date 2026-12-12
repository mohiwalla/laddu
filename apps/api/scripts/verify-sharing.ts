/**
 * Run with bun apps/api/scripts/verify-sharing.ts. Requires the deployed runtime
 * image locally. Uses no credentials, host home mount, Slack client or network.
 */
import { ensureImage } from "../src/agent/containers"

const api = Bun.fileURLToPath(new URL("../", import.meta.url))
const image = await ensureImage()
const root = (await Bun.$`mktemp -d`.text()).trim()
const container = "laddu-qa-" + crypto.randomUUID()
const skill = (description: string) =>
	`---\nname: example\ndescription: ${description}\n---\nRun the example.\n`
const source = "/opt/laddu/shared/skills/channel-ctest-upublisher/example"
const index = (preferred: boolean) =>
	Bun.write(
		root + "/shared/index.json",
		JSON.stringify({
			items: [
				{
					kind: "skill",
					name: "example",
					channel: "CTEST",
					path: source,
					preferred,
				},
			],
		}),
	)
const check = (ok: boolean, step: string) => {
	if (!ok) throw Error("Failed: " + step)
	console.log("PASS", step)
}
const env = {
	...Bun.env,
	LADDU_CONTAINER: container,
	LADDU_CALLER: "T.U.CTEST.1.0.0.sig",
	LADDU_TURN: "isolated",
	LADDU_API: "",
	OPENCODE_CONFIG_CONTENT: "{}",
}
const wrapper = (name: string) => api + "scripts/" + name + "-docker.sh"
async function codexSkills() {
	const child = Bun.spawn([wrapper("codex"), "app-server"], {
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
	})
	const timer = setTimeout(() => child.kill(), 15000)
	try {
		for (const msg of [
			{
				id: 1,
				method: "initialize",
				params: { clientInfo: { name: "qa", version: "1" } },
			},
			{ method: "initialized", params: {} },
			{ id: 2, method: "skills/list", params: { forceReload: true } },
		])
			child.stdin.write(JSON.stringify(msg) + "\n")
		await child.stdin.flush()
		let buffer = ""
		const decoder = new TextDecoder()
		for await (const chunk of child.stdout) {
			buffer += decoder.decode(chunk, { stream: true })
			const lines = buffer.split("\n")
			buffer = lines.pop()!
			for (const line of lines) {
				const event = JSON.parse(line)
				if (event.id === 2)
					return (
						event.result.data[0].skills as {
							name: string
							description: string
							enabled: boolean
						}[]
					)
						.filter(
							skill => skill.name === "example" && skill.enabled,
						)
						.map(skill => skill.description)
			}
		}
		throw Error("Codex did not list skills")
	} finally {
		clearTimeout(timer)
		child.stdin.end()
		child.kill()
	}
}
try {
	await Bun.write(
		root + "/shared/skills/channel-ctest-upublisher/example/SKILL.md",
		skill("Shared"),
		{ createPath: true },
	)
	await Bun.write(root + "/config.toml", "")
	await Bun.write(root + "/persona/AGENTS.md", "Isolated skill check.", {
		createPath: true,
	})
	await index(false)
	await Bun.$`docker run --rm -d --network=none --name ${container} -v ${api + "runtime:/opt/laddu/runtime/bin:ro"} -v ${root + "/persona:/opt/laddu/persona:ro"} -v ${root + "/config.toml:/opt/laddu/runtime/config.toml:ro"} -v ${root + "/shared:/opt/laddu/shared:ro"} ${image} sleep 180`.quiet()
	const personal = "/home/laddu/.codex/skills/example/SKILL.md"
	await Bun.$`docker exec -i ${container} bash -c ${'mkdir -p "$CODEX_HOME/skills/example"; cat > "$CODEX_HOME/skills/example/SKILL.md"'} < ${new TextEncoder().encode(skill("Personal"))}`.quiet()
	check(
		(
			await Bun.$`docker exec ${container} touch ${source + "/SKILL.md"}`
				.quiet()
				.nothrow()
		).exitCode !== 0,
		"shared files are read-only",
	)
	check(
		(await codexSkills()).join() === "Personal",
		"Codex defaults to the personal skill",
	)
	for (const dir of ["skills", "skills.local"]) {
		await Bun.write(
			root + "/persona/" + dir + "/example/SKILL.md",
			skill(dir === "skills" ? "Built-in" : "Team"),
			{ createPath: true },
		)
	}
	const originals = await codexSkills()
	check(
		["Personal", "Built-in", "Team"].every(name =>
			originals.includes(name),
		),
		"Codex sees collisions in all three skill roots",
	)
	await index(true)
	check(
		(await codexSkills()).join() === "Shared",
		"Codex enables only the selected share",
	)
	for (const [engine, dir] of [
		["claude", ".claude/skills"],
		["agy", ".gemini/config/skills"],
		["opencode", ".config/opencode/skills"],
	] as const) {
		const args = engine === "opencode" ? [] : ["--version"]
		await Bun.$`timeout 20 ${wrapper(engine)} ${args} < /dev/null`
			.env(env)
			.quiet()
		check(
			(
				await Bun.$`docker exec ${container} readlink -f ${"/home/laddu/" + dir + "/example"}`.text()
			).trim() === source,
			engine + " wrapper loads the selected share",
		)
	}
	const listed =
		await Bun.$`docker exec -e OPENCODE_DISABLE_AUTOUPDATE=1 ${container} opencode debug skill`
			.quiet()
			.json()
	check(
		listed.some(
			(s: { name: string; description: string }) =>
				s.name === "example" && s.description === "Shared",
		),
		"OpenCode discovers the selected skill",
	)
	await index(false)
	check(
		(await codexSkills()).sort().join() === originals.sort().join(),
		"Use default restores built-in and team skills",
	)
	await Bun.$`rm -rf ${root + "/persona/skills"} ${root + "/persona/skills.local"}`.quiet()
	check(
		(await codexSkills()).join() === "Personal",
		"Use default restores the personal skill",
	)
	check(
		(await Bun.$`docker exec ${container} cat ${personal}`.text()) ===
			skill("Personal"),
		"all four wrappers left the personal file intact",
	)
	await Bun.$`docker exec ${container} bash -c ${'mkdir -p "$HOME/.laddu/keys" && echo personal > "$HOME/.laddu/keys/QA_KEY"'}`.quiet()
	for (const engine of ["codex", "claude", "agy", "opencode"]) {
		const result =
			await Bun.$`timeout 10 ${wrapper(engine)} --version < /dev/null`
				.env({
					...env,
					LADDU_KEY_CHOICE: JSON.stringify({
						name: "QA_KEY",
						id: "revoked",
						version: 1,
					}),
				})
				.quiet()
				.nothrow()
		check(
			result.exitCode === 1 &&
				result.stderr
					.toString()
					.includes("selected shared key is unavailable"),
			engine +
				" refuses a revoked selection even with a personal fallback",
		)
	}
} finally {
	await Bun.$`docker rm -f ${container}`.quiet().nothrow()
	await Bun.$`rm -rf ${root}`.quiet()
}
