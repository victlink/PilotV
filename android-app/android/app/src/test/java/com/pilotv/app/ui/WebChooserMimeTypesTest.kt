package com.pilotv.app.ui

import org.junit.Assert.assertArrayEquals
import org.junit.Test

class WebChooserMimeTypesTest {
    private val resolver: (String) -> String? = { ext ->
        when (ext) {
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "pdf" -> "application/pdf"
            "md" -> "text/markdown"
            else -> null
        }
    }

    @Test
    fun mapsExtensionsAndKeepsMimeTypes() {
        val result = normalizeChooserMimeTypes(
            listOf("image/*", ".PNG", "image/*", ".pdf", "text/plain"),
            resolver,
        )
        assertArrayEquals(arrayOf("image/*", "image/png", "application/pdf", "text/plain"), result)
    }

    @Test
    fun fallsBackToAnyWhenExtensionCannotBeResolved() {
        assertArrayEquals(
            arrayOf("*/*"),
            normalizeChooserMimeTypes(listOf(".nope-not-a-real-extension"), resolver),
        )
        assertArrayEquals(
            arrayOf("*/*"),
            normalizeChooserMimeTypes(listOf("image/*", ".nope"), resolver),
        )
    }

    @Test
    fun treatsWildcardAndBlankAsAny() {
        assertArrayEquals(arrayOf("*/*"), normalizeChooserMimeTypes(emptyList(), resolver))
        assertArrayEquals(arrayOf("*/*"), normalizeChooserMimeTypes(null, resolver))
        assertArrayEquals(arrayOf("*/*"), normalizeChooserMimeTypes(listOf("", "  "), resolver))
        assertArrayEquals(arrayOf("*/*"), normalizeChooserMimeTypes(listOf("image/png", "*/*"), resolver))
        assertArrayEquals(arrayOf("*/*"), normalizeChooserMimeTypes(listOf("*"), resolver))
    }

    @Test
    fun splitsCommaSeparatedAcceptString() {
        val result = normalizeChooserMimeTypes(listOf(".png, .jpg,application/pdf"), resolver)
        assertArrayEquals(arrayOf("image/png", "image/jpeg", "application/pdf"), result)
    }
}
