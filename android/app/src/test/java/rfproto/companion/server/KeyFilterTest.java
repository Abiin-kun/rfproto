package rfproto.companion.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;

import org.junit.Test;

import java.util.HashSet;
import java.util.Set;

/** Key codes are written as numbers so a wrong KeyEvent constant cannot hide a mistake. */
public class KeyFilterTest {
    private static void add(Set<Integer> s, int from, int to) {
        for (int i = from; i <= to; i++) {
            s.add(i);
        }
    }

    /** What rfproto's PC side sends (nativeAndroidKey in native_ui.go). */
    private static Set<Integer> rfprotoKeys() {
        Set<Integer> s = new HashSet<>();
        s.add(4); // Escape is sent as BACK
        add(s, 7, 16); // 0-9
        add(s, 19, 22); // arrows
        s.add(24);
        s.add(25); // volume
        add(s, 29, 62); // A-Z, comma, period, Alt, Shift, Tab, Space
        add(s, 66, 76); // Enter, Backspace, punctuation
        s.add(82); // Menu (Application key)
        add(s, 85, 88); // media
        s.add(92);
        s.add(93); // page up/down
        add(s, 112, 118); // Delete, Ctrl, Caps/Scroll Lock, Meta
        add(s, 120, 124); // SysRq, Break, Home, End, Insert
        add(s, 131, 161); // F1-F12, Num Lock, numpad
        s.add(164); // volume mute
        return s;
    }

    @Test
    public void exactlyTheExpectedKeysPass() {
        Set<Integer> want = rfprotoKeys();
        // Dropped on purpose although rfproto sends them: Meta starts phone
        // shortcuts and SysRq takes a phone screenshot.
        want.remove(117);
        want.remove(118);
        want.remove(120);
        // Other plain keys a PC client may send.
        for (int k : new int[] {17, 18, 23, 77, 81, 89, 90, 111, 125, 126, 127, 162, 163}) {
            want.add(k);
        }
        for (int code = -5; code <= 1000; code++) {
            assertEquals("keycode " + code, want.contains(code), InputInjector.allowed(code));
        }
    }

    @Test
    public void phoneWideKeysAreDropped() {
        int[] phoneWide = {
            3, // HOME (handled separately, before the filter)
            5, 6, // CALL, ENDCALL
            26, 27, 80, // POWER, CAMERA, FOCUS
            63, 64, 65, // SYM, EXPLORER, ENVELOPE
            79, 83, 84, 91, // HEADSETHOOK, NOTIFICATION, SEARCH, MUTE (microphone)
            117, 118, 120, // META_LEFT, META_RIGHT, SYSRQ
            187, 207, 208, 209, 210, // APP_SWITCH, CONTACTS, CALENDAR, MUSIC, CALCULATOR
            219, 220, 221, 223, 224, // ASSIST, BRIGHTNESS_DOWN/UP, SLEEP, WAKEUP
            231, 276, 284, // VOICE_ASSIST, SOFT_SLEEP, ALL_APPS
            0, -1, Integer.MIN_VALUE, Integer.MAX_VALUE,
        };
        for (int code : phoneWide) {
            assertFalse("keycode " + code, InputInjector.allowed(code));
        }
    }
}
