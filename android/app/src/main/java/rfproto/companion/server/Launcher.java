package rfproto.companion.server;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/**
 * Starts activities on a virtual display with "am start --display". The
 * server's uid (shell, system or root) may launch onto any display; the app
 * itself may not.
 */
final class Launcher {
    static final String DESKTOP = "rfproto.companion/rfproto.companion.DesktopActivity";
    private static final Pattern COMPONENT = Pattern.compile("[A-Za-z0-9_]+(\\.[A-Za-z0-9_]+)*/[A-Za-z0-9_.$]+");
    private static final String NEW_TASK = "0x10000000";
    // FLAG_ACTIVITY_NEW_TASK | FLAG_ACTIVITY_RESET_TASK_IF_NEEDED, as a launcher uses.
    private static final String LAUNCHER_FLAGS = "0x10200000";

    private Launcher() {
    }

    static boolean validComponent(String component) {
        return component != null && COMPONENT.matcher(component).matches();
    }

    /** Starts component on displayId for userId; returns null on success, else why it failed. */
    static String start(int displayId, int userId, String component, boolean desktop) {
        if (!validComponent(component) || userId < 0 || displayId < 0) {
            return "invalid launch request";
        }
        List<String> cmd = new ArrayList<>();
        cmd.add("/system/bin/am");
        cmd.add("start");
        cmd.add("--display");
        cmd.add(Integer.toString(displayId));
        cmd.add("--user");
        cmd.add(Integer.toString(userId));
        if (desktop) {
            cmd.add("-f");
            cmd.add(NEW_TASK);
        } else {
            cmd.add("-a");
            cmd.add("android.intent.action.MAIN");
            cmd.add("-c");
            cmd.add("android.intent.category.LAUNCHER");
            cmd.add("-f");
            cmd.add(LAUNCHER_FLAGS);
        }
        cmd.add("-n");
        cmd.add(component);
        Process p = null;
        try {
            p = new ProcessBuilder(cmd).redirectErrorStream(true).start();
            p.getOutputStream().close();
            String output = readLimited(p.getInputStream(), 16 << 10);
            if (!p.waitFor(20, TimeUnit.SECONDS)) {
                return "starting " + component + " timed out";
            }
            for (String line : output.split("\n")) {
                String l = line.trim();
                if (l.startsWith("Error") || l.contains("Exception")) {
                    return l;
                }
            }
            if (p.exitValue() != 0) {
                return "am start exited with status " + p.exitValue();
            }
            return null;
        } catch (IOException e) {
            return "could not run am: " + e.getMessage();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return "interrupted";
        } finally {
            if (p != null) {
                p.destroy();
            }
        }
    }

    private static String readLimited(InputStream in, int limit) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) >= 0) {
            if (out.size() < limit) {
                out.write(buf, 0, Math.min(n, limit - out.size()));
            }
        }
        return out.toString(StandardCharsets.UTF_8.name());
    }
}
