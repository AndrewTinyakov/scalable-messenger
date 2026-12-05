package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import org.mockito.Mockito.mock
import org.mockito.Mockito.`when`
import org.postgresql.PGConnection
import java.sql.Connection
import java.sql.Statement

internal class MockListenConnection {
    val connection: Connection = mock(Connection::class.java)
    val postgres: PGConnection = mock(PGConnection::class.java)
    val statement: Statement = mock(Statement::class.java)

    init {
        `when`(connection.createStatement()).thenReturn(statement)
        `when`(connection.unwrap(PGConnection::class.java)).thenReturn(postgres)
    }
}
