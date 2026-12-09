package rfproto.companion.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import rfproto.companion.DesktopActivity;

public class HelpersTest {
    @Test
    public void spsDetection() {
        // Annex B start codes, 4- and 3-byte, with SPS (type 7).
        assertTrue(VideoEncoder.startsWithSps(new byte[]{0, 0, 0, 1, 0x67, 0x42}, 6));
        assertTrue(VideoEncoder.startsWithSps(new byte[]{0, 0, 1, 0x27, 0x42}, 5));
        // IDR slice (type 5), PPS (type 8) and access unit delimiter (type 9).
        assertFalse(VideoEncoder.startsWithSps(new byte[]{0, 0, 0, 1, 0x65, 1}, 6));
        assertFalse(VideoEncoder.startsWithSps(new byte[]{0, 0, 0, 1, 0x68, 1}, 6));
        assertFalse(VideoEncoder.startsWithSps(new byte[]{0, 0, 0, 1, 0x09, 0x10, 0, 0, 0, 1, 0x67}, 11));
        // Too short, no start code, or the type byte lies past len.
        assertFalse(VideoEncoder.startsWithSps(new byte[]{0, 0, 1}, 3));
        assertFalse(VideoEncoder.startsWithSps(new byte[]{1, 2, 3, 4, 5, 6}, 6));
        assertFalse(VideoEncoder.startsWithSps(new byte[]{0, 0, 0, 1, 0x67}, 4));
        assertFalse(VideoEncoder.startsWithSps(new byte[0], 0));
    }

    @Test
    public void componentValidation() {
        assertTrue(Launcher.validComponent("com.example.app/com.example.app.Main"));
        assertTrue(Launcher.validComponent("com.example.app/.Main"));
        assertTrue(Launcher.validComponent("a/b.C$Inner"));
        assertTrue(Launcher.validComponent(Launcher.DESKTOP));
        assertFalse(Launcher.validComponent(null));
        assertFalse(Launcher.validComponent(""));
        assertFalse(Launcher.validComponent("com.example.app"));
        assertFalse(Launcher.validComponent("/com.example.Main"));
        assertFalse(Launcher.validComponent("com.example/"));
        assertFalse(Launcher.validComponent("-n/x"));
        assertFalse(Launcher.validComponent("com.example/.Main --user 0"));
        assertFalse(Launcher.validComponent("com.example/.Main;reboot"));
        assertFalse(Launcher.validComponent("com..example/.Main"));
        assertFalse(Launcher.validComponent("com.example/.Main\n"));
    }

    @Test
    public void desktopComponentMatchesTheActivity() {
        assertEquals("rfproto.companion/" + DesktopActivity.class.getName(), Launcher.DESKTOP);
    }

    @Test
    public void fakeContextPackages() {
        assertEquals("root", FakeContext.packageFor(0));
        assertEquals("android", FakeContext.packageFor(1000));
        assertEquals("com.android.shell", FakeContext.packageFor(2000));
        assertEquals(null, FakeContext.packageFor(10123));
    }
}
