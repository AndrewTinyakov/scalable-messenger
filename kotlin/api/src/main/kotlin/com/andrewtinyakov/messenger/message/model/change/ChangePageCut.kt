package com.andrewtinyakov.messenger.message.model.change

data class ChangePageCut<T>(
    val rows: List<T>,
    val nextSeq: Long,
)

fun <T> cutChangePage(
    rows: List<T>,
    limit: Int,
    throughSeq: Long,
    seq: (T) -> Long,
): ChangePageCut<T>? {
    if (rows.size <= limit) {
        return ChangePageCut(rows, throughSeq)
    }
    val overflow = seq(rows[limit])
    val complete = rows.filter {
        seq(it) < overflow
    }
    return complete.takeIf {
        it.isNotEmpty()
    }
        ?.let {
            ChangePageCut(it, seq(it.last()))
        }
}
