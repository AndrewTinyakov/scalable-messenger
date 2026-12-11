package com.andrewtinyakov.messenger.infrastructure.redis.monitoring

import io.micrometer.core.instrument.Meter
import io.micrometer.core.instrument.config.MeterFilter
import io.micrometer.core.instrument.config.MeterFilterReply

private const val REDIS_COMMAND_COMPLETION_METER = "lettuce.command.completion"
private const val REDIS_COMMAND_FIRST_RESPONSE_METER = "lettuce.command.firstresponse"
private const val REDIS_LOCAL_ADDRESS_TAG = "local"

internal object RedisClientMeterFilter : MeterFilter {
    override fun accept(
        id: Meter.Id,
    ): MeterFilterReply =
        if (id.name == REDIS_COMMAND_FIRST_RESPONSE_METER) {
            MeterFilterReply.DENY
        } else {
            MeterFilterReply.NEUTRAL
        }

    override fun map(
        id: Meter.Id,
    ): Meter.Id =
        if (id.name == REDIS_COMMAND_COMPLETION_METER) {
            id.replaceTags(
                id.tags.filterNot {
                    it.key == REDIS_LOCAL_ADDRESS_TAG
                },
            )
        } else {
            id
        }
}
