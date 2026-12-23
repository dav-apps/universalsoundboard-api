import assert from "node:assert/strict"
import { once } from "node:events"
import { test } from "node:test"
import express from "express"
import { setup } from "../dist/src/endpoints/health.js"

test("GET /health responds without authentication", async t => {
	const app = express()
	setup(app)
	const server = app.listen(0, "127.0.0.1")
	t.after(() => server.close())
	await once(server, "listening")

	const response = await fetch(`http://127.0.0.1:${server.address().port}/health`)
	assert.equal(response.status, 200)
	assert.equal(await response.text(), "OK")
})
