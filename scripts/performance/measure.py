"""Run a second, interleaved comparison on Linux. See docs/performance.md."""
import argparse
import json
import math
import os
from pathlib import Path
import pty
import select
import shutil
import signal
from statistics import median
import subprocess
import tempfile
import termios
import time

SCRIPTS = Path(__file__).resolve().parent
CASES = ["workspace", "installed"]
BUILDS = ["before", "after"]
SAMPLES = 16  # First observation is retained as warm-up.


def environment(home):
    return dict(PATH=os.environ["PATH"], HOME=str(home), LANG="C.UTF-8",
                TERM="xterm-256color", COLORTERM="truecolor", PI_OFFLINE="1")


def fixtures(directory, base):
    """Never run model tools in either source tree."""
    workspace = directory / "workspace"
    workspace.mkdir()
    for name in ("test", "src"):
        shutil.copytree(base / name, workspace / name, symlinks=True)
    shutil.copy2(base / "README.md", workspace)
    for args in (["init", "-q", "-b", "main"], ["add", "-f", "src", "test", "README.md"],
                 ["-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-q", "-m", "fixture"]):
        subprocess.run(["git", *args], cwd=workspace, check=True, env=environment(directory))
    installed = directory / "installed"
    shutil.copytree(workspace, installed, symlinks=True)
    shutil.copytree(base / "node_modules", installed / "node_modules", symlinks=True)


def prepare(directory, build, base):
    app = directory / "app"
    app.mkdir(parents=True)
    for name in ("node_modules", "dist"):
        (app / name).symlink_to(build / name, target_is_directory=True)
    shutil.copy2(SCRIPTS / "replay.mjs", app)
    shutil.copy2(SCRIPTS / "micro.mjs", directory)
    fixtures(directory, base)


def terminal(master, pid, elapsed, resume):
    raw = bytearray()

    def until(marker):
        while marker not in raw:
            if elapsed() > 10_000:
                raise TimeoutError(f"Missing {marker!r} in PTY: {raw[-400:]!r}")
            if select.select([master], [], [], 0.1)[0]:
                raw.extend(os.read(master, 65536))
        return elapsed()

    result = {"frame": until(b"272k")}
    if resume:
        result["history"] = until(b"verified")
    os.write(master, b"/agents")
    result["echo"] = until(b"/agents")
    os.write(master, b"\r")
    result["ready"] = until(b"Delegation budget")
    proc_status = Path(f"/proc/{pid}/status").read_text()
    result["steadyKiB"] = int(proc_status.split("VmRSS:")[1].split()[0])
    os.write(master, b"\x04")
    if not select.select([master], [], [], 2)[0]:
        os.write(master, b"\x03\x03")
    while elapsed() < 10_000 and select.select([master], [], [], 1)[0]:
        try:
            if not os.read(master, 65536):
                break
        except OSError:
            break  # Linux returns EIO when the slave closes.
    return result


def timeout(*_):
    raise TimeoutError("Node process failed to exit within 90 seconds")


def measure(directory, mode, k):
    home = Path(tempfile.mkdtemp(dir=directory))
    app = directory / "app"
    if mode == "resume":
        shutil.copytree(directory / "history", home, dirs_exist_ok=True)
    interactive = mode in ("tui", "resume")
    replay = mode in CASES
    args = {
        "empty": ["-e", "0"],
        "sdk": ["--input-type=module", "-e", "import '@earendil-works/pi-coding-agent'"],
        "help": ["dist/cli.js", "--help"],
        "auth": ["dist/cli.js", "auth", "list"],
    }
    cwd = app
    master = slave = None
    if interactive:
        cwd = directory / "workspace"
        master, slave = pty.openpty()
        termios.tcsetwinsize(slave, (36, 116))
        command = [app / "dist/cli.js", "--provider", "openai", "--model", "gpt-5.4", "--sandbox"]
        if mode == "resume":
            command.append("--continue")
    elif replay:
        cwd = directory / mode
        result = cwd / "result.txt"
        if result.exists():
            if result.read_bytes() != b"verified\n":
                raise ValueError("Incorrect saved tool output")
            result.rename(home / "previous.txt")
        command = ["../app/replay.mjs"]
    else:
        command = args[mode]

    with (home / "report").open("w+") as report, (home / "error").open("w+") as error:
        stdio = (dict(stdin=slave, stdout=slave, stderr=slave) if interactive else
                 dict(stdout=report if replay else subprocess.DEVNULL, stderr=error))
        env = environment(home)
        start = time.monotonic_ns()

        def elapsed():
            return (time.monotonic_ns() - start) / 1e6

        proc = subprocess.Popen(["node", *command], env=env, cwd=cwd, **stdio)
        try:
            signal.alarm(90)
            if slave is not None:
                os.close(slave)
            info = terminal(master, proc.pid, elapsed, mode == "resume") if interactive else {}
            _, status, usage = os.wait4(proc.pid, 0)
            wall = elapsed()
            proc.returncode = os.waitstatus_to_exitcode(status)
        finally:
            signal.alarm(0)
            if master is not None:
                os.close(master)
            if proc.returncode is None:
                proc.kill()
                proc.wait()
        if proc.returncode:
            error.seek(0)
            raise RuntimeError(f"{proc.args} exited {proc.returncode}: {error.read()[-1000:]}")
        if replay:
            report.seek(0)
            info = json.load(report)
            info["netwall"] = wall - info["seed"]
            if mode == "workspace" and k == 0:
                shutil.copytree(home, directory / "history")
        return {"k": k, "mode": mode, "wall": wall, "cpu": (usage.ru_utime + usage.ru_stime) * 1e3,
                "peakKiB": usage.ru_maxrss, **info}


def alternate(order, k):
    return order if k % 2 == 0 else reversed(order)


def summary(samples):
    def stats(values):
        values = sorted(values)
        return {"p50": median(values), "p95": values[math.ceil(0.95 * len(values)) - 1]}

    metrics = {}
    for build in BUILDS:
        data = [r for r in samples if r["build"] == build and r["k"]]
        by_mode = {mode: [r for r in data if r["mode"] == mode] for mode in {r["mode"] for r in data}}
        metrics[build] = {
            mode: {key: stats(r[key] for r in rows) for key in rows[0]
                   if key != "k" and isinstance(rows[0][key], (float, int))}
            for mode, rows in sorted(by_mode.items())
        }
        pairs = list(zip(*(by_mode[mode] for mode in CASES), strict=True))
        metrics[build]["pair"] = {
            key: stats(a[key] + b[key] for a, b in pairs) for key in ("netwall", "cpu", "run")
        }
    return metrics


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path, help="pristine a1788e4 with dependencies and dist")
    parser.add_argument("candidate", type=Path, help="built checkout")
    parser.add_argument("output", type=Path, help="new results directory")
    args = parser.parse_args()
    for source in (args.baseline, args.candidate):
        if not (source / "dist/cli.js").is_file() or not (source / "node_modules").is_dir():
            parser.error(f"Build {source} first")
    for binary in ("node", "git", "bwrap", "rg"):
        if not shutil.which(binary):
            parser.error(f"Missing {binary} on PATH")
    args.output.mkdir(parents=True)
    signal.signal(signal.SIGALRM, timeout)
    samples = []
    with tempfile.TemporaryDirectory(prefix="context-agent-replay-") as work:
        parent = Path(work)
        for name, source in zip(BUILDS, (args.baseline, args.candidate), strict=True):
            prepare(parent / name, source.resolve(), args.baseline.resolve())

        with (args.output / "samples.jsonl").open("w") as output:
            def run(name, mode, k):
                row = {"build": name, **measure(parent / name, mode, k)}
                samples.append(row)
                print(json.dumps(row), file=output, flush=True)

            modes = ["tui", "help", "sdk", "empty", "auth"]
            for k in range(SAMPLES):
                offset = k % len(modes)
                for mode in modes[offset:] + modes[:offset]:
                    for name in alternate(BUILDS, k):
                        run(name, mode, k)

            # Swap the first build every two pairs, independently of which workspace runs first.
            for k in range(SAMPLES):
                for name in alternate(BUILDS, k // 2):
                    for mode in alternate(CASES, k):
                        run(name, mode, k)

            for k in range(SAMPLES):
                for name in alternate(BUILDS, k):
                    run(name, "resume", k)

        for name in BUILDS:
            with (args.output / f"{name}-micro.jsonl").open("w") as output:
                subprocess.run(["node", "micro.mjs"], cwd=parent / name, env=environment(parent),
                               stdout=output, check=True, timeout=180)
    metrics = summary(samples)
    (args.output / "stats.json").write_text(json.dumps(metrics, indent=2) + "\n")
    for name in BUILDS:
        print(name, metrics[name]["pair"])


if __name__ == "__main__":
    main()
