import { createClient } from "redis"

type Client = ReturnType<typeof createClient>

export interface CacheStore {
	get(key: string): Promise<string | null>
	set(key: string, value: string, options: { EX: number }): Promise<unknown>
}

// A TCP connection can stay "ready" after a network interruption. Bound every
// command and discard that connection on timeout, including its pending queue.
export class RedisCache implements CacheStore {
	private client: Client
	private timer: ReturnType<typeof setInterval> | undefined
	private recovering: Promise<void> | undefined
	private generation = 0
	private stopped = true

	constructor(
		private clientFactory: () => Client,
		private timeoutMs = 1000,
		private healthIntervalMs = 30000,
		private connectTimeoutMs = 5000
	) {}

	start() {
		if (!this.stopped) return
		this.stopped = false
		this.client = this.clientFactory()
		this.connect()
		this.timer = setInterval(() => {
			if (this.recovering) return
			if (this.client.isReady) {
				void this.execute(() => this.client.ping()).catch(() => {})
			} else {
				this.recover(this.generation)
			}
		}, this.healthIntervalMs)
		this.timer.unref()
	}

	async stop() {
		this.stopped = true
		clearInterval(this.timer)
		this.generation++
		if (this.client?.isOpen) await this.client.disconnect()
		await this.recovering
	}

	get(key: string) {
		return this.execute(() => this.client.get(key))
	}

	set(key: string, value: string, options: { EX: number }) {
		return this.execute(() => this.client.set(key, value, options))
	}

	private connect() {
		const generation = this.generation
		// socket.connectTimeout only covers TCP, not a stalled Redis handshake.
		let timer: ReturnType<typeof setTimeout> | undefined
		const arm = () => {
			timer ??= setTimeout(() => this.recover(generation), this.connectTimeoutMs)
		}
		const clear = () => {
			clearTimeout(timer)
			timer = undefined
		}
		// Native reconnects after a socket error need the same deadline as startup.
		this.client.on("reconnecting", arm)
		this.client.on("ready", clear)
		this.client.on("end", clear)
		arm()
		void this.client.connect().catch(clear)
	}

	private recover(generation: number) {
		if (this.stopped || this.recovering || generation != this.generation) return
		this.generation++
		console.warn("Redis operation timed out; reconnecting and bypassing cache")
		this.recovering = (async () => {
			if (this.client.isOpen) await this.client.disconnect()
			if (!this.stopped) {
				// Never reopen the old client while its handshake/retry loop unwinds.
				// A fresh client prevents stale callbacks from marking a dead socket ready.
				this.client = this.clientFactory()
				this.connect()
			}
		})().catch(() => {
			console.warn("Redis connection recovery failed")
		}).finally(() => {
			this.recovering = undefined
		})
	}

	private async execute<T>(command: () => Promise<T>): Promise<T> {
		if (this.stopped || this.recovering || !this.client.isReady) {
			throw new Error("Redis cache unavailable")
		}
		const generation = this.generation
		let timer: ReturnType<typeof setTimeout>
		try {
			return await Promise.race([
				command(),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => {
						reject(new Error("Redis command timed out"))
						this.recover(generation)
					}, this.timeoutMs)
				})
			])
		} finally {
			clearTimeout(timer)
		}
	}
}

export function createRedisCache() {
	return new RedisCache(() => {
		const client = createClient({
			url: process.env.REDIS_URL,
			database: process.env.ENVIRONMENT == "production" ? 7 : 6,
			disableOfflineQueue: true,
			commandsQueueMaxLength: 1000,
			socket: {
				connectTimeout: 5000,
				keepAlive: 5000,
				reconnectStrategy: retries =>
					Math.min(100 * 2 ** Math.min(retries, 6), 5000)
			}
		})
		client.on("error", () => console.warn("Redis connection error; cache unavailable"))
		client.on("ready", () => console.info("Redis cache connected"))
		return client
	})
}
