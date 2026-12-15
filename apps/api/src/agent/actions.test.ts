import { describe, expect, test } from "bun:test"
import {
	askedFor,
	needsOk,
	outsideAction,
	changedOutside,
	targetsOf,
	type ApiRequest,
} from "./actions"

const request = (overrides: Partial<ApiRequest>): ApiRequest => ({
	resource: "slack",
	method: "POST",
	path: "/slack",
	body: null,
	asPerson: false,
	slackWrite: false,
	...overrides,
})

describe("needsOk", () => {
	test("a DM as the person needs their OK and shows the text", () => {
		const risky = needsOk(
			request({
				action: "dm",
				asPerson: true,
				body: { to: "<@U1>", text: "hi <!channel>" },
			}),
		)
		expect(risky?.label).toBe("send a Slack DM as them to <@U1>")
		expect(risky?.detail).toContain("> hi @channel")
		expect(risky?.detail).not.toContain("<!channel>")
		expect(
			needsOk(
				request({
					action: "dm",
					asPerson: true,
					body: { to: "U099WGMMFPW", text: "hi" },
				}),
			)?.detail,
		).toContain("to <@U099WGMMFPW>:")
	})

	test("a DM from laddu doesn't", () => {
		expect(
			needsOk(
				request({ action: "dm", body: { to: "<@U1>", text: "hi" } }),
			),
		).toBeNull()
	})

	test("Slack writes as the person need it, except ones only they see", () => {
		const as = (method: string, slackWrite = true) =>
			needsOk(
				request({
					action: "api",
					asPerson: true,
					slackWrite,
					body: { method },
				}),
			)
		expect(as("chat.postMessage")).not.toBeNull()
		expect(as("chat.delete")).not.toBeNull()
		expect(as("conversations.kick")).not.toBeNull()
		expect(as("reactions.add")).toBeNull()
		expect(as("users.setPresence")).toBeNull()
		expect(as("conversations.history", false)).toBeNull()
		expect(
			needsOk(
				request({
					action: "api",
					body: { method: "chat.postMessage" },
				}),
			),
		).toBeNull()
	})

	test("Microsoft 365: sending and deleting need it, other changes don't", () => {
		const graph = (method: string, path: string) =>
			needsOk(
				request({
					resource: "ms",
					action: "request",
					body: { method, path },
				}),
			)
		expect(graph("POST", "me/sendMail")).not.toBeNull()
		expect(graph("POST", "me/messages/AAA/reply")).not.toBeNull()
		expect(graph("POST", "chats/19:abc/messages")).not.toBeNull()
		expect(graph("POST", "me/drive/items/1/createLink?x=1")).not.toBeNull()
		expect(graph("DELETE", "me/events/1")).not.toBeNull()
		expect(graph("GET", "me/messages")).toBeNull()
		expect(graph("POST", "me/events")).toBeNull()
		expect(graph("PATCH", "me/messages/1")).toBeNull()
	})

	test("Azure DevOps: deleting and merging need it", () => {
		const ado = (body: Record<string, unknown>) =>
			needsOk(request({ resource: "ado", action: "write", body }))
		expect(
			ado({ method: "DELETE", path: "wit/workitems/1" }),
		).not.toBeNull()
		expect(
			ado({ path: "git/pullrequests/7", body: { status: "completed" } }),
		).not.toBeNull()
		for (const endpoint of [
			"pushes",
			"Refs/",
			"%70ushes?api-version=7.1",
		]) {
			const path = "Project/_apis/git/repositories/test/" + endpoint
			expect(
				ado({ method: "POST", path, summary: "read repository" })
					?.detail,
			).toContain(path.split("?")[0]!)
		}
		expect(
			ado({
				path: "git/pullrequests/7",
				body: { autoCompleteSetBy: { id: "person" } },
			}),
		).not.toBeNull()
		expect(ado({ path: "wit/workitems/1", body: [] })).toBeNull()
	})
})

describe("OK requests read plainly", () => {
	test("plain words with real names, never the API call", () => {
		const detail = needsOk(
			request({
				action: "api",
				asPerson: true,
				slackWrite: true,
				body: {
					method: "conversations.invite",
					args: { channel: "C0B7T5KD15H", users: "U0A6QDUQYTY" },
				},
			}),
		)!.detail
		expect(detail).toBe("Add <@U0A6QDUQYTY> to <#C0B7T5KD15H>, *as you*")
	})

	test("an email reads as an email", () => {
		const detail = needsOk(
			request({
				resource: "ms",
				action: "request",
				body: {
					method: "POST",
					path: "me/sendMail",
					body: {
						message: {
							subject: "Lunch",
							body: {
								contentType: "HTML",
								content: "<p>Pizza at 1?</p>",
							},
							toRecipients: [
								{
									emailAddress: {
										address: "ana@example.com",
									},
								},
							],
						},
					},
				},
			}),
		)!.detail
		expect(detail).toBe(
			'Send an email *as you* to ana@example.com, subject "Lunch":\n> Pizza at 1?',
		)
	})

	test("Slack DM preview renders mentions, links and Markdown like the sent message", () => {
		const sharepoint =
			"https://sifars.sharepoint.com/sites/sales-navigator/_layouts/15/Doc.aspx?sourcedoc=%7BB1B9A2CF-E786-42AE-AD14-5CE04B07A522%7D&amp;file=Sales%20Navigator%20-%20Call%20Log.xlsx&amp;action=default"
		const mrkdwnDm = needsOk(
			request({
				action: "dm",
				asPerson: true,
				body: {
					to: "U09KFGV3U2Y",
					text: `Hi <@U09KFGV3U2Y>, I've added 67 leads in <${sharepoint}|Sales Navigator - Call Log.xlsx> — 100 total.`,
				},
			}),
		)!.detail
		expect(mrkdwnDm).toBe(
			`Send a Slack DM *as you* to <@U09KFGV3U2Y>:\n> Hi <@U09KFGV3U2Y>, I've added 67 leads in <${sharepoint}|Sales Navigator - Call Log.xlsx> — 100 total.`,
		)

		const markdownDm = needsOk(
			request({
				action: "dm",
				asPerson: true,
				body: {
					to: "U09KFGV3U2Y",
					text: "Hi <@U09KFGV3U2Y|Spoof>, added **67 leads** in [Sales Navigator - Call Log.xlsx](https://example.com/doc?a=1&b=2) and `**code** [not](https://x.test)`.",
				},
			}),
		)!.detail
		expect(markdownDm).toBe(
			"Send a Slack DM *as you* to <@U09KFGV3U2Y>:\n> Hi <@U09KFGV3U2Y>, added *67 leads* in <https://example.com/doc?a=1&amp;b=2|Sales Navigator - Call Log.xlsx> and `**code** [not](https://x.test)`.",
		)

		const nestedAndWrapped = needsOk(
			request({
				action: "dm",
				asPerson: true,
				body: {
					to: "U09KFGV3U2Y",
					text: "**See [Doc](<https://example.com/a(b)>)**, [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)), and [hi <!channel>](https://example.com/x).",
				},
			}),
		)!.detail
		expect(nestedAndWrapped).toBe(
			"Send a Slack DM *as you* to <@U09KFGV3U2Y>:\n> *See <https://example.com/a(b)|Doc>*, <https://en.wikipedia.org/wiki/Foo_(bar)|Wiki>, and <https://example.com/x|hi &lt;!channel&gt;>.",
		)
	})

	test("Slack channel posts render mrkdwn tokens and defuse broadcast pings", () => {
		const posted = needsOk(
			request({
				action: "api",
				asPerson: true,
				slackWrite: true,
				body: {
					method: "chat.postMessage",
					args: {
						channel: "C0B7T5KD15H",
						text: "Hi <!here> & <!subteam^S01234567|@sales>, see <#C0B7T5KD15H|sales>, <https://example.com/?a=1&b=2|Q4 Plan>, and <javascript:alert(1)|nope> where a < b.",
					},
				},
			}),
		)!.detail
		expect(posted).toBe(
			"Post in <#C0B7T5KD15H> *as you*:\n> Hi @here &amp; @sales, see <#C0B7T5KD15H>, <https://example.com/?a=1&amp;b=2|Q4 Plan>, and &lt;javascript:alert(1)|nope&gt; where a &lt; b.",
		)
		expect(posted).not.toContain("<!here>")
		expect(posted).not.toContain("<!subteam")

		// Plain chat.postMessage `text` does not convert Markdown links, while `markdown_text` does.
		const plainTextPost = needsOk(
			request({
				action: "api",
				asPerson: true,
				slackWrite: true,
				body: {
					method: "chat.postMessage",
					args: {
						channel: "C0B7T5KD15H",
						text: "See [Q4 Plan](https://example.com/q4)",
					},
				},
			}),
		)!.detail
		expect(plainTextPost).toContain(
			"> See [Q4 Plan](https://example.com/q4)",
		)

		const markdownPost = needsOk(
			request({
				action: "api",
				asPerson: true,
				slackWrite: true,
				body: {
					method: "chat.postMessage",
					args: {
						channel: "C0B7T5KD15H",
						markdown_text: "See [Q4 Plan](https://example.com/q4)",
					},
				},
			}),
		)!.detail
		expect(markdownPost).toContain("> See <https://example.com/q4|Q4 Plan>")
	})

	test("long URLs don't eat the preview budget or get sliced mid-tag", () => {
		const longUrl = `https://sifars.sharepoint.com/sites/sales-navigator/${"a".repeat(350)}?x=1&y=2`
		const detail = needsOk(
			request({
				action: "dm",
				asPerson: true,
				body: {
					to: "U09KFGV3U2Y",
					text: `First <${longUrl}|Sheet 1> and second <${longUrl}|Sheet 2> — done.`,
				},
			}),
		)!.detail
		expect(detail).toContain(`<${longUrl.replace("&", "&amp;")}|Sheet 1>`)
		expect(detail).toContain(`<${longUrl.replace("&", "&amp;")}|Sheet 2>`)
		expect(detail).toContain("— done.")
		expect(detail).not.toEndWith("…")

		// Extremely huge URL past Slack's raw budget falls back to its label instead of a broken half-tag.
		const hugeUrl = `https://example.com/${"x".repeat(2600)}`
		const huge = needsOk(
			request({
				action: "dm",
				asPerson: true,
				body: {
					to: "U09KFGV3U2Y",
					text: `Check <${hugeUrl}|Sales Log.xlsx> today.`,
				},
			}),
		)!.detail
		expect(huge).toContain("Sales Log.xlsx")
		expect(huge).not.toContain("<https://")
		expect(huge.length).toBeLessThan(3000)
	})
})

describe("asked for exactly this", () => {
	const dmAs = (to: string, text = "hi") =>
		request({ action: "dm", asPerson: true, body: { to, text } })
	// The names the bot found, for the first target (the recipient).
	const known = (target: ApiRequest, names: string[] = []) =>
		targetsOf(target)?.map((found, index) => ({
			target: found,
			names: index ? [] : names,
		})) ?? null
	const vikash = ["U0VIKASH1", "vikash@example.com", "vikash", "vikash kumar"]
	const invite = (channel: string) =>
		request({
			action: "api",
			asPerson: true,
			slackWrite: true,
			body: {
				method: "conversations.invite",
				args: { channel, users: "U0VIKASH1" },
			},
		})
	const email = (message: Record<string, unknown>) =>
		request({
			resource: "ms",
			action: "request",
			body: { method: "POST", path: "me/sendMail", body: { message } },
		})
	const to = (address: string) => [{ emailAddress: { address } }]
	const removeItem = (number: number) =>
		request({
			resource: "ado",
			action: "write",
			body: {
				method: "DELETE",
				path: `Proj/_apis/wit/workitems/${number}`,
			},
		})

	test("the exact ask goes through", () => {
		expect(
			askedFor(
				["<@U0LADDU1> DM <@U0VIKASH1> a story about crocodiles"],
				known(dmAs("U0VIKASH1")),
				"C0HERE001",
			),
		).toBe(true)
		// By a name the bot found for them, in any case.
		expect(
			askedFor(
				["dm Vikash a story about crocodiles"],
				known(dmAs("U0VIKASH1"), vikash),
				"C0HERE001",
			),
		).toBe(true)
		expect(
			askedFor(
				["add <@U0VIKASH1> to this channel"],
				known(invite("C0HERE001")),
				"C0HERE001",
			),
		).toBe(true)
		expect(
			askedFor(
				["email <mailto:ana@example.com|ana@example.com> the notes"],
				known(email({ toRecipients: to("Ana@Example.com") })),
				"C0HERE001",
			),
		).toBe(true)
		expect(
			askedFor(
				["delete work item 123"],
				known(removeItem(123)),
				"C0HERE001",
			),
		).toBe(true)
		expect(
			askedFor(["delete #123"], known(removeItem(123)), "C0HERE001"),
		).toBe(true)
	})

	test("a target they didn't name asks", () => {
		// Their request was about something else: the DM came from a file, page or someone's message.
		expect(
			askedFor(
				["summarize the incident doc"],
				known(dmAs("U0VIKASH1"), vikash),
				"C0HERE001",
			),
		).toBe(false)
		// They named Vikash, but the message also pings people they didn't.
		expect(
			askedFor(
				["DM Vikash a story"],
				known(dmAs("U0VIKASH1", "story <@U0OTHER01>"), vikash),
				"C0HERE001",
			),
		).toBe(false)
		expect(
			askedFor(
				["DM Vikash a story"],
				known(dmAs("U0VIKASH1", "<!channel> story"), vikash),
				"C0HERE001",
			),
		).toBe(false)
		// A name inside someone else's email isn't them.
		expect(
			askedFor(
				["forward it to vikash@other.example"],
				known(dmAs("U0VIKASH1"), vikash),
				"C0HERE001",
			),
		).toBe(false)
		// "this channel" only means the conversation they're writing in.
		expect(
			askedFor(
				["add <@U0VIKASH1> to this channel"],
				known(invite("C0ELSE001")),
				"C0HERE001",
			),
		).toBe(false)
		// A number in passing isn't a work item.
		expect(
			askedFor(
				["in 5 minutes, tidy up the board"],
				known(removeItem(5)),
				"C0HERE001",
			),
		).toBe(false)
		// Every recipient, Bcc too.
		expect(
			askedFor(
				["email ana@example.com the notes"],
				known(
					email({
						toRecipients: to("ana@example.com"),
						bccRecipients: to("eve@example.com"),
					}),
				),
				"C0HERE001",
			),
		).toBe(false)
	})

	test("what nobody can name in words always asks", () => {
		const graph = (method: string, path: string) =>
			targetsOf(
				request({
					resource: "ms",
					action: "request",
					body: { method, path },
				}),
			)
		expect(graph("DELETE", "me/events/AAMk1")).toBeNull()
		expect(graph("POST", "me/messages/AAMk1/reply")).toBeNull()
		expect(graph("POST", "chats/19:abc/messages")).toBeNull()
		expect(
			targetsOf(
				request({
					action: "api",
					asPerson: true,
					slackWrite: true,
					body: { method: "files.delete", args: { file: "F123" } },
				}),
			),
		).toBeNull()
		expect(
			targetsOf(
				request({
					resource: "ado",
					action: "write",
					body: { method: "DELETE", path: "Proj/_apis/git/refs" },
				}),
			),
		).toBeNull()
		expect(askedFor(["delete that event"], null, "C0HERE001")).toBe(false)
	})

	test("no words of theirs this turn (a scheduled run, an answer) asks", () => {
		expect(askedFor([], known(dmAs("U0VIKASH1")), "C0HERE001")).toBe(false)
		expect(askedFor([" "], known(dmAs("U0VIKASH1")), "C0HERE001")).toBe(
			false,
		)
	})
})

describe("outsideAction", () => {
	test("changes outside the conversation are named", () => {
		expect(
			outsideAction(request({ action: "dm", body: { to: "<@U1>" } })),
		).toBe("sent a Slack DM to <@U1>")
		expect(outsideAction(request({ action: "post" }))).toBe(
			"posted in this thread",
		)
		expect(
			outsideAction(
				request({
					resource: "ado",
					action: "git",
					path: "/ado/git/org/proj/_git/repo/git-receive-pack",
				}),
			),
		).toBe("pushed to Azure Repos")
		expect(outsideAction(request({ resource: "schedule" }))).toBe(
			"added a scheduled task",
		)
		expect(
			outsideAction(
				request({
					resource: "schedule",
					action: "ab12cd34",
					body: { operation: "takeover" },
				}),
			),
		).toBe("changed a scheduled task")
	})

	test("sharing and revoking a share are things done outside", () => {
		const share = (action: string, body: Record<string, unknown>) =>
			outsideAction(request({ resource: "share", action, body }))
		expect(share("revoke", { kind: "key", name: "TREG_API_KEY" })).toBe(
			"stopped sharing the key TREG_API_KEY",
		)
		expect(share("revoke", { name: "lead-research" })).toBe(
			"stopped sharing the skill lead-research",
		)
		expect(share("skill", { name: "lead-research", to: "#sales" })).toBe(
			"asked to share the skill lead-research with #sales",
		)
		expect(share("key", { name: "TREG_API_KEY", to: "everyone" })).toBe(
			"asked to share the key TREG_API_KEY with everyone",
		)
		expect(
			outsideAction(
				request({ resource: "share", action: "list", method: "GET" }),
			),
		).toBeNull()
	})

	test("reads and harmless calls aren't", () => {
		expect(outsideAction(request({ action: "todo" }))).toBeNull()
		expect(outsideAction(request({ action: "ask" }))).toBeNull()
		expect(
			outsideAction(
				request({
					action: "api",
					body: { method: "conversations.history" },
				}),
			),
		).toBeNull()
		expect(
			outsideAction(
				request({
					resource: "ms",
					action: "request",
					body: { method: "GET", path: "me" },
				}),
			),
		).toBeNull()
		expect(
			outsideAction(
				request({
					resource: "ado",
					action: "git",
					method: "GET",
					path: "/ado/git/x/info/refs",
				}),
			),
		).toBeNull()
	})
})

describe("changedOutside", () => {
	test("any request not known to only read counts, including endpoints the classifier doesn't list", () => {
		expect(
			changedOutside(
				request({
					action: "skills",
					path: "/slack/skills/share",
					body: { operation: "share" },
				}),
			),
		).toBe("POST /slack/skills/share")
		expect(
			changedOutside(
				request({
					resource: "reports",
					method: "DELETE",
					path: "/reports/x",
				}),
			),
		).toBe("DELETE /reports/x")
		expect(
			changedOutside(request({ action: "dm", body: { to: "<@U1>" } })),
		).toBe("sent a Slack DM to <@U1>")
		// A Slack method it doesn't know isn't assumed to only read.
		expect(
			changedOutside(
				request({ action: "api", body: { method: "admin.newThing" } }),
			),
		).not.toBeNull()
		expect(changedOutside(request({ action: "ask" }))).not.toBeNull()
	})

	test("known reads don't", () => {
		expect(
			changedOutside(request({ method: "GET", path: "/slack/status" })),
		).toBeNull()
		expect(
			changedOutside(
				request({
					resource: "schedule",
					action: "ab12cd34",
					body: { operation: "history" },
				}),
			),
		).toBeNull()
		expect(
			changedOutside(
				request({
					action: "api",
					body: { method: "conversations.history" },
					slackRead: true,
				}),
			),
		).toBeNull()
		expect(
			changedOutside(
				request({ action: "automate", body: { operation: "list" } }),
			),
		).toBeNull()
		expect(
			changedOutside(
				request({
					resource: "ms",
					action: "request",
					body: { method: "get", path: "me" },
				}),
			),
		).toBeNull()
		expect(
			changedOutside(
				request({
					resource: "ado",
					action: "git",
					path: "/ado/git/x/_git/repo/git-upload-pack",
				}),
			),
		).toBeNull()
		expect(changedOutside(request({ action: "todo" }))).toBeNull()
	})
})
