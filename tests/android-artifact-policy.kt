import im.maomao.yanlan.NetworkPolicy
// Pure JVM contract test: no Android SDK, APK, signing or real network requests.
fun main() {
    for (path in listOf("/api/v1/agents/a/artifacts", "/api/v1/agents/a/artifacts?ignored=1")) check(!NetworkPolicy.cacheable(path))
    check(NetworkPolicy.cacheable("/api/v1/conversations/a/artifacts"))
    check(NetworkPolicy.path("/api/v1/attachments/fixture/content") == "/api/v1/attachments/fixture/content")
    for (path in listOf("https://evil.example/api/v1/attachments/x/content", "/api/v1/a/../secret")) {
        check(runCatching { NetworkPolicy.path(path) }.isFailure)
    }
    println("PASS Android JVM artifact permission-cache and authenticated download-path parity")
}
