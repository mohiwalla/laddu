import { expect, test } from "bun:test"
import { cronProblem, nextRun, zonedToUtc } from "./scheduler"

test.each([
	["* * * * *", "2026-10-19T09:01:00.000Z"],
	["*/5 * * * *", "2026-10-19T09:05:00.000Z"],
	["1,3 * * * *", "2026-10-19T09:01:00.000Z"],
	["2-4 * * * *", "2026-10-19T09:02:00.000Z"],
	["0 * * * *", "2026-10-19T10:00:00.000Z"],
])(
	"recurring schedule %s is accepted and finds its next run",
	(cron, expected) => {
		expect(cronProblem(cron)).toBeNull()
		expect(
			nextRun(
				{ cron, timezone: "UTC" },
				new Date("2026-10-19T09:00:30Z"),
			)?.toISOString(),
		).toBe(expected)
	},
)

test("second-based schedules are rejected with the one-minute minimum", () => {
	expect(cronProblem("*/1 * * * * *")).toContain(
		"minimum interval is one minute",
	)
	expect(cronProblem("*/30 * * * * *")).toContain(
		"minimum interval is one minute",
	)
})

test("cron fields out of range are refused, in ranges, lists and steps too", () => {
	for (const cron of [
		"60 * * * *",
		"* 24 * * *",
		"* * 0 * *",
		"* * 32 * *",
		"* * * 0 *",
		"* * * 13 *",
		"* * * * 8",
		"0-60 * * * *",
		"* 1,25 * * *",
		"5-1 * * * *",
		"* * 1-32/2 * *",
	])
		expect(cronProblem(cron)).toContain("range")
	expect(cronProblem("*/0 * * * *")).toContain("step")
	for (const cron of [
		"59 23 31 12 7",
		"0-59/15 0,12 1-31 1-12 0-7",
		"0 9 * * 1-5",
	])
		expect(cronProblem(cron)).toBeNull()
})

test("calendar dates that don't exist are refused instead of rolling over", () => {
	expect(zonedToUtc("2027-02-31 09:00", "UTC")).toBeNull()
	expect(zonedToUtc("2027-04-31 09:00", "Asia/Kolkata")).toBeNull()
	expect(zonedToUtc("2027-13-01 09:00", "UTC")).toBeNull()
	expect(zonedToUtc("2027-01-01 24:00", "UTC")).toBeNull()
	expect(zonedToUtc("2027-01-01 09:60", "UTC")).toBeNull()
	expect(zonedToUtc("2028-02-29 09:00", "UTC")?.toISOString()).toBe(
		"2028-02-29T09:00:00.000Z",
	)
	expect(zonedToUtc("2027-02-28 09:00", "Asia/Kolkata")?.toISOString()).toBe(
		"2027-02-28T03:30:00.000Z",
	)
})
