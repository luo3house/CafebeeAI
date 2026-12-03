package com.cafebeeai.runnerhttp

import android.util.Base64
import java.io.ByteArrayInputStream
import java.security.KeyStore
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * CA pinning helpers.
 *
 * The trust anchor is the app's own CA certificate, supplied by JS on every request. Only certificates that chain to
 * it are accepted - never "trust everything", and never the device's user-installed CAs (those would let any
 * locally-installed root impersonate the runner AND the LLM endpoint).
 *
 * Note what is deliberately NOT checked: the hostname. The runner's address is an IP that can change, and the app's
 * contract is that identity comes from the pinned CA. The UI merely warns when a leaf's SAN no longer matches.
 */
object CaPins {

    /** Parse a PEM certificate (tolerating Windows newlines and surrounding whitespace). */
    fun parse(caPem: String): X509Certificate {
        val der = derFromPem(caPem)
        val factory = CertificateFactory.getInstance("X.509")
        return factory.generateCertificate(ByteArrayInputStream(der)) as X509Certificate
    }

    private fun derFromPem(pem: String): ByteArray {
        val begin = "-----BEGIN CERTIFICATE-----"
        val end = "-----END CERTIFICATE-----"
        val start = pem.indexOf(begin)
        val stop = pem.indexOf(end)
        if (start < 0 || stop < 0 || stop <= start) {
            throw IllegalArgumentException("The supplied CA is not a PEM certificate")
        }
        val body = pem.substring(start + begin.length, stop).replace(Regex("[\\s\\r\\n]+"), "")
        return Base64.decode(body, Base64.DEFAULT)
    }

    /**
     * A trust manager that accepts exactly the chains rooted at `ca`.
     *
     * Delegating to `TrustManagerFactory` with a single-entry KeyStore (rather than hand-verifying signatures) keeps
     * path validation, expiry checking and key-usage enforcement in the platform implementation.
     */
    fun trustManager(ca: X509Certificate): X509TrustManager {
        val keyStore = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null, null)
            setCertificateEntry("runner-ca", ca)
        }
        val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        factory.init(keyStore)
        val managers = factory.trustManagers.filterIsInstance<X509TrustManager>()
        if (managers.isEmpty()) throw IllegalStateException("No X509TrustManager available")
        return managers[0]
    }
}