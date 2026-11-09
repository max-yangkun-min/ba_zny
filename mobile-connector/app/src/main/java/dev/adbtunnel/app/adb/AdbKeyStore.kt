package dev.adbtunnel.app.adb

import android.content.Context
import java.io.File
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.cert.Certificate
import java.security.cert.CertificateFactory
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Date
import javax.security.auth.x500.X500Principal
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder

/**
 * ADB RSA 身份，持久化在 App 私有目录（0600）。libadb-android 需要真实 [PrivateKey] +
 * 自签名 [Certificate]，BouncyCastle 构建证书。生成一次后复用，配对过的设备保持配对。
 *
 * 移植自 dsh-Go 的 AdbKeyStore（https://github.com/ccch1mneyyy/dsh-Go），Apache-2.0。
 */
class AdbKeyStore(context: Context) {
    private val dir = File(context.filesDir, "phone-adb").apply { mkdirs() }
    private val keyFile = File(dir, "adbkey.pk8")
    private val certFile = File(dir, "adbkey.crt")

    @Volatile private var cached: Pair<PrivateKey, Certificate>? = null

    @Synchronized
    fun privateKey(): PrivateKey = load().first

    @Synchronized
    fun certificate(): Certificate = load().second

    private fun load(): Pair<PrivateKey, Certificate> {
        cached?.let { return it }
        val pair = if (keyFile.isFile && certFile.isFile) read() else generate()
        cached = pair
        return pair
    }

    private fun read(): Pair<PrivateKey, Certificate> {
        val key = KeyFactory.getInstance("RSA").generatePrivate(PKCS8EncodedKeySpec(keyFile.readBytes()))
        val cert = certFile.inputStream().use { CertificateFactory.getInstance("X.509").generateCertificate(it) }
        return key to cert
    }

    private fun generate(): Pair<PrivateKey, Certificate> {
        val generator = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }
        val keyPair = generator.generateKeyPair()
        val now = System.currentTimeMillis()
        val subject = X500Principal("CN=blade-mobile-connector")
        val builder = JcaX509v3CertificateBuilder(
            subject,
            BigInteger.valueOf(now),
            Date(now - 60_000L),
            Date(now + 30L * 365 * 24 * 3600 * 1000),
            subject,
            keyPair.public,
        )
        val signer = JcaContentSignerBuilder("SHA256withRSA").build(keyPair.private)
        val cert = JcaX509CertificateConverter().getCertificate(builder.build(signer))
        keyFile.writeBytes(PKCS8EncodedKeySpec(keyPair.private.encoded).encoded)
        certFile.writeBytes(cert.encoded)
        runCatching {
            android.system.Os.chmod(keyFile.path, "600".toInt(8))
            android.system.Os.chmod(certFile.path, "600".toInt(8))
        }
        return keyPair.private to cert
    }
}
