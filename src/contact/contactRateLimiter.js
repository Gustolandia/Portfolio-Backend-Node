import { isIP } from "node:net";
import { Redis } from "@upstash/redis";
import { getHeader } from "../http/headers.js";

const DEFAULT_LIMIT = 5;
const DEFAULT_WINDOW_SECONDS = 15 * 60;
const CONSUME_WINDOW = `
local count = redis.call("INCR", KEYS[1])
local ttl = redis.call("TTL", KEYS[1])
if ttl < 0 then
  redis.call("EXPIRE", KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

function hasRedisEnvironment() {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

export function getClientIp(event = {}) {
  const ip = getHeader(event.headers, "x-nf-client-connection-ip")?.trim() || "";
  return isIP(ip) ? ip : "unknown";
}

export function contactRateLimitKey(event = {}) {
  return `contact-message:${getClientIp(event)}`;
}

export class InMemoryContactRateLimiter {
  constructor({ limit = DEFAULT_LIMIT, windowSeconds = DEFAULT_WINDOW_SECONDS } = {}) {
    this.limit = limit;
    this.windowSeconds = windowSeconds;
    this.attempts = new Map();
  }

  async consume(key) {
    const now = Date.now();
    const current = this.attempts.get(key);

    if (!current || current.expiresAt <= now) {
      const expiresAt = now + this.windowSeconds * 1000;
      this.attempts.set(key, { count: 1, expiresAt });

      return {
        allowed: true,
        remaining: Math.max(this.limit - 1, 0),
        retryAfterSeconds: this.windowSeconds
      };
    }

    current.count += 1;

    return {
      allowed: current.count <= this.limit,
      remaining: Math.max(this.limit - current.count, 0),
      retryAfterSeconds: Math.ceil((current.expiresAt - now) / 1000)
    };
  }
}

export class RedisContactRateLimiter {
  constructor({
    limit = DEFAULT_LIMIT,
    redis = Redis.fromEnv(),
    windowSeconds = DEFAULT_WINDOW_SECONDS
  } = {}) {
    this.limit = limit;
    this.redis = redis;
    this.windowSeconds = windowSeconds;
  }

  async consume(key) {
    const namespacedKey = `rate-limit:${key}`;
    const [count, ttl] = await this.redis.eval(CONSUME_WINDOW, [namespacedKey], [this.windowSeconds]);
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(ttl) || ttl < 0) {
      throw new Error("Invalid contact rate-limit response");
    }

    return {
      allowed: count <= this.limit,
      remaining: Math.max(this.limit - count, 0),
      retryAfterSeconds: Math.max(1, ttl)
    };
  }
}

export function createContactRateLimiter(options = {}) {
  if (options.redis || hasRedisEnvironment()) {
    return new RedisContactRateLimiter(options);
  }

  return new InMemoryContactRateLimiter(options);
}
