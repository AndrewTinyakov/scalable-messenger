package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession

internal sealed interface SharedRead {
    data class Answered(
        val session: AuthenticatedSession?,
    ) : SharedRead

    data object Unshared : SharedRead
}
