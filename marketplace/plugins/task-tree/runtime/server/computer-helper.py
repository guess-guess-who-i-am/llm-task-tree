#!/usr/bin/env python3
"""macOS computer-control helper for the IDE host.

Reads one JSON request on stdin and writes one JSON response on stdout:

  {"action":"probe"}
  {"action":"request"}
  {"action":"move","x":0,"y":0}
  {"action":"click","x":0,"y":0,"button":"left","count":1}
  {"action":"scroll","x":0,"y":0,"dx":0,"dy":0}
  {"action":"type","text":"..."}
  {"action":"key","keys":"cmd+shift+t"}

Synthetic input needs the Accessibility grant for the process that runs this
helper (the IDE host). Screen capture needs the Screen Recording grant; both are
reported by "probe" so the caller can ask the user before acting.
"""
import ctypes
import json
import sys

CG_PATH = "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics"
AS_PATH = "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"
CF_PATH = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"

CG_HID_EVENT_TAP = 0
CG_EVENT_SOURCE_HID_SYSTEM_STATE = 1
CG_EVENT_SOURCE_UNIX_PROCESS_ID = 41
CG_EVENT_MOUSE_MOVED = 5
CG_EVENT_LEFT_MOUSE_DOWN = 1
CG_EVENT_LEFT_MOUSE_UP = 2
CG_EVENT_RIGHT_MOUSE_DOWN = 3
CG_EVENT_RIGHT_MOUSE_UP = 4
CG_EVENT_OTHER_MOUSE_DOWN = 25
CG_EVENT_OTHER_MOUSE_UP = 26
CG_MOUSE_EVENT_BUTTON = 0
CG_MOUSE_EVENT_CLICK_STATE = 1

FLAG_SHIFT = 1 << 17
FLAG_CONTROL = 1 << 18
FLAG_ALTERNATE = 1 << 19
FLAG_COMMAND = 1 << 20

KEY_CODES = {
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
    "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
    "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36,
    "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43,
    "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
    "backspace": 51, "escape": 53, "esc": 53, "right": 124, "left": 123,
    "down": 125, "up": 126, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "delete": 117, "forwarddelete": 117, "f1": 122, "f2": 120, "f3": 99, "f4": 118,
    "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
}

MODIFIERS = {
    "cmd": FLAG_COMMAND, "command": FLAG_COMMAND, "meta": FLAG_COMMAND,
    "shift": FLAG_SHIFT,
    "ctrl": FLAG_CONTROL, "control": FLAG_CONTROL,
    "alt": FLAG_ALTERNATE, "option": FLAG_ALTERNATE, "opt": FLAG_ALTERNATE,
}


class CGPoint(ctypes.Structure):
    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]


def frameworks():
    return ctypes.CDLL(CG_PATH), ctypes.CDLL(AS_PATH), ctypes.CDLL(CF_PATH)


def release(cf, ref):
    if ref:
        cf.CFRelease.argtypes = [ctypes.c_void_p]
        cf.CFRelease(ref)

def make_source(cg):
    # Synthetic events otherwise suppress the user's real keyboard and mouse
    # for a short interval. Zero keeps both users' input live.
    cg.CGEventSourceCreate.restype = ctypes.c_void_p
    cg.CGEventSourceCreate.argtypes = [ctypes.c_int32]
    source = cg.CGEventSourceCreate(CG_EVENT_SOURCE_HID_SYSTEM_STATE)
    if source:
        cg.CGEventSourceSetLocalEventsSuppressionInterval.argtypes = [ctypes.c_void_p, ctypes.c_double]
        cg.CGEventSourceSetLocalEventsSuppressionInterval(source, 0.0)
    return source


def deliver(cg, event, pid, cf, source):
    # Posting to a PID leaves the real cursor and the user's frontmost app
    # alone; global posting is only the explicit foreground fallback.
    cg.CGEventPostToPid.argtypes = [ctypes.c_int32, ctypes.c_void_p]
    if pid:
        cg.CGEventSetIntegerValueField.argtypes = [ctypes.c_void_p, ctypes.c_int32, ctypes.c_int64]
        cg.CGEventSetIntegerValueField(event, CG_EVENT_SOURCE_UNIX_PROCESS_ID, int(pid))
        cg.CGEventPostToPid(int(pid), event)
    else:
        cg.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
        cg.CGEventPost(CG_HID_EVENT_TAP, event)
    release(cf, event)
    release(cf, source)


def probe():
    cg, ax, cf = frameworks()
    cg.CGPreflightScreenCaptureAccess.restype = ctypes.c_bool
    ax.AXIsProcessTrusted.restype = ctypes.c_bool
    return {
        "ok": True,
        "platform": sys.platform,
        "accessibility": bool(ax.AXIsProcessTrusted()),
        "screenCapture": bool(cg.CGPreflightScreenCaptureAccess()),
        "pid": __import__("os").getpid(),
    }


def request_permissions():
    cg, ax, cf = frameworks()
    cf.CFStringCreateWithCString.restype = ctypes.c_void_p
    cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
    cf.CFBooleanCreate.restype = ctypes.c_void_p
    cf.CFBooleanCreate.argtypes = [ctypes.c_bool]
    cf.CFDictionaryCreate.restype = ctypes.c_void_p
    cf.CFDictionaryCreate.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p),
                                      ctypes.POINTER(ctypes.c_void_p), ctypes.c_long,
                                      ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_void_p)]
    ax.AXIsProcessTrustedWithOptions.restype = ctypes.c_bool
    ax.AXIsProcessTrustedWithOptions.argtypes = [ctypes.c_void_p]
    cg.CGRequestScreenCaptureAccess.restype = ctypes.c_bool
    key = cf.CFStringCreateWithCString(None, b"AXTrustedCheckOptionPrompt", 0x08000100)
    value = cf.CFBooleanCreate(True)
    keys = (ctypes.c_void_p * 1)(key)
    values = (ctypes.c_void_p * 1)(value)
    dictionary = cf.CFDictionaryCreate(None, keys, values, 1, None, None)
    trusted = bool(ax.AXIsProcessTrustedWithOptions(dictionary))
    screen = bool(cg.CGRequestScreenCaptureAccess())
    release(cf, dictionary)
    release(cf, value)
    release(cf, key)
    return {"ok": True, "accessibilityRequested": trusted, "screenCaptureRequested": screen}


def post_mouse(cg, cf, event_type, x, y, button, click_state=1, pid=None):
    source = make_source(cg)
    cg.CGEventCreateMouseEvent.restype = ctypes.c_void_p
    cg.CGEventCreateMouseEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint32, CGPoint, ctypes.c_uint32]
    cg.CGEventSetIntegerValueField.argtypes = [ctypes.c_void_p, ctypes.c_int32, ctypes.c_int64]
    event = cg.CGEventCreateMouseEvent(source, event_type, CGPoint(float(x), float(y)), button)
    if not event:
        raise RuntimeError("cannot create mouse event")
    cg.CGEventSetIntegerValueField(event, CG_MOUSE_EVENT_CLICK_STATE, int(click_state))
    deliver(cg, event, pid, cf, source)


def mouse(payload):
    cg, _, cf = frameworks()
    action = payload["action"]
    x, y = float(payload.get("x", 0)), float(payload.get("y", 0))
    pid = int(payload.get("pid") or 0) or None
    if action == "move":
        post_mouse(cg, cf, CG_EVENT_MOUSE_MOVED, x, y, 0, 1, pid)
        return {"ok": True, "action": "move", "x": x, "y": y}
    button = str(payload.get("button", "left")).lower()
    count = max(1, min(3, int(payload.get("count", 1) or 1)))
    down, up, index = {
        "left": (CG_EVENT_LEFT_MOUSE_DOWN, CG_EVENT_LEFT_MOUSE_UP, 0),
        "right": (CG_EVENT_RIGHT_MOUSE_DOWN, CG_EVENT_RIGHT_MOUSE_UP, 1),
        "middle": (CG_EVENT_OTHER_MOUSE_DOWN, CG_EVENT_OTHER_MOUSE_UP, 2),
    }.get(button, (CG_EVENT_LEFT_MOUSE_DOWN, CG_EVENT_LEFT_MOUSE_UP, 0))
    for state in range(1, count + 1):
        post_mouse(cg, cf, down, x, y, index, state, pid)
        post_mouse(cg, cf, up, x, y, index, state, pid)
    return {"ok": True, "action": "click", "x": x, "y": y, "button": button, "count": count}


def scroll(payload):
    cg, _, cf = frameworks()
    dx, dy = int(payload.get("dx", 0) or 0), int(payload.get("dy", 0) or 0)
    pid = int(payload.get("pid") or 0) or None
    if dx or dy:
        post_mouse(cg, cf, CG_EVENT_MOUSE_MOVED, float(payload.get("x", 0)), float(payload.get("y", 0)), 0, 1, pid)
    cg.CGEventCreateScrollWheelEvent2.restype = ctypes.c_void_p
    cg.CGEventCreateScrollWheelEvent2.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32,
                                                  ctypes.c_int32, ctypes.c_int32, ctypes.c_int32]
    cg.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
    event = cg.CGEventCreateScrollWheelEvent2(None, 0, 2, dy, dx, 0)
    if not event:
        raise RuntimeError("cannot create scroll event")
    deliver(cg, event, pid, cf, make_source(cg))
    return {"ok": True, "action": "scroll", "dx": dx, "dy": dy}


def post_key(cg, cf, keycode, flags=0, pid=None):
    source = make_source(cg)
    cg.CGEventCreateKeyboardEvent.restype = ctypes.c_void_p
    cg.CGEventCreateKeyboardEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint16, ctypes.c_bool]
    cg.CGEventSetFlags.argtypes = [ctypes.c_void_p, ctypes.c_uint64]
    for down in (True, False):
        event = cg.CGEventCreateKeyboardEvent(source, keycode, down)
        if not event:
            raise RuntimeError("cannot create key event")
        if flags:
            cg.CGEventSetFlags(event, flags)
        deliver(cg, event, pid, cf, make_source(cg) if pid else source)


def press_keys(payload):
    cg, _, cf = frameworks()
    keys = str(payload.get("keys", "")).strip()
    if not keys:
        raise ValueError("keys is empty")
    tokens = [token.strip().lower() for token in keys.replace("+", " ").split() if token.strip()]
    flags = 0
    while len(tokens) > 1 and tokens[0] in MODIFIERS:
        flags |= MODIFIERS[tokens.pop(0)]
    name = tokens[0] if tokens else ""
    if name not in KEY_CODES:
        raise ValueError(f"unknown key: {name}")
    pid = int(payload.get("pid") or 0) or None
    post_key(cg, cf, KEY_CODES[name], flags, pid)
    return {"ok": True, "action": "key", "keys": keys, "pid": pid or 0}


def type_text(payload):
    cg, _, cf = frameworks()
    text = str(payload.get("text", ""))
    if not text:
        return {"ok": True, "action": "type", "characters": 0}
    pid = int(payload.get("pid") or 0) or None
    cg.CGEventCreateKeyboardEvent.restype = ctypes.c_void_p
    cg.CGEventCreateKeyboardEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint16, ctypes.c_bool]
    cg.CGEventKeyboardSetUnicodeString.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ushort)]
    units = list(int.from_bytes(text.encode("utf-16-le")[i:i + 2], "little")
                 for i in range(0, len(text.encode("utf-16-le")), 2))
    for start in range(0, len(units), 16):
        chunk = units[start:start + 16]
        source = make_source(cg)
        event = cg.CGEventCreateKeyboardEvent(source, 0, True)
        if not event:
            raise RuntimeError("cannot create text event")
        buffer = (ctypes.c_ushort * len(chunk))(*chunk)
        cg.CGEventKeyboardSetUnicodeString(event, len(chunk), buffer)
        deliver(cg, event, pid, cf, source)
        up_source = make_source(cg)
        up = cg.CGEventCreateKeyboardEvent(up_source, 0, False)
        if up:
            deliver(cg, up, pid, cf, up_source)
    return {"ok": True, "action": "type", "characters": len(text), "pid": pid or 0}


def idle_seconds():
    cg, _, _ = frameworks()
    cg.CGEventSourceSecondsSinceLastEventType.restype = ctypes.c_double
    cg.CGEventSourceSecondsSinceLastEventType.argtypes = [ctypes.c_int32, ctypes.c_uint32]
    # kCGEventSourceStateCombinedSessionState = 0, kCGAnyInputEventType = 0xFFFFFFFF
    return float(cg.CGEventSourceSecondsSinceLastEventType(0, 0xFFFFFFFF))


def cursor_position():
    cg, _, cf = frameworks()
    cg.CGEventCreate.restype = ctypes.c_void_p
    cg.CGEventCreate.argtypes = [ctypes.c_void_p]
    cg.CGEventGetLocation.restype = CGPoint
    cg.CGEventGetLocation.argtypes = [ctypes.c_void_p]
    event = cg.CGEventCreate(None)
    point = cg.CGEventGetLocation(event)
    release(cf, event)
    return {"x": round(point.x, 1), "y": round(point.y, 1)}


def ax_attribute(ax, cf, element, name):
    key = cf.CFStringCreateWithCString(None, name.encode(), 0x08000100)
    value = ctypes.c_void_p()
    err = ax.AXUIElementCopyAttributeValue(element, key, ctypes.byref(value))
    release(cf, key)
    if err != 0 or not value.value:
        return None
    buffer = ctypes.create_string_buffer(2048)
    if cf.CFStringGetCString(value, buffer, 2048, 0x08000100):
        text = buffer.value.decode("utf-8", "replace")
    else:
        text = None
    release(cf, value)
    return text


def ax_hit(payload):
    _, ax, cf = frameworks()
    cf.CFStringCreateWithCString.restype = ctypes.c_void_p
    cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
    cf.CFStringGetCString.restype = ctypes.c_bool
    ax.AXUIElementCreateSystemWide.restype = ctypes.c_void_p
    ax.AXUIElementCopyElementAtPosition.restype = ctypes.c_int32
    ax.AXUIElementCopyElementAtPosition.argtypes = [ctypes.c_void_p, ctypes.c_float, ctypes.c_float,
                                                    ctypes.POINTER(ctypes.c_void_p)]
    system = ax.AXUIElementCreateSystemWide()
    element = ctypes.c_void_p()
    err = ax.AXUIElementCopyElementAtPosition(system, float(payload.get("x", 0)), float(payload.get("y", 0)),
                                              ctypes.byref(element))
    if err != 0 or not element.value:
        raise RuntimeError(f"no accessibility element at point (AXError {err})")
    result = {"ok": True, "x": payload.get("x"), "y": payload.get("y"),
              "role": ax_attribute(ax, cf, element, "AXRole"),
              "subrole": ax_attribute(ax, cf, element, "AXSubrole"),
              "title": ax_attribute(ax, cf, element, "AXTitle"),
              "description": ax_attribute(ax, cf, element, "AXDescription"),
              "value": ax_attribute(ax, cf, element, "AXValue")}
    release(cf, element)
    release(cf, system)
    return result


def ax_press(payload):
    _, ax, cf = frameworks()
    cf.CFStringCreateWithCString.restype = ctypes.c_void_p
    cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
    ax.AXUIElementCreateSystemWide.restype = ctypes.c_void_p
    ax.AXUIElementCopyElementAtPosition.restype = ctypes.c_int32
    ax.AXUIElementCopyElementAtPosition.argtypes = [ctypes.c_void_p, ctypes.c_float, ctypes.c_float,
                                                    ctypes.POINTER(ctypes.c_void_p)]
    ax.AXUIElementPerformAction.restype = ctypes.c_int32
    ax.AXUIElementPerformAction.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    system = ax.AXUIElementCreateSystemWide()
    element = ctypes.c_void_p()
    err = ax.AXUIElementCopyElementAtPosition(system, float(payload.get("x", 0)), float(payload.get("y", 0)),
                                              ctypes.byref(element))
    if err != 0 or not element.value:
        raise RuntimeError(f"no accessibility element at point (AXError {err})")
    action = cf.CFStringCreateWithCString(None, b"AXPress", 0x08000100)
    err = ax.AXUIElementPerformAction(element, action)
    release(cf, action)
    release(cf, element)
    release(cf, system)
    if err != 0:
        raise RuntimeError(f"AXPress failed (AXError {err})")
    return {"ok": True, "action": "axPress", "x": payload.get("x"), "y": payload.get("y")}


def main():
    try:
        payload = json.loads(sys.stdin.read() or "{}")
        action = payload.get("action")
        if action == "probe":
            result = probe()
            result["idleSeconds"] = round(idle_seconds(), 2)
            result["cursor"] = cursor_position()
        elif action == "idle":
            result = {"ok": True, "idleSeconds": round(idle_seconds(), 2), "cursor": cursor_position()}
        elif action == "axHit":
            result = ax_hit(payload)
        elif action == "axPress":
            result = ax_press(payload)
        elif action == "request":
            result = request_permissions()
        elif action in ("move", "click"):
            result = mouse(payload)
        elif action == "scroll":
            result = scroll(payload)
        elif action == "key":
            result = press_keys(payload)
        elif action == "type":
            result = type_text(payload)
        else:
            raise ValueError(f"unknown action: {action}")
    except Exception as error:  # noqa: BLE001 - the caller needs a structured error
        print(json.dumps({"ok": False, "error": str(error), "type": type(error).__name__}))
        sys.exit(1)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
