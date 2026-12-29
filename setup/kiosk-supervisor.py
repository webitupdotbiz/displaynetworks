#!/usr/bin/env python3
"""Restart failed kiosk navigations without exposing a debugging network port."""

import json
import os
import select
import selectors
import signal
import subprocess
import sys
import time


RETRY_SECONDS = 10
PAGE_STATE = ("JSON.stringify({url:location.href,"
              "status:performance.getEntriesByType('navigation')[0]?.responseStatus||0})")


class Supervisor:
    def __init__(self, browser, url, arguments):
        self.browser = browser
        self.url = url
        self.arguments = arguments
        self.process = None
        self.writer = None
        self.reader = None
        self.next_id = 0
        self.commands = {}
        self.session = None
        self.attaching = False
        self.frame = None
        self.requests = {}
        self.retry_at = None
        self.stopping = False
        self.heartbeat = None
        self.heartbeat_deadline = None
        self.next_heartbeat = None
        self.initial_deadline = None

    def send(self, method, params=None, session=None):
        self.next_id += 1
        message = {"id": self.next_id, "method": method}
        if params:
            message["params"] = params
        if session:
            message["sessionId"] = session
        self.commands[self.next_id] = method
        data = memoryview(json.dumps(message).encode() + b"\0")
        deadline = time.monotonic() + 5
        while data:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([], [self.writer], [], remaining)[1]:
                raise RuntimeError("Kiosk browser debugging pipe is unresponsive")
            try:
                written = os.write(self.writer, data)
            except BlockingIOError:
                continue
            if not written:
                raise RuntimeError("Kiosk browser debugging pipe closed")
            data = data[written:]
        return self.next_id

    def failed(self, reason):
        if self.retry_at is None:
            print(f"Kiosk navigation failed ({reason}); retrying.", file=sys.stderr, flush=True)
            self.retry_at = time.monotonic() + RETRY_SECONDS

    def handle(self, message):
        if "id" in message:
            if message["id"] == self.heartbeat:
                self.heartbeat = None
                self.heartbeat_deadline = None
                self.next_heartbeat = time.monotonic() + 20
            method = self.commands.pop(message["id"], None)
            if "error" in message:
                raise RuntimeError(f"Browser debugging command failed: {method}: {message['error']}")
            result = message.get("result", {})
            if method == "Target.attachToTarget":
                self.attaching = False
                self.session = result["sessionId"]
                self.next_heartbeat = time.monotonic() + 20
                self.initial_deadline = time.monotonic() + 60
                self.send("Page.enable", session=self.session)
                self.send("Network.enable", session=self.session)
                self.send("Page.getFrameTree", session=self.session)
                self.send("Runtime.evaluate", {"expression": PAGE_STATE, "returnByValue": True}, self.session)
            elif method == "Page.getFrameTree":
                self.update_frame(result["frameTree"]["frame"])
            elif method == "Runtime.evaluate":
                value = result.get("result", {}).get("value")
                if value:
                    state = json.loads(value)
                    if state["url"].startswith("chrome-error:") or state["status"] >= 400:
                        self.failed("initial page error")
                    elif 200 <= state["status"] < 400:
                        self.retry_at = None
            elif method == "Page.navigate" and result.get("errorText"):
                self.failed("navigation error")
            return

        method = message.get("method")
        params = message.get("params", {})
        if method == "Target.targetCreated":
            target = params["targetInfo"]
            if target["type"] == "page" and not self.session and not self.attaching:
                self.attaching = True
                self.send("Target.attachToTarget", {"targetId": target["targetId"], "flatten": True})
        elif method == "Target.detachedFromTarget" and params.get("sessionId") == self.session:
            raise RuntimeError("Kiosk browser page closed")
        elif message.get("sessionId") != self.session or not self.session:
            return
        elif method == "Page.frameNavigated" and "parentId" not in params["frame"]:
            self.update_frame(params["frame"])
        elif method == "Page.loadEventFired":
            self.initial_deadline = None
            self.send("Runtime.evaluate", {"expression": PAGE_STATE, "returnByValue": True}, self.session)
        elif method == "Network.requestWillBeSent" and params.get("type") == "Document":
            self.requests[params["requestId"]] = params.get("frameId")
        elif method == "Network.responseReceived" and params.get("type") == "Document":
            if params.get("frameId") == self.frame:
                if params["response"]["status"] >= 400:
                    self.failed("HTTP error")
                else:
                    self.retry_at = None
        elif method == "Network.loadingFailed":
            frame = self.requests.pop(params["requestId"], None)
            if frame == self.frame and frame is not None and params.get("errorText") != "net::ERR_ABORTED":
                self.failed("network error")
        elif method == "Network.loadingFinished":
            frame = self.requests.pop(params["requestId"], None)
            if frame is not None and frame == self.frame:
                self.initial_deadline = None

    def update_frame(self, frame):
        self.frame = frame["id"]
        if frame.get("unreachableUrl") or frame.get("url", "").startswith("chrome-error:"):
            self.failed("browser error page")

    def stop(self, _signum, _frame):
        self.stopping = True

    def run(self):
        browser_read, self.writer = os.pipe()
        self.reader, browser_write = os.pipe()

        def browser_descriptors():
            os.dup2(browser_read, 3)
            os.dup2(browser_write, 4)
            os.set_inheritable(3, True)
            os.set_inheritable(4, True)

        profile = os.path.join(os.path.expanduser("~"), ".cache", "displaynetworks", "chromium")
        command = [self.browser, *self.arguments, "--remote-debugging-pipe",
                   f"--user-data-dir={profile}"]
        try:
            self.process = subprocess.Popen(
                command, preexec_fn=browser_descriptors,
                pass_fds=tuple({browser_read, browser_write, 3, 4}),
            )
        finally:
            os.close(browser_read)
            os.close(browser_write)

        signal.signal(signal.SIGTERM, self.stop)
        signal.signal(signal.SIGINT, self.stop)
        os.set_blocking(self.writer, False)
        selector = selectors.DefaultSelector()
        selector.register(self.reader, selectors.EVENT_READ)
        pending = b""
        try:
            self.send("Target.setDiscoverTargets", {"discover": True})
            attach_deadline = time.monotonic() + 30
            while not self.stopping and self.process.poll() is None:
                now = time.monotonic()
                if not self.session and now >= attach_deadline:
                    raise RuntimeError("Kiosk browser page did not start")
                if self.heartbeat_deadline is not None and now >= self.heartbeat_deadline:
                    raise RuntimeError("Kiosk browser page is unresponsive")
                if self.next_heartbeat is not None and now >= self.next_heartbeat:
                    self.heartbeat = self.send(
                        "Runtime.evaluate", {"expression": PAGE_STATE, "returnByValue": True}, self.session,
                    )
                    self.heartbeat_deadline = now + 30
                    self.next_heartbeat = None
                if self.initial_deadline is not None and now >= self.initial_deadline:
                    self.initial_deadline = None
                    self.failed("initial navigation timed out")
                if self.retry_at is not None and now >= self.retry_at:
                    self.retry_at = now + 30
                    if self.session:
                        self.send("Page.navigate", {"url": self.url}, self.session)
                for _key, _events in selector.select(1):
                    data = os.read(self.reader, 65536)
                    if not data:
                        raise RuntimeError("Kiosk browser debugging pipe closed")
                    pending += data
                    while b"\0" in pending:
                        item, pending = pending.split(b"\0", 1)
                        self.handle(json.loads(item))
            return self.process.poll() or 0
        finally:
            selector.close()
            os.close(self.writer)
            os.close(self.reader)
            if self.process.poll() is None:
                self.process.terminate()
                try:
                    self.process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait()


def main():
    if len(sys.argv) < 3:
        raise ValueError("Usage: kiosk-supervisor.py BROWSER URL [BROWSER-ARGS...]")
    return Supervisor(sys.argv[1], sys.argv[2], sys.argv[3:]).run()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, KeyError) as error:
        print(f"Kiosk supervisor failed: {error}", file=sys.stderr)
        sys.exit(1)
