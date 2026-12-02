package com.cafebeeai.runnerhttp

import android.util.Base64
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.modules.core.DeviceEventManagerModule
import okhttp3.Call
import okhttp3.Headers
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.security.KeyStore
import java.security.SecureRandom
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * RunnerHttp TurboModule.
 *
 * Two jobs, both about the remote runner (rule 40):
 *  1. **OS-backed entropy** (`randomBytes`) - Hermes ships no `crypto.getRandomValues`, and a P-256 key built from
 *     `Math.random` would make the app's CA forgeable. Synchronous, because certificate DER assembly is synchronous.
 *  2. **One transport for both runner schemes** (`request` / `cancel`):
 *     - `caDer` present  -> HTTPS client pinned to that single CA (a KeyStore with only our certificate);
 *     - `caDer` absent   -> ordinary client, used for explicit `http://` endpoints.
 *
 * Deliberate semantics:
 *  - With a pinned CA the `hostnameVerifier` accepts any host. The leaf carries an IP SAN, but the runner's IP
 *    legitimately changes, so SAN is NOT validated (D23). Identity is the CA signature, not the name.
 *  - The CA crosses the bridge as **base64 DER**, not PEM: the JS side already has the DER bytes, and skipping the
 *    armor means there is no PEM parsing to get wrong on either side.
 *  - `readTimeout(0)` for streaming: an exec can be silent for minutes while a build runs. The app owns request-level
 *    stall handling; there is no flow-level timeout (rule 6).
 *  - `cancel(id)` calls `Call.cancel()`, which closes the socket. The runner treats a closed connection as "kill the
 *    process group" - that is how stop/preempt works.
 *  - Uploads use `bodyPath` (a RequestBody backed by the file) so a 20 MB zip never enters JS memory; downloads use
 *    `responsePath` so the body streams straight to a cache file.
 *
 * Because both schemes share this one path, cleartext endpoints get the same streaming, cancellation and
 * file-backed-body behaviour as TLS ones - there is no second JS implementation to drift.
 */
class RunnerHttpModule(reactContext: ReactApplicationContext) : NativeRunnerHttpSpec(reactContext) {

    /** SecureRandom is thread-safe; re-seeding per call would waste entropy gathering. */
    private val secureRandom = SecureRandom()

    /** Live calls by request id, so `cancel` can close the socket. */
    private val calls = ConcurrentHashMap<String, Call>()

    /** One client per CA DER (empty key = the unpinned client). A CA regenerate correctly produces a new entry. */
    private val clients = ConcurrentHashMap<String, OkHttpClient>()

    override fun addListener(eventType: String?) {
        // Required by NativeEventEmitter; delivery goes through DeviceEventManagerModule directly.
    }

    override fun removeListeners(count: Double) {}

    override fun randomBytes(length: Double): String {
        val size = length.toInt()
        if (size <= 0) return ""
        val bytes = ByteArray(size)
        secureRandom.nextBytes(bytes)
        return Base64.encodeToString(bytes, Base64.NO_WRAP)
    }

    override fun request(payload: String): String {
        val json = try {
            JSONObject(payload)
        } catch (err: Exception) {
            emitError("invalid", "invalid_request", "Request payload is not valid JSON: ${err.message}")
            return "invalid"
        }
        val id = json.optString("id").ifBlank { "req_${System.nanoTime()}" }
        try {
            execute(id, json)
        } catch (err: Exception) {
            emitError(id, classify(err), err.message ?: err.javaClass.simpleName)
        }
        return id
    }

    override fun cancel(requestId: String) {
        calls.remove(requestId)?.cancel()
    }

    /** Map a transport exception onto the app's error taxonomy tokens (rule 40). */
    private fun classify(err: Exception): String {
        val name = err.javaClass.name
        val message = (err.message ?: "").lowercase()
        return when {
            name.contains("SSLHandshake") || name.contains("CertPathValidator") ||
                message.contains("trust anchor") || message.contains("certificate") -> "tls_untrusted"
            name.contains("UnknownHost") || name.contains("Connect") || name.contains("SocketTimeout") -> "net_unreachable"
            else -> "net_unreachable"
        }
    }

    /**
     * `caDerB64` empty -> plain client (an `http://` endpoint). Non-empty -> a client that trusts ONLY that CA.
     *
     * The unpinned branch is not a fallback for a broken CA: the JS layer decides the scheme first and only omits the
     * CA for an explicit `http://` endpoint, which the UI has already warned about.
     */
    private fun clientFor(caDerB64: String, url: String): OkHttpClient {
        if (caDerB64.isBlank()) {
            if (url.startsWith("https://", ignoreCase = true)) {
                // An HTTPS URL without a pinned CA would silently fall back to the system trust store, which is
                // exactly the "usable but unpinned" state this feature must never enter.
                throw IllegalArgumentException("An https runner URL requires the pinned CA; refusing to use the system trust store")
            }
            return clients.getOrPut("") { baseBuilder().build() }
        }
        return clients.getOrPut(caDerB64) {
            val der = Base64.decode(caDerB64, Base64.NO_WRAP)
            val certificate = CertificateFactory.getInstance("X.509")
                .generateCertificate(ByteArrayInputStream(der)) as X509Certificate
            val keyStore = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
                load(null, null)
                setCertificateEntry("runner-ca", certificate)
            }
            val trustManagerFactory = TrustManagerFactory
                .getInstance(TrustManagerFactory.getDefaultAlgorithm())
                .apply { init(keyStore) }
            val trustManager = trustManagerFactory.trustManagers.filterIsInstance<X509TrustManager>().first()
            val sslContext = SSLContext.getInstance("TLS").apply {
                init(null, arrayOf(trustManager), SecureRandom())
            }
            baseBuilder()
                .sslSocketFactory(sslContext.socketFactory, trustManager)
                // SAN is deliberately not validated: the runner's IP changes, identity is the pinned CA (D23).
                .hostnameVerifier { _, _ -> true }
                .build()
        }
    }

    private fun baseBuilder(): OkHttpClient.Builder = OkHttpClient.Builder()
        .connectTimeout(30, TimeUnit.SECONDS)
        // No read timeout: an exec stream may be silent while a build runs; the app owns stall handling.
        .readTimeout(0, TimeUnit.SECONDS)
        .writeTimeout(0, TimeUnit.SECONDS)
        .retryOnConnectionFailure(false)

    private fun buildBody(json: JSONObject): RequestBody? {
        val bodyPath = json.optString("bodyPath")
        if (bodyPath.isNotBlank()) {
            val file = File(bodyPath)
            return file.asRequestBody("application/octet-stream".toMediaType())
        }
        if (!json.has("body")) return null
        val text = json.optString("body")
        val contentType = json.optString("bodyContentType").ifBlank { "application/json; charset=utf-8" }
        return text.toRequestBody(contentType.toMediaType())
    }

    private fun execute(id: String, json: JSONObject) {
        val method = json.optString("method", "POST").uppercase()
        val url = json.optString("url")
        if (url.isBlank()) {
            emitError(id, "invalid_request", "url is required")
            return
        }

        val builder = Request.Builder().url(url)
        val headerNames = json.optJSONObject("headers")
        if (headerNames != null) {
            val headers = Headers.Builder()
            headerNames.keys().forEach { key -> headers.add(key, headerNames.optString(key)) }
            builder.headers(headers.build())
        }
        val body = buildBody(json)
        builder.method(method, body)

        val call = clientFor(json.optString("caDer"), url).newCall(builder.build())
        calls[id] = call
        val responsePath = json.optString("responsePath")

        // Blocking read on a worker thread: the JS side is event-driven, and one request per runner op is plenty.
        Thread {
            try {
                call.execute().use { response -> pump(id, response, responsePath) }
            } catch (err: Exception) {
                if (call.isCanceled()) {
                    // Cancellation is the app's own stop/preempt: report the cease, not a failure of the runner.
                    emitEnd(id, 0)
                } else {
                    emitError(id, classify(err), err.message ?: err.javaClass.simpleName)
                }
            } finally {
                calls.remove(id)
            }
        }.start()
    }

    private fun pump(id: String, response: Response, responsePath: String) {
        val status = response.code
        if (responsePath.isNotBlank()) {
            // Download: stream the body to the cache file the app reserved, never through JS.
            val target = File(responsePath)
            target.parentFile?.mkdirs()
            FileOutputStream(target).use { out ->
                response.body?.byteStream()?.use { input: InputStream -> input.copyTo(out) }
            }
            emitEnd(id, status, target.absolutePath)
            return
        }
        // Text/SSE: emit line by line; the SSE line-tail parser lives in JS so both consumers share one implementation.
        // `readUtf8Line` rather than a CharArray chunk read: okio only accepts ByteArray (the CharArray form never
        // compiled), and decoding one whole line at a time keeps a multi-byte UTF-8 character that straddles a
        // socket read from turning into U+FFFD. The runner terminates every SSE frame with \n, and a final line
        // without one is returned at EOF, so no payload is lost.
        val source = response.body?.source()
        if (source != null) {
            while (true) {
                val line = source.readUtf8Line() ?: break
                emitText(id, "$line\n")
            }
        }
        emitEnd(id, status)
    }

    private fun emit(id: String, builder: (JSONObject) -> Unit) {
        val payload = JSONObject().put("id", id)
        builder(payload)
        if (!reactApplicationContext.hasActiveReactInstance()) {
            Log.w(NAME, "drop event for $id: no active React instance")
            return
        }
        reactApplicationContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(EVENT_NAME, Arguments.createMap().apply { putString("json", payload.toString()) })
    }

    private fun emitText(id: String, data: String) = emit(id) { it.put("t", "text").put("data", data) }

    private fun emitEnd(id: String, status: Int, path: String? = null) = emit(id) {
        it.put("t", "end").put("status", status)
        if (!path.isNullOrBlank()) it.put("path", path)
    }

    private fun emitError(id: String, code: String, message: String) = emit(id) {
        it.put("t", "error").put("code", code).put("message", message)
    }

    companion object {
        const val NAME = NativeRunnerHttpSpec.NAME
        const val EVENT_NAME = "RunnerHttpEvent"
        private const val TAG = "RunnerHttp"
    }
}