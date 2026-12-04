package io.github.yet_another_ai.deskfleet.nativedesktop

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ExternalWebUrlTest {
    @Test
    fun opensHttpsAndLocalHttpPreviews() {
        assertEquals("https://example.test/a%2Fb?x=1#section", externalWebUrl("HTTPS://example.test/a%2Fb?x=1#section"))
        assertEquals("http://127.0.0.1:8080/", externalWebUrl("http://127.0.0.1:8080/"))
    }

    @Test
    fun requiresAnAbsoluteWebUrl() {
        assertNull(externalWebUrl(null))
        assertNull(externalWebUrl("/preview"))
        assertNull(externalWebUrl("sample:document"))
        assertNull(externalWebUrl("https:///preview"))
    }
}
