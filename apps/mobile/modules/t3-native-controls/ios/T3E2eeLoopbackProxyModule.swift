import ExpoModulesCore
import Foundation

public final class T3E2eeLoopbackProxyModule: Module {
  private lazy var registry: T3E2eeProxyRegistry = {
    T3E2eeProxyRegistry(
      callbacks: T3E2eeProxyRegistry.Callbacks(
        onHttpRequest: { [weak self] payload in
          self?.sendEvent("e2eeProxyHttpRequest", payload)
        },
        onHttpRequestStart: { [weak self] payload in
          self?.sendEvent("e2eeProxyHttpRequestStart", payload)
        },
        onHttpRequestChunk: { [weak self] payload in
          self?.sendEvent("e2eeProxyHttpRequestChunk", payload)
        },
        onHttpRequestEnd: { [weak self] payload in
          self?.sendEvent("e2eeProxyHttpRequestEnd", payload)
        },
        onHttpCancel: { [weak self] payload in
          self?.sendEvent("e2eeProxyHttpCancel", payload)
        },
        onWsOpen: { [weak self] payload in
          self?.sendEvent("e2eeProxyWsOpen", payload)
        },
        onWsMessage: { [weak self] payload in
          self?.sendEvent("e2eeProxyWsMessage", payload)
        },
        onWsClose: { [weak self] payload in
          self?.sendEvent("e2eeProxyWsClose", payload)
        }
      )
    )
  }()

  public func definition() -> ModuleDefinition {
    Name("T3E2eeLoopbackProxy")

    Events(
      "e2eeProxyHttpRequest",
      "e2eeProxyHttpRequestStart",
      "e2eeProxyHttpRequestChunk",
      "e2eeProxyHttpRequestEnd",
      "e2eeProxyHttpCancel",
      "e2eeProxyWsOpen",
      "e2eeProxyWsMessage",
      "e2eeProxyWsClose"
    )

    AsyncFunction("ensureProxy") { (tunnelKey: String, promise: Promise) in
      self.registry.ensureProxy(tunnelKey: tunnelKey) { result in
        switch result {
        case .success(let port):
          promise.resolve(port)
        case .failure(let error):
          promise.reject(error)
        }
      }
    }

    Function("sendHttpHead") { (requestId: String, status: Int, headers: [[String]], isBodyless: Bool) in
      self.registry.sendHttpHead(
        requestId: requestId,
        status: status,
        headers: headers,
        isBodyless: isBodyless
      )
    }

    Function("sendHttpChunk") { (requestId: String, data: Data) in
      self.registry.sendHttpChunk(requestId: requestId, data: data)
    }

    Function("finishHttp") { (requestId: String, error: String?) in
      self.registry.finishHttp(requestId: requestId, error: error)
    }

    Function("wsOpened") { (streamId: String, protocolName: String?) in
      self.registry.wsOpened(streamId: streamId, protocolName: protocolName)
    }

    Function("wsSendText") { (streamId: String, text: String) in
      self.registry.wsSendText(streamId: streamId, text: text)
    }

    Function("wsSendBinary") { (streamId: String, data: Data) in
      self.registry.wsSendBinary(streamId: streamId, data: data)
    }

    Function("wsClose") { (streamId: String, code: Int, reason: String) in
      self.registry.wsClose(streamId: streamId, code: code, reason: reason)
    }

    OnDestroy {
      self.registry.stopAll()
    }
  }
}
