package com.cafebeeai.sandboxsrv

import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import fi.iki.elonen.NanoHTTPD
import java.io.IOException

/**
 * Loopback document server for the build sandbox (rule 40).
 *
 * Why this exists at all: WebContainer requires `crossOriginIsolated === true` (service worker + SharedArrayBuffer),
 * and neither an opaque origin (`source={{ html }}`) nor a non-loopback LAN address can supply that - only a
 * potentially-trustworthy origin (https, localhost, 127.0.0.1) plus the COOP/COEP pair does. The static file server
 * (rule 33) is a single-slot singleton owned by the user's own toggle, so it cannot be borrowed for this.
 *
 * The server serves exactly ONE in-memory document and nothing else: no file access, no proxying, no directory
 * listing, bound to 127.0.0.1 only. Re-targeting the document keeps the same port for the app process, so a warm
 * sandbox WebView never has to reload.
 */
class SandboxSrvModule(reactContext: ReactApplicationContext) : NativeSandboxSrvSpec(reactContext) {

    private var server: DocServer? = null
    private var document: String = ""
    private var port: Int = 0
    private val lock = Any()

    override fun getName(): String = NAME

    override fun startServer(document: String?, promise: Promise?) {
        val body = document.orEmpty()
        if (body.isEmpty()) {
            promise?.resolve("")
            return
        }
        synchronized(lock) {
            this.document = body
            val running = server
            if (running != null && running.wasStarted() && port > 0) {
                // Re-target in place: the origin stays stable across builds.
                promise?.resolve(origin())
                return
            }
            try {
                val next = DocServer(0)
                next.start(NanoHTTPD.SOCKET_READ_TIMEOUT, false)
                server = next
                port = next.listeningPort
                promise?.resolve(origin())
            } catch (err: IOException) {
                server = null
                port = 0
                promise?.reject("E_SANDBOX_SERVER", "Could not start the sandbox server: ${err.message}", err)
            }
        }
    }

    override fun stopServer(promise: Promise?) {
        synchronized(lock) {
            try {
                server?.stop()
            } catch (_: Exception) {
                // best-effort: a dead server is the desired end state either way
            }
            server = null
            port = 0
            document = ""
            promise?.resolve(true)
        }
    }

    private fun origin(): String = "http://127.0.0.1:$port"

    /** One document, the isolation headers. Anything else is a 404 (there is nothing else to serve). */
    private inner class DocServer(port: Int) : NanoHTTPD("127.0.0.1", port) {
        override fun serve(session: IHTTPSession): Response {
            val uri = session.uri
            if (uri != "/" && uri != "/index.html") {
                return newFixedLengthResponse(Response.Status.NOT_FOUND, MIME_PLAINTEXT, "Not found")
            }
            val res = newFixedLengthResponse(Response.Status.OK, "text/html; charset=utf-8", document)
            res.addHeader("Cross-Origin-Opener-Policy", "same-origin")
            // credentialless (not require-corp): package CDNs do not send CORP headers, and require-corp would
            // silently block every runtime/module fetch the container makes.
            res.addHeader("Cross-Origin-Embedder-Policy", "credentialless")
            res.addHeader("Cross-Origin-Resource-Policy", "cross-origin")
            res.addHeader("Cache-Control", "no-store")
            return res
        }
    }

    companion object {
        const val NAME = "SandboxSrv"
    }
}