package rfproto.companion.server;

import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.os.Build;
import android.os.Handler;
import android.os.PowerManager;
import android.view.Display;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;

/**
 * One virtual display rendered into an H.264 encoder: a separate screen on
 * which apps run, not a mirror of the phone's screen. Called on the server's
 * control thread only.
 */
final class VirtualScreen {
    // Error codes the PC understands (see the Go core).
    static final int CODE_GENERIC = 1;
    static final int CODE_PERMISSION = 145;
    static final int CODE_NO_ENCODER = 3859;
    static final int CODE_ENCODER_LOST = 3861;

    static final class ScreenException extends Exception {
        private static final long serialVersionUID = 1L;
        final int code;

        ScreenException(int code, String message) {
            super(message);
            this.code = code;
        }
    }

    final long id;
    final boolean desktop;
    private final Server server;
    private final String codec;
    private VirtualDisplay display;
    private VideoEncoder encoder;
    private PowerManager.WakeLock wakeLock;
    int displayId = -1;
    int user;
    int width;
    int height;

    // Watching the launched app (see Server.pollTasks).
    long watchFrom;
    int misses;

    private VirtualScreen(Server server, long id, boolean desktop, String codec) {
        this.server = server;
        this.id = id;
        this.desktop = desktop;
        this.codec = codec;
    }

    static VirtualScreen open(Server server, long id, int width, int height, int dpi,
            boolean desktop) throws ScreenException {
        VideoEncoder.Choice choice = VideoEncoder.choose(width, height);
        if (choice == null) {
            throw new ScreenException(CODE_NO_ENCODER,
                    "no H.264 encoder on this phone supports " + width + "x" + height);
        }
        VirtualScreen s = new VirtualScreen(server, id, desktop, choice.codec);
        try {
            s.encoder = s.startEncoder(choice.width, choice.height);
            s.width = choice.width;
            s.height = choice.height;
            s.createDisplay(scaleDpi(dpi, width, choice.width));
        } catch (ScreenException e) {
            s.release();
            throw e;
        }
        return s;
    }

    /** Keeps the requested density relative to the requested width when the encoder forces a smaller size. */
    private static int scaleDpi(int dpi, int requested, int actual) {
        return Math.max(72, Math.round(dpi * (float) actual / requested));
    }

    private VideoEncoder startEncoder(int w, int h) throws ScreenException {
        try {
            return VideoEncoder.start(codec, w, h, new VideoEncoder.Sink() {
                @Override
                public void frame(byte[] prefix, int prefixLen, byte[] data, int len, long ptsUs)
                        throws IOException {
                    server.ipc().video(id, ptsUs, prefix, prefixLen, data, len);
                }

                @Override
                public void failed(String message) {
                    server.screenEnded(id, CODE_ENCODER_LOST, message);
                }
            });
        } catch (IOException e) {
            throw new ScreenException(CODE_NO_ENCODER, e.getMessage());
        }
    }

    private void createDisplay(int dpi) throws ScreenException {
        Server.Caps caps = server.caps();
        int sdk = Build.VERSION.SDK_INT;
        // OWN_CONTENT_ONLY: show only what is launched here, never a mirror
        // of the phone screen (it also clears AUTO_MIRROR, which PUBLIC adds).
        int base = DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC
                | DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY
                | Hidden.FLAG_SUPPORTS_TOUCH
                | Hidden.FLAG_DESTROY_CONTENT_ON_REMOVAL;
        if (sdk >= 33) {
            base |= Hidden.FLAG_TOUCH_FEEDBACK_DISABLED;
        }
        // TRUSTED lets apps open their own activities here; OWN_DISPLAY_GROUP
        // gives the display its own power state, so it stays on while the
        // phone screen is off.
        int trusted = Hidden.FLAG_TRUSTED;
        if (sdk >= 31) {
            trusted |= Hidden.FLAG_OWN_DISPLAY_GROUP;
        }
        if (sdk >= 34) {
            // OWN_FOCUS: the display keeps its own focused window, so PC
            // keyboard input reaches it. STEAL_TOP_FOCUS_DISABLED: clicking it
            // does not take focus from the phone's own screen, where the app
            // in front (a camera, say) would otherwise stop being the top app
            // and the phone's volume and other keys would go to the PC window.
            // Opening an app here still moves focus here, until the phone
            // screen is touched.
            trusted |= Hidden.FLAG_OWN_FOCUS | Hidden.FLAG_STEAL_TOP_FOCUS_DISABLED;
        }
        if (sdk >= 33 && caps.unlocked) {
            trusted |= Hidden.FLAG_ALWAYS_UNLOCKED;
        }
        List<Integer> attempts = new ArrayList<>();
        if (caps.trusted && caps.secure) {
            // SECURE: apps that block screenshots (FLAG_SECURE) still render here.
            attempts.add(base | trusted | DisplayManager.VIRTUAL_DISPLAY_FLAG_SECURE);
        }
        if (caps.trusted) {
            attempts.add(base | trusted);
        }
        if (caps.secure) {
            attempts.add(base | DisplayManager.VIRTUAL_DISPLAY_FLAG_SECURE);
        }
        attempts.add(base);

        DisplayManager dm = server.displayManager();
        Handler handler = server.handler();
        VirtualDisplay.Callback callback = new VirtualDisplay.Callback() {
            @Override
            public void onStopped() {
                server.screenEnded(id, CODE_GENERIC, "the phone stopped the display");
            }
        };
        // A fixed name: Android 12 to 14 save the IME policy set below under
        // the display's name and index, so a name per window would add a
        // saved entry for every window ever opened.
        String name = desktop ? "rfproto desktop" : "rfproto app";
        RuntimeException last = null;
        for (int flags : attempts) {
            try {
                display = dm.createVirtualDisplay(name, width, height, dpi, encoder.surface, flags,
                        callback, handler);
            } catch (SecurityException e) {
                server.log("display flags 0x" + Integer.toHexString(flags) + " refused: "
                        + e.getMessage());
                last = e;
                continue;
            }
            if (display != null) {
                displayId = display.getDisplay().getDisplayId();
                server.log("display " + displayId + " " + width + "x" + height + "@" + dpi
                        + " flags 0x" + Integer.toHexString(flags) + " encoder " + codec);
                if ((flags & Hidden.FLAG_TRUSTED) != 0) {
                    hideSoftKeyboard();
                }
                holdAwake((flags & Hidden.FLAG_OWN_DISPLAY_GROUP) != 0);
                return;
            }
        }
        if (last != null) {
            throw new ScreenException(CODE_PERMISSION,
                    "this phone refused to create a virtual display: " + last.getMessage());
        }
        throw new ScreenException(CODE_GENERIC, "the virtual display could not be created");
    }

    /**
     * Without this, a text field in a PC window opens the phone's on-screen
     * keyboard on the phone screen. Typing from the PC does not need it: keys
     * arrive as key events. Android allows this only on trusted displays, from
     * Android 12 on; on older or untrusted ones the keyboard may still appear.
     */
    private void hideSoftKeyboard() {
        if (Build.VERSION.SDK_INT < 31) {
            return;
        }
        try {
            Hidden.setDisplayImePolicy(displayId, Hidden.IME_POLICY_HIDE);
        } catch (ReflectiveOperationException | RuntimeException e) {
            server.log("display " + displayId + ": could not hide the phone keyboard (" + e
                    + "); it may open on the phone when a PC text field is clicked");
        }
    }

    /**
     * Keeps the display on without input, so a video keeps playing. A display
     * with its own power group needs its own wake lock (API 31+); one in the
     * phone's group stays on only while the phone screen does, so that screen
     * is kept on, dimmed.
     */
    @SuppressWarnings("deprecation")
    private void holdAwake(boolean ownGroup) {
        int level = ownGroup ? PowerManager.SCREEN_BRIGHT_WAKE_LOCK : PowerManager.SCREEN_DIM_WAKE_LOCK;
        String tag = "rfproto:display" + displayId;
        try {
            if (Build.VERSION.SDK_INT >= 31) {
                wakeLock = Hidden.displayWakeLock(server.systemContext(), server.context(), level,
                        tag, ownGroup ? displayId : Display.INVALID_DISPLAY);
            } else {
                wakeLock = server.systemContext().getSystemService(PowerManager.class)
                        .newWakeLock(level, tag);
            }
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire();
        } catch (ReflectiveOperationException | RuntimeException e) {
            wakeLock = null;
            server.log("display " + displayId + ": no wake lock (" + e + "); it may turn off"
                    + " with the screen timeout");
        }
    }

    /** Resizes the display and replaces its encoder; returns {width, height}. */
    int[] resize(int w, int h, int dpi) throws ScreenException {
        if (display == null || encoder == null) {
            // An earlier resize lost the encoder; the display is ending.
            throw new ScreenException(CODE_ENCODER_LOST, "the display has no encoder");
        }
        int[] size = null;
        for (android.media.MediaCodecInfo info : VideoEncoder.encoders()) {
            if (info.getName().equals(codec)) {
                size = VideoEncoder.fit(info, w, h);
                break;
            }
        }
        if (size == null) {
            throw new ScreenException(CODE_NO_ENCODER, "the encoder does not support " + w + "x" + h);
        }
        // Many phones allow few encoder instances, so the old one goes first.
        display.setSurface(null);
        encoder.stop();
        VideoEncoder next;
        try {
            next = startEncoder(size[0], size[1]);
        } catch (ScreenException e) {
            try {
                encoder = startEncoder(width, height);
                display.setSurface(encoder.surface);
            } catch (ScreenException again) {
                encoder = null;
                server.screenEnded(id, CODE_ENCODER_LOST, again.getMessage());
            }
            throw e;
        }
        encoder = next;
        width = size[0];
        height = size[1];
        display.resize(width, height, scaleDpi(dpi, w, width));
        display.setSurface(encoder.surface);
        return size;
    }

    void requestKeyFrame() {
        if (encoder != null) {
            encoder.requestKeyFrame();
        }
    }

    void release() {
        if (display != null) {
            display.release();
            display = null;
        }
        if (encoder != null) {
            encoder.stop();
            encoder = null;
        }
        if (wakeLock != null) {
            wakeLock.release();
            wakeLock = null;
        }
    }
}
