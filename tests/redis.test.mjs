import assert from "node:assert/strict"
import { createServer } from "node:net"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { createClient } from "redis"
import { RedisCache } from "../dist/src/services/redisService.js"
import { cachingResolver } from "../dist/src/services/cachingService.js"

async function waitFor(predicate) {
	const deadline = Date.now() + 3000
	while (!predicate()) {
		assert.ok(Date.now() < deadline, "condition did not become true")
		await delay(10)
	}
}

// Real node-redis TCP traffic against a small RESP server reproduces a half-open
// connection without a production Redis or external test dependencies.
async function fixture(t, healthInterval = 30000, initiallyPaused = false) {
	const sockets = new Set()
	const values = new Map()
	let connections = 0
	let paused = initiallyPaused
	const server = createServer(socket => {
		connections++
		sockets.add(socket)
		socket.on("close", () => sockets.delete(socket))
		socket.on("error", () => {})
		let buffer = Buffer.alloc(0)
		socket.on("data", chunk => {
			buffer = Buffer.concat([buffer, chunk])
			while (buffer.length) {
				const line = buffer.indexOf("\r\n")
				if (line < 0) return
				const count = Number(buffer.subarray(1, line).toString())
				const args = []
				let offset = line + 2
				for (let i = 0; i < count; i++) {
					const end = buffer.indexOf("\r\n", offset)
					if (end < 0) return
					const length = Number(buffer.subarray(offset + 1, end).toString())
					if (buffer.length < end + 2 + length + 2) return
					args.push(buffer.subarray(end + 2, end + 2 + length).toString())
					offset = end + 2 + length + 2
				}
				buffer = buffer.subarray(offset)
				if (paused) continue
				switch (args[0]) {
					case "GET": {
						const value = values.get(args[1])
						socket.write(value === undefined ? "$-1\r\n" : `$${Buffer.byteLength(value)}\r\n${value}\r\n`)
						break
					}
					case "SET":
						values.set(args[1], args[2])
						socket.write("+OK\r\n")
						break
					case "PING": socket.write("+PONG\r\n"); break
					default: socket.write("+OK\r\n")
				}
			}
		})
	})
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
	let client
	const cache = new RedisCache(() => {
		client = createClient({
			url: `redis://127.0.0.1:${server.address().port}`,
			database: 6,
			disableOfflineQueue: true,
			commandsQueueMaxLength: 1000,
			socket: { reconnectStrategy: () => 10, connectTimeout: 100 }
		})
		client.on("error", () => {})
		return client
	}, 100, healthInterval, 200)
	t.after(async () => {
		await cache.stop()
		for (const socket of sockets) socket.destroy()
		await new Promise(resolve => server.close(resolve))
	})
	cache.start()
	if (!initiallyPaused) await waitFor(() => client.isReady)
	return {
		cache, get client() { return client }, values, sockets,
		pause: value => { paused = value },
		connections: () => connections
	}
}

test("half-open Redis serves source data and recovers without an API restart", async t => {
	const f = await fixture(t)
	await f.cache.set("working", "before", { EX: 60 })
	assert.equal(await f.cache.get("working"), "before")
	f.pause(true)
	assert.equal(f.client.isReady, true)
	const start = Date.now()
	const data = { total: 1, items: [{ uuid: "freesound:123" }] }
	assert.equal(await cachingResolver(null, {}, { redis: f.cache },
		{ path: { typename: "Query", key: "listSounds" } },
		async () => ({ caching: true, data })), data)
	assert.ok(Date.now() - start < 1500, "catalog must not wait indefinitely")
	f.pause(false)
	await waitFor(() => f.client.isReady && f.connections() >= 2)
	await f.cache.set("working", "after", { EX: 60 })
	assert.equal(await f.cache.get("working"), "after")
	await waitFor(() => f.sockets.size === 1)
})

test("concurrent stuck commands recover once and release the old socket", async t => {
	const f = await fixture(t)
	f.pause(true)
	const results = await Promise.allSettled(Array.from({ length: 50 }, () => f.cache.get("stuck")))
	assert.ok(results.every(result => result.status === "rejected"))
	f.pause(false)
	await waitFor(() => f.client.isReady && f.connections() >= 2)
	assert.equal(f.connections(), 2)
	await waitFor(() => f.sockets.size === 1)
	assert.equal(await f.cache.get("missing"), null)
})

test("health probe repairs an idle half-open connection", async t => {
	const f = await fixture(t, 30)
	f.pause(true)
	await waitFor(() => f.connections() >= 2)
	f.pause(false)
	await waitFor(() => f.client.isReady)
	assert.equal(await f.cache.get("missing"), null)
})

test("cache can be stopped during recovery and restarted", async t => {
	const f = await fixture(t)
	f.pause(true)
	await assert.rejects(f.cache.get("stuck"))
	await f.cache.stop()
	assert.equal(f.client.isOpen, false)
	f.pause(false)
	f.cache.start()
	await waitFor(() => f.client.isReady)
	assert.equal(await f.cache.get("missing"), null)
})

test("stalled startup handshake does not block queries and is retried", async t => {
	const f = await fixture(t, 30000, true)
	await assert.rejects(f.cache.get("missing"), /unavailable/)
	await waitFor(() => f.connections() >= 2)
	f.pause(false)
	await waitFor(() => f.client.isReady)
	assert.equal(await f.cache.get("missing"), null)
})

test("repeated outages recover without accumulating sockets", async t => {
	const f = await fixture(t)
	for (let i = 0; i < 10; i++) {
		const previous = f.connections()
		f.pause(true)
		await assert.rejects(f.cache.get("stuck"))
		f.pause(false)
		await waitFor(() => f.client.isReady && f.connections() > previous)
		assert.equal(await f.cache.get("missing"), null)
		await waitFor(() => f.sockets.size === 1)
	}
})

test("stalled cache write still returns the successfully loaded data", async t => {
	const f = await fixture(t)
	const data = { total: 0, items: [] }
	assert.equal(await cachingResolver(null, {}, { redis: f.cache },
		{ path: { typename: "Query", key: "listSounds" } },
		async () => { f.pause(true); return { caching: true, data } }), data)
})

test("native reconnect with a stalled handshake is also bounded", async t => {
	const f = await fixture(t)
	f.pause(true)
	for (const socket of f.sockets) socket.destroy()
	await waitFor(() => f.connections() >= 3)
	f.pause(false)
	await waitFor(() => f.client.isReady)
	assert.equal(await f.cache.get("missing"), null)
	await waitFor(() => f.sockets.size === 1)
})
