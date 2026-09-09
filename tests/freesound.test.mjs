import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"
import axios from "axios"
import { getSound, searchSounds } from "../dist/src/services/freesoundApiService.js"

test("unresponsive Freesound requests are aborted and return an uncached failure", async t => {
	let requests = 0
	const server = createServer(() => { requests++ }) // Accept, but never reply.
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
	t.after(() => {
		server.closeAllConnections()
		return new Promise(resolve => server.close(resolve))
	})
	const originalAdapter = axios.defaults.adapter
	const adapter = axios.getAdapter(originalAdapter)
	axios.defaults.adapter = config => adapter({
		...config,
		url: `http://127.0.0.1:${server.address().port}/`,
		proxy: false
	})
	t.after(() => { axios.defaults.adapter = originalAdapter })
	const timeout = AbortSignal.timeout.bind(AbortSignal)
	t.mock.method(AbortSignal, "timeout", ms => {
		assert.equal(ms, 10000)
		return timeout(200) // Exercise real cancellation without a ten-second test.
	})
	assert.deepEqual(await Promise.all([getSound(123), searchSounds()]), [null, null])
	assert.equal(requests, 2)
})
