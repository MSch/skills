/**
 * Minimal zero-dependency CDP client over Chrome's --remote-debugging-pipe
 * (null-delimited JSON on FD 3 write / FD 4 read).
 */

export class CDP {
  constructor(writeStream, readStream) {
    this.writeStream = writeStream;
    this.readStream = readStream;
    this.closed = false;
    this.id = 0;
    this.callbacks = new Map();
    this.eventHandlers = new Map();
    this.anyHandlers = new Set();
    this._buffer = Buffer.alloc(0);

    readStream.on("data", (chunk) => {
      this._onData(chunk);
    });

    readStream.on("close", () => {
      this._handleClose(new Error("Chrome CDP pipe closed"));
    });

    readStream.on("end", () => {
      this._handleClose(new Error("Chrome CDP pipe ended"));
    });

    readStream.on("error", (error) => {
      this._handleError(error);
    });

    writeStream.on("error", (error) => {
      this._handleError(error);
    });
  }

  _onData(chunk) {
    const buf = this._buffer.length > 0 ? Buffer.concat([this._buffer, chunk]) : chunk;
    let start = 0;
    let nullIndex = buf.indexOf(0, start);

    while (nullIndex !== -1) {
      if (nullIndex > start) {
        const slice = buf.subarray(start, nullIndex).toString("utf8");
        this._dispatchRaw(slice);
      }
      start = nullIndex + 1;
      nullIndex = buf.indexOf(0, start);
    }

    this._buffer = start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0);
  }

  _dispatchRaw(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.id && this.callbacks.has(msg.id)) {
      const { resolve, reject } = this.callbacks.get(msg.id);
      this.callbacks.delete(msg.id);
      if (msg.error) {
        reject(new Error(msg.error.message));
      } else {
        resolve(msg.result);
      }
      return;
    }

    if (msg.method) {
      this.emit(msg.method, msg.params || {}, msg.sessionId || null);
    }
  }

  _handleClose(error) {
    if (this.closed) return;
    this.closed = true;
    for (const { reject } of this.callbacks.values()) {
      reject(error);
    }
    this.callbacks.clear();
    this.emit("CDP.closed", {}, null);
  }

  _handleError(error) {
    if (this.closed) return;
    this.closed = true;
    for (const { reject } of this.callbacks.values()) {
      reject(error);
    }
    this.callbacks.clear();
    this.emit("CDP.error", { error }, null);
  }

  isOpen() {
    return (
      !this.closed &&
      !this.writeStream.destroyed &&
      !this.writeStream.writableEnded &&
      !this.readStream.destroyed
    );
  }

  on(method, handler) {
    if (!this.eventHandlers.has(method)) {
      this.eventHandlers.set(method, new Set());
    }
    this.eventHandlers.get(method).add(handler);
    return () => this.off(method, handler);
  }

  off(method, handler) {
    const handlers = this.eventHandlers.get(method);
    if (!handlers) return;
    handlers.delete(handler);
    if (handlers.size === 0) {
      this.eventHandlers.delete(method);
    }
  }

  onAny(handler) {
    this.anyHandlers.add(handler);
    return () => this.anyHandlers.delete(handler);
  }

  emit(method, params, sessionId) {
    const handlers = this.eventHandlers.get(method);
    if (handlers && handlers.size > 0) {
      for (const handler of [...handlers]) {
        try {
          handler(params, sessionId);
        } catch {
          // Ignore handler errors to keep CDP session alive.
        }
      }
    }
    if (this.anyHandlers.size > 0 && !method.startsWith("CDP.")) {
      for (const handler of [...this.anyHandlers]) {
        try {
          handler(method, params, sessionId);
        } catch {
          // Ignore handler errors to keep CDP session alive.
        }
      }
    }
  }

  send(method, params = {}, sessionId = null, timeout = 10000) {
    return new Promise((resolve, reject) => {
      if (!this.isOpen()) {
        reject(new Error("Chrome CDP connection is closed"));
        return;
      }
      const msgId = ++this.id;
      const msg = { id: msgId, method, params };
      if (sessionId) msg.sessionId = sessionId;

      const timeoutId = setTimeout(() => {
        this.callbacks.delete(msgId);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeout);

      this.callbacks.set(msgId, {
        resolve: (result) => {
          clearTimeout(timeoutId);
          resolve(result);
        },
        reject: (err) => {
          clearTimeout(timeoutId);
          reject(err);
        },
      });

      try {
        this.writeStream.write(`${JSON.stringify(msg)}\0`);
      } catch (err) {
        clearTimeout(timeoutId);
        this.callbacks.delete(msgId);
        reject(err);
      }
    });
  }

  async getPages() {
    const { targetInfos } = await this.send("Target.getTargets");
    return targetInfos.filter((t) => t.type === "page");
  }

  async attachToPage(targetId) {
    const { sessionId } = await this.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    return sessionId;
  }

  async detachFromSession(sessionId) {
    await this.send("Target.detachFromTarget", { sessionId });
  }

  async evaluate(sessionId, expression, timeout = 30000) {
    const result = await this.send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
      timeout,
    );

    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text,
      );
    }
    return result.result?.value;
  }

  async screenshot(sessionId, timeout = 10000) {
    const { data } = await this.send(
      "Page.captureScreenshot",
      { format: "png" },
      sessionId,
      timeout,
    );
    return Buffer.from(data, "base64");
  }

  async navigate(sessionId, url, timeout = 30000) {
    await this.send("Page.navigate", { url }, sessionId, timeout);
  }

  async getFrameTree(sessionId) {
    const { frameTree } = await this.send("Page.getFrameTree", {}, sessionId);
    return frameTree;
  }

  async evaluateInFrame(sessionId, frameId, expression, timeout = 30000) {
    const { executionContextId } = await this.send(
      "Page.createIsolatedWorld",
      { frameId, worldName: "cdp-eval" },
      sessionId,
    );

    const result = await this.send(
      "Runtime.evaluate",
      {
        expression,
        contextId: executionContextId,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
      timeout,
    );

    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text,
      );
    }
    return result.result?.value;
  }

  close() {
    this.closed = true;
    try {
      this.writeStream.end();
    } catch {
      // ignore
    }
    try {
      this.readStream.destroy();
    } catch {
      // ignore
    }
  }
}

export function connectPipe(writeStream, readStream) {
  return new CDP(writeStream, readStream);
}
