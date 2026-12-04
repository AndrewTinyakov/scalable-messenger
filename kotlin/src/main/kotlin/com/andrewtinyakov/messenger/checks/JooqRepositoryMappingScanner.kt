package com.andrewtinyakov.messenger.checks

import org.objectweb.asm.ClassReader
import org.objectweb.asm.Handle
import org.objectweb.asm.Opcodes.AALOAD
import org.objectweb.asm.Opcodes.ACC_PRIVATE
import org.objectweb.asm.Type
import org.objectweb.asm.tree.ClassNode
import org.objectweb.asm.tree.InvokeDynamicInsnNode
import org.objectweb.asm.tree.LineNumberNode
import org.objectweb.asm.tree.MethodInsnNode
import org.objectweb.asm.tree.MethodNode
import org.objectweb.asm.tree.analysis.Analyzer

internal class JooqRepositoryMappingScanner(
    private val jooq: JooqPlainSqlApi,
    classes: List<ClassReader>,
) {
    private val parents = classes.associate {
        it.className to (listOfNotNull(it.superName) + it.interfaces)
    }
    private val records = mutableMapOf<String, Boolean>()

    fun scan(
        classes: List<ClassReader>,
    ): List<RepositoryMappingViolation> = classes.filter {
        repositoryCode(it.className)
    }
        .flatMap { reader ->
            val owner = ClassNode()
            reader.accept(owner, ClassReader.SKIP_FRAMES)
            val inlineLines = kotlinInlineCallSites(owner.sourceDebug)
            owner.methods.flatMap { method ->
                scan(owner.name, method)
                    .map { (line, message) ->
                        RepositoryMappingViolation(owner.name, owner.sourceFile, inlineLines[line] ?: line, message)
                    }
            }
        }

    private fun scan(
        owner: String,
        method: MethodNode,
    ): List<Pair<Int, String>> = buildList {
        val instructions = method.instructions.toArray()
        val outsideMapper = method.access and ACC_PRIVATE == 0 || method.name.substringBefore('-') != "toModel" ||
            Type.getArgumentTypes(method.desc).none(::isRecord)
        val requiresAnalysis = instructions.filterIsInstance<MethodInsnNode>()
            .any { call ->
                isColumnCollection(call) || (outsideMapper && buildsModel(call))
            }
        val values = RecordReadValues(::readsColumn, ::isColumnCollection)
        val frames = if (requiresAnalysis) {
            Analyzer(values).analyze(owner, method)
        } else {
            null
        }
        var line = 0
        for ((index, instruction) in instructions.withIndex()) {
            when {
                instruction is LineNumberNode -> {
                    line = instruction.line
                }

                instruction is MethodInsnNode && positionalColumn(instruction.target) -> {
                    add(line to "Read jOOQ columns by field or generated record property. Found ${instruction.name}.")
                }

                instruction is InvokeDynamicInsnNode -> {
                    for (handle in instruction.bsmArgs.filterIsInstance<Handle>()) {
                        if (positionalColumn(JooqMethod(handle.owner, handle.name, handle.desc))) {
                            add(line to "Read jOOQ columns by field or generated record property. Found ${handle.name}.")
                        }
                    }
                }

                else -> {
                    val frame = frames?.get(index) ?: continue
                    if (instruction.opcode == AALOAD && values.isColumnCollection(frame.getStack(frame.stackSize - 2))) {
                        add(line to "Read jOOQ columns by field or generated record property. Found an indexed record array read.")
                    }
                    if (instruction is MethodInsnNode) {
                        val argumentTypes = Type.getArgumentTypes(instruction.desc)
                        val firstArgument = frame.stackSize - argumentTypes.size
                        if (instruction.isIndexedListRead && values.isColumnCollection(frame.getStack(firstArgument - 1))) {
                            add(line to "Read jOOQ columns by field or generated record property. Found an indexed record list read.")
                        }
                        if (outsideMapper && buildsModel(instruction) && argumentTypes.indices.any {
                                isRecord(argumentTypes[it]) || values.isColumnValue(frame.getStack(firstArgument + it))
                            }
                        ) {
                            val model = instruction.owner.substringAfterLast('/')
                            add(line to "${method.name.substringBefore('-')} builds $model from a jOOQ row. Use a private toModel mapper.")
                        }
                    }
                }
            }
        }
    }

    private fun positionalColumn(
        call: JooqMethod,
    ): Boolean = when {
        call.owner == "org/jooq/Records" && call.name == "mapping" -> {
            true
        }

        isRecord(call.owner) -> {
            (
                call.descriptor.startsWith("()") && ordinalAccessor.matches(call.name)
            ) || (
                call.descriptor.startsWith("(I") && call.name in recordColumnReaders
            )
        }

        inherits(call.owner, "org/jooq/Result") -> {
            (call.name == "getValue" && call.descriptor.startsWith("(II")) ||
                (call.name in resultColumnReaders && call.descriptor.startsWith("(I"))
        }

        inherits(call.owner, "org/jooq/ResultQuery") -> {
            call.name in indexedFetches && call.descriptor.startsWith("(I")
        }

        else -> {
            false
        }
    }

    private fun readsColumn(
        call: MethodInsnNode,
    ): Boolean = if (isRecord(call.owner)) {
        (call.name in recordColumnReaders && Type.getArgumentTypes(call.desc).isNotEmpty()) ||
            (call.desc.startsWith("()") && ordinalAccessor.matches(call.name)) ||
            (call.owner.startsWith(GENERATED_RECORDS) && call.name.startsWith("get") && call.desc.startsWith("()"))
    } else {
        (call.name == "getValue" || call.name in resultColumnReaders) && inherits(call.owner, "org/jooq/Result")
    }

    private fun isColumnCollection(
        call: MethodInsnNode,
    ): Boolean = call.name in setOf("intoArray", "intoList") && call.desc.startsWith("()") && isRecord(call.owner)

    private fun isRecord(
        type: Type,
    ): Boolean = type.sort == Type.OBJECT && isRecord(type.internalName)

    private fun isRecord(
        owner: String,
    ): Boolean = records.getOrPut(owner) {
        inherits(owner, "org/jooq/Record")
    }

    private fun inherits(
        owner: String,
        ancestor: String,
    ): Boolean = jooq.inherits(owner, ancestor, parents)

    private fun buildsModel(
        call: MethodInsnNode,
    ): Boolean = call.name in modelBuilders && (
        packageParts(call.owner).getOrNull(1) == "model" || call.owner in persistenceProjections
    )

    private fun repositoryCode(
        owner: String,
    ): Boolean {
        val parts = packageParts(owner)
        val sourceClass = owner.substringAfterLast('/')
        return parts.getOrNull(1) == "repository" ||
            (parts.firstOrNull() == "infrastructure" && sourceClass.substringBefore('$').matches(infrastructureRepository))
    }

    private fun packageParts(
        owner: String,
    ): List<String> = if (owner.startsWith(MESSENGER_PACKAGE)) {
        owner.removePrefix(MESSENGER_PACKAGE).substringBeforeLast('/', "").split('/')
    } else {
        emptyList()
    }

    private val MethodInsnNode.target: JooqMethod
        get() = JooqMethod(owner, name, desc)

    private companion object {
        const val MESSENGER_PACKAGE = "com/andrewtinyakov/messenger/"
        const val GENERATED_RECORDS = "${MESSENGER_PACKAGE}infrastructure/database/generated/tables/records/"
        val ordinalAccessor = Regex("(value|component)([1-9]|1[0-9]|2[0-2])")
        val infrastructureRepository = Regex("Jooq.+Repository(Kt)?")
        val recordColumnReaders = setOf("get", "getValue", "original")
        val resultColumnReaders = setOf("getValues", "intoArray", "intoGroups", "intoMap", "intoSet")
        val indexedFetches =
            setOf("fetch", "fetchOne", "fetchSingle", "fetchAny", "fetchOptional", "fetchArray", "fetchSet", "fetchGroups", "fetchMap")
        val modelBuilders = setOf("<init>", "copy", "copy\$default")
        val persistenceProjections = setOf(
            "${MESSENGER_PACKAGE}chat/repository/directory/ChatSummary",
            "${MESSENGER_PACKAGE}infrastructure/outbox/OutboxMessage",
            "${MESSENGER_PACKAGE}infrastructure/outbox/backlog/OutboxBacklog",
        )
    }
}
