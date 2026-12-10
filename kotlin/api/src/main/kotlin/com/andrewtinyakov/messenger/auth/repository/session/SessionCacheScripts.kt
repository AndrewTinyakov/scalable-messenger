package com.andrewtinyakov.messenger.auth.repository.session

import org.springframework.data.redis.core.script.RedisScript

private val redisAuthority =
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

internal val findSessionScript = RedisScript.of(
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

internal val fillSessionScript = RedisScript.of(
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

internal val revokeSessionScript = RedisScript.of(
    """
    redis.call('SET', KEYS[2], '1', 'PX', ARGV[1])
    redis.call('DEL', KEYS[1])
    return 1
    """.trimIndent(),
    Long::class.javaObjectType,
)
