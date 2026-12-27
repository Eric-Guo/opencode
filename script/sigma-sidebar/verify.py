"""From packages/desktop run python3 ../../script/sigma-sidebar/verify.py PATH_TO_OPT_IN_BINARY [PATH_TO_STOCK_BINARY]."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time


def verify(binary, scene, enabled):
    with tempfile.TemporaryDirectory(dir="/tmp") as home:
        root = Path(home)
        titles = ["12 月设计进度周报", "11 月设计进度周报", "幕墙深化方案", "地下车库指标复核", "设计任务书"]
        ids = [f"ses_sidebar{i:017}" for i in range(4)] + ["ses_fx0003aaaaaaaaaaaaaaaaaa"]
        sessions = [
            dict(id=sid, title=title, projectID="70726f6a65637431", location=dict(directory="/fixture"),
                 time=dict(created=100, updated=500, idle=500, viewed=500))
            for sid, title in zip(ids, titles)
        ]
        for i in (2, 3, 4):
            sessions[i]["outcome"] = "interrupted"
        fixture = root / "recent.json"
        fixture.write_text(json.dumps(dict(now=600, sessions=sessions, tabs=ids, open=ids[2])))
        endpoint = str(root / "ui.sock")
        args = [binary, "--fixture", str(fixture), "--no-local-server", "--scene", scene,
                "--inspect-socket", endpoint, "--realtime", "--duration", "30",
                "--language", "zh", "--size", "1180x900", "--scale", "1"]
        env = dict(HOME=home, CFFIXED_USER_HOME=home, TMPDIR=home, RUNE_DIRS_ROOT=home,
                   PATH=os.defpath, LANG="en_US.UTF-8", TZ="Australia/Perth")
        with socket.socket(socket.AF_UNIX) as sock, subprocess.Popen(args, env=env) as proc:
            try:
                deadline = time.monotonic() + 12
                sock.settimeout(8)
                while True:
                    try:
                        sock.connect(endpoint)
                        break
                    except (ConnectionRefusedError, FileNotFoundError):
                        if proc.poll() is not None or time.monotonic() >= deadline:
                            raise
                        time.sleep(.02)
                stream = sock.makefile("rb")
                counter = iter(range(1, 10000))

                def rpc(method, **params):
                    seq = next(counter)
                    msg = dict(jsonrpc="2.0", id=seq, method=method, params=params)
                    sock.sendall((json.dumps(msg) + "\n").encode())
                    while True:
                        reply = json.loads(stream.readline())
                        if reply.get("id") == seq:
                            return reply["result"]

                def rows():
                    return rpc("tree")["tree"]["elements"]

                def find(title):
                    return next(e for e in tree if e.get("label") == title and
                                e.get("key", "").startswith(("nav-row-", "sec-tab-", "pin-sidecar")))

                tree = rows()
                target = find(titles[0])
                rpc("input", event=dict(type="tap", key=target["key"]))
                tree = rows()
                current = find(titles[0])
                assert current.get("itemSelected")
                markers = [e for e in tree if e.get("key") == "sigma-current"]
                assert len(markers) == int(enabled)
                if enabled:
                    assert markers[0]["path"].startswith(current["path"] + "/")
                assert any(e.get("key", "").startswith("title-" + ids[0]) and e.get("text") == titles[0] for e in tree)
                assert not find(titles[1]).get("itemSelected")
                for i, title in enumerate(titles):
                    assert ("已中断" in find(title).get("description", "")) == (enabled and i in (3, 4)), title
                # Manual already announces running work in the stock app.
                working = find(titles[2]).get("description", "")
                assert ("工作中" in working) == (enabled or scene == "sidebar-manual-pinned"), (scene, working)
                rpc("quit", confirm=True)
                proc.wait(3)
                print(scene, "on" if enabled else "stock", "PASS")
            finally:
                if proc.poll() is None:
                    proc.terminate()


for name in ("new-navigation-busy", "sidebar-manual-pinned"):
    verify(sys.argv[1], name, True)
    if len(sys.argv) > 2:
        verify(sys.argv[2], name, False)
