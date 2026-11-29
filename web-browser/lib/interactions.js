// Small CDP-backed interactions; locators are resolved by the daemon on each poll.

export async function releaseObject(cdp, sessionId, objectId) {
  if (!objectId) return;
  try {
    await cdp.send("Runtime.releaseObject", { objectId }, sessionId, 2000);
  } catch {
    // Ignore if session closed or object already released.
  }
}

export async function elementCall(cdp, sessionId, objectId, fn, ...args) {
  const result = await cdp.send("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: fn.toString(),
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
    awaitPromise: true,
  }, sessionId, 10000);
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result?.value;
}

export async function poll(check, timeout, description) {
  const deadline = Date.now() + timeout;
  let detail = "";
  do {
    const result = await check();
    if (result === true) return;
    detail = typeof result === "string" ? `: ${result}` : "";
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, deadline - Date.now())));
  } while (true);
  throw new Error(`Timed out after ${timeout}ms waiting for ${description}${detail}`);
}

export function isMissingElement(error) {
  return /No element matches selector|Could not find node|No node with given id|Could not find object with given id|Node with given id does not belong/.test(error.message);
}

export function elementVisible() {
  const style = getComputedStyle(this);
  const box = this.getBoundingClientRect();
  return this.isConnected && style.visibility !== "hidden" && style.visibility !== "collapse" && box.width > 0 && box.height > 0;
}

export async function prepareElement(cdp, sessionId, resolve, { editable = false, timeout = 5000 } = {}) {
  let prepared;
  await poll(async () => {
    let objectId;
    try {
      objectId = await resolve();
      const result = await elementCall(cdp, sessionId, objectId, function (editable) {
        if (!this.isConnected) return { error: "element is detached" };
        if (this.matches(":disabled") || this.closest('[aria-disabled="true"], [inert]')) {
          return { error: "element is disabled" };
        }
        if (
          editable &&
          (this.readOnly ||
            !(
              this.isContentEditable ||
              this instanceof HTMLTextAreaElement ||
              (this instanceof HTMLInputElement &&
                /^(text|search|email|url|tel|password|number|date|time|datetime-local|month|week)$/.test(
                  this.type,
                ))
            ))
        ) {
          throw new Error("Element is not an editable text control");
        }
        this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const style = getComputedStyle(this);
        const box = this.getBoundingClientRect();
        if (style.visibility === "hidden" || style.visibility === "collapse" || !box.width || !box.height) {
          return { error: "element is not visible" };
        }
        // A wrapped link's bounding-box center can sit in the gap between lines.
        // Hit-test each rendered rectangle so a clickable line can supply the point.
        const root = this.getRootNode();
        let inViewport = false;
        for (const rect of this.getClientRects()) {
          const left = Math.max(0, rect.left);
          const right = Math.min(innerWidth, rect.right);
          const top = Math.max(0, rect.top);
          const bottom = Math.min(innerHeight, rect.bottom);
          if (right <= left || bottom <= top) continue;

          inViewport = true;
          const x = (left + right) / 2;
          const y = (top + bottom) / 2;
          const hit = root.elementFromPoint(x, y);
          if (hit && (hit === this || this.contains(hit))) return { x, y };
        }
        return { error: inViewport ? "element is obscured" : "element is outside viewport" };
      }, editable);
      if (result.error) {
        await releaseObject(cdp, sessionId, objectId);
        return result.error;
      }
      prepared = { objectId, ...result };
      return true;
    } catch (error) {
      await releaseObject(cdp, sessionId, objectId);
      if (isMissingElement(error)) return error.message;
      throw error;
    }
  }, timeout, "an actionable element");
  return prepared;
}

export async function clickElement(cdp, sessionId, resolve) {
  const deadline = Date.now() + 5000;
  const remaining = () => Math.max(0, deadline - Date.now());
  let point = await prepareElement(cdp, sessionId, resolve, { timeout: remaining() });
  await releaseObject(cdp, sessionId, point.objectId);
  // Hover can move the target or reveal an overlay. Recheck before pressing.
  await poll(async () => {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, sessionId);
    const next = await prepareElement(cdp, sessionId, resolve, { timeout: remaining() });
    await releaseObject(cdp, sessionId, next.objectId);
    const unchanged = next.x === point.x && next.y === point.y;
    point = next;
    return unchanged;
  }, remaining(), "a stable click target after hover");
  const { x, y } = point;
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, sessionId);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, sessionId);
}

export async function hoverElement(cdp, sessionId, resolve) {
  const point = await prepareElement(cdp, sessionId, resolve);
  await releaseObject(cdp, sessionId, point.objectId);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, sessionId);
}

export async function fillElement(cdp, sessionId, resolve, value) {
  const { objectId } = await prepareElement(cdp, sessionId, resolve, { editable: true });
  let isContentEditable = false;
  try {
    isContentEditable = await elementCall(cdp, sessionId, objectId, function (value) {
      this.focus();
      if (this.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(this);
        const selection = this.getRootNode().getSelection?.() || window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        return true;
      }
      // Bypass framework-installed instance setters so their input listeners see the change.
      const prototype =
        this instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value").set.call(this, value);
      this.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          composed: true,
          inputType: value === "" ? "deleteContentBackward" : "insertText",
          data: value === "" ? null : value,
        }),
      );
      this.dispatchEvent(new Event("change", { bubbles: true }));
      return false;
    }, value);
  } finally {
    await releaseObject(cdp, sessionId, objectId);
  }

  if (isContentEditable) {
    if (value === "") {
      await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 }, sessionId);
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 }, sessionId);
    } else {
      await cdp.send("Input.insertText", { text: value }, sessionId);
    }
  }

  const verifyId = await resolve();
  try {
    await elementCall(cdp, sessionId, verifyId, function (value) {
      const actual = this.isContentEditable ? this.textContent : this.value;
      if (actual !== value) throw new Error("Fill did not retain the requested value");
    }, value);
  } finally {
    await releaseObject(cdp, sessionId, verifyId);
  }
}

export async function typeElement(cdp, sessionId, resolve, text) {
  const { objectId } = await prepareElement(cdp, sessionId, resolve, { editable: true });
  try {
    await elementCall(cdp, sessionId, objectId, function () {
      this.focus();
      if (this.getRootNode().activeElement !== this) {
        throw new Error("Element could not receive keyboard focus");
      }
      if (typeof this.setSelectionRange === "function" && typeof this.value === "string") {
        try {
          const end = this.value.length;
          this.setSelectionRange(end, end);
        } catch {
          // Some input types (e.g. email, number) disallow setSelectionRange.
        }
      }
    });
  } finally {
    await releaseObject(cdp, sessionId, objectId);
  }

  for (const ch of text) {
    if (ch === "\n") {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }, sessionId);
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId);
    } else if (ch.length === 1 && ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) < 127) {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch }, sessionId);
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: ch }, sessionId);
    } else {
      await cdp.send("Input.insertText", { text: ch }, sessionId);
    }
  }
}

const KEYS = {
  Enter: ["Enter", 13, "\r"], Tab: ["Tab", 9], Escape: ["Escape", 27],
  Backspace: ["Backspace", 8], Delete: ["Delete", 46], Space: ["Space", 32, " "],
  ArrowLeft: ["ArrowLeft", 37], ArrowUp: ["ArrowUp", 38], ArrowRight: ["ArrowRight", 39], ArrowDown: ["ArrowDown", 40],
  Home: ["Home", 36], End: ["End", 35], PageUp: ["PageUp", 33], PageDown: ["PageDown", 34],
};

const EDITING_COMMANDS = {
  a: "selectAll",
  c: "copy",
  v: "paste",
  x: "cut",
  z: "undo",
  y: "redo",
};

export function keyDescription(chord) {
  const parts = chord.split("+");
  const name = parts.pop();
  let modifiers = 0;
  for (const part of parts) {
    const bit = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Shift: 8 }[part];
    if (!bit) throw new Error(`Unknown key modifier: ${part}`);
    modifiers |= bit;
  }
  let definition = KEYS[name];
  if (!definition && /^[a-zA-Z0-9]$/.test(name)) {
    definition = [/\d/.test(name) ? `Digit${name}` : `Key${name.toUpperCase()}`, name.toUpperCase().charCodeAt(0), name];
  }
  if (!definition) throw new Error(`Unsupported key: ${name}`);
  const [code, windowsVirtualKeyCode, text] = definition;
  let key = name === "Space" ? " " : name;
  if (name.length === 1 && (modifiers & 8)) {
    key = /\d/.test(name) ? ")!@#$%^&*("[Number(name)] : name.toUpperCase();
  }
  let commands;
  const ctrlOrMeta = (modifiers & 2) !== 0 || (modifiers & 4) !== 0;
  const alt = (modifiers & 1) !== 0;
  const shift = (modifiers & 8) !== 0;
  if (ctrlOrMeta && !alt) {
    const lower = name.toLowerCase();
    if (lower === "z" && shift) commands = ["redo"];
    else if (!shift && EDITING_COMMANDS[lower]) commands = [EDITING_COMMANDS[lower]];
  }
  return {
    key,
    code,
    windowsVirtualKeyCode,
    modifiers,
    ...(text && !(modifiers & 7) ? { text: key === "Enter" ? "\r" : key } : {}),
    ...(commands ? { commands } : {}),
  };
}

export async function pressElement(cdp, sessionId, resolve, chord) {
  const key = keyDescription(chord);
  const { objectId } = await prepareElement(cdp, sessionId, resolve);
  try {
    await elementCall(cdp, sessionId, objectId, function () {
      this.focus();
      if (this.getRootNode().activeElement !== this) throw new Error("Element could not receive keyboard focus");
    });
  } finally {
    await releaseObject(cdp, sessionId, objectId);
  }
  await cdp.send("Input.dispatchKeyEvent", { type: key.text ? "keyDown" : "rawKeyDown", ...key }, sessionId);
  const { text, commands, ...release } = key;
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...release }, sessionId);
}

export async function selectElement(cdp, sessionId, resolve, value) {
  const { objectId } = await prepareElement(cdp, sessionId, resolve);
  try {
    await elementCall(cdp, sessionId, objectId, function (value) {
      if (!(this instanceof HTMLSelectElement)) throw new Error("select requires a native select element");
      const option = [...this.options].find((option) => option.value === value);
      if (!option || option.disabled || option.parentElement.matches("optgroup:disabled")) {
        throw new Error("No enabled option with that value");
      }
      for (const candidate of this.options) candidate.selected = candidate === option;
      this.dispatchEvent(new Event("input", { bubbles: true }));
      this.dispatchEvent(new Event("change", { bubbles: true }));
    }, value);
  } finally {
    await releaseObject(cdp, sessionId, objectId);
  }

  const verifyId = await resolve();
  try {
    await elementCall(cdp, sessionId, verifyId, function (value) {
      if (this.value !== value || this.selectedOptions.length !== 1) {
        throw new Error("Selection did not retain the requested value");
      }
    }, value);
  } finally {
    await releaseObject(cdp, sessionId, verifyId);
  }
}

export async function checkElement(cdp, sessionId, resolve, checked) {
  const { objectId } = await prepareElement(cdp, sessionId, resolve);
  let current;
  try {
    current = await elementCall(cdp, sessionId, objectId, function () {
      if (!(this instanceof HTMLInputElement) || this.type !== "checkbox") {
        throw new Error("check/uncheck requires a native checkbox");
      }
      return this.checked;
    });
  } finally {
    await releaseObject(cdp, sessionId, objectId);
  }

  if (current !== checked) await clickElement(cdp, sessionId, resolve);

  const verifyId = await resolve();
  try {
    await elementCall(cdp, sessionId, verifyId, function (checked) {
      if (this.checked !== checked) throw new Error("Checkbox did not retain the requested state");
    }, checked);
  } finally {
    await releaseObject(cdp, sessionId, verifyId);
  }
}

export async function scrollPage(cdp, sessionId, { resolve = null, direction = null, amount = null } = {}) {
  if (resolve) {
    const objectId = await resolve();
    try {
      return await elementCall(cdp, sessionId, objectId, function (direction, amount) {
        if (!direction) {
          this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
          return {
            scrollX: Math.round(window.scrollX),
            scrollY: Math.round(window.scrollY),
            scrollWidth: document.documentElement.scrollWidth,
            scrollHeight: document.documentElement.scrollHeight,
          };
        }
        const dy = amount ?? Math.max(100, Math.round(this.clientHeight * 0.8));
        const dx = amount ?? Math.max(100, Math.round(this.clientWidth * 0.8));
        if (direction === "top") this.scrollTo({ top: 0, behavior: "instant" });
        else if (direction === "bottom") this.scrollTo({ top: this.scrollHeight, behavior: "instant" });
        else if (direction === "down") this.scrollBy({ top: dy, behavior: "instant" });
        else if (direction === "up") this.scrollBy({ top: -dy, behavior: "instant" });
        else if (direction === "right") this.scrollBy({ left: dx, behavior: "instant" });
        else if (direction === "left") this.scrollBy({ left: -dx, behavior: "instant" });
        return {
          scrollX: Math.round(this.scrollLeft),
          scrollY: Math.round(this.scrollTop),
          scrollWidth: this.scrollWidth,
          scrollHeight: this.scrollHeight,
        };
      }, direction, amount);
    } finally {
      await releaseObject(cdp, sessionId, objectId);
    }
  }

  const dir = direction || "down";
  const expr = `(() => {
    const direction = ${JSON.stringify(dir)};
    const amount = ${JSON.stringify(amount)};
    const dy = amount ?? Math.max(100, Math.round(window.innerHeight * 0.8));
    const dx = amount ?? Math.max(100, Math.round(window.innerWidth * 0.8));
    if (direction === "top") window.scrollTo({ top: 0, behavior: "instant" });
    else if (direction === "bottom") window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
    else if (direction === "down") window.scrollBy({ top: dy, behavior: "instant" });
    else if (direction === "up") window.scrollBy({ top: -dy, behavior: "instant" });
    else if (direction === "right") window.scrollBy({ left: dx, behavior: "instant" });
    else if (direction === "left") window.scrollBy({ left: -dx, behavior: "instant" });
    return {
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
    };
  })()`;
  return cdp.evaluate(sessionId, expr, 10000);
}

export async function uploadFiles(cdp, sessionId, resolveObjectId, resolveBackendNodeId, files) {
  const objectId = await resolveObjectId();
  try {
    await elementCall(cdp, sessionId, objectId, function (fileCount) {
      if (!(this instanceof HTMLInputElement) || this.type !== "file") {
        throw new Error("upload requires a native file input (<input type=\"file\">)");
      }
      if (this.matches(":disabled") || this.closest('[aria-disabled="true"], [inert]')) {
        throw new Error("File input is disabled");
      }
      if (fileCount > 1 && !this.multiple) {
        throw new Error("File input does not allow multiple files");
      }
    }, files.length);
  } finally {
    await releaseObject(cdp, sessionId, objectId);
  }

  const backendNodeId = await resolveBackendNodeId();
  await cdp.send("DOM.setFileInputFiles", { backendNodeId, files }, sessionId, 10000);
}
