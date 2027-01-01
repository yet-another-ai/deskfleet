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
        assertFalse(tracker.recordOpenedExternalUrl("https://user:pass@localhost:54321/docs"))

        assertTrue(tracker.recordOpenedExternalUrl("http://127.0.0.1:54321/docs?tab=api#intro"))
        val content = buildPortNotificationContent(tracker.snapshot())
        assertNotNull(content)
        assertEquals("Port forwarding active", content!!.title)
        assertEquals("localhost:54321 \u2192 localhost:5173", content.text)
        assertEquals("http://localhost:54321/docs?tab=api#intro", content.primaryUrl)
        assertEquals(1, content.actions.size)
        assertEquals("Open localhost:54321", content.actions.single().label)
        assertEquals("http://localhost:54321/docs?tab=api#intro", content.actions.single().url)

        // Preserves https:// scheme and localhost / 127.0.0.1 host on TLS forwards.
        assertTrue(tracker.recordOpenedExternalUrl("https://localhost:54321/secure?tls=1"))
        assertEquals("https://localhost:54321/secure?tls=1", buildPortNotificationContent(tracker.snapshot())!!.primaryUrl)

        tracker.recordCreate(
            """{"op":"create","peerId":"p-ip","targetHost":"127.0.0.1","targetPort":8443}""",
            """{"result":{"localPort":54443}}""",
        )
        assertTrue(tracker.recordOpenedExternalUrl("https://127.0.0.1:54443/health"))
        assertEquals("https://127.0.0.1:54443/health", buildPortNotificationContent(tracker.snapshot())!!.primaryUrl)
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

    @Test
    fun serviceTimeoutAndDrainClearActiveEntriesAndRejectStaleInFlightCreates() {
        val tracker = PortForwardingTracker()
        val gen1 = tracker.beginCreate("p1")
        assertTrue(
            tracker.recordCreate(
                """{"op":"create","peerId":"p1","targetHost":"localhost","targetPort":5173}""",
                """{"result":{"localPort":54321}}""",
                gen1,
            ),
        )

        // Start a second create before timeout fires; timeout/drain must invalidate it.
        val staleGen = tracker.beginCreate("p-in-flight")
        val drained = tracker.drain()
        assertEquals(listOf("p1"), drained.map { it.peerId })
        assertTrue(tracker.snapshot().isEmpty())
        assertFalse(
            tracker.recordCreate(
                """{"op":"create","peerId":"p-in-flight","targetHost":"localhost","targetPort":5174}""",
                """{"result":{"localPort":54322}}""",
                staleGen,
            ),
        )
        assertTrue(tracker.snapshot().isEmpty())

        // serviceTimeout event clears all active entries as well.
        val gen2 = tracker.beginCreate("p2")
        assertTrue(
            tracker.recordCreate(
                """{"op":"create","peerId":"p2","targetHost":"localhost","targetPort":5175}""",
                """{"result":{"localPort":54323}}""",
                gen2,
            ),
        )
        assertTrue(tracker.recordEvent(buildServiceTimeoutEventJson()))
        assertTrue(tracker.snapshot().isEmpty())
    }

    @Test
    fun earlyErrorOrCloseInvalidatesInFlightCreate() {
        val tracker = PortForwardingTracker()
        val errorGen = tracker.beginCreate("p-err")
        assertFalse(tracker.recordEvent("""{"peerId":"p-err","kind":"error","error":"peer dropped early"}"""))
        assertFalse(
            tracker.recordCreate(
                """{"op":"create","peerId":"p-err","targetHost":"localhost","targetPort":5173}""",
                """{"result":{"localPort":54324}}""",
                errorGen,
            ),
        )
        assertTrue(tracker.snapshot().isEmpty())

        val closeGen = tracker.beginCreate("p-close")
        assertFalse(tracker.recordClose("""{"op":"close","peerId":"p-close"}"""))
        assertFalse(
            tracker.recordCreate(
                """{"op":"create","peerId":"p-close","targetHost":"localhost","targetPort":5173}""",
                """{"result":{"localPort":54325}}""",
                closeGen,
            ),
        )
        assertTrue(tracker.snapshot().isEmpty())
    }
}
