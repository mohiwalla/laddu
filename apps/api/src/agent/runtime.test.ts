import { expect, test } from "bun:test"

for (const tool of ["desktop", "memory", "recall", "tailnet"]) {
	test.each(["--help", "-h", "help"])(
		`${tool} %s exits successfully without touching user data`,
		async flag => {
			const command = Bun.fileURLToPath(
				new URL(`../../runtime/${tool}`, import.meta.url),
			)
			const child = Bun.spawn(["python3", command, flag], {
				env: {
					...Bun.env,
					LADDU_HISTORY_DIR: "/dev/null/history",
					LADDU_MEMORY_DIR: "/dev/null/memory",
				},
				stdout: "pipe",
				stderr: "pipe",
			})
			const [code, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			])
			expect(code).toBe(0)
			expect(stdout).toContain(tool)
			expect(stderr).toBe("")
		},
	)
}

test.each(["--help", "-h", "help"])(
	"webfetch %s exits successfully",
	async flag => {
		const command = Bun.fileURLToPath(
			new URL("../../runtime/webfetch", import.meta.url),
		)
		const child = Bun.spawn([Bun.argv[0]!, command, flag], {
			stdout: "pipe",
			stderr: "pipe",
		})
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		])
		expect(code).toBe(0)
		expect(stdout).toContain("webfetch")
		expect(stderr).toBe("")
	},
)

test("desktop exec supplies the desktop session and preserves the child exit code", async () => {
	const command = Bun.fileURLToPath(
		new URL("../../runtime/desktop", import.meta.url),
	)
	const fixture = `/tmp/laddu-desktop-test-${crypto.randomUUID()}.json`
	await Bun.write(
		fixture,
		JSON.stringify({
			DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/test-desktop-bus",
		}),
	)
	try {
		// Avoid starting a real display; exercise the CLI with an actual child process and saved session.
		const child = Bun.spawn(
			[
				"python3",
				"-c",
				`
import runpy, sys
from pathlib import Path
module = runpy.run_path(sys.argv[1])
g = module['main'].__globals__
g.update(start=lambda: False, touch=lambda: None, person_in_control=lambda: False, ENV_FILE=Path(sys.argv[2]))
module['main'](['exec', '--', 'python3', '-c', "import os,sys; print(os.environ['DISPLAY']); print(os.environ['DBUS_SESSION_BUS_ADDRESS']); sys.exit(7)"])
`,
				command,
				fixture,
			],
			{ stdout: "pipe", stderr: "pipe" },
		)
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		])
		expect(code).toBe(7)
		expect(stdout).toBe(":1\nunix:path=/tmp/test-desktop-bus\n")
		expect(stderr).toBe("")
	} finally {
		await Bun.file(fixture).delete()
	}
})

test("desktop exec does not act while the person has control", async () => {
	const command = Bun.fileURLToPath(
		new URL("../../runtime/desktop", import.meta.url),
	)
	const child = Bun.spawn(
		[
			"python3",
			"-c",
			`
import runpy, sys
module = runpy.run_path(sys.argv[1])
g = module['main'].__globals__
g['person_in_control'] = lambda: True
module['main'](['exec', 'python3', '-c', "print('should not run')"])
`,
			command,
		],
		{ stdout: "pipe", stderr: "pipe" },
	)
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	])
	expect(code).not.toBe(0)
	expect(stdout).toBe("")
	expect(stderr).toContain("the person has control")
})

test("desktop start clears stale Chromium Singleton locks and keeps live ones", async () => {
	const command = Bun.fileURLToPath(
		new URL("../../runtime/desktop", import.meta.url),
	)
	const child = Bun.spawn(
		[
			"python3",
			"-c",
			`
import os, runpy, sys, tempfile
from pathlib import Path

module = runpy.run_path(sys.argv[1])
clear = module["clear_stale_chromium_locks"]

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    proc = root / "proc"

    def make_profile(name, lock_target, sock_exists=False):
        profile = root / name
        profile.mkdir()
        if lock_target is not None:
            os.symlink(lock_target, profile / "SingletonLock")
        sock_target = root / f"{name}-sock"
        if sock_exists:
            sock_target.write_text("")
        os.symlink(str(sock_target), profile / "SingletonSocket")
        os.symlink("123456789", profile / "SingletonCookie")
        return profile

    def make_proc(pid, argv0):
        d = proc / str(pid)
        d.mkdir(parents=True)
        (d / "cmdline").write_bytes(argv0.encode() + b"\\0--no-sandbox\\0")

    # 1. Hostname mismatch (e.g. dot -> laddu migration)
    p1 = make_profile("mismatch", "dot-9117", sock_exists=False)
    assert clear(p1, hostname="laddu", proc_root=proc) is True
    assert not any(os.path.lexists(p1 / f) for f in ("SingletonLock", "SingletonSocket", "SingletonCookie"))

    # 2. Same hostname, dead PID
    p2 = make_profile("dead", "laddu-9117", sock_exists=False)
    assert clear(p2, hostname="laddu", proc_root=proc) is True
    assert not os.path.lexists(p2 / "SingletonLock")

    # 3. Same hostname, recycled non-Chromium PID
    make_proc(462, "/usr/bin/xfce4-panel")
    p3 = make_profile("recycled", "laddu-462", sock_exists=True)
    assert clear(p3, hostname="laddu", proc_root=proc) is True
    assert not os.path.lexists(p3 / "SingletonLock")

    # 4. Same hostname, live Chromium PID with unbound socket (mid-startup) stays intact
    make_proc(500, "/usr/lib/chromium/chromium")
    p4 = make_profile("starting", "laddu-500", sock_exists=False)
    assert clear(p4, hostname="laddu", proc_root=proc) is False
    assert all(os.path.lexists(p4 / f) for f in ("SingletonLock", "SingletonSocket", "SingletonCookie"))

    # 5. Live Chromium lock (matching hostname, Chromium PID, existing socket) stays intact
    p5 = make_profile("live", "laddu-500", sock_exists=True)
    assert clear(p5, hostname="laddu", proc_root=proc) is False
    assert all(os.path.lexists(p5 / f) for f in ("SingletonLock", "SingletonSocket", "SingletonCookie"))

    # 6. No SingletonLock (mid-startup): leave other files untouched
    p6 = make_profile("no-lock", None, sock_exists=True)
    assert clear(p6, hostname="laddu", proc_root=proc) is False
    assert os.path.lexists(p6 / "SingletonSocket")
    assert os.path.lexists(p6 / "SingletonCookie")

    # 7. desktop start invokes lock cleanup even when X is already running
    p7 = make_profile("already-running", "dot-9117", sock_exists=False)
    g = module["start"].__globals__
    g.update(
        CHROMIUM_DIR=p7,
        x_running=lambda: True,
        ENV_FILE=root / "env.json",
    )
    (root / "env.json").write_text("{}")
    assert module["start"]() is False
    assert not os.path.lexists(p7 / "SingletonLock")
`,
			command,
		],
		{ stdout: "pipe", stderr: "pipe" },
	)
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	])
	expect(stderr).toBe("")
	expect(stdout).toBe("")
	expect(code).toBe(0)
})

test("desktop clears Chromium crash state in Preferences only when no live Chromium owns the profile", async () => {
	const command = Bun.fileURLToPath(
		new URL("../../runtime/desktop", import.meta.url),
	)
	const child = Bun.spawn(
		[
			"python3",
			"-c",
			`
import json, os, runpy, sys, tempfile
from pathlib import Path

module = runpy.run_path(sys.argv[1])
clear = module["clear_stale_chromium_locks"]

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    proc = root / "proc"

    def make_proc(pid, argv0):
        d = proc / str(pid)
        d.mkdir(parents=True, exist_ok=True)
        (d / "cmdline").write_bytes(argv0.encode() + b"\\0--no-sandbox\\0")

    def write_prefs(profile_dir, subdir, payload):
        target = profile_dir / subdir / "Preferences"
        target.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(payload, str):
            target.write_text(payload, encoding="utf-8")
        else:
            target.write_text(json.dumps(payload), encoding="utf-8")
        return target

    # 1. No SingletonLock: resets Default and Profile * Preferences without clobbering other keys
    p1 = root / "no-lock-crashed"
    p1.mkdir()
    default_p1 = write_prefs(p1, "Default", {
        "browser": {"check_default_browser": False},
        "profile": {"name": "Laddu", "exit_type": "Crashed", "exited_cleanly": False},
    })
    extra_p1 = write_prefs(p1, "Profile 1", {
        "homepage": "https://example.com",
        "profile": {"exit_type": "Crashed", "exited_cleanly": False},
    })
    assert clear(p1, hostname="laddu", proc_root=proc) is True
    assert json.loads(default_p1.read_text(encoding="utf-8")) == {
        "browser": {"check_default_browser": False},
        "profile": {"name": "Laddu", "exit_type": "Normal", "exited_cleanly": True},
    }
    assert json.loads(extra_p1.read_text(encoding="utf-8")) == {
        "homepage": "https://example.com",
        "profile": {"exit_type": "Normal", "exited_cleanly": True},
    }
    # Second run is a no-op once already clean
    assert clear(p1, hostname="laddu", proc_root=proc) is False

    # 2. Stale SingletonLock + crashed Preferences: removes lock files and resets Preferences
    p_stale = root / "stale-lock-crashed"
    p_stale.mkdir()
    os.symlink("dot-9117", p_stale / "SingletonLock")
    os.symlink("123456789", p_stale / "SingletonCookie")
    default_stale = write_prefs(p_stale, "Default", {
        "profile": {"exit_type": "Crashed", "exited_cleanly": False},
    })
    assert clear(p_stale, hostname="laddu", proc_root=proc) is True
    assert not os.path.lexists(p_stale / "SingletonLock")
    assert not os.path.lexists(p_stale / "SingletonCookie")
    assert json.loads(default_stale.read_text(encoding="utf-8")) == {
        "profile": {"exit_type": "Normal", "exited_cleanly": True},
    }

    # 3. Missing profile directory returns False cleanly
    assert clear(root / "does-not-exist", hostname="laddu", proc_root=proc) is False

    # 4. Live Chromium owning SingletonLock: leaves Preferences untouched
    make_proc(500, "/usr/lib/chromium/chromium")
    p2 = root / "live-crashed"
    p2.mkdir()
    os.symlink("laddu-500", p2 / "SingletonLock")
    default_p2 = write_prefs(p2, "Default", {
        "profile": {"exit_type": "Crashed", "exited_cleanly": False},
    })
    assert clear(p2, hostname="laddu", proc_root=proc) is False
    assert json.loads(default_p2.read_text(encoding="utf-8")) == {
        "profile": {"exit_type": "Crashed", "exited_cleanly": False},
    }

    # 5. Malformed / non-object JSON does not crash and does not block sibling profile cleanup
    p3 = root / "malformed"
    p3.mkdir()
    bad_p3 = write_prefs(p3, "Default", "{not valid json")
    list_p3 = write_prefs(p3, "Profile 1", "[1, 2, 3]")
    good_p3 = write_prefs(p3, "Profile 2", {
        "profile": {"exit_type": "Crashed", "exited_cleanly": False},
    })
    assert clear(p3, hostname="laddu", proc_root=proc) is True
    assert bad_p3.read_text(encoding="utf-8") == "{not valid json"
    assert list_p3.read_text(encoding="utf-8") == "[1, 2, 3]"
    assert json.loads(good_p3.read_text(encoding="utf-8")) == {
        "profile": {"exit_type": "Normal", "exited_cleanly": True},
    }

    # 6. desktop stop() resets crash state once Chromium is not running
    p4 = root / "stop-cleanup"
    p4.mkdir()
    default_p4 = write_prefs(p4, "Default", {
        "profile": {"exit_type": "Crashed", "exited_cleanly": False},
    })
    g = module["stop"].__globals__
    g.update(
        CHROMIUM_DIR=p4,
        ENV_FILE=root / "stop-env.json",
        run=lambda *args, **kwargs: None,
    )
    module["stop"]()
    assert json.loads(default_p4.read_text(encoding="utf-8")) == {
        "profile": {"exit_type": "Normal", "exited_cleanly": True},
    }

    # 7. desktop start() resets crash state even when X is already running and no SingletonLock exists
    p5 = root / "start-cleanup"
    p5.mkdir()
    default_p5 = write_prefs(p5, "Default", {
        "profile": {"exit_type": "Crashed", "exited_cleanly": False},
    })
    start_env = root / "start-env.json"
    start_env.write_text("{}")
    g.update(
        CHROMIUM_DIR=p5,
        ENV_FILE=start_env,
        x_running=lambda: True,
    )
    assert module["start"]() is False
    assert json.loads(default_p5.read_text(encoding="utf-8")) == {
        "profile": {"exit_type": "Normal", "exited_cleanly": True},
    }
`,
			command,
		],
		{ stdout: "pipe", stderr: "pipe" },
	)
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	])
	expect(stderr).toBe("")
	expect(stdout).toBe("")
	expect(code).toBe(0)
})

test("runtime Dockerfile disables Chromium session crashed bubble and error dialogs", async () => {
	const dockerfile = await Bun.file(
		new URL("../../docker/Dockerfile", import.meta.url),
	).text()
	const chromiumConfig = dockerfile.match(
		/export CHROMIUM_FLAGS="[^"]+"[\s\S]*?>\s*\/etc\/chromium\.d\/laddu/,
	)?.[0]
	expect(chromiumConfig).toBeDefined()
	expect(chromiumConfig).toContain("--disable-session-crashed-bubble")
	expect(chromiumConfig).toContain("--noerrdialogs")
})

test("tailnet proxy resolves peers without system DNS and honors explicit IPv6", async () => {
	const script = `
import runpy
resolve = runpy.run_path("runtime/tailnet")["peer_address"]
status = {"Peer": {
    "one": {"DNSName": "one.example.ts.net.", "TailscaleIPs": ["fd7a::1", "100.64.0.1"]},
    "two": {"DNSName": "two.example.ts.net.", "TailscaleIPs": ["fd7a::2"]},
}}
assert resolve(status, "ONE") == "100.64.0.1"
assert resolve(status, "one.example.ts.net") == "100.64.0.1"
assert resolve(status, "fd7a::1") == "fd7a::1"
assert resolve(status, "two") == "fd7a::2"
try:
    resolve(status, "192.168.1.1")
except SystemExit as error:
    assert "No such Tailscale peer" in str(error)
else:
    raise AssertionError("accepted a non-peer")
`
	await Bun.$`python3 -c ${script}`.cwd(
		Bun.fileURLToPath(new URL("../../", import.meta.url)),
	)
})

test("inbound SSH rejects multiple keys and stays off without a grant", async () => {
	const script = `
import runpy, io, sys
from pathlib import Path
main = runpy.run_path("runtime/tailnet")["main"]
g = main.__globals__
g["AUTHORIZED"] = Path("/dev/null/authorized_keys")
g["connected"] = lambda: sys.exit("unexpected connection")
main(["resume"])
sys.stdin = io.StringIO("ssh-ed25519 first\\nssh-ed25519 second")
try:
    main(["ssh-on"])
except SystemExit as error:
    assert "one Ed25519" in str(error)
else:
    raise AssertionError("accepted multiple keys")
`
	await Bun.$`python3 -c ${script}`.cwd(
		Bun.fileURLToPath(new URL("../../", import.meta.url)),
	)
})
