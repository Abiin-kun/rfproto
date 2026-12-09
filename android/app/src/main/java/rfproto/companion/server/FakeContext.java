package rfproto.companion.server;

import android.annotation.TargetApi;
import android.content.AttributionSource;
import android.content.Context;
import android.content.ContextWrapper;
import android.os.Build;

/**
 * The system context, presented as a package that belongs to the given uid.
 * System services check that the package a caller names is one of its uid's
 * packages; the system context itself would name "android".
 */
final class FakeContext extends ContextWrapper {
    static final int ROOT_UID = 0;
    static final int SYSTEM_UID = 1000;
    static final int SHELL_UID = 2000;
    static final String SHELL_PACKAGE = "com.android.shell";

    private final int uid;
    private final String packageName;

    FakeContext(Context base, int uid, String packageName) {
        super(base);
        this.uid = uid;
        this.packageName = packageName;
    }

    /** The package name system services accept for uid, or null if it has none. */
    static String packageFor(int uid) {
        switch (uid) {
            case ROOT_UID:
                return "root"; // what AppOps calls uid 0
            case SYSTEM_UID:
                return "android";
            case SHELL_UID:
                return SHELL_PACKAGE;
            default:
                return null;
        }
    }

    int uid() {
        return uid;
    }

    @Override
    public String getPackageName() {
        return packageName;
    }

    @Override
    public String getOpPackageName() {
        return packageName;
    }

    @Override
    public String getAttributionTag() {
        return null;
    }

    @TargetApi(Build.VERSION_CODES.S)
    @Override
    public AttributionSource getAttributionSource() {
        return new AttributionSource.Builder(uid).setPackageName(packageName).build();
    }

    @Override
    public Context getApplicationContext() {
        return this;
    }
}
