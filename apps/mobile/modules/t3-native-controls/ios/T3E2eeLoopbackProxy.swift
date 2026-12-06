import CommonCrypto
import Foundation
import Network

final class T3E2eeProxyRegistry {
  struct Callbacks {
    let onHttpRequest: ([String: Any]) -> Void
    let onHttpRequestStart: ([String: Any]) -> Void
    let onHttpRequestChunk: ([String: Any]) -> Void
    let onHttpRequestEnd: ([String: Any]) -> Void
    let onHttpCancel: ([String: Any]) -> Void
    let onWsOpen: ([String: Any]) -> Void
    let onWsMessage: ([String: Any]) -> Void
    let onWsClose: ([String: Any]) -> Void
  }

  private let queue = DispatchQueue(label: "com.t3tools.e2ee-loopback-proxy")
  private var listeners: [String: T3E2eeProxyListener] = [:]
  private var acceptedSockets: [String: T3E2eeAcceptedSocket] = [:]
  private var httpConnections: [String: T3E2eeHttpConnection] = [:]
  private var wsConnections: [String: T3E2eeWsConnection] = [:]
  private let callbacks: Callbacks

  init(callbacks: Callbacks) {
    self.callbacks = callbacks
  }

  func ensureProxy(tunnelKey: String, completion: @escaping (Result<Int, Error>) -> Void) {
    queue.async { [weak self] in
      guard let self else { return }
      if let existing = self.listeners[tunnelKey], existing.isActive, let port = existing.port {
        completion(.success(Int(port)))
        return
      }
      self.listeners.removeValue(forKey: tunnelKey)?.stop()
      let listener = T3E2eeProxyListener(
        tunnelKey: tunnelKey,
        queue: self.queue,
        registry: self,
        callbacks: self.callbacks
      )
      self.listeners[tunnelKey] = listener
      listener.start { [weak self] result in
        if case .failure = result {
          self?.listeners.removeValue(forKey: tunnelKey)
        }
        completion(result)
      }
    }
  }

  func stopAll() {
    queue.async { [weak self] in
      guard let self else { return }
      for listener in self.listeners.values {
        listener.stop()
      }
      self.listeners.removeAll()
      for accepted in self.acceptedSockets.values {
        accepted.cancel()
      }
      self.acceptedSockets.removeAll()
      for conn in self.httpConnections.values {
        conn.cancelFromHost()
      }
      self.httpConnections.removeAll()
      for ws in self.wsConnections.values {
        ws.close(code: 1001, reason: "Proxy shutting down")
      }
      self.wsConnections.removeAll()
    }
  }

  func registerAccepted(_ socket: T3E2eeAcceptedSocket, id: String) {
    acceptedSockets[id] = socket
  }

  func unregisterAccepted(id: String) {
    acceptedSockets.removeValue(forKey: id)
  }

  func registerHttp(_ connection: T3E2eeHttpConnection, id: String) {
    httpConnections[id] = connection
  }

  func unregisterHttp(id: String) {
    httpConnections.removeValue(forKey: id)
  }

  func registerWs(_ connection: T3E2eeWsConnection, id: String) {
    wsConnections[id] = connection
  }

  func unregisterWs(id: String) {
    wsConnections.removeValue(forKey: id)
  }

  func sendHttpHead(requestId: String, status: Int, headers: [[String]], isBodyless: Bool) {
    queue.async { [weak self] in
      self?.httpConnections[requestId]?.sendHead(status: status, headers: headers, isBodyless: isBodyless)
    }
  }

  func sendHttpChunk(requestId: String, data: Data) {
    queue.async { [weak self] in
      self?.httpConnections[requestId]?.sendChunk(data)
    }
  }

  func finishHttp(requestId: String, error: String?) {
    queue.async { [weak self] in
      guard let conn = self?.httpConnections.removeValue(forKey: requestId) else { return }
      conn.finish(error: error)
    }
  }

  func wsOpened(streamId: String, protocolName: String?) {
    queue.async { [weak self] in
      self?.wsConnections[streamId]?.handleOpened(protocolName: protocolName)
    }
  }

  func wsSendText(streamId: String, text: String) {
    queue.async { [weak self] in
      self?.wsConnections[streamId]?.sendFrame(opcode: 0x1, payload: Data(text.utf8))
    }
  }

  func wsSendBinary(streamId: String, data: Data) {
    queue.async { [weak self] in
      self?.wsConnections[streamId]?.sendFrame(opcode: 0x2, payload: data)
    }
  }

  func wsClose(streamId: String, code: Int, reason: String) {
    queue.async { [weak self] in
      guard let ws = self?.wsConnections.removeValue(forKey: streamId) else { return }
      ws.close(code: UInt16(clamping: code), reason: reason)
    }
  }
}

private final class T3E2eeProxyListener {
  private let tunnelKey: String
  private let queue: DispatchQueue
  private weak var registry: T3E2eeProxyRegistry?
  private let callbacks: T3E2eeProxyRegistry.Callbacks
  private var listener: NWListener?
  private var nextId = 0
  private(set) var port: UInt16?
  private(set) var isActive = false

  init(
    tunnelKey: String,
    queue: DispatchQueue,
    registry: T3E2eeProxyRegistry,
    callbacks: T3E2eeProxyRegistry.Callbacks
  ) {
    self.tunnelKey = tunnelKey
    self.queue = queue
    self.registry = registry
    self.callbacks = callbacks
  }

  func start(completion: @escaping (Result<Int, Error>) -> Void) {
    let parameters = NWParameters.tcp
    parameters.allowLocalEndpointReuse = true
    parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
    let nwListener: NWListener
    do {
      nwListener = try NWListener(using: parameters)
    } catch {
      completion(.failure(error))
      return
    }
    listener = nwListener

    var settled = false
    let settle: (Result<Int, Error>) -> Void = { result in
      guard !settled else { return }
      settled = true
      completion(result)
    }

    nwListener.stateUpdateHandler = { [weak self, weak nwListener] state in
      guard let self else { return }
      switch state {
      case .ready:
        if let rawPort = nwListener?.port?.rawValue {
          self.port = rawPort
          self.isActive = true
          settle(.success(Int(rawPort)))
        } else {
          self.isActive = false
          settle(.failure(URLError(.cannotCreateFile)))
        }
      case .failed(let error):
        self.isActive = false
        settle(.failure(error))
      case .cancelled:
        self.isActive = false
        settle(.failure(URLError(.cancelled)))
      default:
        break
      }
    }

    nwListener.newConnectionHandler = { [weak self] connection in
      guard let self, let registry = self.registry else {
        connection.cancel()
        return
      }
      self.nextId += 1
      let connId = "\(self.tunnelKey)#\(self.nextId)"
      let handler = T3E2eeAcceptedSocket(
        id: connId,
        tunnelKey: self.tunnelKey,
        connection: connection,
        queue: self.queue,
        registry: registry,
        callbacks: self.callbacks
      )
      registry.registerAccepted(handler, id: connId)
      handler.start()
    }

    nwListener.start(queue: queue)
  }

  func stop() {
    isActive = false
    listener?.cancel()
    listener = nil
  }
}

private enum T3HttpParseResult {
  case incomplete
  case invalid
  case parsed(method: String, target: String, headers: [[String]], headerEndIndex: Int)
}

private enum T3ChunkDecodeResult {
  case incomplete
  case invalid
  case complete(Data)
}

final class T3E2eeAcceptedSocket {
  private static let maxHeaderBytes = 64 * 1024
  private static let maxBodyBytes = 128 * 1024 * 1024
  private static let requestChunkBytes = 192 * 1024

  private let id: String
  private let tunnelKey: String
  private let connection: NWConnection
  private let queue: DispatchQueue
  private weak var registry: T3E2eeProxyRegistry?
  private let callbacks: T3E2eeProxyRegistry.Callbacks
  private var buffer = Data()

  init(
    id: String,
    tunnelKey: String,
    connection: NWConnection,
    queue: DispatchQueue,
    registry: T3E2eeProxyRegistry,
    callbacks: T3E2eeProxyRegistry.Callbacks
  ) {
    self.id = id
    self.tunnelKey = tunnelKey
    self.connection = connection
    self.queue = queue
    self.registry = registry
    self.callbacks = callbacks
  }

  func start() {
    connection.stateUpdateHandler = { [weak self] state in
      if case .failed = state {
        self?.abortAccepted()
      } else if case .cancelled = state {
        self?.finishAccepting()
      }
    }
    connection.start(queue: queue)
    readHead()
  }

  func cancel() {
    finishAccepting()
    connection.cancel()
  }

  private func finishAccepting() {
    registry?.unregisterAccepted(id: id)
  }

  private func abortAccepted() {
    finishAccepting()
    connection.cancel()
  }

  private func readHead() {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
      guard let self else { return }
      if error != nil {
        self.abortAccepted()
        return
      }
      if let data, !data.isEmpty {
        self.buffer.append(data)
      }
      switch self.parseHttpHead() {
      case .incomplete:
        if isComplete || self.buffer.count > Self.maxHeaderBytes {
          self.abortAccepted()
        } else {
          self.readHead()
        }
      case .invalid:
        self.sendBadRequestAndClose()
      case .parsed(let method, let target, let headers, let headerEndIndex):
        let remainder = Data(self.buffer.subdata(in: headerEndIndex..<self.buffer.count))
        self.buffer.removeAll(keepingCapacity: false)
        self.dispatchRequest(method: method, target: target, headers: headers, initialBody: remainder)
      }
    }
  }

  private func parseHttpHead() -> T3HttpParseResult {
    let separator = Data([13, 10, 13, 10])
    guard let range = buffer.range(of: separator) else {
      return buffer.count > Self.maxHeaderBytes ? .invalid : .incomplete
    }
    let headData = buffer.subdata(in: 0..<range.lowerBound)
    guard let headString = String(data: headData, encoding: .utf8) ?? String(data: headData, encoding: .isoLatin1) else {
      return .invalid
    }
    let lines = headString.components(separatedBy: "\r\n")
    guard let requestLine = lines.first else { return .invalid }
    let parts = requestLine.split(separator: " ", omittingEmptySubsequences: true)
    guard parts.count >= 2 else { return .invalid }
    let method = String(parts[0]).uppercased()
    let target = String(parts[1])
    var headers: [[String]] = []
    for line in lines.dropFirst() where !line.isEmpty {
      guard let colon = line.firstIndex(of: ":") else { return .invalid }
      let name = String(line[..<colon]).trimmingCharacters(in: .whitespaces)
      let value = String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
      headers.append([name, value])
    }
    return .parsed(method: method, target: target, headers: headers, headerEndIndex: range.upperBound)
  }

  private func dispatchRequest(method: String, target: String, headers: [[String]], initialBody: Data) {
    guard let registry else {
      abortAccepted()
      return
    }
    if method == "GET", isWebSocketUpgrade(headers: headers),
       let wsKey = headerValue(headers, name: "sec-websocket-key") {
      let protocols = headerValue(headers, name: "sec-websocket-protocol")?
        .split(separator: ",")
        .map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty } ?? []
      let wsConn = T3E2eeWsConnection(
        id: id,
        connection: connection,
        queue: queue,
        wsKey: wsKey,
        initialBuffer: initialBody,
        callbacks: callbacks,
        onFinished: { [weak registry, id] in registry?.unregisterWs(id: id) }
      )
      registry.registerWs(wsConn, id: id)
      finishAccepting()
      callbacks.onWsOpen([
        "streamId": id,
        "tunnelKey": tunnelKey,
        "path": target,
        "protocols": protocols
      ])
      return
    }

    let isChunked = headerValue(headers, name: "transfer-encoding")?.lowercased().contains("chunked") == true
    let contentLength = headerValue(headers, name: "content-length").flatMap { Int($0) } ?? 0
    if contentLength < 0 || contentLength > Self.maxBodyBytes {
      sendBadRequestAndClose()
      return
    }

    let httpConn = T3E2eeHttpConnection(
      id: id,
      connection: connection,
      queue: queue,
      onCancel: { [weak self, weak registry, id] in
        registry?.unregisterHttp(id: id)
        self?.callbacks.onHttpCancel(["requestId": id])
      }
    )
    registry.registerHttp(httpConn, id: id)

    if isChunked {
      readChunkedBody(
        method: method,
        target: target,
        headers: headers,
        accumulated: initialBody,
        httpConn: httpConn
      )
      return
    }

    if contentLength == 0 {
      emitHttpRequest(method: method, target: target, headers: headers, body: Data())
      httpConn.watchDisconnect()
      finishAccepting()
      return
    }

    readFixedBody(
      method: method,
      target: target,
      headers: headers,
      expectedLength: contentLength,
      accumulated: initialBody,
      httpConn: httpConn
    )
  }

  private func readFixedBody(
    method: String,
    target: String,
    headers: [[String]],
    expectedLength: Int,
    accumulated: Data,
    httpConn: T3E2eeHttpConnection
  ) {
    if accumulated.count >= expectedLength {
      let body = Data(accumulated.prefix(expectedLength))
      emitHttpRequest(method: method, target: target, headers: headers, body: body)
      httpConn.watchDisconnect()
      finishAccepting()
      return
    }
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
      guard let self else { return }
      if error != nil {
        self.registry?.unregisterHttp(id: self.id)
        self.abortAccepted()
        return
      }
      var next = accumulated
      if let data, !data.isEmpty {
        next.append(data)
      }
      if next.count >= expectedLength {
        let body = Data(next.prefix(expectedLength))
        self.emitHttpRequest(method: method, target: target, headers: headers, body: body)
        httpConn.watchDisconnect()
        self.finishAccepting()
        return
      }
      if isComplete {
        self.registry?.unregisterHttp(id: self.id)
        self.sendBadRequestAndClose()
        return
      }
      self.readFixedBody(
        method: method,
        target: target,
        headers: headers,
        expectedLength: expectedLength,
        accumulated: next,
        httpConn: httpConn
      )
    }
  }

  private func readChunkedBody(
    method: String,
    target: String,
    headers: [[String]],
    accumulated: Data,
    httpConn: T3E2eeHttpConnection
  ) {
    switch decodeChunked(accumulated) {
    case .complete(let body):
      emitHttpRequest(method: method, target: target, headers: headers, body: body)
      httpConn.watchDisconnect()
      finishAccepting()
    case .invalid:
      registry?.unregisterHttp(id: id)
      sendBadRequestAndClose()
    case .incomplete:
      if accumulated.count > Self.maxBodyBytes {
        registry?.unregisterHttp(id: id)
        sendBadRequestAndClose()
        return
      }
      connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
        guard let self else { return }
        if error != nil || isComplete {
          self.registry?.unregisterHttp(id: self.id)
          self.abortAccepted()
          return
        }
        var next = accumulated
        if let data {
          next.append(data)
        }
        self.readChunkedBody(
          method: method,
          target: target,
          headers: headers,
          accumulated: next,
          httpConn: httpConn
        )
      }
    }
  }

  private func decodeChunked(_ raw: Data) -> T3ChunkDecodeResult {
    var cursor = 0
    var output = Data()
    let crlf = Data([13, 10])
    while true {
      guard let lineEnd = raw.range(of: crlf, options: [], in: cursor..<raw.count) else {
        return .incomplete
      }
      guard let sizeLine = String(data: raw.subdata(in: cursor..<lineEnd.lowerBound), encoding: .ascii) else {
        return .invalid
      }
      let hexPart = sizeLine.split(separator: ";", maxSplits: 1).first?.trimmingCharacters(in: .whitespaces) ?? ""
      guard let chunkSize = Int(hexPart, radix: 16), chunkSize >= 0 else {
        return .invalid
      }
      cursor = lineEnd.upperBound
      if chunkSize == 0 {
        if raw.count >= cursor + 2 {
          return .complete(output)
        }
        return .incomplete
      }
      if output.count + chunkSize > Self.maxBodyBytes {
        return .invalid
      }
      guard raw.count >= cursor + chunkSize + 2 else {
        return .incomplete
      }
      output.append(raw.subdata(in: cursor..<(cursor + chunkSize)))
      cursor += chunkSize + 2
    }
  }

  private func emitHttpRequest(method: String, target: String, headers: [[String]], body: Data) {
    if body.count <= Self.requestChunkBytes {
      var payload: [String: Any] = [
        "requestId": id,
        "tunnelKey": tunnelKey,
        "method": method,
        "path": target,
        "headers": headers
      ]
      if !body.isEmpty {
        payload["bodyBase64"] = body.base64EncodedString()
      }
      callbacks.onHttpRequest(payload)
      return
    }
    callbacks.onHttpRequestStart([
      "requestId": id,
      "tunnelKey": tunnelKey,
      "method": method,
      "path": target,
      "headers": headers
    ])
    var offset = 0
    while offset < body.count {
      let end = min(offset + Self.requestChunkBytes, body.count)
      let slice = body.subdata(in: offset..<end)
      callbacks.onHttpRequestChunk([
        "requestId": id,
        "dataBase64": slice.base64EncodedString()
      ])
      offset = end
    }
    callbacks.onHttpRequestEnd(["requestId": id])
  }

  private func sendBadRequestAndClose() {
    finishAccepting()
    let response = Data("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".utf8)
    connection.send(
      content: response,
      contentContext: .finalMessage,
      isComplete: true,
      completion: .contentProcessed { [connection] _ in
        connection.cancel()
      }
    )
  }

  private func isWebSocketUpgrade(headers: [[String]]) -> Bool {
    let upgrade = headerValue(headers, name: "upgrade")?.lowercased()
    let conn = headerValue(headers, name: "connection")?.lowercased() ?? ""
    return upgrade == "websocket" && conn.contains("upgrade")
  }

  private func headerValue(_ headers: [[String]], name: String) -> String? {
    headers.first { $0.count >= 2 && $0[0].lowercased() == name }?[1]
  }
}

final class T3E2eeHttpConnection {
  private let id: String
  private let connection: NWConnection
  private let queue: DispatchQueue
  private let onCancel: () -> Void
  private var headSent = false
  private var useChunked = false
  private var bodyless = false
  private var finished = false

  init(id: String, connection: NWConnection, queue: DispatchQueue, onCancel: @escaping () -> Void) {
    self.id = id
    self.connection = connection
    self.queue = queue
    self.onCancel = onCancel
  }

  func watchDisconnect() {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 1) { [weak self] _, _, _, error in
      guard let self, !self.finished else { return }
      if error != nil {
        self.finished = true
        self.onCancel()
        self.connection.cancel()
      }
    }
  }

  func sendHead(status: Int, headers: [[String]], isBodyless: Bool) {
    guard !finished, !headSent else { return }
    headSent = true
    bodyless = isBodyless

    var hasContentLength = false
    var lines = ["HTTP/1.1 \(status) \(Self.reasonPhrase(for: status))"]
    for pair in headers where pair.count >= 2 {
      let lower = pair[0].lowercased()
      if lower == "connection" || lower == "transfer-encoding" || lower == "keep-alive" {
        continue
      }
      if lower == "content-length" {
        hasContentLength = true
      }
      lines.append("\(pair[0]): \(pair[1])")
    }
    if !isBodyless && !hasContentLength {
      useChunked = true
      lines.append("Transfer-Encoding: chunked")
    }
    lines.append("Connection: close")
    let raw = lines.joined(separator: "\r\n") + "\r\n\r\n"
    connection.send(content: Data(raw.utf8), completion: .contentProcessed { _ in })
  }

  func sendChunk(_ data: Data) {
    guard !finished, headSent, !bodyless, !data.isEmpty else { return }
    if useChunked {
      var framed = Data("\(String(data.count, radix: 16))\r\n".utf8)
      framed.append(data)
      framed.append(Data("\r\n".utf8))
      connection.send(content: framed, completion: .contentProcessed { _ in })
    } else {
      connection.send(content: data, completion: .contentProcessed { _ in })
    }
  }

  func finish(error: String?) {
    guard !finished else { return }
    finished = true
    if let error, !headSent {
      let body = Data(error.utf8)
      let head = "HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\nContent-Length: \(body.count)\r\n\r\n"
      var payload = Data(head.utf8)
      payload.append(body)
      connection.send(
        content: payload,
        contentContext: .finalMessage,
        isComplete: true,
        completion: .contentProcessed { [connection] _ in
          connection.cancel()
        }
      )
      return
    }
    if headSent && useChunked && error == nil {
      connection.send(
        content: Data("0\r\n\r\n".utf8),
        contentContext: .finalMessage,
        isComplete: true,
        completion: .contentProcessed { [connection] _ in
          connection.cancel()
        }
      )
      return
    }
    connection.send(
      content: Data(),
      contentContext: .finalMessage,
      isComplete: true,
      completion: .contentProcessed { [connection] _ in
        connection.cancel()
      }
    )
  }

  func cancelFromHost() {
    guard !finished else { return }
    finished = true
    connection.cancel()
  }

  private static func reasonPhrase(for status: Int) -> String {
    switch status {
    case 200: return "OK"
    case 201: return "Created"
    case 204: return "No Content"
    case 206: return "Partial Content"
    case 304: return "Not Modified"
    case 400: return "Bad Request"
    case 401: return "Unauthorized"
    case 403: return "Forbidden"
    case 404: return "Not Found"
    case 413: return "Payload Too Large"
    case 416: return "Range Not Satisfiable"
    case 500: return "Internal Server Error"
    case 502: return "Bad Gateway"
    default: return "OK"
    }
  }
}

final class T3E2eeWsConnection {
  private static let maxMessageBytes = 16 * 1024 * 1024

  private let id: String
  private let connection: NWConnection
  private let queue: DispatchQueue
  private let wsKey: String
  private var buffer: Data
  private let callbacks: T3E2eeProxyRegistry.Callbacks
  private let onFinished: () -> Void
  private var opened = false
  private var closed = false
  private var fragmentOpcode: UInt8?
  private var fragmentData = Data()

  init(
    id: String,
    connection: NWConnection,
    queue: DispatchQueue,
    wsKey: String,
    initialBuffer: Data,
    callbacks: T3E2eeProxyRegistry.Callbacks,
    onFinished: @escaping () -> Void
  ) {
    self.id = id
    self.connection = connection
    self.queue = queue
    self.wsKey = wsKey
    self.buffer = initialBuffer
    self.callbacks = callbacks
    self.onFinished = onFinished
  }

  func handleOpened(protocolName: String?) {
    guard !closed, !opened else { return }
    opened = true
    let accept = Self.webSocketAccept(for: wsKey)
    var lines = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Accept: \(accept)"
    ]
    if let protocolName, !protocolName.isEmpty {
      lines.append("Sec-WebSocket-Protocol: \(protocolName)")
    }
    let response = lines.joined(separator: "\r\n") + "\r\n\r\n"
    connection.send(content: Data(response.utf8), completion: .contentProcessed { [weak self] error in
      if error != nil {
        self?.teardown(code: 1006, reason: "Handshake write failed")
      } else {
        self?.processBufferedFrames()
        self?.readMore()
      }
    })
  }

  func sendFrame(opcode: UInt8, payload: Data) {
    guard !closed, opened else { return }
    var frame = Data()
    frame.append(0x80 | (opcode & 0x0f))
    let count = payload.count
    if count < 126 {
      frame.append(UInt8(count))
    } else if count <= 0xffff {
      frame.append(126)
      frame.append(UInt8((count >> 8) & 0xff))
      frame.append(UInt8(count & 0xff))
    } else {
      frame.append(127)
      for shift in stride(from: 56, through: 0, by: -8) {
        frame.append(UInt8((count >> shift) & 0xff))
      }
    }
    frame.append(payload)
    connection.send(content: frame, completion: .contentProcessed { _ in })
  }

  func close(code: UInt16, reason: String) {
    guard !closed else { return }
    closed = true
    if !opened {
      let body = Data("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".utf8)
      connection.send(content: body, completion: .contentProcessed { [connection] _ in
        connection.cancel()
      })
      return
    }
    var payload = Data([UInt8((code >> 8) & 0xff), UInt8(code & 0xff)])
    payload.append(Data(reason.utf8.prefix(123)))
    var frame = Data([0x88, UInt8(payload.count)])
    frame.append(payload)
    connection.send(content: frame, completion: .contentProcessed { [connection] _ in
      connection.cancel()
    })
  }

  private func readMore() {
    guard !closed else { return }
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
      guard let self, !self.closed else { return }
      if let data, !data.isEmpty {
        self.buffer.append(data)
        self.processBufferedFrames()
      }
      if error != nil || isComplete {
        self.teardown(code: 1006, reason: "")
        return
      }
      self.readMore()
    }
  }

  private func processBufferedFrames() {
    while !closed {
      guard buffer.count >= 2 else { return }
      let byte0 = buffer[buffer.startIndex]
      let byte1 = buffer[buffer.startIndex + 1]
      let fin = (byte0 & 0x80) != 0
      let opcode = byte0 & 0x0f
      let masked = (byte1 & 0x80) != 0
      var length = Int(byte1 & 0x7f)
      var offset = 2
      if length == 126 {
        guard buffer.count >= offset + 2 else { return }
        length = (Int(buffer[buffer.startIndex + offset]) << 8) | Int(buffer[buffer.startIndex + offset + 1])
        offset += 2
      } else if length == 127 {
        guard buffer.count >= offset + 8 else { return }
        var bigLength: UInt64 = 0
        for idx in 0..<8 {
          bigLength = (bigLength << 8) | UInt64(buffer[buffer.startIndex + offset + idx])
        }
        guard bigLength <= UInt64(Self.maxMessageBytes) else {
          teardown(code: 1009, reason: "Frame too large")
          return
        }
        length = Int(bigLength)
        offset += 8
      }
      let maskLen = masked ? 4 : 0
      guard buffer.count >= offset + maskLen + length else { return }
      let maskStart = buffer.startIndex + offset
      let payloadStart = maskStart + maskLen
      var payload = Data(buffer.subdata(in: payloadStart..<(payloadStart + length)))
      if masked {
        let mask = [
          buffer[maskStart],
          buffer[maskStart + 1],
          buffer[maskStart + 2],
          buffer[maskStart + 3]
        ]
        for idx in 0..<payload.count {
          payload[idx] ^= mask[idx & 3]
        }
      }
      buffer.removeFirst(offset + maskLen + length)
      handleFrame(fin: fin, opcode: opcode, payload: payload)
    }
  }

  private func handleFrame(fin: Bool, opcode: UInt8, payload: Data) {
    switch opcode {
    case 0x9:
      sendFrame(opcode: 0xA, payload: payload)
    case 0xA:
      break
    case 0x8:
      let code: Int = payload.count >= 2
        ? (Int(payload[0]) << 8) | Int(payload[1])
        : 1000
      let reason = payload.count > 2
        ? (String(data: payload.subdata(in: 2..<payload.count), encoding: .utf8) ?? "")
        : ""
      teardown(code: code, reason: reason)
    case 0x1, 0x2:
      if fin {
        emitMessage(opcode: opcode, payload: payload)
      } else {
        fragmentOpcode = opcode
        fragmentData = payload
      }
    case 0x0:
      guard let activeOpcode = fragmentOpcode else { return }
      guard fragmentData.count + payload.count <= Self.maxMessageBytes else {
        teardown(code: 1009, reason: "Message too large")
        return
      }
      fragmentData.append(payload)
      if fin {
        let assembled = fragmentData
        fragmentOpcode = nil
        fragmentData = Data()
        emitMessage(opcode: activeOpcode, payload: assembled)
      }
    default:
      break
    }
  }

  private func emitMessage(opcode: UInt8, payload: Data) {
    if opcode == 0x2 {
      callbacks.onWsMessage([
        "streamId": id,
        "isBinary": true,
        "data": payload.base64EncodedString()
      ])
    } else {
      callbacks.onWsMessage([
        "streamId": id,
        "isBinary": false,
        "data": String(data: payload, encoding: .utf8) ?? ""
      ])
    }
  }

  private func teardown(code: Int, reason: String) {
    guard !closed else { return }
    closed = true
    onFinished()
    callbacks.onWsClose(["streamId": id, "code": code, "reason": reason])
    connection.cancel()
  }

  private static func webSocketAccept(for key: String) -> String {
    let combined = Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8)
    var digest = [UInt8](repeating: 0, count: Int(CC_SHA1_DIGEST_LENGTH))
    combined.withUnsafeBytes { bytes in
      if let baseAddress = bytes.baseAddress {
        CC_SHA1(baseAddress, CC_LONG(combined.count), &digest)
      }
    }
    return Data(digest).base64EncodedString()
  }
}
