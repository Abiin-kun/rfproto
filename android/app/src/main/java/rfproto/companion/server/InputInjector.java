package rfproto.companion.server;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Turns the Go core's input events into Android input on one virtual display.
 * Called on the server's input thread only.
 */
final class InputInjector {
    /** Text longer than this is pasted instead of typed key by key. */
    private static final int MAX_TYPED = 64;
    private static final int META_META = KeyEvent.META_META_ON | KeyEvent.META_META_LEFT_ON
            | KeyEvent.META_META_RIGHT_ON;

    interface Host {
        ClipboardManager clipboard();

        /** HOME was pressed on the desktop display. */
        void desktopHome(int displayId);

        void log(String line);
    }

    /** Pointer and key state of one display. */
    private static final class State {
        int buttons;
        long mouseDown;
        final LinkedHashMap<Integer, float[]> touches = new LinkedHashMap<>();
        long touchDown;
        final Map<Integer, Integer> repeats = new HashMap<>();
        final Map<Integer, Long> keyDown = new HashMap<>();
    }

    private final Host host;
    private final Map<Integer, State> states = new HashMap<>();
    private final KeyCharacterMap charMap = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD);

    InputInjector(Host host) {
        this.host = host;
    }

    /** Forgets a display's state when it closes. */
    void forget(int displayId) {
        states.remove(displayId);
    }

    void inject(int displayId, boolean desktop, JSONObject e) {
        State st = states.get(displayId);
        if (st == null) {
            st = new State();
            states.put(displayId, st);
        }
        float x = e.optInt("x");
        float y = e.optInt("y");
        switch (e.optString("t")) {
            case "move":
                mouseMove(displayId, st, x, y);
                break;
            case "button":
                mouseButton(displayId, st, x, y, e.optInt("button"), e.optBoolean("down"));
                break;
            case "wheel":
                mouse(displayId, st.buttons == 0 ? SystemClock.uptimeMillis() : st.mouseDown,
                        MotionEvent.ACTION_SCROLL, x, y, st.buttons, e.optInt("scroll"), 0);
                break;
            case "key":
                key(displayId, desktop, st, e.optInt("key"), e.optBoolean("down"), e.optInt("meta"));
                break;
            case "text":
                text(displayId, e.optString("text"));
                break;
            case "touch":
                touch(displayId, st, e.optString("action"), e.optInt("pointer"), x, y,
                        (float) e.optDouble("pressure", 1));
                break;
            default:
                break;
        }
    }

    // ---- mouse ----

    private static int androidButton(int button) {
        switch (button) {
            case 1:
                return MotionEvent.BUTTON_PRIMARY;
            case 2:
                return MotionEvent.BUTTON_TERTIARY;
            case 3:
                return MotionEvent.BUTTON_SECONDARY;
            default:
                return 0;
        }
    }

    private void mouseMove(int displayId, State st, float x, float y) {
        if (st.buttons != 0) {
            mouse(displayId, st.mouseDown, MotionEvent.ACTION_MOVE, x, y, st.buttons, 0, 0);
        } else {
            long now = SystemClock.uptimeMillis();
            mouse(displayId, now, MotionEvent.ACTION_HOVER_MOVE, x, y, 0, 0, 0);
        }
    }

    private void mouseButton(int displayId, State st, float x, float y, int pcButton, boolean down) {
        int b = androidButton(pcButton);
        if (b == 0) {
            return;
        }
        if (down) {
            if ((st.buttons & b) != 0) {
                return;
            }
            if (st.buttons == 0) {
                st.mouseDown = SystemClock.uptimeMillis();
                st.buttons = b;
                mouse(displayId, st.mouseDown, MotionEvent.ACTION_DOWN, x, y, b, 0, 0);
            } else {
                st.buttons |= b;
            }
            mouse(displayId, st.mouseDown, MotionEvent.ACTION_BUTTON_PRESS, x, y, st.buttons, 0, b);
        } else {
            if ((st.buttons & b) == 0) {
                return;
            }
            st.buttons &= ~b;
            mouse(displayId, st.mouseDown, MotionEvent.ACTION_BUTTON_RELEASE, x, y, st.buttons, 0, b);
            if (st.buttons == 0) {
                mouse(displayId, st.mouseDown, MotionEvent.ACTION_UP, x, y, 0, 0, 0);
            }
        }
    }

    private void mouse(int displayId, long downTime, int action, float x, float y, int buttons,
            int vscroll, int actionButton) {
        MotionEvent.PointerProperties p = new MotionEvent.PointerProperties();
        p.id = 0;
        p.toolType = MotionEvent.TOOL_TYPE_MOUSE;
        MotionEvent.PointerCoords c = new MotionEvent.PointerCoords();
        c.x = x;
        c.y = y;
        c.pressure = buttons != 0 || action == MotionEvent.ACTION_DOWN ? 1 : 0;
        c.size = 1;
        if (vscroll != 0) {
            c.setAxisValue(MotionEvent.AXIS_VSCROLL, vscroll);
        }
        MotionEvent ev = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), action, 1,
                new MotionEvent.PointerProperties[] {p}, new MotionEvent.PointerCoords[] {c}, 0,
                buttons, 1f, 1f, 0, 0, InputDevice.SOURCE_MOUSE, 0);
        if (actionButton != 0) {
            Hidden.setActionButton(ev, actionButton);
        }
        send(ev, displayId);
    }

    // ---- touch ----

    private void touch(int displayId, State st, String action, int pointer, float x, float y,
            float pressure) {
        float[] at = {x, y, pressure > 0 ? pressure : 1};
        switch (action) {
            case "down":
                if (st.touches.containsKey(pointer)) {
                    st.touches.put(pointer, at);
                    touchEvent(displayId, st, MotionEvent.ACTION_MOVE);
                    return;
                }
                st.touches.put(pointer, at);
                if (st.touches.size() == 1) {
                    st.touchDown = SystemClock.uptimeMillis();
                    touchEvent(displayId, st, MotionEvent.ACTION_DOWN);
                } else {
                    touchEvent(displayId, st, MotionEvent.ACTION_POINTER_DOWN
                            | (index(st, pointer) << MotionEvent.ACTION_POINTER_INDEX_SHIFT));
                }
                break;
            case "move":
                if (st.touches.containsKey(pointer)) {
                    st.touches.put(pointer, at);
                    touchEvent(displayId, st, MotionEvent.ACTION_MOVE);
                }
                break;
            case "up":
                if (!st.touches.containsKey(pointer)) {
                    return;
                }
                st.touches.put(pointer, at);
                if (st.touches.size() == 1) {
                    touchEvent(displayId, st, MotionEvent.ACTION_UP);
                } else {
                    touchEvent(displayId, st, MotionEvent.ACTION_POINTER_UP
                            | (index(st, pointer) << MotionEvent.ACTION_POINTER_INDEX_SHIFT));
                }
                st.touches.remove(pointer);
                break;
            case "cancel":
                if (!st.touches.isEmpty()) {
                    touchEvent(displayId, st, MotionEvent.ACTION_CANCEL);
                    st.touches.clear();
                }
                break;
            default:
                break;
        }
    }

    private static int index(State st, int pointer) {
        int i = 0;
        for (Integer id : st.touches.keySet()) {
            if (id == pointer) {
                return i;
            }
            i++;
        }
        return 0;
    }

    private void touchEvent(int displayId, State st, int action) {
        int n = st.touches.size();
        MotionEvent.PointerProperties[] props = new MotionEvent.PointerProperties[n];
        MotionEvent.PointerCoords[] coords = new MotionEvent.PointerCoords[n];
        int i = 0;
        for (Map.Entry<Integer, float[]> t : st.touches.entrySet()) {
            props[i] = new MotionEvent.PointerProperties();
            props[i].id = t.getKey();
            props[i].toolType = MotionEvent.TOOL_TYPE_FINGER;
            coords[i] = new MotionEvent.PointerCoords();
            coords[i].x = t.getValue()[0];
            coords[i].y = t.getValue()[1];
            coords[i].pressure = t.getValue()[2];
            coords[i].size = 1;
            i++;
        }
        MotionEvent ev = MotionEvent.obtain(st.touchDown, SystemClock.uptimeMillis(), action, n,
                props, coords, 0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0);
        send(ev, displayId);
    }

    // ---- keys and text ----

    /**
     * Keys passed on to a PC window: typing, editing, navigation, function and
     * numpad keys, plus volume and media playback, which act on the phone as a
     * whole on purpose. Everything else is dropped, because Android acts on it
     * for the whole phone whatever display it is sent to: power, camera and
     * focus, call keys, microphone mute, screenshot (SysRq), app-launch keys,
     * assistant, search, notifications, brightness, the Meta (Windows) key.
     */
    static boolean allowed(int code) {
        if ((code >= KeyEvent.KEYCODE_0 && code <= KeyEvent.KEYCODE_DPAD_CENTER)
                || (code >= KeyEvent.KEYCODE_A && code <= KeyEvent.KEYCODE_SPACE)
                || (code >= KeyEvent.KEYCODE_ENTER && code <= KeyEvent.KEYCODE_AT)
                || (code >= KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE && code <= KeyEvent.KEYCODE_MEDIA_FAST_FORWARD)
                || (code >= KeyEvent.KEYCODE_ESCAPE && code <= KeyEvent.KEYCODE_SCROLL_LOCK)
                || (code >= KeyEvent.KEYCODE_BREAK && code <= KeyEvent.KEYCODE_MEDIA_PAUSE)
                || (code >= KeyEvent.KEYCODE_F1 && code <= KeyEvent.KEYCODE_VOLUME_MUTE)) {
            return true;
        }
        switch (code) {
            case KeyEvent.KEYCODE_BACK:
            case KeyEvent.KEYCODE_VOLUME_UP:
            case KeyEvent.KEYCODE_VOLUME_DOWN:
            case KeyEvent.KEYCODE_PLUS:
            case KeyEvent.KEYCODE_MENU:
            case KeyEvent.KEYCODE_PAGE_UP:
            case KeyEvent.KEYCODE_PAGE_DOWN:
                return true;
            default:
                return false;
        }
    }

    private void key(int displayId, boolean desktop, State st, int code, boolean down, int meta) {
        if (code == KeyEvent.KEYCODE_HOME) {
            // HOME would act on the phone screen; on the desktop it brings the
            // desktop launcher back.
            if (desktop && !down) {
                host.desktopHome(displayId);
            }
            return;
        }
        if (!allowed(code)) {
            return;
        }
        // Meta (Windows key) combinations are system shortcuts on the phone.
        meta &= ~META_META;
        long now = SystemClock.uptimeMillis();
        int repeat = 0;
        long downTime = now;
        if (down) {
            Integer r = st.repeats.get(code);
            repeat = r == null ? 0 : r + 1;
            st.repeats.put(code, repeat);
            if (repeat == 0) {
                st.keyDown.put(code, now);
            }
            Long t = st.keyDown.get(code);
            downTime = t != null ? t : now;
        } else {
            st.repeats.remove(code);
            Long t = st.keyDown.remove(code);
            downTime = t != null ? t : now;
        }
        KeyEvent ev = new KeyEvent(downTime, now, down ? KeyEvent.ACTION_DOWN : KeyEvent.ACTION_UP,
                code, repeat, meta, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0,
                InputDevice.SOURCE_KEYBOARD);
        send(ev, displayId);
    }

    private void text(int displayId, String text) {
        if (text.isEmpty()) {
            return;
        }
        KeyEvent[] events = text.length() <= MAX_TYPED ? charMap.getEvents(text.toCharArray()) : null;
        if (events != null) {
            for (KeyEvent ev : events) {
                send(ev, displayId);
            }
            return;
        }
        // Characters the virtual keyboard cannot type (or long text) go through
        // the clipboard. This replaces the phone's clipboard content.
        ClipboardManager cm = host.clipboard();
        if (cm == null) {
            host.log("text dropped: no clipboard");
            return;
        }
        try {
            cm.setPrimaryClip(ClipData.newPlainText("rfproto", text));
        } catch (RuntimeException e) {
            host.log("text dropped: clipboard refused it: " + e);
            return;
        }
        List<KeyEvent> paste = new ArrayList<>();
        long now = SystemClock.uptimeMillis();
        paste.add(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_PASTE, 0, 0,
                KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD));
        paste.add(new KeyEvent(now, now, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_PASTE, 0, 0,
                KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD));
        for (KeyEvent ev : paste) {
            send(ev, displayId);
        }
    }

    private void send(InputEvent ev, int displayId) {
        try {
            Hidden.setDisplayId(ev, displayId);
            if (!Hidden.injectInputEvent(ev, Hidden.INJECT_ASYNC)) {
                host.log("input event refused on display " + displayId);
            }
        } catch (RuntimeException e) {
            host.log("input injection failed: " + e);
        } finally {
            if (ev instanceof MotionEvent) {
                ((MotionEvent) ev).recycle();
            }
        }
    }
}
