import type { Express } from "express"

export function setup(app: Express) {
	app.get("/health", (_req, res) => {
		res.sendStatus(200)
	})
}
