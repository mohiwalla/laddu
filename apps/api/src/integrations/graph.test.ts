import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as graph from "./graph"
import * as microsoft from "./microsoft"

const settings: microsoft.Settings = {
	clientId: "test-client",
	tenant: "organizations",
	graphScopes: [],
}
const person: microsoft.Person = {
	teamId: "T00000001",
	userId: "U00000001",
}

const nativeFetch = globalThis.fetch
const spies: { mockRestore(): void }[] = []

function track<T extends { mockRestore(): void }>(spy: T): T {
	spies.push(spy)
	return spy
}

function mockToken(value = "test-graph-token") {
	return track(spyOn(microsoft, "accessToken").mockResolvedValue(value))
}

function mockFetch(
	handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
	return track(
		spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (
					input: Parameters<typeof fetch>[0],
					init?: RequestInit,
				) => {
					const url =
						input instanceof Request ? input.url : String(input)
					return handler(url, init)
				},
				{ preconnect: nativeFetch.preconnect },
			),
		),
	)
}

afterEach(() => {
	while (spies.length) spies.pop()!.mockRestore()
})

describe("graph.request headers", () => {
	test("forwards workbook-session-id in any casing while stripping disallowed headers", async () => {
		mockToken()
		const seenHeaders: Record<string, string>[] = []
		mockFetch((_url, init) => {
			seenHeaders.push(
				Object.fromEntries(new Headers(init?.headers).entries()),
			)
			return Response.json({ ok: true })
		})

		const first = await graph.request(settings, person, {
			method: "POST",
			path: "me/drive/items/abc/workbook/closeSession",
			headers: {
				"Workbook-Session-Id": "session-mixed-case",
				"If-Match": '"etag-1"',
				"x-evil": "nope",
				cookie: "sid=secret",
				authorization: "Bearer attacker",
			},
		})
		expect(first.status).toBe(200)
		expect(seenHeaders[0]).toMatchObject({
			"workbook-session-id": "session-mixed-case",
			"if-match": '"etag-1"',
			authorization: "Bearer test-graph-token",
		})
		expect(seenHeaders[0]?.["x-evil"]).toBeUndefined()
		expect(seenHeaders[0]?.cookie).toBeUndefined()

		const second = await graph.request(settings, person, {
			method: "POST",
			path: "me/drive/items/abc/workbook/worksheets('Sheet1')/range(address='A1')/insert",
			body: { shift: "Down" },
			headers: {
				"WORKBOOK-SESSION-ID": "session-upper-case",
			},
		})
		expect(second.status).toBe(200)
		expect(seenHeaders[1]?.["workbook-session-id"]).toBe(
			"session-upper-case",
		)
	})
})

describe("graph.request retries", () => {
	test("retries transient 429 honoring Retry-After and succeeds", async () => {
		mockToken()
		const sleeps: number[] = []
		const sleep = async (ms: number) => {
			sleeps.push(ms)
		}
		let calls = 0
		mockFetch(() => {
			calls++
			if (calls === 1)
				return new Response(
					JSON.stringify({
						error: {
							code: "TooManyRequests",
							message: "Slow down",
						},
					}),
					{ status: 429, headers: { "Retry-After": "2" } },
				)
			return Response.json({ id: "sheet-1" })
		})

		const result = await graph.request(
			settings,
			person,
			{ path: "me/drive/items/abc/workbook/worksheets" },
			{ sleep },
		)
		expect(result.status).toBe(200)
		expect(JSON.parse(result.text)).toEqual({ id: "sheet-1" })
		expect(calls).toBe(2)
		expect(sleeps).toEqual([2000])
	})

	test("caps numeric Retry-After delay at 10 seconds", async () => {
		mockToken()
		const sleeps: number[] = []
		const sleep = async (ms: number) => {
			sleeps.push(ms)
		}
		let calls = 0
		mockFetch(() => {
			calls++
			if (calls === 1)
				return new Response("Too Many Requests", {
					status: 429,
					headers: { "Retry-After": "60" },
				})
			return Response.json({ ok: true })
		})

		const result = await graph.request(
			settings,
			person,
			{ path: "me" },
			{ sleep },
		)
		expect(result.status).toBe(200)
		expect(calls).toBe(2)
		expect(sleeps).toEqual([10_000])
	})

	test.each([500, 502, 503, 504])(
		"retries transient %i with backoff and succeeds on later attempt",
		async status => {
			mockToken()
			const sleeps: number[] = []
			const sleep = async (ms: number) => {
				sleeps.push(ms)
			}
			let calls = 0
			mockFetch(() => {
				calls++
				if (calls <= 2)
					return new Response(
						JSON.stringify({
							error: {
								code: "GeneralException",
								message: "Temporary error",
							},
						}),
						{ status },
					)
				return Response.json({ recovered: true })
			})

			const result = await graph.request(
				settings,
				person,
				{
					method: "POST",
					path: "me/drive/items/abc/workbook/worksheets('Sheet1')/range(address='A1:B2')/copyFrom",
					body: { sourceRange: "Sheet1!A1:B2" },
					headers: { "Workbook-Session-Id": "sess-1" },
				},
				{ sleep },
			)
			expect(result.status).toBe(200)
			expect(JSON.parse(result.text)).toEqual({ recovered: true })
			expect(calls).toBe(3)
			expect(sleeps).toEqual([500, 1500])
		},
	)

	test.each([400, 404])(
		"fails immediately without retry on non-retryable %i",
		async status => {
			mockToken()
			const sleeps: number[] = []
			const sleep = async (ms: number) => {
				sleeps.push(ms)
			}
			let calls = 0
			mockFetch(() => {
				calls++
				return new Response(
					JSON.stringify({
						error: {
							code: "InvalidArgument",
							message: "Bad request",
						},
					}),
					{ status },
				)
			})

			const result = await graph.request(
				settings,
				person,
				{ path: "me/drive/items/missing" },
				{ sleep },
			)
			expect(result.status).toBe(status)
			expect(result.text).toContain(`HTTP ${status}`)
			expect(result.text).toContain("InvalidArgument: Bad request")
			expect(calls).toBe(1)
			expect(sleeps).toEqual([])
		},
	)

	test("returns the last error cleanly after exhausting retries", async () => {
		mockToken()
		const sleeps: number[] = []
		const sleep = async (ms: number) => {
			sleeps.push(ms)
		}
		let calls = 0
		mockFetch(() => {
			calls++
			return new Response(
				JSON.stringify({
					error: {
						code: "ServiceNotAvailable",
						message: `Attempt ${calls} unavailable`,
					},
				}),
				{ status: 503 },
			)
		})

		const result = await graph.request(
			settings,
			person,
			{ path: "me/drive/items/abc/workbook/worksheets" },
			{ sleep },
		)
		expect(result.status).toBe(503)
		expect(result.text).toBe(
			"Microsoft Graph refused it (HTTP 503): ServiceNotAvailable: Attempt 3 unavailable",
		)
		expect(calls).toBe(3)
		expect(sleeps).toEqual([500, 1500])
	})

	test("keeps 403 token-refresh retry intact", async () => {
		let tokenCount = 0
		track(
			spyOn(microsoft, "accessToken").mockImplementation(async () => {
				tokenCount++
				return `token-${tokenCount}`
			}),
		)
		const forget = track(
			spyOn(microsoft, "forgetToken").mockResolvedValue(undefined),
		)
		const authHeaders: string[] = []
		mockFetch((_url, init) => {
			authHeaders.push(
				new Headers(init?.headers).get("authorization") ?? "",
			)
			if (authHeaders.length === 1)
				return new Response(
					JSON.stringify({
						error: {
							code: "AccessDenied",
							message: "Access is denied",
						},
					}),
					{ status: 403 },
				)
			return Response.json({ value: [] })
		})

		const result = await graph.request(settings, person, {
			path: "me/messages",
		})
		expect(result.status).toBe(200)
		expect(forget).toHaveBeenCalledTimes(1)
		expect(authHeaders).toEqual(["Bearer token-1", "Bearer token-2"])
	})
})
