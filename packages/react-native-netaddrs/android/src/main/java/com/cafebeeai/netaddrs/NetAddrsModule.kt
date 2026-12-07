package com.cafebeeai.netaddrs

import android.util.Log
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.Inet4Address
import java.net.NetworkInterface

/**
 * Enumerates the device's network interface addresses - RN JS has no API for this.
 *
 * COARSE filter only (interface up + non-loopback address): the product-level refinement (IPv4-only,
 * ordering, URL building) is owned by the JS side (src/state/staticfs.ts), so a display-policy change
 * never needs a native rebuild. Resolves a JSON string `[{ "name", "address", "family" }]` with family
 * "IPv4" | "IPv6" (complex payloads are JSON strings in this repo's native modules). Enumeration
 * problems resolve "[]" - an address list is never worth failing a page over (all copy en-US, rule 14).
 */
class NetAddrsModule(reactContext: ReactApplicationContext) : NativeNetAddrsSpec(reactContext) {

    override fun getNetworkAddresses(promise: Promise?) {
        val out = JSONArray()
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces()
            if (interfaces != null) {
                for (intf in interfaces) {
                    try {
                        if (!intf.isUp || intf.isLoopback) continue
                        val name = intf.name ?: continue
                        val addrs = intf.inetAddresses ?: continue
                        while (addrs.hasMoreElements()) {
                            val addr = addrs.nextElement()
                            if (addr.isLoopbackAddress) continue
                            val ip = addr.hostAddress ?: continue
                            out.put(JSONObject().apply {
                                put("name", name)
                                put("address", ip)
                                put("family", if (addr is Inet4Address) "IPv4" else "IPv6")
                            })
                        }
                    } catch (t: Throwable) {
                        // One broken interface must not sink the whole enumeration.
                        Log.w(TAG, "Skipping a network interface during address enumeration", t)
                    }
                }
            }
        } catch (t: Throwable) {
            Log.w(TAG, "Address enumeration failed", t)
        }
        promise?.resolve(out.toString())
    }

    companion object {
        private const val TAG = "NetAddrs"
    }
}
