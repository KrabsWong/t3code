package expo.modules.t3nativecontrols

import android.util.Base64
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

private const val MAX_HEADER_BYTES = 64 * 1024
private const val MAX_BODY_BYTES = 128 * 1024 * 1024
private const val MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024
private const val REQUEST_CHUNK_BYTES = 192 * 1024
private const val WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

internal data class E2eeProxyCallbacks(
  val onHttpRequest: (Map<String, Any?>) -> Unit,
  val onHttpRequestStart: (Map<String, Any?>) -> Unit,
  val onHttpRequestChunk: (Map<String, Any?>) -> Unit,
  val onHttpRequestEnd: (Map<String, Any?>) -> Unit,
  val onHttpCancel: (Map<String, Any?>) -> Unit,
  val onWsOpen: (Map<String, Any?>) -> Unit,
  val onWsMessage: (Map<String, Any?>) -> Unit,
  val onWsClose: (Map<String, Any?>) -> Unit,
)

private data class ParsedHttpHead(
  val method: String,
  val target: String,
  val headers: List<List<String>>,
)

internal class E2eeProxyRegistry(private val callbacks: E2eeProxyCallbacks) {
  private val executor = Executors.newCachedThreadPool()
  private val listeners = ConcurrentHashMap<String, ProxyListener>()
  private val httpConnections = ConcurrentHashMap<String, ProxyHttpConnection>()
  private val wsConnections = ConcurrentHashMap<String, ProxyWsConnection>()

  fun ensureProxy(tunnelKey: String): Int {
    val existing = listeners[tunnelKey]
    if (existing != null && existing.isActive()) {
      return existing.port
    }
    existing?.stop()
    val created = ProxyListener(tunnelKey)
    val previous = listeners.putIfAbsent(tunnelKey, created)
    if (previous != null && previous.isActive()) {
      created.stop()
      return previous.port
    }
    listeners[tunnelKey] = created
    return created.port
  }

  fun sendHttpHead(requestId: String, status: Int, headers: List<List<String>>, isBodyless: Boolean) {
    httpConnections[requestId]?.sendHead(status, headers, isBodyless)
  }

  fun sendHttpChunk(requestId: String, data: ByteArray) {
    httpConnections[requestId]?.sendChunk(data)
  }

  fun finishHttp(requestId: String, error: String?) {
    httpConnections.remove(requestId)?.finish(error)
  }

  fun wsOpened(streamId: String, protocolName: String?) {
    wsConnections[streamId]?.handleOpened(protocolName)
  }

  fun wsSendText(streamId: String, text: String) {
    wsConnections[streamId]?.sendFrame(0x1, text.toByteArray(Charsets.UTF_8))
  }

  fun wsSendBinary(streamId: String, data: ByteArray) {
    wsConnections[streamId]?.sendFrame(0x2, data)
  }

  fun wsClose(streamId: String, code: Int, reason: String) {
    wsConnections.remove(streamId)?.close(code, reason)
  }

  fun stopAll() {
    listeners.values.forEach { it.stop() }
    listeners.clear()
    httpConnections.values.forEach { it.cancel() }
    httpConnections.clear()
    wsConnections.values.forEach { it.close(1001, "Proxy shutting down") }
    wsConnections.clear()
  }

  private inner class ProxyListener(private val tunnelKey: String) {
    private val serverSocket = ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"))
    private val nextId = AtomicInteger()
    @Volatile private var running = true
    val port: Int = serverSocket.localPort

    init {
      executor.execute { acceptLoop() }
    }

    fun isActive(): Boolean = running && !serverSocket.isClosed

    fun stop() {
      running = false
      runCatching { serverSocket.close() }
    }

    private fun acceptLoop() {
      while (running && !serverSocket.isClosed) {
        val socket = runCatching { serverSocket.accept() }.getOrNull() ?: break
        val id = "$tunnelKey#${nextId.incrementAndGet()}"
        executor.execute { handleClientSocket(id, tunnelKey, socket) }
      }
      running = false
    }
  }

  private fun handleClientSocket(id: String, tunnelKey: String, socket: Socket) {
    try {
      val input = BufferedInputStream(socket.getInputStream())
      val head = readHttpHead(input)
      if (head == null) {
        writeSimpleError(socket, 400, "Bad Request")
        return
      }
      if (head.method == "GET" && isWebSocketUpgrade(head.headers)) {
        val wsKey = headerValue(head.headers, "sec-websocket-key")
        if (wsKey != null) {
          startWebSocketSession(id, tunnelKey, socket, input, head, wsKey)
          return
        }
      }
      handleHttpSession(id, tunnelKey, socket, input, head)
    } catch (_: Exception) {
      runCatching { socket.close() }
    }
  }

  private fun startWebSocketSession(
    id: String,
    tunnelKey: String,
    socket: Socket,
    input: InputStream,
    head: ParsedHttpHead,
    wsKey: String,
  ) {
    val protocols = headerValue(head.headers, "sec-websocket-protocol")
      ?.split(",")
      ?.map { it.trim() }
      ?.filter { it.isNotEmpty() }
      ?: emptyList()
    val ws = ProxyWsConnection(id, socket, input, wsKey)
    wsConnections[id] = ws
    callbacks.onWsOpen(
      mapOf(
        "streamId" to id,
        "tunnelKey" to tunnelKey,
        "path" to head.target,
        "protocols" to protocols,
      ),
    )
  }

  private fun handleHttpSession(
    id: String,
    tunnelKey: String,
    socket: Socket,
    input: InputStream,
    head: ParsedHttpHead,
  ) {
    val body = readRequestBody(input, head.headers)
    if (body == null) {
      writeSimpleError(socket, 400, "Bad Request")
      return
    }
    val conn = ProxyHttpConnection(socket)
    httpConnections[id] = conn
    emitHttpRequest(id, tunnelKey, head, body)
  }

  private fun emitHttpRequest(id: String, tunnelKey: String, head: ParsedHttpHead, body: ByteArray) {
    if (body.size <= REQUEST_CHUNK_BYTES) {
      val payload = mutableMapOf<String, Any?>(
        "requestId" to id,
        "tunnelKey" to tunnelKey,
        "method" to head.method,
        "path" to head.target,
        "headers" to head.headers,
      )
      if (body.isNotEmpty()) {
        payload["bodyBase64"] = Base64.encodeToString(body, Base64.NO_WRAP)
      }
      callbacks.onHttpRequest(payload)
      return
    }
    callbacks.onHttpRequestStart(
      mapOf(
        "requestId" to id,
        "tunnelKey" to tunnelKey,
        "method" to head.method,
        "path" to head.target,
        "headers" to head.headers,
      ),
    )
    var offset = 0
    while (offset < body.size) {
      val end = minOf(offset + REQUEST_CHUNK_BYTES, body.size)
      val slice = body.copyOfRange(offset, end)
      callbacks.onHttpRequestChunk(
        mapOf(
          "requestId" to id,
          "dataBase64" to Base64.encodeToString(slice, Base64.NO_WRAP),
        ),
      )
      offset = end
    }
    callbacks.onHttpRequestEnd(mapOf("requestId" to id))
  }

  private inner class ProxyHttpConnection(private val socket: Socket) {
    private val out: OutputStream = socket.getOutputStream()
    private val lock = Any()
    private var headSent = false
    private var useChunked = false
    private var bodyless = false
    private var finished = false

    fun sendHead(status: Int, headers: List<List<String>>, isBodyless: Boolean) {
      synchronized(lock) {
        if (finished || headSent) return
        headSent = true
        bodyless = isBodyless
        var hasContentLength = false
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(status).append(' ').append(reasonPhrase(status)).append("\r\n")
        for (pair in headers) {
          if (pair.size < 2) continue
          val lower = pair[0].lowercase()
          if (lower == "connection" || lower == "transfer-encoding" || lower == "keep-alive") continue
          if (lower == "content-length") hasContentLength = true
          sb.append(pair[0]).append(": ").append(pair[1]).append("\r\n")
        }
        if (!isBodyless && !hasContentLength) {
          useChunked = true
          sb.append("Transfer-Encoding: chunked\r\n")
        }
        sb.append("Connection: close\r\n\r\n")
        runCatching {
          out.write(sb.toString().toByteArray(Charsets.UTF_8))
          out.flush()
        }
      }
    }

    fun sendChunk(data: ByteArray) {
      synchronized(lock) {
        if (finished || !headSent || bodyless || data.isEmpty()) return
        runCatching {
          if (useChunked) {
            out.write("${data.size.toString(16)}\r\n".toByteArray(Charsets.US_ASCII))
            out.write(data)
            out.write("\r\n".toByteArray(Charsets.US_ASCII))
          } else {
            out.write(data)
          }
          out.flush()
        }
      }
    }

    fun finish(error: String?) {
      synchronized(lock) {
        if (finished) return
        finished = true
        runCatching {
          if (error != null && !headSent) {
            writeSimpleError(socket, 502, error)
            return
          }
          if (headSent && useChunked && error == null) {
            out.write("0\r\n\r\n".toByteArray(Charsets.US_ASCII))
            out.flush()
          }
        }
        runCatching { socket.close() }
      }
    }

    fun cancel() {
      synchronized(lock) {
        finished = true
        runCatching { socket.close() }
      }
    }
  }

  private inner class ProxyWsConnection(
    private val id: String,
    private val socket: Socket,
    private val input: InputStream,
    private val wsKey: String,
  ) {
    private val out: OutputStream = socket.getOutputStream()
    private val writeLock = Any()
    @Volatile private var opened = false
    @Volatile private var closed = false
    private var fragmentOpcode: Int? = null
    private val fragmentOut = ByteArrayOutputStream()

    fun handleOpened(protocolName: String?) {
      if (closed || opened) return
      opened = true
      val accept = webSocketAccept(wsKey)
      val sb = StringBuilder()
      sb.append("HTTP/1.1 101 Switching Protocols\r\n")
      sb.append("Upgrade: websocket\r\n")
      sb.append("Connection: Upgrade\r\n")
      sb.append("Sec-WebSocket-Accept: ").append(accept).append("\r\n")
      if (!protocolName.isNullOrEmpty()) {
        sb.append("Sec-WebSocket-Protocol: ").append(protocolName).append("\r\n")
      }
      sb.append("\r\n")
      val wrote = runCatching {
        synchronized(writeLock) {
          out.write(sb.toString().toByteArray(Charsets.UTF_8))
          out.flush()
        }
        true
      }.getOrDefault(false)
      if (!wrote) {
        teardown(1006, "Handshake failed")
        return
      }
      executor.execute { readLoop() }
    }

    fun sendFrame(opcode: Int, payload: ByteArray) {
      if (closed || !opened) return
      val header = encodeWsHeader(opcode, payload.size)
      synchronized(writeLock) {
        runCatching {
          out.write(header)
          out.write(payload)
          out.flush()
        }
      }
    }

    fun close(code: Int, reason: String) {
      if (closed) return
      closed = true
      runCatching {
        if (!opened) {
          writeSimpleError(socket, 502, "Bad Gateway")
          return
        }
        val reasonBytes = reason.toByteArray(Charsets.UTF_8).take(123).toByteArray()
        val payload = ByteArray(2 + reasonBytes.size)
        payload[0] = ((code ushr 8) and 0xff).toByte()
        payload[1] = (code and 0xff).toByte()
        reasonBytes.copyInto(payload, 2)
        synchronized(writeLock) {
          out.write(0x88)
          out.write(payload.size)
          out.write(payload)
          out.flush()
        }
      }
      runCatching { socket.close() }
    }

    private fun readLoop() {
      try {
        while (!closed) {
          val b0 = input.read()
          val b1 = input.read()
          if (b0 < 0 || b1 < 0) break
          val fin = (b0 and 0x80) != 0
          val opcode = b0 and 0x0f
          val masked = (b1 and 0x80) != 0
          val length = readWsLength(b1 and 0x7f) ?: break
          val mask = if (masked) readExactBytes(input, 4) else null
          val payload = readExactBytes(input, length)
          if (mask != null) {
            for (i in payload.indices) {
              payload[i] = (payload[i].toInt() xor mask[i and 3].toInt()).toByte()
            }
          }
          if (!handleWsFrame(fin, opcode, payload)) break
        }
      } catch (_: Exception) {
        // Socket closed.
      }
      teardown(1006, "")
    }

    private fun readWsLength(len7: Int): Int? {
      if (len7 < 126) return len7
      if (len7 == 126) {
        val bytes = readExactBytes(input, 2)
        return ((bytes[0].toInt() and 0xff) shl 8) or (bytes[1].toInt() and 0xff)
      }
      val bytes = readExactBytes(input, 8)
      var big = 0L
      for (b in bytes) big = (big shl 8) or (b.toLong() and 0xffL)
      return if (big in 0..MAX_WS_MESSAGE_BYTES.toLong()) big.toInt() else null
    }

    private fun handleWsFrame(fin: Boolean, opcode: Int, payload: ByteArray): Boolean {
      when (opcode) {
        0x9 -> sendFrame(0xA, payload)
        0xA -> Unit
        0x8 -> {
          val code = if (payload.size >= 2) {
            ((payload[0].toInt() and 0xff) shl 8) or (payload[1].toInt() and 0xff)
          } else {
            1000
          }
          val reason = if (payload.size > 2) {
            String(payload, 2, payload.size - 2, Charsets.UTF_8)
          } else {
            ""
          }
          teardown(code, reason)
          return false
        }
        0x1, 0x2 -> if (fin) {
          emitWsMessage(opcode, payload)
        } else {
          fragmentOpcode = opcode
          fragmentOut.reset()
          fragmentOut.write(payload)
        }
        0x0 -> {
          val active = fragmentOpcode ?: return true
          if (fragmentOut.size() + payload.size > MAX_WS_MESSAGE_BYTES) {
            teardown(1009, "Message too large")
            return false
          }
          fragmentOut.write(payload)
          if (fin) {
            val assembled = fragmentOut.toByteArray()
            fragmentOpcode = null
            fragmentOut.reset()
            emitWsMessage(active, assembled)
          }
        }
      }
      return true
    }

    private fun emitWsMessage(opcode: Int, payload: ByteArray) {
      if (opcode == 0x2) {
        callbacks.onWsMessage(
          mapOf(
            "streamId" to id,
            "isBinary" to true,
            "data" to Base64.encodeToString(payload, Base64.NO_WRAP),
          ),
        )
      } else {
        callbacks.onWsMessage(
          mapOf(
            "streamId" to id,
            "isBinary" to false,
            "data" to String(payload, Charsets.UTF_8),
          ),
        )
      }
    }

    private fun teardown(code: Int, reason: String) {
      if (closed) return
      closed = true
      wsConnections.remove(id)
      callbacks.onWsClose(mapOf("streamId" to id, "code" to code, "reason" to reason))
      runCatching { socket.close() }
    }
  }
}

private fun readHttpHead(input: InputStream): ParsedHttpHead? {
  val buf = ByteArrayOutputStream()
  var matched = 0
  while (buf.size() < MAX_HEADER_BYTES) {
    val next = input.read()
    if (next < 0) return null
    buf.write(next)
    matched = when {
      (matched == 0 || matched == 2) && next == 13 -> matched + 1
      matched == 1 && next == 10 -> 2
      matched == 3 && next == 10 -> 4
      next == 13 -> 1
      else -> 0
    }
    if (matched == 4) break
  }
  if (matched != 4) return null
  val raw = String(buf.toByteArray(), 0, buf.size() - 4, Charsets.ISO_8859_1)
  val lines = raw.split("\r\n")
  val requestLine = lines.firstOrNull()?.trim() ?: return null
  val parts = requestLine.split(' ').filter { it.isNotEmpty() }
  if (parts.size < 2) return null
  val headers = mutableListOf<List<String>>()
  for (line in lines.drop(1)) {
    if (line.isEmpty()) continue
    val colon = line.indexOf(':')
    if (colon <= 0) return null
    headers.add(listOf(line.substring(0, colon).trim(), line.substring(colon + 1).trim()))
  }
  return ParsedHttpHead(parts[0].uppercase(), parts[1], headers)
}

private fun readRequestBody(input: InputStream, headers: List<List<String>>): ByteArray? {
  val isChunked = headerValue(headers, "transfer-encoding")?.lowercase()?.contains("chunked") == true
  if (isChunked) return readChunkedRequestBody(input)
  val length = headerValue(headers, "content-length")?.toIntOrNull() ?: 0
  if (length < 0 || length > MAX_BODY_BYTES) return null
  return if (length == 0) ByteArray(0) else runCatching { readExactBytes(input, length) }.getOrNull()
}

private fun readChunkedRequestBody(input: InputStream): ByteArray? {
  val out = ByteArrayOutputStream()
  while (true) {
    val line = readAsciiLine(input) ?: return null
    val size = line.substringBefore(';').trim().toIntOrNull(16) ?: return null
    if (size < 0 || out.size() + size > MAX_BODY_BYTES) return null
    if (size == 0) {
      readAsciiLine(input)
      return out.toByteArray()
    }
    out.write(readExactBytes(input, size))
    readAsciiLine(input)
  }
}

private fun readAsciiLine(input: InputStream): String? {
  val buf = ByteArrayOutputStream()
  var prevCr = false
  while (buf.size() < 1024) {
    val next = input.read()
    if (next < 0) return null
    if (prevCr && next == 10) {
      val bytes = buf.toByteArray()
      return String(bytes, 0, bytes.size - 1, Charsets.US_ASCII)
    }
    prevCr = next == 13
    buf.write(next)
  }
  return null
}

private fun readExactBytes(input: InputStream, count: Int): ByteArray {
  val out = ByteArray(count)
  var offset = 0
  while (offset < count) {
    val n = input.read(out, offset, count - offset)
    if (n < 0) throw EOFException("Unexpected EOF")
    offset += n
  }
  return out
}

private fun headerValue(headers: List<List<String>>, name: String): String? =
  headers.firstOrNull { it.size >= 2 && it[0].equals(name, ignoreCase = true) }?.get(1)

private fun isWebSocketUpgrade(headers: List<List<String>>): Boolean {
  val upgrade = headerValue(headers, "upgrade")?.lowercase()
  val conn = headerValue(headers, "connection")?.lowercase() ?: ""
  return upgrade == "websocket" && conn.contains("upgrade")
}

private fun webSocketAccept(key: String): String {
  val digest = MessageDigest.getInstance("SHA-1").digest((key + WS_MAGIC).toByteArray(Charsets.UTF_8))
  return Base64.encodeToString(digest, Base64.NO_WRAP)
}

private fun encodeWsHeader(opcode: Int, length: Int): ByteArray {
  val b0 = (0x80 or (opcode and 0x0f)).toByte()
  return when {
    length < 126 -> byteArrayOf(b0, length.toByte())
    length <= 0xffff -> byteArrayOf(b0, 126.toByte(), ((length ushr 8) and 0xff).toByte(), (length and 0xff).toByte())
    else -> ByteArray(10).also { out ->
      out[0] = b0
      out[1] = 127.toByte()
      for (i in 0 until 8) {
        out[2 + i] = ((length.toLong() ushr ((7 - i) * 8)) and 0xffL).toByte()
      }
    }
  }
}

private fun writeSimpleError(socket: Socket, status: Int, message: String) {
  runCatching {
    val body = message.toByteArray(Charsets.UTF_8)
    val head = "HTTP/1.1 $status ${reasonPhrase(status)}\r\n" +
      "Content-Type: text/plain; charset=utf-8\r\n" +
      "Connection: close\r\nContent-Length: ${body.size}\r\n\r\n"
    val out = socket.getOutputStream()
    out.write(head.toByteArray(Charsets.UTF_8))
    out.write(body)
    out.flush()
    socket.close()
  }
}

private fun reasonPhrase(status: Int): String = when (status) {
  200 -> "OK"
  201 -> "Created"
  204 -> "No Content"
  206 -> "Partial Content"
  304 -> "Not Modified"
  400 -> "Bad Request"
  401 -> "Unauthorized"
  403 -> "Forbidden"
  404 -> "Not Found"
  413 -> "Payload Too Large"
  416 -> "Range Not Satisfiable"
  500 -> "Internal Server Error"
  502 -> "Bad Gateway"
  else -> "OK"
}
