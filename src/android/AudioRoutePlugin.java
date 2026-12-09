package com.callapp.terminal;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothProfile;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import android.util.Log;

import org.apache.cordova.CallbackContext;
import org.apache.cordova.CordovaPlugin;
import org.apache.cordova.PluginResult;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.List;

/**
 * Plugin Cordova natif Android pour le routage audio d'appel
 * (écouteur interne, haut-parleur, Bluetooth) utilisé par CallManager.js.
 */
public class AudioRoutePlugin extends CordovaPlugin {

    private static final String TAG = "AudioRoutePlugin";

    private AudioManager audioManager;
    private CallbackContext listenerCallback;
    private BroadcastReceiver audioReceiver;
    private String currentRoute = "earpiece";

    @Override
    protected void pluginInitialize() {
        super.pluginInitialize();
        Context ctx = cordova.getActivity().getApplicationContext();
        audioManager = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
    }

    @Override
    public boolean execute(String action, JSONArray args, CallbackContext callbackContext) throws JSONException {
        if (audioManager == null) {
            Context ctx = cordova.getActivity().getApplicationContext();
            audioManager = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
        }

        if ("getRoutes".equals(action)) {
            JSONObject res = new JSONObject();
            JSONArray routes = new JSONArray();
            routes.put("earpiece");
            routes.put("speaker");
            if (isBluetoothAvailable()) {
                routes.put("bluetooth");
            }
            res.put("routes", routes);
            res.put("current", detectCurrentRoute());
            callbackContext.success(res);
            return true;
        }

        if ("setRoute".equals(action)) {
            String requested = args.optString(0, "earpiece");
            String applied = applyRoute(requested);
            callbackContext.success(applied);
            return true;
        }

        if ("clearRoute".equals(action)) {
            clearAudioRoute();
            callbackContext.success("cleared");
            return true;
        }

        if ("startListening".equals(action)) {
            this.listenerCallback = callbackContext;
            registerAudioReceiver();
            PluginResult pending = new PluginResult(PluginResult.Status.NO_RESULT);
            pending.setKeepCallback(true);
            callbackContext.sendPluginResult(pending);
            return true;
        }

        return false;
    }

    private String applyRoute(String route) {
        if (audioManager == null) return route;

        try {
            audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);

            if ("bluetooth".equals(route) && isBluetoothAvailable()) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    setCommunicationDeviceByType(AudioDeviceInfo.TYPE_BLUETOOTH_SCO);
                } else {
                    audioManager.setSpeakerphoneOn(false);
                    audioManager.startBluetoothSco();
                    audioManager.setBluetoothScoOn(true);
                }
                currentRoute = "bluetooth";
            } else if ("speaker".equals(route)) {
                stopBluetoothScoIfNeeded();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    if (!setCommunicationDeviceByType(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER)) {
                        audioManager.setSpeakerphoneOn(true);
                    }
                } else {
                    audioManager.setSpeakerphoneOn(true);
                }
                currentRoute = "speaker";
            } else {
                stopBluetoothScoIfNeeded();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    if (!setCommunicationDeviceByType(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE)) {
                        audioManager.setSpeakerphoneOn(false);
                    }
                } else {
                    audioManager.setSpeakerphoneOn(false);
                }
                currentRoute = "earpiece";
            }
        } catch (Exception e) {
            Log.e(TAG, "Erreur applyRoute(" + route + ")", e);
        }
        return detectCurrentRoute();
    }

    private boolean setCommunicationDeviceByType(int deviceType) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || audioManager == null) {
            return false;
        }
        List<AudioDeviceInfo> devices = audioManager.getAvailableCommunicationDevices();
        for (AudioDeviceInfo device : devices) {
            if (device.getType() == deviceType) {
                return audioManager.setCommunicationDevice(device);
            }
        }
        return false;
    }

    private void stopBluetoothScoIfNeeded() {
        if (audioManager == null) return;
        try {
            if (audioManager.isBluetoothScoOn()) {
                audioManager.setBluetoothScoOn(false);
                audioManager.stopBluetoothSco();
            }
        } catch (Exception ignored) {}
    }

    private void clearAudioRoute() {
        if (audioManager == null) return;
        try {
            stopBluetoothScoIfNeeded();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                audioManager.clearCommunicationDevice();
            }
            audioManager.setSpeakerphoneOn(false);
            audioManager.setMode(AudioManager.MODE_NORMAL);
            currentRoute = "earpiece";
        } catch (Exception e) {
            Log.e(TAG, "Erreur clearAudioRoute", e);
        }
    }

    private String detectCurrentRoute() {
        if (audioManager == null) return currentRoute;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                AudioDeviceInfo dev = audioManager.getCommunicationDevice();
                if (dev != null) {
                    int type = dev.getType();
                    if (type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) return "speaker";
                    if (type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP) return "bluetooth";
                    if (type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) return "earpiece";
                }
            }
            if (audioManager.isBluetoothScoOn()) return "bluetooth";
            if (audioManager.isSpeakerphoneOn()) return "speaker";
        } catch (Exception ignored) {}
        return currentRoute;
    }

    private boolean isBluetoothAvailable() {
        try {
            BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
            if (adapter == null || !adapter.isEnabled()) return false;
            return adapter.getProfileConnectionState(BluetoothProfile.HEADSET) == BluetoothProfile.STATE_CONNECTED;
        } catch (SecurityException e) {
            // Permission BLUETOOTH_CONNECT manquante sur Android 12+
            return false;
        } catch (Exception e) {
            return false;
        }
    }

    private void registerAudioReceiver() {
        if (audioReceiver != null) return;
        Context ctx = cordova.getActivity();
        audioReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (listenerCallback == null) return;
                String action = intent.getAction();
                String event = "route_changed";
                if (AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED.equals(action)) {
                    int state = intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, -1);
                    event = (state == AudioManager.SCO_AUDIO_STATE_CONNECTED)
                            ? "bluetooth_added"
                            : "bluetooth_removed";
                }
                try {
                    JSONObject payload = new JSONObject();
                    payload.put("route", detectCurrentRoute());
                    payload.put("bluetoothAvailable", isBluetoothAvailable());
                    payload.put("event", event);
                    PluginResult result = new PluginResult(PluginResult.Status.OK, payload);
                    result.setKeepCallback(true);
                    listenerCallback.sendPluginResult(result);
                } catch (JSONException ignored) {}
            }
        };
        IntentFilter filter = new IntentFilter();
        filter.addAction(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED);
        filter.addAction(Intent.ACTION_HEADSET_PLUG);
        ctx.registerReceiver(audioReceiver, filter);
    }

    @Override
    public void onDestroy() {
        if (audioReceiver != null) {
            try {
                cordova.getActivity().unregisterReceiver(audioReceiver);
            } catch (Exception ignored) {}
            audioReceiver = null;
        }
        clearAudioRoute();
        super.onDestroy();
    }
}
