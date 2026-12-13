package com.andrewtinyakov.messenger.shared.crypto

import com.github.benmanes.caffeine.cache.Caffeine
import java.security.SecureRandom
import java.time.Duration
import java.util.Base64
import java.util.HexFormat
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

class MessageProtection(
    private val roots: Map<Int, ByteArray>,
    private val transport: ByteArray?,
    cacheEntries: Long,
    ttl: Duration,
) {
    val enabled = roots.isNotEmpty()
    private val current = roots.keys.maxOrNull()
    private val keys = Caffeine.newBuilder().maximumSize(cacheEntries).expireAfterWrite(ttl).build<String, ByteArray>()
    private val random = SecureRandom()

    init {
        require(
            roots.all {
                it.key > 0 && it.value.size == 32
            },
        )
        require(transport == null || transport.size == 32)
    }

    fun seal(
        chat: String,
        id: String,
        revision: Long,
        text: String,
    ): ProtectedBody = ProtectedBody(chat, id, revision, encrypt(chat, id, revision, text))

    fun open(
        body: ProtectedBody,
    ): String = decrypt(body.chatId, body.messageId, body.revision, body.stored)

    private fun encrypt(
        chat: String,
        id: String,
        revision: Long,
        text: String,
    ): String {
        val version = current ?: return text
        val context = "body:$version:$chat:$id:$revision"
        val sealed = seal(chatKey(version, chat), context, text.toByteArray())
        return "gcm1.$version." + Base64.getEncoder().encodeToString(sealed)
    }

    fun decrypt(
        chat: String,
        id: String,
        revision: Long,
        text: String,
    ): String {
        if (current == null || text.isEmpty()) {
            return text
        }
        val parts = text.split('.', limit = 3)
        require(parts.size == 3)
        require(parts.first() == "gcm1")
        val version = parts[1].toInt()
        val context = "body:$version:$chat:$id:$revision"
        return open(chatKey(version, chat), context, Base64.getDecoder().decode(parts[2])).decodeToString(throwOnInvalidSequence = true)
    }

    fun fingerprint(
        digest: String,
        previous: String? = null,
    ): String {
        val active = current ?: return digest
        val version = previous?.substringBefore('.')?.toInt() ?: active
        val signature = derive(roots.getValue(version), "send-fingerprint:$digest")
        return "$version." + HexFormat.of().formatHex(signature)
    }

    fun fingerprintMatches(
        digest: String,
        prepared: String,
        stored: String,
    ): Boolean = stored == prepared || stored == fingerprint(digest, stored)

    fun requireTransport() {
        require(current == null || transport != null) {
            "Encrypted broker delivery requires a transport key"
        }
    }

    fun openCommand(
        bytes: ByteArray,
        batch: Boolean,
    ): ByteArray {
        if (current == null) {
            return bytes
        }
        return open(
            requireNotNull(transport),
            if (batch) {
                "batch"
            } else {
                "send"
            },
            bytes,
        )
    }

    fun sealPublication(
        channel: String,
        json: String,
    ): String? {
        if (current == null) {
            return null
        }
        return Base64.getEncoder().encodeToString(seal(requireNotNull(transport), channel, json.toByteArray()))
    }

    private fun chatKey(
        version: Int,
        chat: String,
    ): ByteArray = keys.get("$version:$chat") {
        derive(roots.getValue(version), "chat:$it")
    }

    private fun seal(
        root: ByteArray,
        context: String,
        clear: ByteArray,
    ): ByteArray {
        val salt = ByteArray(SALT_BYTES).also(random::nextBytes)
        return salt + cipher(Cipher.ENCRYPT_MODE, root, context, salt).doFinal(clear)
    }

    private fun open(
        root: ByteArray,
        context: String,
        bytes: ByteArray,
    ): ByteArray {
        require(bytes.size >= OVERHEAD)
        val salt = bytes.copyOfRange(0, SALT_BYTES)
        return cipher(Cipher.DECRYPT_MODE, root, context, salt).doFinal(bytes, SALT_BYTES, bytes.size - SALT_BYTES)
    }

    private fun cipher(
        mode: Int,
        root: ByteArray,
        context: String,
        salt: ByteArray,
    ): Cipher {
        val purpose = "messenger-v1:$context"
        val key = derive(root, "$purpose:" + HexFormat.of().formatHex(salt))
        return Cipher.getInstance("AES/GCM/NoPadding")
            .apply {
                init(mode, SecretKeySpec(key, "AES"), GCMParameterSpec(128, salt, 0, 12))
                updateAAD(purpose.toByteArray())
            }
    }

    private fun derive(
        root: ByteArray,
        label: String,
    ): ByteArray = Mac.getInstance("HmacSHA256")
        .run {
            init(SecretKeySpec(root, "HmacSHA256"))
            doFinal(label.toByteArray())
        }

    companion object {
        private const val SALT_BYTES = 24
        const val OVERHEAD = SALT_BYTES + 16
        val plaintext = MessageProtection(emptyMap(), null, 1, Duration.ofSeconds(1))
    }
}
