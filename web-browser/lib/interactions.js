// Small CDP-backed interactions; locators are resolved by the daemon on each poll.
export async function elementCall(cdp, sessionId, objectId, fn, ...args) {
  const result = await cdp.send("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: fn.toString(),
    arguments: args.map(value => ({ value })),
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
    await new Promise(resolve => setTimeout(resolve, Math.min(100, deadline - Date.now())));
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
    try {
      const objectId = await resolve();
      const result = await elementCall(cdp, sessionId, objectId, function(editable) {
        if (!this.isConnected) return { error: "element is detached" };
        if (this.matches(":disabled") || this.closest('[aria-disabled="true"], [inert]')) {
          return { error: "element is disabled" };
        }
        if (editable && (this.readOnly || !(this.isContentEditable || this instanceof HTMLTextAreaElement ||
          (this instanceof HTMLInputElement && /^(text|search|email|url|tel|password|number)$/.test(this.type))))) {
          throw new Error("Element is not an editable text control");
        }
        this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const style = getComputedStyle(this);
        const box = this.getBoundingClientRect();
        if (style.visibility === "hidden" || style.visibility === "collapse" || !box.width || !box.height) {
          return { error: "element is not visible" };
        }
        const x = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2;
        const y = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2;
        const hit = this.getRootNode().elementFromPoint(x, y);
        if (!hit || !(hit === this || this.contains(hit))) return { error: "element is obscured" };
        return { x, y };
      }, editable);
      if (result.error) return result.error;
      prepared = { objectId, ...result };
      return true;
    } catch (error) {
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
  // Hover can move the target or reveal an overlay. Recheck before pressing.
  await poll(async () => {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, sessionId);
    const next = await prepareElement(cdp, sessionId, resolve, { timeout: remaining() });
    const unchanged = next.x === point.x && next.y === point.y;
    point = next;
    return unchanged;
  }, remaining(), "a stable click target after hover");
  const { x, y } = point;
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, sessionId);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, sessionId);
}

export async function fillElement(cdp, sessionId, resolve, value) {
  const { objectId } = await prepareElement(cdp, sessionId, resolve, { editable: true });
  await elementCall(cdp, sessionId, objectId, function(value) {
    this.focus();
    if (this.isContentEditable) {
      this.textContent = value;
    } else {
      // Bypass framework-installed instance setters so their input listeners see the change.
      const prototype = this instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value").set.call(this, value);
    }
    this.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: value }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
  await elementCall(cdp, sessionId, await resolve(), function(value) {
    if ((this.isContentEditable ? this.textContent : this.value) !== value) throw new Error("Fill did not retain the requested value");
  }, value);
}

const KEYS = {
  Enter: ["Enter", 13, "\r"], Tab: ["Tab", 9], Escape: ["Escape", 27],
  Backspace: ["Backspace", 8], Delete: ["Delete", 46], Space: ["Space", 32, " "],
  ArrowLeft: ["ArrowLeft", 37], ArrowUp: ["ArrowUp", 38], ArrowRight: ["ArrowRight", 39], ArrowDown: ["ArrowDown", 40],
  Home: ["Home", 36], End: ["End", 35], PageUp: ["PageUp", 33], PageDown: ["PageDown", 34],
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
  return { key, code, windowsVirtualKeyCode, modifiers, ...(text && !(modifiers & 7) ? { text: key === "Enter" ? "\r" : key } : {}) };
}

export async function pressElement(cdp, sessionId, resolve, chord) {
  const key = keyDescription(chord);
  const { objectId } = await prepareElement(cdp, sessionId, resolve);
  await elementCall(cdp, sessionId, objectId, function() {
    this.focus();
    if (this.getRootNode().activeElement !== this) throw new Error("Element could not receive keyboard focus");
  });
  await cdp.send("Input.dispatchKeyEvent", { type: key.text ? "keyDown" : "rawKeyDown", ...key }, sessionId);
  const { text, ...release } = key;
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...release }, sessionId);
}

export async function selectElement(cdp, sessionId, resolve, value) {
  const { objectId } = await prepareElement(cdp, sessionId, resolve);
  await elementCall(cdp, sessionId, objectId, function(value) {
    if (!(this instanceof HTMLSelectElement)) throw new Error("select requires a native select element");
    const option = [...this.options].find(option => option.value === value);
    if (!option || option.disabled || option.parentElement.matches("optgroup:disabled")) throw new Error("No enabled option with that value");
    for (const candidate of this.options) candidate.selected = candidate === option;
    this.dispatchEvent(new Event("input", { bubbles: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
  await elementCall(cdp, sessionId, await resolve(), function(value) {
    if (this.value !== value || this.selectedOptions.length !== 1) throw new Error("Selection did not retain the requested value");
  }, value);
}

export async function checkElement(cdp, sessionId, resolve, checked) {
  const { objectId } = await prepareElement(cdp, sessionId, resolve);
  const current = await elementCall(cdp, sessionId, objectId, function() {
    if (!(this instanceof HTMLInputElement) || this.type !== "checkbox") throw new Error("check/uncheck requires a native checkbox");
    return this.checked;
  });
  if (current !== checked) await clickElement(cdp, sessionId, resolve);
  await elementCall(cdp, sessionId, await resolve(), function(checked) {
    if (this.checked !== checked) throw new Error("Checkbox did not retain the requested state");
  }, checked);
}
