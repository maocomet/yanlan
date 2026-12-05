package im.maomao.yanlan
import org.junit.Assert.*
import org.junit.Test
class NetworkPolicyTest {
 @Test fun readingImportIsAnExactMultipartUploadPath(){
  assertTrue(NetworkPolicy.allowsFileUpload("/api/v1/reading/import"))
  assertTrue(NetworkPolicy.allowsFileUpload("/api/v1/calls/fiction-call/turns"))
  for (path in listOf("/api/v1/reading/library", "/api/v1/reading/import/", "/api/v1/reading/import?extra=1", "https://example.test/api/v1/reading/import")) {
   assertFalse(path, NetworkPolicy.allowsFileUpload(path))
  }
 }
 @Test fun onlyFixedApiPaths(){
  assertEquals("/api/v1/agents",NetworkPolicy.path("/api/v1/agents"))
  for(p in listOf("https://evil.test/api/v1/agents","//evil.test","/api/v1/../secret","/api/v1/%2e%2e/secret","/api/v1/a%2f%2fsecret","/api/v1/a%5csecret","/api/v1/a\r\nHost:x")){
   try {NetworkPolicy.path(p);fail(p)}catch(_:IllegalArgumentException){}
  }
 }
 @Test fun noAuthOrSecretCache(){for(p in listOf("/api/v1/agents/a/artifacts","/api/v1/agents/a/artifacts?ignored=1","/api/v1/agents/a/memory-todos","/api/v1/agents/a/memory-todos/b","/api/v1/agents/a/memory-checks","/api/v1/conversations/01ARZ3NDEKTSV4RRFFQ69G5FAV/generations/01ARZ3NDEKTSV4RRFFQ69G5FAV/memory-compare","/api/v1/conversations/01ARZ3NDEKTSV4RRFFQ69G5FAV/generations/01ARZ3NDEKTSV4RRFFQ69G5FAV/memory-compare/actual/01ARZ3NDEKTSV4RRFFQ69G5FAV","/api/v1/conversations/01ARZ3NDEKTSV4RRFFQ69G5FAV/generations/01ARZ3NDEKTSV4RRFFQ69G5FAV/memory-snapshot","/api/v1/auth/session","/api/v1/auth/devices","/api/v1/mcp-servers/a/headers","/api/v1/mcp-servers/oauth-meta","/api/v1/mcp-servers/a/oauth/status","/api/v1/mcp-servers/a/oauth/config","/api/v1/mcp-servers/a/config","/api/v1/tool-approvals","/api/v1/generations/x/stream"))assertFalse(NetworkPolicy.cacheable(p));assertTrue(NetworkPolicy.cacheable("/api/v1/conversations/x/messages"))}
 @Test fun recallValidatorsAndNoStore(){
  assertTrue(NetworkPolicy.validUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"))
  assertFalse(NetworkPolicy.validUlid("01ARZ3NDEKTSV4RRFFQ69G5FA"))
  assertFalse(NetworkPolicy.validUlid("../etc/passwd"))
  assertTrue(NetworkPolicy.validRecallSide("actual"))
  assertTrue(NetworkPolicy.validRecallSide("shadow"))
  assertFalse(NetworkPolicy.validRecallSide("other"))
  assertTrue(NetworkPolicy.isNoStore("private, no-store"))
  assertTrue(NetworkPolicy.isNoStore("NO-STORE"))
  assertFalse(NetworkPolicy.isNoStore("private, max-age=60"))
  assertFalse(NetworkPolicy.isNoStore(null))
 }
}
