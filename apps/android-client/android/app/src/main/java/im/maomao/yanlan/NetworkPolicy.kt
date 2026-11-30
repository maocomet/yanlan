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
    private val ulidRegex=Regex("^[0-9A-HJKMNP-TV-Z]{26}$")
    fun validUlid(value: String?): Boolean=!value.isNullOrEmpty() && ulidRegex.matches(value)
    fun validRecallSide(side: String?): Boolean=side=="actual" || side=="shadow"
    fun isNoStore(cacheControl: String?): Boolean=cacheControl?.lowercase()?.contains("no-store")==true
    fun cacheable(path: String)=!Regex("/agents/[^/]+/artifacts($|\\?)").containsMatchIn(path) && !Regex("/(calls|auth|devices|secrets|voice-input|skills|rotation|memory-todos|memory-checks|memory-review|memory-compare|memory-snapshot|wakeups|wakeup-runs|android-push|android-screen-usage|oauth|oauth-meta|tool-approvals)(/|$)|/(headers|config)(\\?|$)|/stream(\\?|$)").containsMatchIn(path.substringBefore('?'))
}
