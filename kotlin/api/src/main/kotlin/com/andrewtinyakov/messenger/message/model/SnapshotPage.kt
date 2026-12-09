package com.andrewtinyakov.messenger.message.model

import com.andrewtinyakov.messenger.message.model.visibility.VisibilitySnapshot

data class SnapshotPage(
    val snapshot: VisibilitySnapshot,
    val page: VisiblePage,
)
