package com.andrewtinyakov.messenger.message

import com.andrewtinyakov.messenger.shared.crypto.MessageProtection
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test
import tools.jackson.databind.json.JsonMapper
import java.nio.file.Path
import java.time.Duration
import java.util.Base64
import java.util.HexFormat
import javax.crypto.AEADBadTagException
import kotlin.io.path.readBytes

class MessageProtectionTests {
    private val fixtures = Path.of("../../contracts/fixtures")
    private val fixture = JsonMapper.builder().build().readTree(fixtures.resolve("transport.json").readBytes())
    private val key = HexFormat.of().parseHex(fixture.path("key").stringValue())
    private val roots = mapOf(1 to key)
    private val protection = MessageProtection(roots, key, 1, Duration.ofMinutes(1))

    @Test
    fun `broker envelopes authenticate command kind and bytes`() {
        val command = Base64.getDecoder().decode(fixture.path("command").stringValue())
        assertArrayEquals(fixtures.resolve("valid/send-command.json").readBytes(), protection.openCommand(command, false))
        assertThrows(AEADBadTagException::class.java) {
            protection.openCommand(command, true)
        }
        val batch = Base64.getDecoder().decode(fixture.path("batch").stringValue())
        assertArrayEquals(fixtures.resolve("valid/send-batch-command.json").readBytes(), protection.openCommand(batch, true))
        assertThrows(AEADBadTagException::class.java) {
            protection.openCommand(batch, false)
        }
        command[0] = (command[0].toInt() xor 1).toByte()
        assertThrows(AEADBadTagException::class.java) {
            protection.openCommand(command, false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            MessageProtection(roots, null, 1, Duration.ofMinutes(1)).requireTransport()
        }
    }

    @Test
    fun `rotation preserves historical reads and retry checks without allowing ciphertext swaps`() {
        val body = "界".repeat(4000)
        val encrypted = protection.encrypt("chat", "id", 1, body)
        assertNotEquals(body, encrypted)
        assertNotEquals(encrypted, protection.encrypt("chat", "id", 1, body))
        val rotated = MessageProtection(
            roots + (
                2 to ByteArray(32) {
                    42
                }
            ),
            key,
            1,
            Duration.ofSeconds(5),
        )
        val fingerprint = protection.fingerprint("hash")
        assertNotEquals(fingerprint, rotated.fingerprint("hash"))
        assertEquals(fingerprint, rotated.fingerprint("hash", fingerprint))
        assertEquals(body, rotated.decrypt("chat", "id", 1, encrypted))
        assertThrows(AEADBadTagException::class.java) {
            rotated.decrypt("other", "id", 1, encrypted)
        }
        assertThrows(AEADBadTagException::class.java) {
            rotated.decrypt("chat", "other", 1, encrypted)
        }
        assertThrows(AEADBadTagException::class.java) {
            rotated.decrypt("chat", "id", 2, encrypted)
        }
    }
}
