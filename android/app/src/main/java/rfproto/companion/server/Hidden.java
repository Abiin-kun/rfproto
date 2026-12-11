package rfproto.companion.server;

import android.annotation.SuppressLint;
import android.app.ActivityManager;
import android.content.ClipboardManager;
import android.content.Context;
import android.hardware.display.DisplayManager;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.view.InputEvent;
import android.view.MotionEvent;

import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;

/**
 * Hidden framework APIs, reached by reflection. Processes started with
 * app_process (directly or by Shizuku) are not subject to hidden API
 * restrictions. Every member used here exists from Android 11 (API 30) on.
 * Nothing in the app's own process calls this class: the app's hidden API
 * rules (what the suppressed lint checks are about) do not apply where it runs.
 */
@SuppressLint({"PrivateApi", "DiscouragedPrivateApi", "BlockedPrivateApi", "SoonBlockedPrivateApi",
        "StaticFieldLeak"})
final class Hidden {
    private Hidden() {
    }

    // Hidden DisplayManager.VIRTUAL_DISPLAY_FLAG_* values.
    static final int FLAG_SUPPORTS_TOUCH = 1 << 6;
    static final int FLAG_DESTROY_CONTENT_ON_REMOVAL = 1 << 8;
    static final int FLAG_TRUSTED = 1 << 10;
    static final int FLAG_OWN_DISPLAY_GROUP = 1 << 11; // API 31
    static final int FLAG_ALWAYS_UNLOCKED = 1 << 12; // API 33
    static final int FLAG_TOUCH_FEEDBACK_DISABLED = 1 << 13; // API 33
    static final int FLAG_OWN_FOCUS = 1 << 14; // API 34
    // Needs TRUSTED and OWN_FOCUS, else Android ignores it.
    static final int FLAG_STEAL_TOP_FOCUS_DISABLED = 1 << 16; // API 34

    // InputManager.INJECT_INPUT_EVENT_MODE_*.
    static final int INJECT_ASYNC = 0;

    // WindowManager.DISPLAY_IME_POLICY_HIDE (API 31).
    static final int IME_POLICY_HIDE = 2;

    private static Context systemContext;
    private static Object inputManager;
    private static Method injectInputEvent;
    private static Method setDisplayId;
    private static Method setActionButton;
    private static Field taskDisplayId;
    private static Object windowManager;
    private static Method setDisplayImePolicy;

    /** The system context of this process, creating the ActivityThread if needed. */
    static synchronized Context systemContext() throws ReflectiveOperationException {
        if (systemContext != null) {
            return systemContext;
        }
        Class<?> atClass = Class.forName("android.app.ActivityThread");
        Object thread = atClass.getMethod("currentActivityThread").invoke(null);
        if (thread == null) {
            Method systemMain = atClass.getMethod("systemMain");
            if (Looper.myLooper() == null && Looper.getMainLooper() != null) {
                // ActivityThread must be created on a thread with a Looper.
                FutureTask<Object> task = new FutureTask<>(() -> systemMain.invoke(null));
                new Handler(Looper.getMainLooper()).post(task);
                try {
                    thread = task.get(10, TimeUnit.SECONDS);
                } catch (Exception e) {
                    throw new ReflectiveOperationException("ActivityThread.systemMain failed", e);
                }
            } else {
                thread = systemMain.invoke(null);
            }
        }
        systemContext = (Context) atClass.getMethod("getSystemContext").invoke(thread);
        return systemContext;
    }

    /** A DisplayManager whose calls carry the package name of context. */
    static DisplayManager displayManager(Context context) throws ReflectiveOperationException {
        Constructor<DisplayManager> c = DisplayManager.class.getDeclaredConstructor(Context.class);
        c.setAccessible(true);
        return c.newInstance(context);
    }

    static synchronized boolean injectInputEvent(InputEvent event, int mode) {
        try {
            if (injectInputEvent == null) {
                Class<?> cls;
                try {
                    cls = Class.forName("android.hardware.input.InputManagerGlobal"); // API 34
                } catch (ClassNotFoundException e) {
                    cls = Class.forName("android.hardware.input.InputManager");
                }
                inputManager = cls.getMethod("getInstance").invoke(null);
                injectInputEvent = cls.getMethod("injectInputEvent", InputEvent.class, int.class);
            }
            return (Boolean) injectInputEvent.invoke(inputManager, event, mode);
        } catch (InvocationTargetException e) {
            throw unwrap(e);
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException("input injection is unavailable", e);
        }
    }

    static synchronized void setDisplayId(InputEvent event, int displayId) {
        try {
            if (setDisplayId == null) {
                setDisplayId = InputEvent.class.getMethod("setDisplayId", int.class);
            }
            setDisplayId.invoke(event, displayId);
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException("InputEvent.setDisplayId is unavailable", e);
        }
    }

    static synchronized void setActionButton(MotionEvent event, int button) {
        try {
            if (setActionButton == null) {
                setActionButton = MotionEvent.class.getMethod("setActionButton", int.class);
            }
            setActionButton.invoke(event, button);
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException("MotionEvent.setActionButton is unavailable", e);
        }
    }

    /**
     * IWindowManager.setDisplayImePolicy (API 31+). Needs INTERNAL_SYSTEM_WINDOW
     * (shell and system have it) and a trusted display.
     */
    static synchronized void setDisplayImePolicy(int displayId, int policy)
            throws ReflectiveOperationException {
        if (setDisplayImePolicy == null) {
            windowManager = Class.forName("android.view.WindowManagerGlobal")
                    .getMethod("getWindowManagerService").invoke(null);
            if (windowManager == null) {
                throw new ReflectiveOperationException("no window manager service");
            }
            setDisplayImePolicy = Class.forName("android.view.IWindowManager")
                    .getMethod("setDisplayImePolicy", int.class, int.class);
        }
        try {
            setDisplayImePolicy.invoke(windowManager, displayId, policy);
        } catch (InvocationTargetException e) {
            throw unwrap(e);
        }
    }

    /** The display a running task is on, or -1. */
    static synchronized int taskDisplayId(ActivityManager.RunningTaskInfo task) {
        try {
            if (taskDisplayId == null) {
                taskDisplayId = Class.forName("android.app.TaskInfo").getDeclaredField("displayId");
                taskDisplayId.setAccessible(true);
            }
            return taskDisplayId.getInt(task);
        } catch (ReflectiveOperationException e) {
            return -1;
        }
    }

    /** A ClipboardManager whose calls carry the package name of context. */
    static ClipboardManager clipboardManager(Context context, Handler handler)
            throws ReflectiveOperationException {
        Constructor<ClipboardManager> c =
                ClipboardManager.class.getDeclaredConstructor(Context.class, Handler.class);
        c.setAccessible(true);
        return c.newInstance(context, handler);
    }

    /**
     * A wake lock for one display (API 31+), which keeps that display's power
     * group awake. The PowerManager is rebuilt around context so the lock is
     * attributed to the package of this process's uid.
     */
    static PowerManager.WakeLock displayWakeLock(Context system, Context context, int levelAndFlags,
            String tag, int displayId) throws ReflectiveOperationException {
        PowerManager pm = system.getSystemService(PowerManager.class);
        try {
            Field service = PowerManager.class.getDeclaredField("mService");
            Field thermal = PowerManager.class.getDeclaredField("mThermalService");
            service.setAccessible(true);
            thermal.setAccessible(true);
            Class<?> iPower = Class.forName("android.os.IPowerManager");
            Class<?> iThermal = Class.forName("android.os.IThermalService");
            Constructor<PowerManager> c = PowerManager.class.getDeclaredConstructor(
                    Context.class, iPower, iThermal, Handler.class);
            c.setAccessible(true);
            pm = c.newInstance(context, service.get(pm), thermal.get(pm),
                    new Handler(Looper.getMainLooper()));
        } catch (ReflectiveOperationException e) {
            // Fall back to the system context's PowerManager.
        }
        Method m = PowerManager.class.getMethod("newWakeLock", int.class, String.class, int.class);
        return (PowerManager.WakeLock) m.invoke(pm, levelAndFlags, tag, displayId);
    }

    private static RuntimeException unwrap(InvocationTargetException e) {
        Throwable cause = e.getCause();
        if (cause instanceof RuntimeException) {
            return (RuntimeException) cause;
        }
        return new IllegalStateException(cause);
    }
}
