package rfproto.companion;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.pm.LauncherActivityInfo;
import android.content.pm.LauncherApps;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.wifi.WifiManager;
import android.os.BatteryManager;
import android.os.Build;
import android.os.PowerManager;
import android.os.UserHandle;
import android.os.UserManager;
import android.provider.Settings;
import android.telephony.SignalStrength;
import android.telephony.TelephonyManager;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** What the PC is told about this phone: its launchable apps and its status. */
final class PhoneInfo {
    private PhoneInfo() {
    }

    /** One launchable activity. */
    static final class App {
        final String pkg;
        final String cmp;
        final String name;
        final int userId;
        final LauncherActivityInfo info;

        App(LauncherActivityInfo info) {
            this.info = info;
            ComponentName c = info.getComponentName();
            this.pkg = c.getPackageName();
            this.cmp = c.flattenToString();
            this.name = info.getLabel().toString();
            // An app's uid is userId * 100000 + appId.
            this.userId = info.getApplicationInfo().uid / 100000;
        }
    }

    /** Launcher activities of every running profile, except this app's own. */
    static List<App> apps(Context context) {
        LauncherApps la = context.getSystemService(LauncherApps.class);
        UserManager um = context.getSystemService(UserManager.class);
        List<App> apps = new ArrayList<>();
        for (UserHandle user : la.getProfiles()) {
            try {
                if (um.isQuietModeEnabled(user)) {
                    continue;
                }
                for (LauncherActivityInfo info : la.getActivityList(null, user)) {
                    if (!info.getComponentName().getPackageName().equals(context.getPackageName())) {
                        apps.add(new App(info));
                    }
                }
            } catch (RuntimeException e) {
                // A profile this app may not see; skip it.
            }
        }
        apps.sort((a, b) -> a.name.compareToIgnoreCase(b.name));
        return apps;
    }

    static String appsJson(Context context) {
        JSONArray arr = new JSONArray();
        try {
            for (App a : apps(context)) {
                arr.put(new JSONObject().put("pkg", a.pkg).put("cmp", a.cmp).put("name", a.name)
                        .put("userId", a.userId));
            }
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
        return arr.toString();
    }

    static String deviceName(Context context) {
        String name = Settings.Global.getString(context.getContentResolver(),
                Settings.Global.DEVICE_NAME);
        return name != null && !name.isEmpty() ? name : Build.MODEL;
    }

    static String statusJson(Context context) {
        JSONObject o = new JSONObject();
        try {
            o.put("model", Build.MODEL);
            o.put("deviceName", deviceName(context));
            BatteryManager bm = context.getSystemService(BatteryManager.class);
            o.put("battery", Math.max(0, bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)));
            o.put("isCharging", bm.isCharging());
            o.put("screen", context.getSystemService(PowerManager.class).isInteractive());
            network(context, o);
            o.put("bluetooth", bluetoothOn(context));
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
        return o.toString();
    }

    private static void network(Context context, JSONObject o) throws JSONException {
        boolean wifi = false;
        boolean data = false;
        int wifiLevel = 0;
        ConnectivityManager cm = context.getSystemService(ConnectivityManager.class);
        Network active = cm.getActiveNetwork();
        NetworkCapabilities nc = active != null ? cm.getNetworkCapabilities(active) : null;
        if (nc != null) {
            wifi = nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI);
            data = nc.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR);
            int rssi = nc.getSignalStrength();
            if (wifi && rssi != NetworkCapabilities.SIGNAL_STRENGTH_UNSPECIFIED) {
                WifiManager wm = context.getSystemService(WifiManager.class);
                int max = Math.max(1, wm.getMaxSignalLevel());
                wifiLevel = Math.round(4f * wm.calculateSignalLevel(rssi) / max);
            }
        }
        o.put("wifi", wifi);
        o.put("wifiSignal", wifiLevel);
        o.put("data", data);
        int dataLevel = 0;
        try {
            TelephonyManager tm = context.getSystemService(TelephonyManager.class);
            SignalStrength s = tm != null ? tm.getSignalStrength() : null;
            if (s != null) {
                dataLevel = s.getLevel();
            }
        } catch (RuntimeException e) {
            // No telephony, or not readable here.
        }
        o.put("dataSignal", dataLevel);
    }

    private static boolean bluetoothOn(Context context) {
        try {
            BluetoothManager bt = context.getSystemService(BluetoothManager.class);
            BluetoothAdapter a = bt != null ? bt.getAdapter() : null;
            return a != null && a.isEnabled();
        } catch (RuntimeException e) {
            return false;
        }
    }
}
