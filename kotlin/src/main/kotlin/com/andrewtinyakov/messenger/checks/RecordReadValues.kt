package com.andrewtinyakov.messenger.checks

import org.objectweb.asm.Opcodes
import org.objectweb.asm.tree.AbstractInsnNode
import org.objectweb.asm.tree.InsnNode
import org.objectweb.asm.tree.MethodInsnNode
import org.objectweb.asm.tree.analysis.SourceInterpreter
import org.objectweb.asm.tree.analysis.SourceValue

internal class RecordReadValues(
    private val readsColumn: (MethodInsnNode) -> Boolean,
    private val exportsColumns: (MethodInsnNode) -> Boolean,
) : SourceInterpreter(Opcodes.ASM9) {
    private val column = InsnNode(Opcodes.NOP)
    private val collection = InsnNode(Opcodes.NOP)

    fun isColumnValue(
        value: SourceValue,
    ): Boolean = column in value.insns

    fun isColumnCollection(
        value: SourceValue,
    ): Boolean = collection in value.insns

    override fun copyOperation(
        instruction: AbstractInsnNode,
        value: SourceValue,
    ): SourceValue = value

    override fun unaryOperation(
        instruction: AbstractInsnNode,
        value: SourceValue,
    ): SourceValue = if (instruction.opcode == Opcodes.CHECKCAST) {
        value
    } else {
        propagate(super.unaryOperation(instruction, value), isColumnValue(value))
    }

    override fun binaryOperation(
        instruction: AbstractInsnNode,
        first: SourceValue,
        second: SourceValue,
    ): SourceValue = propagate(
        super.binaryOperation(instruction, first, second),
        isColumnValue(first) || isColumnValue(second) || (instruction.opcode == Opcodes.AALOAD && isColumnCollection(first)),
    )

    override fun naryOperation(
        instruction: AbstractInsnNode,
        values: List<SourceValue>,
    ): SourceValue {
        val result = super.naryOperation(instruction, values)
        if (instruction is MethodInsnNode && exportsColumns(instruction)) {
            return SourceValue(result.size, collection)
        }
        val columnRead = instruction is MethodInsnNode &&
            (readsColumn(instruction) || (instruction.isIndexedListRead && isColumnCollection(values.first())))
        val transformsValue = instruction !is MethodInsnNode || !instruction.owner.startsWith("org/jooq/")
        return propagate(result, columnRead || (transformsValue && values.any(::isColumnValue)))
    }

    private fun propagate(
        result: SourceValue,
        fromColumn: Boolean,
    ): SourceValue = if (fromColumn) {
        SourceValue(result.size, column)
    } else {
        result
    }
}

internal val MethodInsnNode.isIndexedListRead: Boolean
    get() = owner == "java/util/List" && name == "get" && desc == "(I)Ljava/lang/Object;"
