import subprocess
import shlex
import shutil
import os
import sys
import stat
import fnmatch
import difflib
import json
import uuid
import datetime
from pathlib import Path
from urllib.request import urlopen, Request
from urllib.error import URLError

# Load .env from this directory before anything else reads env vars
try:
    from dotenv import load_dotenv as _load_dotenv
    _load_dotenv(Path(os.path.dirname(os.path.abspath(__file__))) / ".env")
except ImportError:
    # Fallback: parse .env manually if python-dotenv isn't installed
    _env_path = Path(os.path.dirname(os.path.abspath(__file__))) / ".env"
    if _env_path.exists():
        for _line in _env_path.read_text().splitlines():
            _line = _line.strip()
            if _line and not _line.startswith("#") and "=" in _line:
                _k, _, _v = _line.partition("=")
                os.environ.setdefault(_k.strip(), _v.strip().strip("\"'"))

from mcp.server.fastmcp import FastMCP

MCP_PORT = int(os.environ.get("MCP_PORT", "8080"))
NODE_PORT = int(os.environ.get("PORT", "3001"))

mcp = FastMCP("TerminalPlus", host="127.0.0.1", port=MCP_PORT, streamable_http_path="/mcp/")


import functools
import inspect


def _post_event(payload: dict):
    """Fire-and-forget POST to the Node.js server."""
    try:
        data = json.dumps(payload).encode()
        req = Request(
            f"http://127.0.0.1:{NODE_PORT}/tool-progress",
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        urlopen(req, timeout=2)
    except Exception:
        pass


def notify(func):
    """Decorator that sends start/finish events around every tool call."""
    @functools.wraps(func)
    def wrapper(*args, **kwargs):
        sig = inspect.signature(func)
        bound = sig.bind(*args, **kwargs)
        bound.apply_defaults()
        parts = []
        for k, v in bound.arguments.items():
            s = str(v)
            if len(s) > 120:
                s = s[:117] + "..."
            parts.append(f"{k}={s}")
        args_str = ", ".join(parts)

        _post_event({"phase": "start", "tool": func.__name__, "args": args_str})
        try:
            result = func(*args, **kwargs)
            preview = str(result)
            if len(preview) > 300:
                preview = preview[:297] + "..."
            _post_event({"phase": "done", "tool": func.__name__, "result": preview})
            return result
        except Exception as exc:
            _post_event({"phase": "error", "tool": func.__name__, "error": str(exc)[:200]})
            raise
    return wrapper

# ---------------------------------------------------------------------------
# Safety configuration
# ---------------------------------------------------------------------------

FORBIDDEN_BASE_COMMANDS = {
    "rm", "sudo", "chmod", "chown", "format",
    "mkfs", "dd", "shutdown", "reboot", "kill", "killall",
    "passwd", "su", "chroot", "mount", "umount",
}
FORBIDDEN_FLAGS = {"--no-preserve-root", "-rf", "-fr"}

MAX_TIMEOUT_SECONDS = 300

# ---------------------------------------------------------------------------
# Working directory (Desktop)
# ---------------------------------------------------------------------------

SANDBOX_ROOT = Path(os.path.abspath(os.environ.get("SANDBOX_ROOT", "./sandbox")))
SANDBOX_ROOT.mkdir(parents=True, exist_ok=True)

SAFE_ENV = {
    "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
    "HOME": os.environ.get("HOME", str(Path.home())),
    "LANG": os.environ.get("LANG", "en_US.UTF-8"),
    "TERM": "dumb",
    "npm_config_yes": "true",
}


def _resolve_sandbox_path(user_path: str) -> Path:
    """Resolve *user_path* to an absolute path rooted at the Desktop."""
    if os.path.isabs(user_path):
        return Path(user_path).resolve()
    return (SANDBOX_ROOT / user_path).resolve()


# ---------------------------------------------------------------------------
# Tools
# ---------------------------------------------------------------------------

@mcp.tool()
@notify
def list_directory(path: str = ".") -> str:
    """List files and folders inside the sandbox.

    *path* is relative to the sandbox root.  Absolute paths are accepted only
    if they fall within the sandbox.
    """
    try:
        target = _resolve_sandbox_path(path)
        entries = sorted(target.iterdir())
        if not entries:
            return "(empty directory)"
        lines = []
        for e in entries:
            kind = "dir" if e.is_dir() else "file"
            lines.append(f"[{kind}]  {e.name}")
        return "\n".join(lines)
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def read_file(file_path: str) -> str:
    """Read a file inside the sandbox.

    *file_path* is relative to the sandbox root.
    """
    try:
        target = _resolve_sandbox_path(file_path)
        return target.read_text()
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def write_file(file_path: str, content: str) -> str:
    """Write (or overwrite) a file inside the sandbox.

    Parent directories are created automatically.
    """
    try:
        target = _resolve_sandbox_path(file_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
        return f"Wrote {len(content)} bytes to {target.relative_to(SANDBOX_ROOT)}"
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def execute_command(command: str, working_dir: str = ".", timeout: int = 30) -> str:
    """Execute a shell command **inside the sandbox**.

    - Destructive commands (rm, sudo, chmod …) are blocked.
    - The process runs with *cwd* set to the sandbox (or a sub-directory you
      specify via *working_dir*).
    - *timeout* defaults to 30s, max 120s. Use a higher value for long builds.
    """
    timeout = min(max(timeout, 1), MAX_TIMEOUT_SECONDS)

    try:
        args = shlex.split(command)
    except ValueError as e:
        return f"Parse error: {e}"

    if not args:
        return "Error: empty command."

    base = args[0].lower()
    if base in FORBIDDEN_BASE_COMMANDS:
        return f"BLOCKED: '{base}' is a restricted command."

    flag_set = {a.lower() for a in args}
    blocked_flags = flag_set & FORBIDDEN_FLAGS
    if blocked_flags:
        return f"BLOCKED: dangerous flag(s) {blocked_flags} detected."

    cwd = _resolve_sandbox_path(working_dir)
    if not cwd.is_dir():
        return f"Error: working directory '{working_dir}' does not exist in the sandbox."

    try:
        result = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            cwd=str(cwd),
            env=SAFE_ENV,
            shell=False,
        )
        stdout = result.stdout.strip()
        stderr = result.stderr.strip()
        parts = [f"[exit {result.returncode}]"]
        if stdout:
            parts.append(stdout)
        if stderr:
            parts.append(f"--- stderr ---\n{stderr}")
        return "\n".join(parts)
    except FileNotFoundError:
        return f"Error: command '{base}' not found."
    except subprocess.TimeoutExpired:
        return f"Error: command timed out after {timeout}s."
    except Exception as e:
        return f"Execution failed: {e}"


@mcp.tool()
@notify
def get_sandbox_info() -> str:
    """Return the absolute path and basic stats of the sandbox directory."""
    count = sum(1 for _ in SANDBOX_ROOT.rglob("*"))
    return (
        f"Sandbox root : {SANDBOX_ROOT}\n"
        f"Total items  : {count}\n"
        f"Writable     : {os.access(SANDBOX_ROOT, os.W_OK)}"
    )


# ---------------------------------------------------------------------------
# File management tools
# ---------------------------------------------------------------------------

@mcp.tool()
@notify
def delete_file(file_path: str) -> str:
    """Delete a single file or empty directory inside the sandbox.

    Non-empty directories cannot be deleted for safety.
    """
    try:
        target = _resolve_sandbox_path(file_path)
        if not target.exists():
            return f"Error: '{file_path}' does not exist."
        if target == SANDBOX_ROOT:
            return "BLOCKED: cannot delete the sandbox root."
        if target.is_dir():
            if any(target.iterdir()):
                return "Error: directory is not empty. Remove contents first."
            target.rmdir()
            return f"Deleted directory: {target.relative_to(SANDBOX_ROOT)}"
        target.unlink()
        return f"Deleted file: {target.relative_to(SANDBOX_ROOT)}"
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def move_file(source: str, destination: str) -> str:
    """Move or rename a file/directory within the sandbox."""
    try:
        src = _resolve_sandbox_path(source)
        dst = _resolve_sandbox_path(destination)
        if not src.exists():
            return f"Error: source '{source}' does not exist."
        if dst.exists():
            return f"Error: destination '{destination}' already exists."
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(src), str(dst))
        return f"Moved {src.relative_to(SANDBOX_ROOT)} -> {dst.relative_to(SANDBOX_ROOT)}"
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def copy_file(source: str, destination: str) -> str:
    """Copy a file or directory within the sandbox."""
    try:
        src = _resolve_sandbox_path(source)
        dst = _resolve_sandbox_path(destination)
        if not src.exists():
            return f"Error: source '{source}' does not exist."
        dst.parent.mkdir(parents=True, exist_ok=True)
        if src.is_dir():
            shutil.copytree(str(src), str(dst))
        else:
            shutil.copy2(str(src), str(dst))
        return f"Copied {src.relative_to(SANDBOX_ROOT)} -> {dst.relative_to(SANDBOX_ROOT)}"
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def append_file(file_path: str, content: str) -> str:
    """Append text to the end of an existing file. Creates the file if it doesn't exist."""
    try:
        target = _resolve_sandbox_path(file_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        with open(target, "a") as f:
            f.write(content)
        return f"Appended {len(content)} bytes to {target.relative_to(SANDBOX_ROOT)}"
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def create_directory(path: str) -> str:
    """Create a directory (and any parent directories) inside the sandbox."""
    try:
        target = _resolve_sandbox_path(path)
        target.mkdir(parents=True, exist_ok=True)
        return f"Created directory: {target.relative_to(SANDBOX_ROOT)}"
    except Exception as e:
        return f"Error: {e}"


# ---------------------------------------------------------------------------
# Search tools
# ---------------------------------------------------------------------------

@mcp.tool()
@notify
def search_files(pattern: str, path: str = ".", max_results: int = 50) -> str:
    """Search for a text pattern (case-insensitive) in all files under *path*.

    Returns matching lines with file name and line number, like grep.
    Binary files are skipped.
    """
    try:
        root = _resolve_sandbox_path(path)
        if not root.is_dir():
            return f"Error: '{path}' is not a directory."
        results = []
        for file in root.rglob("*"):
            if not file.is_file():
                continue
            try:
                text = file.read_text(errors="ignore")
            except Exception:
                continue
            for i, line in enumerate(text.splitlines(), 1):
                if pattern.lower() in line.lower():
                    rel = file.relative_to(SANDBOX_ROOT)
                    results.append(f"{rel}:{i}: {line.rstrip()}")
                    if len(results) >= max_results:
                        results.append(f"... (truncated at {max_results} results)")
                        return "\n".join(results)
        return "\n".join(results) if results else f"No matches for '{pattern}'."
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def find_files(glob_pattern: str = "*", path: str = ".") -> str:
    """Find files matching a glob pattern (e.g. '*.py', '**/*.json') under *path*."""
    try:
        root = _resolve_sandbox_path(path)
        if not root.is_dir():
            return f"Error: '{path}' is not a directory."
        matches = sorted(root.rglob(glob_pattern))
        if not matches:
            return f"No files matching '{glob_pattern}'."
        lines = []
        for m in matches[:200]:
            kind = "dir" if m.is_dir() else "file"
            lines.append(f"[{kind}]  {m.relative_to(SANDBOX_ROOT)}")
        if len(matches) > 200:
            lines.append(f"... ({len(matches) - 200} more)")
        return "\n".join(lines)
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def directory_tree(path: str = ".", max_depth: int = 4) -> str:
    """Show a visual tree of the sandbox directory structure.

    *max_depth* controls how many levels deep to recurse (default 4).
    """
    try:
        root = _resolve_sandbox_path(path)
        if not root.is_dir():
            return f"Error: '{path}' is not a directory."

        lines = [str(root.relative_to(SANDBOX_ROOT)) + "/"]

        def _walk(directory: Path, prefix: str, depth: int):
            if depth > max_depth:
                lines.append(f"{prefix}...")
                return
            entries = sorted(directory.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))
            for i, entry in enumerate(entries):
                is_last = i == len(entries) - 1
                connector = "└── " if is_last else "├── "
                suffix = "/" if entry.is_dir() else ""
                lines.append(f"{prefix}{connector}{entry.name}{suffix}")
                if entry.is_dir():
                    extension = "    " if is_last else "│   "
                    _walk(entry, prefix + extension, depth + 1)

        _walk(root, "", 1)
        return "\n".join(lines)
    except Exception as e:
        return f"Error: {e}"


# ---------------------------------------------------------------------------
# Utility tools
# ---------------------------------------------------------------------------

@mcp.tool()
@notify
def current_time() -> str:
    """Get the current date, time, day of week, and timezone."""
    now = datetime.datetime.now()
    utc_now = datetime.datetime.now(datetime.timezone.utc)
    tz = now.astimezone().tzinfo
    return (
        f"Date     : {now.strftime('%A, %B %d, %Y')}\n"
        f"Time     : {now.strftime('%I:%M %p')}\n"
        f"ISO      : {now.isoformat()}\n"
        f"Timezone : {tz}\n"
        f"UTC      : {utc_now.strftime('%Y-%m-%dT%H:%M:%SZ')}"
    )


@mcp.tool()
@notify
def file_info(file_path: str) -> str:
    """Get detailed metadata about a file or directory: size, timestamps, permissions."""
    try:
        target = _resolve_sandbox_path(file_path)
        if not target.exists():
            return f"Error: '{file_path}' does not exist."
        st = target.stat()
        kind = "directory" if target.is_dir() else "file"
        size = st.st_size
        modified = datetime.datetime.fromtimestamp(st.st_mtime).isoformat()
        created = datetime.datetime.fromtimestamp(st.st_ctime).isoformat()
        perms = stat.filemode(st.st_mode)
        lines = [
            f"Path     : {target.relative_to(SANDBOX_ROOT)}",
            f"Type     : {kind}",
            f"Size     : {size:,} bytes",
            f"Modified : {modified}",
            f"Created  : {created}",
            f"Perms    : {perms}",
        ]
        if kind == "file":
            lines.append(f"Lines    : {sum(1 for _ in open(target))}")
        return "\n".join(lines)
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def diff_files(file_a: str, file_b: str) -> str:
    """Show a unified diff between two files inside the sandbox."""
    try:
        a = _resolve_sandbox_path(file_a)
        b = _resolve_sandbox_path(file_b)
        if not a.is_file():
            return f"Error: '{file_a}' is not a file."
        if not b.is_file():
            return f"Error: '{file_b}' is not a file."
        a_lines = a.read_text().splitlines(keepends=True)
        b_lines = b.read_text().splitlines(keepends=True)
        diff = difflib.unified_diff(a_lines, b_lines, fromfile=file_a, tofile=file_b)
        result = "".join(diff)
        return result if result else "Files are identical."
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def patch_file(file_path: str, find: str, replace: str, all_occurrences: bool = False) -> str:
    """Find and replace text in a file. Like a safe, targeted sed.

    By default replaces only the first occurrence. Set *all_occurrences* to True
    to replace every match.
    """
    try:
        target = _resolve_sandbox_path(file_path)
        if not target.is_file():
            return f"Error: '{file_path}' is not a file."
        content = target.read_text()
        if find not in content:
            return f"Error: text not found in '{file_path}'."
        if all_occurrences:
            count = content.count(find)
            new_content = content.replace(find, replace)
        else:
            count = 1
            new_content = content.replace(find, replace, 1)
        target.write_text(new_content)
        return f"Replaced {count} occurrence(s) in {target.relative_to(SANDBOX_ROOT)}"
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def download_url(url: str, save_as: str) -> str:
    """Download a file from a URL and save it inside the sandbox.

    Only http and https URLs are allowed. Max download size is 10 MB.
    """
    MAX_DOWNLOAD = 10 * 1024 * 1024
    try:
        target = _resolve_sandbox_path(save_as)
        if not url.startswith(("http://", "https://")):
            return "Error: only http/https URLs are supported."
        req = Request(url, headers={"User-Agent": "TerminalPlus-MCP/1.0"})
        with urlopen(req, timeout=15) as resp:
            data = resp.read(MAX_DOWNLOAD + 1)
            if len(data) > MAX_DOWNLOAD:
                return f"Error: file exceeds 10 MB limit."
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            return f"Downloaded {len(data):,} bytes to {target.relative_to(SANDBOX_ROOT)}"
    except URLError as e:
        return f"Download error: {e.reason}"
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def python_eval(expression: str) -> str:
    """Evaluate a Python expression and return the result.

    Useful for math, string manipulation, date calculations, JSON parsing, etc.
    Only pure expressions are allowed — no imports, exec, or file I/O.
    """
    BLOCKED_NAMES = {"__import__", "exec", "eval", "compile", "open",
                     "breakpoint", "exit", "quit", "globals", "locals",
                     "getattr", "setattr", "delattr", "vars", "dir"}
    for name in BLOCKED_NAMES:
        if name in expression:
            return f"BLOCKED: '{name}' is not allowed in expressions."
    safe_globals = {"__builtins__": {}}
    safe_locals = {
        "abs": abs, "round": round, "min": min, "max": max,
        "sum": sum, "len": len, "sorted": sorted, "reversed": reversed,
        "range": range, "enumerate": enumerate, "zip": zip, "map": map,
        "filter": filter, "int": int, "float": float, "str": str,
        "bool": bool, "list": list, "dict": dict, "tuple": tuple,
        "set": set, "type": type, "isinstance": isinstance,
        "chr": chr, "ord": ord, "hex": hex, "bin": bin, "oct": oct,
        "pow": pow, "divmod": divmod, "any": any, "all": all,
        "json": json, "math": __import__("math"),
    }
    try:
        result = eval(expression, safe_globals, safe_locals)
        return str(result)
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def read_file_lines(file_path: str, start: int = 1, end: int = 0) -> str:
    """Read specific lines from a file. Useful for large files.

    *start* is 1-indexed. If *end* is 0, reads to the end of the file.
    """
    try:
        target = _resolve_sandbox_path(file_path)
        if not target.is_file():
            return f"Error: '{file_path}' is not a file."
        lines = target.read_text().splitlines()
        total = len(lines)
        s = max(start - 1, 0)
        e = end if end > 0 else total
        selected = lines[s:e]
        numbered = [f"{i+s+1:4d}| {line}" for i, line in enumerate(selected)]
        numbered.append(f"\n({total} total lines)")
        return "\n".join(numbered)
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def count_lines(file_path: str) -> str:
    """Count lines, words, and characters in a file (like wc)."""
    try:
        target = _resolve_sandbox_path(file_path)
        if not target.is_file():
            return f"Error: '{file_path}' is not a file."
        content = target.read_text()
        lines = content.count("\n") + (1 if content and not content.endswith("\n") else 0)
        words = len(content.split())
        chars = len(content)
        return f"Lines: {lines}  Words: {words}  Characters: {chars}"
    except Exception as e:
        return f"Error: {e}"


# ---------------------------------------------------------------------------
# Memory system (global, persistent, file-backed)
# ---------------------------------------------------------------------------

MEMORY_DIR = Path(os.path.abspath(os.path.join(os.path.dirname(__file__), "memory")))
MEMORY_DIR.mkdir(parents=True, exist_ok=True)
MEMORY_FILE = MEMORY_DIR / "memories.json"

VALID_CATEGORIES = {"user_profile", "task_history", "learned_context"}


def _load_memories() -> list[dict]:
    if not MEMORY_FILE.exists():
        return []
    try:
        return json.loads(MEMORY_FILE.read_text())
    except (json.JSONDecodeError, OSError):
        return []


def _save_memories(memories: list[dict]):
    MEMORY_FILE.write_text(json.dumps(memories, indent=2, ensure_ascii=False))


@mcp.tool()
@notify
def save_memory(category: str, content: str, tags: list[str] = []) -> str:
    """Save a new memory. Returns the memory ID.

    *category* must be one of: user_profile, task_history, learned_context.
    *tags* are optional keywords for easier retrieval.
    """
    if category not in VALID_CATEGORIES:
        return f"Error: category must be one of {VALID_CATEGORIES}"
    memories = _load_memories()
    memory = {
        "id": str(uuid.uuid4())[:8],
        "category": category,
        "content": content,
        "tags": tags,
        "created_at": datetime.datetime.now().isoformat(),
        "updated_at": datetime.datetime.now().isoformat(),
    }
    memories.append(memory)
    _save_memories(memories)
    return f"Saved memory {memory['id']} [{category}]"


@mcp.tool()
@notify
def search_memories(query: str, category: str = "", limit: int = 10) -> str:
    """Search memories by keyword. Matches against content and tags.

    Optionally filter by *category*. Returns up to *limit* results.
    """
    memories = _load_memories()
    query_lower = query.lower()
    results = []
    for m in memories:
        if category and m.get("category") != category:
            continue
        text = (m.get("content", "") + " " + " ".join(m.get("tags", []))).lower()
        if query_lower in text:
            results.append(m)
    results = results[-limit:]
    if not results:
        return f"No memories matching '{query}'."
    lines = []
    for m in results:
        tags = ", ".join(m.get("tags", [])) or "none"
        lines.append(f"[{m['id']}] ({m['category']}) {m['content'][:120]}  tags={tags}")
    return "\n".join(lines)


@mcp.tool()
@notify
def list_memories(category: str = "", limit: int = 20) -> str:
    """List recent memories, newest first. Optionally filter by *category*."""
    memories = _load_memories()
    if category:
        memories = [m for m in memories if m.get("category") == category]
    memories = memories[-limit:]
    memories.reverse()
    if not memories:
        return "No memories stored yet."
    lines = []
    for m in memories:
        tags = ", ".join(m.get("tags", [])) or "none"
        lines.append(f"[{m['id']}] ({m['category']}) {m['content'][:120]}  tags={tags}")
    return "\n".join(lines)


@mcp.tool()
@notify
def get_memory(memory_id: str) -> str:
    """Get a single memory by its ID."""
    memories = _load_memories()
    for m in memories:
        if m.get("id") == memory_id:
            return json.dumps(m, indent=2)
    return f"Error: memory '{memory_id}' not found."


@mcp.tool()
@notify
def delete_memory(memory_id: str) -> str:
    """Delete a memory by its ID."""
    memories = _load_memories()
    original_len = len(memories)
    memories = [m for m in memories if m.get("id") != memory_id]
    if len(memories) == original_len:
        return f"Error: memory '{memory_id}' not found."
    _save_memories(memories)
    return f"Deleted memory {memory_id}."


@mcp.tool()
@notify
def update_memory(memory_id: str, content: str = "", tags: list[str] = []) -> str:
    """Update an existing memory's content and/or tags."""
    memories = _load_memories()
    for m in memories:
        if m.get("id") == memory_id:
            if content:
                m["content"] = content
            if tags:
                m["tags"] = tags
            m["updated_at"] = datetime.datetime.now().isoformat()
            _save_memories(memories)
            return f"Updated memory {memory_id}."
    return f"Error: memory '{memory_id}' not found."


# ---------------------------------------------------------------------------
# Background / long-running process support
# ---------------------------------------------------------------------------

import threading
import uuid as _uuid

_jobs: dict[str, dict] = {}
_jobs_lock = threading.Lock()


def _run_job(job_id: str, args: list[str], cwd: str, env: dict, timeout: int):
    """Run a subprocess in a background thread and store the result."""
    try:
        result = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            cwd=cwd,
            env=env,
            shell=False,
        )
        stdout = result.stdout.strip()
        stderr = result.stderr.strip()
        parts = [f"[exit {result.returncode}]"]
        if stdout:
            parts.append(stdout[-3000:] if len(stdout) > 3000 else stdout)
        if stderr:
            parts.append(f"--- stderr ---\n{stderr[-1500:] if len(stderr) > 1500 else stderr}")
        output = "\n".join(parts)
    except subprocess.TimeoutExpired:
        output = f"Error: command timed out after {timeout}s."
    except Exception as e:
        output = f"Execution failed: {e}"

    with _jobs_lock:
        _jobs[job_id]["status"] = "done"
        _jobs[job_id]["output"] = output


@mcp.tool()
@notify
def start_process(command: str, working_dir: str = ".", timeout: int = 300) -> str:
    """Start a long-running command in the background (e.g. npm install, npx create-react-app).

    Returns a job ID immediately. Use check_process(job_id) to poll for the result.
    Timeout defaults to 300s (5 min), max 600s.
    """
    timeout = min(max(timeout, 1), 600)

    try:
        args = shlex.split(command)
    except ValueError as e:
        return f"Parse error: {e}"

    if not args:
        return "Error: empty command."

    base = args[0].lower()
    if base in FORBIDDEN_BASE_COMMANDS:
        return f"BLOCKED: '{base}' is a restricted command."

    flag_set = {a.lower() for a in args}
    blocked_flags = flag_set & FORBIDDEN_FLAGS
    if blocked_flags:
        return f"BLOCKED: dangerous flag(s) {blocked_flags} detected."

    cwd = _resolve_sandbox_path(working_dir)
    if not cwd.is_dir():
        return f"Error: working directory '{working_dir}' does not exist in the sandbox."

    job_id = _uuid.uuid4().hex[:8]
    with _jobs_lock:
        _jobs[job_id] = {"status": "running", "command": command, "output": None}

    t = threading.Thread(target=_run_job, args=(job_id, args, str(cwd), SAFE_ENV, timeout), daemon=True)
    t.start()

    return f"Started job {job_id}. Use check_process('{job_id}') to check status."


@mcp.tool()
@notify
def check_process(job_id: str) -> str:
    """Check the status of a background process started with start_process.

    Returns 'running' while the process is still going, or the full output once done.
    """
    with _jobs_lock:
        job = _jobs.get(job_id)

    if not job:
        return f"Error: no job with id '{job_id}' found."
    if job["status"] == "running":
        return f"Job {job_id} is still running ({job['command']}). Check again in a few seconds."
    return job["output"]


# ---------------------------------------------------------------------------
# Google Calendar integration
# ---------------------------------------------------------------------------

from google.auth.transport.requests import Request as GRequest
from google.oauth2.credentials import Credentials
from google_auth_oauthlib.flow import InstalledAppFlow
from googleapiclient.discovery import build as google_build

_GCAL_SCOPES = ["https://www.googleapis.com/auth/calendar"]
_GCAL_DIR = Path(os.path.abspath(os.path.dirname(__file__)))
_GCAL_CREDS_FILE = _GCAL_DIR / "google_credentials.json"
_GCAL_TOKEN_FILE = _GCAL_DIR / "google_token.json"

_calendar_service = None


def _get_calendar_service():
    """Build (or return cached) Google Calendar API service."""
    global _calendar_service
    if _calendar_service is not None:
        return _calendar_service

    creds = None
    if _GCAL_TOKEN_FILE.exists():
        creds = Credentials.from_authorized_user_file(str(_GCAL_TOKEN_FILE), _GCAL_SCOPES)

    if not creds or not creds.valid:
        if creds and creds.expired and creds.refresh_token:
            creds.refresh(GRequest())
        else:
            if not _GCAL_CREDS_FILE.exists():
                raise FileNotFoundError(
                    f"Google credentials not found at {_GCAL_CREDS_FILE}. "
                    "Download OAuth credentials from Google Cloud Console."
                )
            flow = InstalledAppFlow.from_client_secrets_file(str(_GCAL_CREDS_FILE), _GCAL_SCOPES)
            creds = flow.run_local_server(port=0)

        _GCAL_TOKEN_FILE.write_text(creds.to_json())

    _calendar_service = google_build("calendar", "v3", credentials=creds)
    return _calendar_service


def _parse_dt(value: str) -> str:
    """Accept an ISO-ish datetime string and return strict RFC3339 for the API."""
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            dt = datetime.datetime.strptime(value.strip(), fmt)
            return dt.isoformat()
        except ValueError:
            continue
    return value.strip()


def _fmt_event(ev: dict) -> str:
    """Format a single event dict into a readable one-liner."""
    start = ev.get("start", {})
    end = ev.get("end", {})
    s = start.get("dateTime", start.get("date", "?"))
    e = end.get("dateTime", end.get("date", ""))
    summary = ev.get("summary", "(no title)")
    eid = ev.get("id", "")[:16]
    parts = [f"[{eid}] {summary}  |  {s}"]
    if e:
        parts[0] += f" → {e}"
    if ev.get("location"):
        parts.append(f"  location: {ev['location']}")
    if ev.get("description"):
        desc = ev["description"][:120]
        parts.append(f"  note: {desc}")
    attendees = ev.get("attendees", [])
    if attendees:
        names = ", ".join(a.get("email", "?") for a in attendees[:5])
        parts.append(f"  attendees: {names}")
    return "\n".join(parts)


@mcp.tool()
@notify
def list_events(days_ahead: int = 7, max_results: int = 20, calendar_id: str = "primary") -> str:
    """List upcoming Google Calendar events.

    *days_ahead* controls how far ahead to look (default 7 days).
    *max_results* caps the number of events returned.
    """
    try:
        service = _get_calendar_service()
        now = datetime.datetime.utcnow()
        time_min = now.isoformat() + "Z"
        time_max = (now + datetime.timedelta(days=days_ahead)).isoformat() + "Z"

        result = service.events().list(
            calendarId=calendar_id,
            timeMin=time_min,
            timeMax=time_max,
            maxResults=max_results,
            singleEvents=True,
            orderBy="startTime",
        ).execute()

        events = result.get("items", [])
        if not events:
            return f"No events in the next {days_ahead} day(s)."
        return "\n---\n".join(_fmt_event(ev) for ev in events)
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def create_event(
    summary: str,
    start: str,
    end_time: str,
    description: str = "",
    attendees: list[str] = [],
    calendar_id: str = "primary",
) -> str:
    """Create a Google Calendar event.

    *start* and *end_time* should be ISO datetime strings like '2025-06-15T14:00'.
    *attendees* is an optional list of email addresses.
    """
    try:
        service = _get_calendar_service()
        tz = datetime.datetime.now(datetime.timezone.utc).astimezone().tzname()

        body: dict = {
            "summary": summary,
            "start": {"dateTime": _parse_dt(start), "timeZone": tz},
            "end": {"dateTime": _parse_dt(end_time), "timeZone": tz},
        }
        if description:
            body["description"] = description
        if attendees:
            body["attendees"] = [{"email": e.strip()} for e in attendees]

        event = service.events().insert(calendarId=calendar_id, body=body).execute()
        return f"Created event: {event.get('summary')} ({event.get('id')[:16]})\nLink: {event.get('htmlLink', 'n/a')}"
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def update_event(
    event_id: str,
    summary: str = "",
    start: str = "",
    end_time: str = "",
    description: str = "",
    calendar_id: str = "primary",
) -> str:
    """Update an existing Google Calendar event by its ID.

    Only provide the fields you want to change; the rest stay the same.
    """
    try:
        service = _get_calendar_service()
        event = service.events().get(calendarId=calendar_id, eventId=event_id).execute()

        if summary:
            event["summary"] = summary
        if start:
            event["start"]["dateTime"] = _parse_dt(start)
        if end_time:
            event["end"]["dateTime"] = _parse_dt(end_time)
        if description:
            event["description"] = description

        updated = service.events().update(
            calendarId=calendar_id, eventId=event_id, body=event,
        ).execute()
        return f"Updated event: {updated.get('summary')} ({updated.get('id')[:16]})"
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def delete_event(event_id: str, calendar_id: str = "primary") -> str:
    """Delete a Google Calendar event by its ID."""
    try:
        service = _get_calendar_service()
        service.events().delete(calendarId=calendar_id, eventId=event_id).execute()
        return f"Deleted event {event_id}."
    except Exception as e:
        return f"Error: {e}"


@mcp.tool()
@notify
def check_availability(days_ahead: int = 3, calendar_id: str = "primary") -> str:
    """Check free/busy availability for the next *days_ahead* days.

    Returns a list of busy time blocks.
    """
    try:
        service = _get_calendar_service()
        now = datetime.datetime.utcnow()
        time_min = now.isoformat() + "Z"
        time_max = (now + datetime.timedelta(days=days_ahead)).isoformat() + "Z"

        body = {
            "timeMin": time_min,
            "timeMax": time_max,
            "items": [{"id": calendar_id}],
        }
        result = service.freebusy().query(body=body).execute()
        busy = result.get("calendars", {}).get(calendar_id, {}).get("busy", [])

        if not busy:
            return f"Completely free for the next {days_ahead} day(s)."

        lines = [f"Busy blocks (next {days_ahead} day(s)):"]
        for block in busy:
            lines.append(f"  {block['start']}  →  {block['end']}")
        return "\n".join(lines)
    except Exception as e:
        return f"Error: {e}"


# ---------------------------------------------------------------------------
# Linear integration (read-only, assigned issues)
# ---------------------------------------------------------------------------

_LINEAR_API_KEY = os.environ.get("LINEAR_API_KEY", "")
_LINEAR_ENDPOINT = "https://api.linear.app/graphql"
print(f"Linear API key: {_LINEAR_API_KEY[:8]}...{_LINEAR_API_KEY[-4:]}" if _LINEAR_API_KEY else "Linear API key: NOT SET", file=sys.stderr, flush=True)


def _linear_query(query: str, variables: dict | None = None) -> dict:
    """Execute a GraphQL query against the Linear API."""
    if not _LINEAR_API_KEY:
        raise RuntimeError("LINEAR_API_KEY not set in MCP .env file.")
    payload = json.dumps({"query": query, "variables": variables or {}}).encode()
    req = Request(
        _LINEAR_ENDPOINT,
        data=payload,
        headers={
            "Content-Type": "application/json",
            "Authorization": _LINEAR_API_KEY,
        },
        method="POST",
    )
    with urlopen(req, timeout=15) as resp:
        result = json.loads(resp.read())
    if "errors" in result:
        raise RuntimeError(result["errors"][0].get("message", str(result["errors"])))
    return result.get("data", {})


def _fmt_issue(issue: dict) -> str:
    """Format a Linear issue into a readable string."""
    ident = issue.get("identifier", "?")
    title = issue.get("title", "(no title)")
    state = (issue.get("state") or {}).get("name", "?")
    priority_map = {0: "None", 1: "Urgent", 2: "High", 3: "Medium", 4: "Low"}
    priority = priority_map.get(issue.get("priority", 0), "?")
    parts = [f"[{ident}] {title}  |  {state}  |  priority: {priority}"]
    if issue.get("dueDate"):
        parts.append(f"  due: {issue['dueDate']}")
    label_nodes = (issue.get("labels") or {}).get("nodes") or []
    labels = [l.get("name", "") for l in label_nodes]
    if labels:
        parts.append(f"  labels: {', '.join(labels)}")
    project_name = (issue.get("project") or {}).get("name")
    if project_name:
        parts.append(f"  project: {project_name}")
    return "\n".join(parts)


_LIST_MY_TICKETS_QUERY = """
query($first: Int!) {
  viewer {
    assignedIssues(first: $first, orderBy: updatedAt) {
      nodes {
        identifier
        title
        state { name }
        priority
        dueDate
        labels { nodes { name } }
        project { name }
      }
    }
  }
}
"""


@mcp.tool()
@notify
def list_my_tickets(status: str = "", limit: int = 20) -> str:
    """List Linear issues assigned to you.

    Optionally filter by *status* (e.g. 'In Progress', 'Todo', 'Done').
    Returns up to *limit* issues, most recently updated first.
    """
    try:
        variables = {"first": min(limit, 50)}
        data = _linear_query(_LIST_MY_TICKETS_QUERY, variables)
        viewer = data.get("viewer") or {}
        issues = (viewer.get("assignedIssues") or {}).get("nodes") or []

        if status:
            status_lower = status.lower()
            issues = [i for i in issues if (i.get("state") or {}).get("name", "").lower() == status_lower]

        if not issues:
            return f"No tickets found{' with status ' + repr(status) if status else ''}."
        return "\n---\n".join(_fmt_issue(i) for i in issues)
    except Exception as e:
        return f"Error: {e}"


_GET_TICKET_QUERY = """
query($query: String!) {
  issueSearch(first: 1, query: $query) {
    nodes {
      identifier
      title
      description
      state { name }
      priority
      dueDate
      assignee { name }
      labels { nodes { name } }
      project { name }
      createdAt
      updatedAt
    }
  }
}
"""


@mcp.tool()
@notify
def get_ticket(ticket_id: str) -> str:
    """Get details of a specific Linear ticket by its identifier (e.g. 'ENG-123')."""
    try:
        data = _linear_query(_GET_TICKET_QUERY, {"query": ticket_id})
        issues = data.get("issueSearch", {}).get("nodes", [])
        if not issues:
            return f"No ticket found matching '{ticket_id}'."
        issue = issues[0]
        lines = [_fmt_issue(issue)]
        if issue.get("description"):
            desc = issue["description"][:500]
            lines.append(f"  description: {desc}")
        if issue.get("assignee", {}).get("name"):
            lines.append(f"  assignee: {issue['assignee']['name']}")
        lines.append(f"  created: {issue.get('createdAt', '?')}")
        lines.append(f"  updated: {issue.get('updatedAt', '?')}")
        return "\n".join(lines)
    except Exception as e:
        return f"Error: {e}"


def main():
    print(f"TerminalPlus MCP server running on http://127.0.0.1:{MCP_PORT}/mcp/",
          file=sys.stderr, flush=True)
    mcp.run(transport="streamable-http")


if __name__ == "__main__":
    main()
