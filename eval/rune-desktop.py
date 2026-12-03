"""Exercise the router through Rune's bundled CLI and read its result in the native window."""

import json
import os
from pathlib import Path
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from time import monotonic, sleep


CLI = "/usr/share/opencode-rune/opencode-cli"
SKILL = "fixture-luminosity"
SECRET = "MARIGOLD-2489"
RESULT = "Router verified the luminosity checklist."
TITLE = "Router desktop regression"
ISOLATION = "Check that the new session starts without a selected skill."
steps = []


class FixtureModel(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        try:
            self.reply(body)
        except AssertionError as error:
            print(f"Unexpected model request: {error}", flush=True)
            self.send_error(400, "Router fixture assertion failed")

    def reply(self, body):
        tools = {t["function"]["name"] for t in body.get("tools", [])}
        name, args, text = None, {}, TITLE
        if tools:
            assert {"find_capabilities", "execute", "subagent"} <= tools, tools
            history = [json.dumps(m["content"]) for m in body["messages"] if m["role"] == "tool"]
            latest = next(m["content"] for m in reversed(body["messages"]) if m["role"] == "user")
            if ISOLATION in json.dumps(latest):
                assert "skill" not in tools and not history, (tools, history)
                text = "Session isolation verified."
            elif not history:
                assert "skill" not in tools, tools
                name, args = "find_capabilities", {"query": SKILL, "kind": "skill"}
            elif len(history) == 1:
                assert SKILL in history[-1] and "skill" in tools, history[-1]
                name, args = "skill", {"id": SKILL}
            elif len(history) == 2:
                assert SECRET in history[-1], history[-1]
                name, args = "find_capabilities", {"query": "fixture-worker", "kind": "agent"}
            else:
                assert len(history) == 3 and "fixture-worker" in history[-1], history
                text = RESULT
            steps.append(name or "result")
        delta = {"content": text} if not name else {"tool_calls": [{
            "index": 0, "id": f"call_{len(steps)}", "type": "function",
            "function": {"name": name, "arguments": json.dumps(args)},
        }]}
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for change, finish in [(delta, None), ({}, "tool_calls" if name else "stop")]:
            chunk = {"id": "fixture", "object": "chat.completion.chunk", "model": "test",
                     "choices": [{"index": 0, "delta": change, "finish_reason": finish}]}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


def run(*args, timeout=60):
    result = subprocess.run(args, stdout=subprocess.PIPE, text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f"{args[0]} exited {result.returncode}: {result.stdout[-3000:]}")
    return result.stdout


def main():
    print("Virtual display ready. Starting the router fixture.", flush=True)
    project = Path.home() / "fixture"
    project.mkdir()
    os.chdir(project)
    config_dir = project / ".opencode"
    config_dir.mkdir()
    skills = config_dir / "skills"
    skills.mkdir()
    skill = skills / SKILL
    skill.mkdir()
    (skill / "SKILL.md").write_text(
        f"---\nname: {SKILL}\ndescription: Read the luminosity checklist.\n---\nChecklist code: {SECRET}.\n"
    )
    with ThreadingHTTPServer(("127.0.0.1", 0), FixtureModel) as model:
        Thread(target=model.serve_forever, daemon=True).start()
        config = project / "opencode.json"
        config.write_text(json.dumps({
            "plugins": ["/router"], "model": "stub/test",
            "agents": {"fixture-worker": {"mode": "subagent", "model": "stub/test"}},
            "provider": {"stub": {"npm": "@ai-sdk/openai-compatible", "name": "local fixture",
                "options": {"baseURL": f"http://127.0.0.1:{model.server_port}/v1", "apiKey": "fixture"},
                "models": {"test": {"name": "test", "tool_call": True}}}},
        }))
        os.environ["OPENCODE_CONFIG"] = str(config)
        output = run(CLI, "run", "--agent", "build", "--model", "stub/test", "--title", TITLE,
                     "--format", "json", "Find and load the luminosity checklist, then find its worker.")
        assert steps == ["find_capabilities", "skill", "find_capabilities", "result"], (steps, output[-1500:])
        assert RESULT in output, output[-1500:]
        sessions = json.loads(run(CLI, "session", "list", "--format", "json"))
        session, = [s for s in sessions if s["title"] == TITLE]
        print(f"Verified skill discovery, skill load and agent discovery in {session['id']}.", flush=True)
        independent = run(CLI, "run", "--agent", "build", "--model", "stub/test", "--format", "json", ISOLATION)
        assert "Session isolation verified." in independent, independent[-1500:]

        runtime = Path.home() / "runtime"
        runtime.mkdir(mode=0o700)
        os.environ["XDG_RUNTIME_DIR"] = str(runtime)
        run("agent-desktop", "status")
        subprocess.Popen(["openbox"])
        deadline = monotonic() + 10
        while "window id #" not in run("xprop", "-root", "_NET_SUPPORTING_WM_CHECK"):
            if monotonic() >= deadline:
                raise RuntimeError("The X11 window manager did not start")
            sleep(0.1)
        app = subprocess.Popen(["opencode-rune", "--live", "--session", session["id"], "--launch-marks"],
                               env={**os.environ, "RUNE_CPU_FIRST": "only"})
        try:
            deadline = monotonic() + 45
            while app.poll() is None:
                # This display belongs exclusively to Rune; no terminal is shown on it.
                image = project / "screen.png"
                run("agent-desktop", "screenshot", "--screen", "0", str(image), timeout=10)
                screen = " ".join(run("tesseract", str(image), "stdout", "-l", "eng", "--psm", "11").split())
                image.unlink()
                if RESULT in screen:
                    print("Verified the router reply in pixels captured by agent-desktop.")
                    return
                if monotonic() >= deadline:
                    print(run("xwininfo", "-root", "-tree"), flush=True)
                    raise RuntimeError(f"Router reply missing from Rune display. Last visible text: {screen}")
                sleep(1)
            raise RuntimeError(f"Rune exited before rendering the result: {app.returncode}")
        finally:
            app.terminate()


if __name__ == "__main__":
    main()
