package im.maomao.yanlan
import org.junit.Assert.*
import org.junit.Test
class NetworkPolicyTest {
 @Test fun onlyFixedApiPaths(){
  assertEquals("/api/v1/agents",NetworkPolicy.path("/api/v1/agents"))
  for(p in listOf("https://evil.test/api/v1/agents","//evil.test","/api/v1/../secret","/api/v1/%2e%2e/secret","/api/v1/a%2f%2fsecret","/api/v1/a%5csecret","/api/v1/a\r\nHost:x")){
   try {NetworkPolicy.path(p);fail(p)}catch(_:IllegalArgumentException){}
  }
 }
 @Test fun noAuthOrSecretCache(){for(p in listOf("/api/v1/agents/a/artifacts","/api/v1/agents/a/artifacts?ignored=1","/api/v1/agents/a/memory-todos","/api/v1/agents/a/memory-todos/b","/api/v1/agents/a/memory-checks","/api/v1/auth/session","/api/v1/auth/devices","/api/v1/mcp-servers/a/headers","/api/v1/generations/x/stream"))assertFalse(NetworkPolicy.cacheable(p));assertTrue(NetworkPolicy.cacheable("/api/v1/conversations/x/messages"))}
}
