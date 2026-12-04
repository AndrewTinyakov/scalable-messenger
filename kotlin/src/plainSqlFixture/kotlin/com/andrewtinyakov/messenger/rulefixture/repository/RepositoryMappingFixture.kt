package com.andrewtinyakov.messenger.rulefixture.repository

import com.andrewtinyakov.messenger.rulefixture.model.RepositoryProbe
import org.jooq.DSLContext
import org.jooq.Field
import org.jooq.Record
import org.jooq.Record1
import org.jooq.Records
import org.jooq.Result
import org.jooq.impl.DSL

class RepositoryMappingFixture(
    private val db: DSLContext,
    private val field: Field<String>,
) {
    fun ordinal(
        row: Record1<String>,
    ): String = row.value1()

    fun indexed(
        row: Record,
        index: Int,
    ): Any? = row[index]

    fun indexedValue(
        row: Record,
        index: Int,
    ): String? = row.getValue(index, String::class.java)

    fun destructured(
        row: Record1<String>,
    ): String {
        val (value) = row
        return value
    }

    fun ordinalReference(): (Record1<String>) -> String = Record1<String>::value1

    fun indexedArray(
        row: Record,
        index: Int,
    ): Any? = row.intoArray()[index]

    fun indexedList(
        row: Record,
        index: Int,
    ): Any? {
        val columns = row.intoList()
        return columns[index]
    }

    fun indexedResult(
        rows: Result<*>,
    ): Any? = rows.getValue(0, 0)

    fun indexedFetch(): Any? = db.select(field).fetchOne(0)

    fun recordMapping(): RepositoryProbe? = db.select(field).fetchOne(Records.mapping(::RepositoryProbe))

    fun inline(): RepositoryProbe? = db.select(field)
        .fetchOne { row ->
            RepositoryProbe(row[field]!!)
        }

    fun mappedLocal(
        row: Record,
    ): RepositoryProbe {
        val value = row[field]!!.trim()
        return RepositoryProbe(value)
    }

    fun mappedCopy(
        model: RepositoryProbe,
        row: Record,
    ): RepositoryProbe = model.copy(value = row[field]!!)

    fun Record.toModel(): RepositoryProbe = RepositoryProbe(get(field)!!)

    private fun Record.toWrongName(): RepositoryProbe = RepositoryProbe(get(field)!!)

    fun valid(): RepositoryProbe? = db.select(field).fetchOne()?.toModel(field)

    private fun Record.toModel(
        selected: Field<String>,
    ): RepositoryProbe = RepositoryProbe(get(selected)!!)

    fun scalar(): RepositoryProbe? = db.select(field).fetchOne(field)?.let(::RepositoryProbe)

    fun unrelated(
        row: Record,
        value: String,
    ): RepositoryProbe {
        check(row[field] != null)
        return RepositoryProbe(value)
    }

    fun applicationModel(
        value: String,
    ): RepositoryProbe = RepositoryProbe(value)

    fun rowExpression(): Field<String> = DSL.row(field).field(0, String::class.java)!!

    fun fieldMetadata(
        row: Record,
    ): Field<*>? = row.field(0)

    fun namedResult(
        rows: Result<*>,
    ): String? = rows.getValue(0, field)

    fun ordinaryIndex(
        values: List<String>,
    ): String = values[0]
}
