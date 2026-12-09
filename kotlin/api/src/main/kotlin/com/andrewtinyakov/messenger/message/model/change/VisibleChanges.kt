package com.andrewtinyakov.messenger.message.model.change

import com.andrewtinyakov.messenger.message.model.visibility.VisibilitySnapshot

data class VisibleChanges(
    val snapshot: VisibilitySnapshot,
    val changes: List<VisibleChange>,
)
