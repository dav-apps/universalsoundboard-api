import assert from "node:assert/strict"
import { test } from "node:test"
import { cachingResolver } from "../dist/src/services/cachingService.js"

const info = { path: { typename: "Query", key: "listSounds" } }
const data = { total: 1, items: [{ uuid: "freesound:123" }] }
const resolve = async () => ({ caching: true, data })
const run = (redis, resolver = resolve) => cachingResolver(null, {}, { redis }, info, resolver)

test("cache hit does not call the source", async () => {
	assert.deepEqual(await run({ get: async () => JSON.stringify(data) }, () => {
		assert.fail("source should not be called")
	}), data)
})

test("cache miss writes value and one-day TTL in the same command", async () => {
	let written
	assert.equal(await run({
		get: async () => null,
		set: async (...args) => { written = args }
	}), data)
	assert.deepEqual(written, ["Query-listSounds", JSON.stringify(data), { EX: 86400 }])
})

test("read and write failures do not break a successful query", async () => {
	const fail = async () => { throw new Error("Redis unavailable") }
	assert.equal(await run({ get: fail, set: fail }), data)
})

test("malformed cached JSON falls back to the source", async () => {
	assert.equal(await run({ get: async () => "{broken", set: async () => {} }), data)
})

test("a null upstream result is not cached or dereferenced", async () => {
	assert.equal(await run({
		get: async () => null,
		set: async () => assert.fail("must not cache an upstream failure")
	}, async () => null), null)
})

test("source errors still propagate", async () => {
	await assert.rejects(run({ get: async () => null }, async () => {
		throw new Error("upstream failed")
	}), /upstream failed/)
})

test("disabled caching never touches Redis", async () => {
	const original = process.env.CACHING
	process.env.CACHING = "false"
	try {
		assert.equal(await run(undefined), data)
		assert.equal(await run(undefined, async () => null), null)
	} finally {
		if (original === undefined) delete process.env.CACHING
		else process.env.CACHING = original
	}
})
