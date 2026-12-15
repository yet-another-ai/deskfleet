package io.github.yet_another_ai.deskfleet.nativedesktop

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PortForwardingStateTest {
    @Test
    fun tracksForwardLifecycleAcrossCreateCloseAndErrorEvents() {
        val tracker = PortForwardingTracker()
        assertTrue(tracker.snapshot().isEmpty())
        assertNull(buildPortNotificationContent(tracker.snapshot()))

        assertFalse(
            tracker.recordCreate(
                """{"op":"create","peerId":"p1","targetHost":"localhost","targetPort":5173}""",
                """{"error":"bind failed"}""",
            ),
        )
        assertTrue(tracker.snapshot().isEmpty())

        assertTrue(
            tracker.recordCreate(
                """{"op":"create","peerId":"p1","targetHost":"localhost","targetPort":5173}""",
                """{"result":{"localPort":54321}}""",
            ),
        )
        assertEquals(1, tracker.snapshot().size)
        assertEquals("http://localhost:54321", tracker.snapshot().single().openUrl)

        // Non-error events keep the active forward.
        assertFalse(tracker.recordEvent("""{"peerId":"p1","kind":"open"}"""))
        assertEquals(1, tracker.snapshot().size)

        // Error events remove the peer.
        assertTrue(tracker.recordEvent("""{"peerId":"p1","kind":"error","error":"closed"}"""))
        assertTrue(tracker.snapshot().isEmpty())

        // Explicit close removes only the matching peer.
        assertTrue(
            tracker.recordCreate(
                """{"op":"create","peerId":"p2","targetHost":"::1","targetPort":3000}""",
                """{"result":{"localPort":41000}}""",
            ),
        )
        assertTrue(tracker.recordClose("""{"op":"close","peerId":"p2"}"""))
        assertFalse(tracker.recordClose("""{"op":"close","peerId":"p2"}"""))
        assertTrue(tracker.snapshot().isEmpty())
    }

    @Test
    fun updatesOpenUrlWhenExternalBrowserOpensMatchingLoopbackForward() {
        val tracker = PortForwardingTracker()
        tracker.recordCreate(
            """{"op":"create","peerId":"p1","targetHost":"localhost","targetPort":5173}""",
            """{"result":{"localPort":54321}}""",
        )

        assertFalse(tracker.recordOpenedExternalUrl("https://example.com/docs"))
        assertFalse(tracker.recordOpenedExternalUrl("http://127.0.0.1:9999/other"))

        assertTrue(tracker.recordOpenedExternalUrl("http://127.0.0.1:54321/docs?tab=api#intro"))
        val content = buildPortNotificationContent(tracker.snapshot())
        assertNotNull(content)
        assertEquals("Port forwarding active", content!!.title)
        assertEquals("localhost:54321 \u2192 localhost:5173", content.text)
        assertEquals("http://localhost:54321/docs?tab=api#intro", content.primaryUrl)
        assertEquals(1, content.actions.size)
        assertEquals("Open localhost:54321", content.actions.single().label)
        assertEquals("http://localhost:54321/docs?tab=api#intro", content.actions.single().url)
    }

    @Test
    fun formatsMultiForwardNotificationWithLatestPrimaryAndAtMostThreeActions() {
        val tracker = PortForwardingTracker()
        for (index in 1..4) {
            tracker.recordCreate(
                """{"op":"create","peerId":"p$index","targetHost":"${if (index == 4) "::1" else "localhost"}","targetPort":${3000 + index}}""",
                """{"result":{"localPort":${50000 + index}}}""",
            )
        }

        val content = buildPortNotificationContent(tracker.snapshot())
        assertNotNull(content)
        assertEquals("4 forwarded ports active", content!!.title)
        assertEquals("http://localhost:50004", content.primaryUrl)
        assertEquals("localhost:50004, localhost:50003, localhost:50002, localhost:50001", content.text)
        assertTrue(content.expandedText!!.startsWith("localhost:50004 \u2192 [::1]:3004"))
        assertEquals(
            listOf("Open :50004", "Open :50003", "Open :50002"),
            content.actions.map { it.label },
        )
    }
}
