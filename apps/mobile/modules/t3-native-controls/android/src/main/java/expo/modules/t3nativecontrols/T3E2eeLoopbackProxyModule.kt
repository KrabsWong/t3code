package expo.modules.t3nativecontrols

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3E2eeLoopbackProxyModule : Module() {
  private val registry by lazy {
    E2eeProxyRegistry(
      E2eeProxyCallbacks(
        onHttpRequest = { sendEvent("e2eeProxyHttpRequest", it) },
        onHttpRequestStart = { sendEvent("e2eeProxyHttpRequestStart", it) },
        onHttpRequestChunk = { sendEvent("e2eeProxyHttpRequestChunk", it) },
        onHttpRequestEnd = { sendEvent("e2eeProxyHttpRequestEnd", it) },
        onHttpCancel = { sendEvent("e2eeProxyHttpCancel", it) },
        onWsOpen = { sendEvent("e2eeProxyWsOpen", it) },
        onWsMessage = { sendEvent("e2eeProxyWsMessage", it) },
        onWsClose = { sendEvent("e2eeProxyWsClose", it) },
      ),
    )
  }

  override fun definition() = ModuleDefinition {
    Name("T3E2eeLoopbackProxy")

    Events(
      "e2eeProxyHttpRequest",
      "e2eeProxyHttpRequestStart",
      "e2eeProxyHttpRequestChunk",
      "e2eeProxyHttpRequestEnd",
      "e2eeProxyHttpCancel",
      "e2eeProxyWsOpen",
      "e2eeProxyWsMessage",
      "e2eeProxyWsClose",
    )

    AsyncFunction("ensureProxy") { tunnelKey: String ->
      registry.ensureProxy(tunnelKey)
    }

    Function("sendHttpHead") { requestId: String, status: Int, headers: List<List<String>>, isBodyless: Boolean ->
      registry.sendHttpHead(requestId, status, headers, isBodyless)
    }

    Function("sendHttpChunk") { requestId: String, data: ByteArray ->
      registry.sendHttpChunk(requestId, data)
    }

    Function("finishHttp") { requestId: String, error: String? ->
      registry.finishHttp(requestId, error)
    }

    Function("wsOpened") { streamId: String, protocolName: String? ->
      registry.wsOpened(streamId, protocolName)
    }

    Function("wsSendText") { streamId: String, text: String ->
      registry.wsSendText(streamId, text)
    }

    Function("wsSendBinary") { streamId: String, data: ByteArray ->
      registry.wsSendBinary(streamId, data)
    }

    Function("wsClose") { streamId: String, code: Int, reason: String ->
      registry.wsClose(streamId, code, reason)
    }

    OnDestroy {
      registry.stopAll()
    }
  }
}
