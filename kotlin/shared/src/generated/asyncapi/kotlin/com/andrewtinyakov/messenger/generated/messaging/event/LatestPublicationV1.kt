package com.andrewtinyakov.messenger.generated.messaging.event


data class LatestPublicationV1(
    val data: LatestChatActivityV1? = null,
    val control: LatestControl? = null,
    val userIds: List<String>? = null,
    val stale: Boolean? = null,
)