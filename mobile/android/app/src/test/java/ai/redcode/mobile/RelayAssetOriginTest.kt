package ai.redcode.mobile

import java.net.URI
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

class RelayAssetOriginTest {
  @Test
  fun assetAuthorityMatchesSessionSubresourcesOnlyOnThePairedPort() {
    val endpoint = requireNotNull(GatewayEndpointParser.parse("https://192.168.1.20:49152"))
    val page = URI(requireNotNull(GatewayEndpointParser.sessionUrl(endpoint, "C:/Project", "ses_1")))
    for (asset in listOf("/assets/index.js", "/assets/style.css")) {
      assertEquals(page.resolve(asset).authority, endpoint.authority)
      assertNotEquals(URI("https://192.168.1.20:49153").resolve(asset).authority, endpoint.authority)
    }
  }
}
