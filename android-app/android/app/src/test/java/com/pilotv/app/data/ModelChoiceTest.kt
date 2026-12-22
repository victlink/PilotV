package com.pilotv.app.data

import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ModelChoiceTest {
    @Test
    fun autoChoiceKeepsNoProviderFields() {
        val json = ModelChoice("auto").asJson()
        assertEquals("auto", json["mode"]?.toString()?.trim('"'))
        assertNull(json["provider"])
        assertNull(json["model"])
    }

    @Test
    fun explicitChoiceRoundTrips() {
        val choice = ModelChoice("model", "local-executor", "workbuddy::hy4std")
        val parsed = ModelChoice.parse(choice.asJson())
        assertEquals(choice, parsed)
        assertEquals("local-executor/workbuddy::hy4std", parsed?.id)
    }

    @Test
    fun malformedChoiceIsIgnored() {
        assertNull(ModelChoice.parse(null))
        assertNull(ModelChoice.parse(kotlinx.serialization.json.buildJsonObject { }))
    }
}
