package com.andrewtinyakov.messenger.auth.repository.session

import org.springframework.data.redis.core.ReactiveStringRedisTemplate
import org.springframework.data.redis.core.script.RedisScript
import reactor.core.publisher.Mono
import java.time.Duration
import java.time.Instant

internal class SessionCacheScripts(
    private val redis: ReactiveStringRedisTemplate,
) {
    fun find(
        keys: SessionCacheKeys,
    ): Mono<SessionLookupReply> = redis.execute(findSessionScript, keys.scriptKeys).next()
        .map(::decodeLookup)
        .defaultIfEmpty(SessionLookupReply.Refused)

    fun fill(
        keys: SessionCacheKeys,
        authority: RedisAuthority,
        deadline: Instant,
        payload: String,
    ): Mono<FillReply> = redis.execute(
        fillSessionScript,
        keys.scriptKeys,
        listOf(authority.value, deadline.toEpochMilli().toString(), payload),
    ).next()
        .map(::decodeFill)
        .switchIfEmpty(
            Mono.error {
                IllegalStateException("Redis returned no session cache fill reply")
            },
        )

    fun fence(
        keys: SessionCacheKeys,
        lifetime: Duration,
    ): Mono<FenceReply> = redis.execute(revokeSessionScript, keys.scriptKeys, listOf(lifetime.toMillis().toString())).next()
        .map {
            if (it == FENCE_CONFIRMED) {
                FenceReply.CONFIRMED
            } else {
                FenceReply.UNCONFIRMED
            }
        }
        .defaultIfEmpty(FenceReply.UNCONFIRMED)

    private fun decodeFill(
        reply: Long,
    ): FillReply = when (reply) {
        FILL_ACCEPTED -> FillReply.ACCEPTED
        FILL_REJECTED -> FillReply.REJECTED
        else -> throw IllegalStateException("Redis returned an unexpected session cache fill reply")
    }

    private fun decodeLookup(
        reply: String,
    ): SessionLookupReply {
        val authority = RedisAuthority(reply.substringBefore(ENTRY_SEPARATOR))
        val payload = reply.substringAfter(ENTRY_SEPARATOR)
        return if (payload.isEmpty()) {
            SessionLookupReply.Miss(authority)
        } else {
            SessionLookupReply.Found(authority, payload)
        }
    }

    private companion object {
        const val ENTRY_SEPARATOR = '\n'
        const val FILL_ACCEPTED = 1L
        const val FILL_REJECTED = 0L
        const val FENCE_CONFIRMED = 1L

        val redisAuthority =
            """
            local function authority()
                local info = redis.call('INFO', 'server', 'replication')
                if not string.match(info, '\nrole:master\r\n') then return nil end
                local runId = string.match(info, '\nrun_id:(%x+)\r\n')
                local replicationId = string.match(info, '\nmaster_replid:(%x+)\r\n')
                if not runId or not replicationId then return nil end
                return runId .. ':' .. replicationId
            end
            """.trimIndent()

        val findSessionScript: RedisScript<String> = RedisScript.of(
            redisAuthority + "\n" +
                """
                if redis.call('EXISTS', KEYS[2]) == 1 then return nil end
                local current = authority()
                if not current then return nil end
                local prefix = current .. '\n'
                local cached = redis.call('GET', KEYS[1])
                if cached and string.sub(cached, 1, #prefix) == prefix then return cached end
                return prefix
                """.trimIndent(),
            String::class.java,
        )

        val fillSessionScript: RedisScript<Long> = RedisScript.of(
            redisAuthority + "\n" +
                """
                if redis.call('EXISTS', KEYS[2]) == 1 or authority() ~= ARGV[1] then return 0 end
                local now = redis.call('TIME')
                local millis = now[1] * 1000 + math.floor(now[2] / 1000)
                if tonumber(ARGV[2]) <= millis then return 0 end
                local payload = ARGV[1] .. '\n' .. ARGV[3]
                if redis.call('SET', KEYS[1], payload, 'PXAT', ARGV[2], 'NX') then return 1 end
                return 0
                """.trimIndent(),
            Long::class.javaObjectType,
        )

        val revokeSessionScript: RedisScript<Long> = RedisScript.of(
            """
            redis.call('SET', KEYS[2], '1', 'PX', ARGV[1])
            redis.call('DEL', KEYS[1])
            return 1
            """.trimIndent(),
            Long::class.javaObjectType,
        )
    }
}
