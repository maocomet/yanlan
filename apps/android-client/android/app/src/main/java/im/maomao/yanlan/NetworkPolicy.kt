package im.maomao.yanlan

/** Kept platform independent for JVM tests. No arbitrary URL / headers bridge. */
object NetworkPolicy {
    const val ORIGIN="https://miao.maomao.im"
    val methods=setOf("GET","HEAD","POST","PUT","PATCH","DELETE")
    val headers=setOf("accept","content-type","idempotency-key","if-match","last-event-id","range")
    fun path(value: String): String {
        require(value.startsWith("/api/v1/") && !value.contains("\\") && !value.contains("#") && !value.contains("\r") && !value.contains("\n"))
        val decoded=java.net.URLDecoder.decode(value.substringBefore('?'),"UTF-8")
        require(!decoded.contains("..") && !decoded.contains("//") && !decoded.contains("\\"))
        return value
    }
    fun cacheable(path: String)=!Regex("/agents/[^/]+/artifacts($|\\?)").containsMatchIn(path) && !Regex("/(calls|auth|devices|secrets|voice-input|skills|rotation|memory-todos|memory-checks|memory-review|wakeups|wakeup-runs|android-push|android-screen-usage)(/|$)|/headers(\\?|$)|/stream(\\?|$)").containsMatchIn(path.substringBefore('?'))
}
