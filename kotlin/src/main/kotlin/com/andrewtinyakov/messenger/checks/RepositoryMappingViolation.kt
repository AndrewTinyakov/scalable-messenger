package com.andrewtinyakov.messenger.checks

internal data class RepositoryMappingViolation(
    val owner: String,
    val sourceFile: String?,
    val line: Int,
    val message: String,
)
