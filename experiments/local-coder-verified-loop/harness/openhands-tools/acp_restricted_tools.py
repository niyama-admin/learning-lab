"""ACP's only OpenHands source-mode repository tool module.

The agent receives immutable tool configuration at conversation creation. Every
action below accepts only bounded fields; it cannot select an executable,
arguments, workspace root, network target, or host path.
"""

from __future__ import annotations

import ast
import json
import re
import subprocess
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any, ClassVar, Literal

from pydantic import Field, field_validator

from openhands.sdk import Action, ImageContent, Observation, TextContent, ToolDefinition
from openhands.sdk.tool import ToolExecutor, register_tool


_PATH = re.compile(r"^(?!\.git(?:/|$))(?!/)(?!.*\\)(?!.*(?:^|/)\.{1,2}(?:/|$))[A-Za-z0-9._/@+-]+(?:/[A-Za-z0-9._@+-]+)*/?$")
_MAX_OUTPUT = 8_000
# A run may raise the size of what one read or search returns (read_output_chars, set for models with a large context); the observation
# ceiling sits above any such limit and only guards the tools that do not bound their own output.
_MAX_OBSERVATION = 64_000


def _redact_text(value: str) -> str:
    value = re.sub(r"\b(Bearer)\s+\S+", r"\1 [REDACTED]", value, flags=re.I)
    return re.sub(r"\b(api[_-]?key|token|password|secret)\s*([=:])\s*[^\s,;]+", r"\1\2[REDACTED]", value, flags=re.I)


def _redact(value: str) -> str:
    return _redact_text(value)[:_MAX_OUTPUT]


# A failed validation used to return the FIRST 8,000 characters of its output. A 105-test TAP run puts about 25 passing tests in that
# window, so a failing test further down was cut off and the coder was told "failed" without seeing which test or why (an earlier run and an earlier run ended
# with failing tests of their own that they never saw). The failures now come first, then the end of the output.
_FAILURE_LINE = re.compile(r"^\s*(?:not ok\b|✖|FAIL\b|--- FAIL|FAILED|panic:|Error:|AssertionError|TypeError|ReferenceError|SyntaxError|.*\berror TS\d+|\S+\(\d+,\d+\): error|\s*expected\b|\s*actual\b)")


def _failure_focused(output: str, limit: int = _MAX_OUTPUT) -> str:
    text = _redact_text(output)
    if len(text) <= limit:
        return text
    lines = text.splitlines()
    keep: set[int] = set()
    for index, line in enumerate(lines):
        if _FAILURE_LINE.match(line):
            keep.update(range(max(0, index - 1), min(len(lines), index + 14)))
    if not keep:
        return text[:limit // 2] + "\n...\n" + text[-limit // 2:]
    focus: list[str] = []
    used = 0
    previous = -2
    for index in sorted(keep):
        piece = lines[index][:240]
        if used + len(piece) + 1 > int(limit * 0.62):
            break
        focus.append(("...\n" if index != previous + 1 and focus else "") + piece)
        used += len(piece) + 1
        previous = index
    tail_budget = limit - used - 120
    tail = text[-tail_budget:] if tail_budget > 200 else ""
    return "FAILURES (the failing tests and errors in this output, then its end):\n" + "\n".join(focus) + ("\n...\nEND OF OUTPUT:\n" + tail if tail else "")


class AcpObservation(Observation):
    payload: dict[str, Any] = Field(default_factory=dict)

    @property
    def to_llm_content(self) -> Sequence[TextContent | ImageContent]:
        return [TextContent(text=json.dumps(self.payload, sort_keys=True)[:_MAX_OBSERVATION])]


def _result(payload: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Return the wire mapping expected by the pinned agent-server SDK."""
    return {"payload": payload}


class _Config:
    def __init__(self, root: Path, read: list[str], write: list[str], commands: dict[str, dict[str, Any]], read_chars: int = _MAX_OUTPUT):
        self.read_chars = read_chars
        self.root = root.resolve()
        self.read = read
        self.write = write
        self.commands = commands

    @classmethod
    def from_state(cls, state: Any, params: dict[str, Any]) -> "_Config":
        workspace = state.get("workspace") if isinstance(state, Mapping) else getattr(state, "workspace", None)
        working_dir = workspace.get("working_dir") if isinstance(workspace, Mapping) else getattr(workspace, "working_dir", None)
        if not isinstance(working_dir, str) or not working_dir.startswith("/"):
            raise ValueError("acp_tool_configuration_invalid")
        root = Path(working_dir).resolve()
        project_root = root / "project"
        if project_root.is_dir():
            root = project_root
        read = params.get("allowed_read_paths", [])
        write = params.get("allowed_write_paths", [])
        commands = params.get("validation_commands", [])
        if not all(isinstance(item, str) and _PATH.fullmatch(item) for item in [*read, *write]):
            raise ValueError("acp_tool_configuration_invalid")
        by_id: dict[str, dict[str, Any]] = {}
        for command in commands:
            if not isinstance(command, dict) or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", command.get("id", "")):
                raise ValueError("acp_tool_configuration_invalid")
            if command["id"] in by_id or not isinstance(command.get("executable"), str) or not isinstance(command.get("arguments"), list):
                raise ValueError("acp_tool_configuration_invalid")
            if not all(isinstance(argument, str) for argument in command["arguments"]):
                raise ValueError("acp_tool_configuration_invalid")
            by_id[command["id"]] = command
        read_chars = params.get("read_output_chars", _MAX_OUTPUT)
        if not isinstance(read_chars, int) or isinstance(read_chars, bool) or not _MAX_OUTPUT <= read_chars <= 48_000:
            raise ValueError("acp_tool_configuration_invalid")
        return cls(root, read, write, by_id, read_chars)

    def path(self, value: str, bounds: list[str], must_exist: bool = True, directory: bool = False) -> Path:
        if not isinstance(value, str) or not _PATH.fullmatch(value) or not any(value == item or (item.endswith("/") and value.startswith(item)) for item in bounds):
            shown = ", ".join(bounds[:12]) + (" and others" if len(bounds) > 12 else "")
            raise ValueError(f"acp_tool_path_forbidden: use a plain repository-relative path (no leading slash) inside the allowed paths: {shown}")
        candidate = self.root / value
        if must_exist or directory:
            try:
                target = candidate.resolve(strict=True)
            except FileNotFoundError:
                raise ValueError("acp_tool_path_not_found") from None
        else:
            # A file to create may sit in directories that do not exist yet: resolve the deepest existing ancestor
            # (following any symlink) and append the remaining, already validated, plain names.
            ancestor = candidate
            while not ancestor.exists():
                ancestor = ancestor.parent
            resolved = ancestor.resolve(strict=True)
            if resolved != self.root and self.root not in resolved.parents:
                raise ValueError("acp_tool_path_forbidden")
            target = resolved / candidate.relative_to(ancestor)
        if target == self.root and not directory:
            raise ValueError("acp_tool_path_forbidden")
        if target != self.root and self.root not in target.parents:
            raise ValueError("acp_tool_path_forbidden")
        if directory and not target.is_dir():
            raise ValueError("acp_tool_path_forbidden")
        if must_exist and not directory and not target.is_file():
            raise ValueError("acp_tool_path_forbidden")
        return target


class _Executor(ToolExecutor):
    def __init__(self, config: _Config):
        self.config = config


class ListRepositoryTreeAction(Action):
    path: str = "."
    depth: int = Field(default=2, ge=0, le=4)


class ListRepositoryTreeExecutor(_Executor):
    def __call__(self, action: ListRepositoryTreeAction, conversation=None) -> dict[str, dict[str, Any]]:  # noqa: ARG002
        directory = self.config.root if action.path == "." else self.config.path(action.path, self.config.read, directory=True)
        entries = [{"path": str(item.relative_to(self.config.root)).replace("\\", "/"), "type": "directory" if item.is_dir() else "file"}
                   for item in sorted(directory.iterdir()) if item.name != ".git"]
        return _result({"entries": entries[:100], "truncated": len(entries) > 100})


# A model that is handed a long file one 8,000-character page at a time pages through all of it, again after every edit (an earlier run read a
# 1,539-line App.tsx 68 times in 120 turns). The first read of a long file therefore carries an outline of where things are, so the
# next read can go straight to the lines that matter.
_OUTLINE_MIN_LINES = 400
_OUTLINE_BUDGET = 2_800
_OUTLINE_KEYWORDS = re.compile(
    r"^(?:(?:export|default|async|declare|pub|public|private|static|abstract)\s+)*"
    r"(?:function\b|class\b|interface\b|enum\b|type\s+\w+\s*(?:<[^>]*>)?\s*=|struct\b|func\b|def\b|fn\b|impl\b|trait\b|"
    r"resource\s+\"|variable\s+\"|output\s+\"|module\s+\"|data\s+\"|locals\b|#{1,3}\s+\S)")
_OUTLINE_VALUE = re.compile(
    r"^(?:export\s+)?(?:const|let|var)\s+(?:[A-Z][\w$]*|[\w$]+\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>|function\b|use[A-Z][\w$]*\())")


def _outline(lines: list[str]) -> list[str]:
    """Declarations at the top level or one level in (where a component's own functions sit), as 'L123: signature', within a budget."""
    top: list[tuple[int, str]] = []
    nested: list[tuple[int, str]] = []
    for number, line in enumerate(lines, 1):
        stripped = line.strip()
        if not stripped:
            continue
        if not line[0].isspace():
            depth = 0
        elif line.startswith("\t") and not line.startswith("\t\t") or (line.startswith(" ") and len(line) - len(line.lstrip(" ")) <= 2 and not line.startswith("\t")):
            depth = 1
        else:
            continue
        if _OUTLINE_KEYWORDS.match(stripped) or _OUTLINE_VALUE.match(stripped):
            (top if depth == 0 else nested).append((number, f"L{number}: {stripped[:90]}"))
    chosen: list[tuple[int, str]] = []
    used = 0
    for group in (top, nested):
        for number, text in group:
            if used + len(text) + 6 > _OUTLINE_BUDGET:
                break
            chosen.append((number, text))
            used += len(text) + 6
    chosen.sort()
    outline = [text for _, text in chosen]
    omitted = len(top) + len(nested) - len(chosen)
    if omitted > 0:
        outline.append(f"({omitted} more declarations not listed; search_repository finds a line by its text)")
    return outline


# Where things are in a source file, as a developer would find them: the declarations (functions, components, types, classes) and the
# top-level construct each line sits in. Used to label search hits with the function they are in, and to read one declaration by name.
_DECLARATION = re.compile(
    r"^(?:(?:export|default|async|declare)\s+)*(?:function\*?\s*[\w$]*\s*[(<]|class\s+[\w$]+|interface\s+[\w$]+|enum\s+[\w$]+|func\s|def\s+[\w$]+|"
    r"const\s+[A-Z][\w$]*\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|function\b|[\w$]+\s*=>|React\.|memo\(|forwardRef\()|"
    r"const\s+[\w$]+\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>|function\b))")
_DECLARED_NAME = re.compile(r"(?:function\*?|class|interface|enum|def|const|let|var|type)\s+([\w$]+)|^func\s+(?:\([^)]*\)\s*)?([\w$]+)")
_NOT_A_TOP_LEVEL_START = re.compile(r"[})\]]|//|/\*|\*")


def _structure(lines: list[str]) -> tuple[list[int], list[dict[str, Any]]]:
    """tops[n] is the line where the top-level construct containing line n starts; declarations are those at depth 0 or one level in."""
    tops = [0] * (len(lines) + 1)
    declarations: list[dict[str, Any]] = []
    current = 0
    for number, line in enumerate(lines, 1):
        if line.strip() and not line[0].isspace() and not _NOT_A_TOP_LEVEL_START.match(line):
            current = number
        tops[number] = current
        stripped = line.strip()
        if not stripped:
            continue
        indent = len(line) - len(line.lstrip(" \t"))
        if indent == 0:
            nested = False
        elif (line.startswith("\t") and not line.startswith("\t\t")) or (line.startswith(" ") and indent <= 2):
            nested = True
        else:
            continue
        if _DECLARATION.match(stripped):
            declarations.append({"line": number, "nested": nested, "top": current, "indent": indent, "text": re.sub(r"\s*\{\s*$", "", stripped)[:80]})
    return tops, declarations


def _inside(declarations: list[dict[str, Any]], tops: list[int], line: int) -> str | None:
    """The declaration a line is inside, only while that declaration's top-level construct is still open."""
    for steps, candidate in enumerate(reversed(declarations)):
        if steps >= 80:
            break
        if candidate["line"] >= line:
            continue
        if (candidate["top"] == tops[line]) if candidate["nested"] else (candidate["line"] == tops[line]):
            return candidate["text"]
    return None


def _declared_name(text: str) -> str | None:
    match = _DECLARED_NAME.search(text)
    return (match.group(1) or match.group(2)) if match else None


def _extent(lines: list[str], declaration: dict[str, Any]) -> tuple[int, int]:
    """First and last line of a declaration: to the closing brace at its own indentation, or the line before the next sibling."""
    start, indent, end = declaration["line"], declaration["indent"], declaration["line"]
    for number in range(start + 1, len(lines) + 1):
        text = lines[number - 1]
        if not text.strip():
            continue
        if len(text) - len(text.lstrip(" \t")) <= indent:
            opener = text.lstrip()[:1]
            if opener == "}":
                end = number
                break
            if opener in (")", "]"):
                end = number
                continue
            break
        end = number
    return start, end


class ReadRepositoryFileAction(Action):
    path: str
    start_line: int | None = Field(default=None, ge=1)
    end_line: int | None = Field(default=None, ge=1)
    # Read one whole function, component, class or type by its name instead of paging through the file for it.
    symbol: str | None = Field(default=None, min_length=1, max_length=120, description="Name of one function, component, class or type to read whole instead of a line range. Do not combine with start_line or end_line.")


_WRITES = {"generation": 0}  # bumped by every patch, so a read after an edit is never mistaken for a repeat


class ReadRepositoryFileExecutor(_Executor):
    def __init__(self, config: _Config):
        super().__init__(config)
        self._seen: set[tuple[str, int | None, int | None, str | None, int]] = set()

    def __call__(self, action: ReadRepositoryFileAction, conversation=None) -> dict[str, dict[str, Any]]:  # noqa: ARG002
        target = self.config.path(action.path, self.config.read, must_exist=False)
        # The same range of an unchanged file is already in the conversation; repeating it only fills the request cap.
        key = (action.path, action.start_line, action.end_line, getattr(action, "symbol", None), _WRITES["generation"])
        if key in self._seen and target.is_file():
            return _result({"path": action.path, "repeated": True, "note": "You already read exactly this range and the file has not changed since; use that earlier result, or read a different line range."})
        self._seen.add(key)
        if not target.is_file():
            return _result({"path": action.path, "exists": False})
        content = target.read_text(encoding="utf-8")
        lines = content.splitlines()
        if getattr(action, "symbol", None):
            if action.start_line or action.end_line:
                raise ValueError("acp_tool_read_symbol_excludes_range: send either symbol or start_line and end_line, not both")
            return _read_symbol(self, action.path, action.symbol, lines)
        start = (action.start_line or 1) - 1
        end = action.end_line or min(len(lines), start + 400)
        if end < start or end - start > 400:
            raise ValueError("acp_tool_line_range_invalid")
        # Output is cut at a line boundary within the character budget and says exactly where it stopped, so the agent
        # continues from nextStartLine instead of re-reading the top of a large file.
        chunk: list[str] = []
        size = 0
        for line in lines[start:end]:
            if chunk and size + len(line) + 1 > self.config.read_chars:
                break
            chunk.append(line[:self.config.read_chars])
            size += len(line) + 1
        last = start + len(chunk)
        payload: dict[str, Any] = {"path": action.path, "startLine": start + 1, "endLine": last, "totalLines": len(lines), "content": "\n".join(chunk)}
        if len(lines) > _OUTLINE_MIN_LINES and start == 0:
            outline = _outline(lines)
            if outline:
                payload["outline"] = outline
                payload["hint"] = "Long file: use the outline to find the lines you need and read only that range (up to 400 lines); do not page through the whole file."
        # The whole result is cut at _MAX_OUTPUT when it is shown to the model, and JSON escaping makes it longer than the text, so drop
        # trailing lines until it fits whole; nextStartLine then says where to continue.
        while chunk and len(json.dumps({"payload": payload}, sort_keys=True)) > self.config.read_chars - 120:
            chunk.pop()
            last = start + len(chunk)
            payload.update({"endLine": last, "content": "\n".join(chunk)})
        if last < min(end, len(lines)) or (action.end_line is None and last < len(lines)):
            payload["nextStartLine"] = last + 1
        return _result(payload)


def _read_symbol(self, path: str, name: str, lines: list[str]) -> dict[str, dict[str, Any]]:
    tops, declarations = _structure(lines)
    exact = [d for d in declarations if _declared_name(d["text"]) == name]
    loose = [d for d in declarations if name in d["text"]] if not exact else []
    found = exact or loose
    if not found:
        wanted = name.lower()
        # Close names either way round: the declaration contains what was asked for, or what was asked for contains the declared name.
        similar = [f"L{d['line']}: {d['text']}" for d in declarations
                   if wanted in d["text"].lower() or ((_declared_name(d["text"]) or "").lower() and (_declared_name(d["text"]) or "").lower() in wanted)][:8]
        near = (" Declarations that contain it: " + " | ".join(similar)) if similar else " Read the file's outline (an unranged read of a long file) to see its declarations."
        raise ValueError(f"acp_tool_symbol_not_found: no function, component, class or type named {name} in {path}.{near}")
    chosen = found[0]
    first, last = _extent(lines, chosen)
    end = min(last, first + 399)
    chunk: list[str] = []
    size = 0
    for line in lines[first - 1:end]:
        if chunk and size + len(line) + 1 > self.config.read_chars:
            break
        chunk.append(line[:self.config.read_chars])
        size += len(line) + 1
    payload: dict[str, Any] = {"path": path, "symbol": name, "declaration": chosen["text"], "startLine": first, "endLine": first + len(chunk) - 1, "totalLines": len(lines), "content": "\n".join(chunk)}
    while chunk and len(json.dumps({"payload": payload}, sort_keys=True)) > self.config.read_chars - 200:
        chunk.pop()
        payload.update({"endLine": first + len(chunk) - 1, "content": "\n".join(chunk)})
    if payload["endLine"] < last:
        payload["nextStartLine"] = payload["endLine"] + 1
    others = [f"L{d['line']}: {d['text']}" for d in found[1:5]]
    if others:
        payload["alsoMatches"] = others
    return _result(payload)



class SearchRepositoryAction(Action):
    query: str = Field(min_length=1, max_length=200)
    path_bounds: list[str] | None = None
    result_limit: int = Field(default=20, ge=1, le=100)
    # Lines of the file to show around each hit, so one search can replace a search and a read.
    context_lines: int = Field(default=0, ge=0, le=40, description="Lines of the file to show above and below each hit (0 to 40), so one search can replace a search and a read. Fewer hits are shown when the context is large.")


class SearchRepositoryExecutor(_Executor):
    def __call__(self, action: SearchRepositoryAction, conversation=None) -> dict[str, dict[str, Any]]:  # noqa: ARG002
        bounds = action.path_bounds or self.config.read
        # A search path may be any directory or file inside the read bounds, not only the bound strings themselves.
        inside = lambda bound: isinstance(bound, str) and _PATH.fullmatch(bound) and any(bound == item or bound.rstrip("/") == item.rstrip("/") or (item.endswith("/") and bound.startswith(item)) for item in self.config.read)
        if not bounds or not all(inside(bound) for bound in bounds):
            shown = ", ".join(self.config.read[:12])
            raise ValueError(f"acp_tool_path_forbidden: search only inside the readable paths (plain repository-relative, no leading slash): {shown}")
        result = subprocess.run(["git", "grep", "-n", "--", action.query, *bounds], cwd=self.config.root, shell=False, check=False, capture_output=True, text=True, timeout=30)
        lines = _redact(f"{result.stdout}{result.stderr}").splitlines()
        context = getattr(action, "context_lines", 0) or 0
        files: dict[str, tuple[list[str], list[int], list[dict[str, Any]]] | None] = {}

        def describe(entry: str) -> str:
            # "path:line:text" from git grep becomes "path:line (in function X): text", with the lines around it when asked for.
            parts = entry.split(":", 2)
            if len(parts) != 3 or not parts[1].isdigit():
                return entry
            path, number, text = parts[0], int(parts[1]), parts[2]
            if path not in files:
                try:
                    source = (self.config.root / path).read_text(encoding="utf-8").splitlines()
                    files[path] = (source, *_structure(source))
                except (OSError, UnicodeDecodeError):
                    files[path] = None
            known = files[path]
            if known is None:
                return entry
            source, tops, declarations = known
            where = _inside(declarations, tops, number) if number < len(tops) else None
            head = f"{path}:{number}{f' (in {where[:70]})' if where else ''}: {text.strip()[:200]}"
            if not context:
                return head
            low, high = max(1, number - context), min(len(source), number + context)
            around = [f"    {n}| {source[n - 1][:160]}" for n in range(low, high + 1) if n != number]
            return "\n".join([head, *around])

        described = [describe(entry) for entry in lines[:action.result_limit]]
        shown = len(described)
        # The whole result is cut at _MAX_OUTPUT when it is shown to the model: drop trailing hits until it fits whole.
        while described and len(json.dumps({"payload": {"matches": described, "truncated": True}}, sort_keys=True)) > self.config.read_chars - 200:
            described.pop()
        return _result({"matches": described, "truncated": len(lines) > len(described), **({"omitted": len(lines) - len(described)} if len(lines) > len(described) else {})})


# --- whitespace-safe edits ---
# Local models often indent blank lines, and exact find/replace cannot target
# whitespace-only lines reliably, so diff-check fails on text they cannot fix.
# Like an editor's trim-on-save, strip trailing spaces and tabs from the text the
# agent writes into code files only. Markdown and plain text keep their exact
# whitespace (a trailing double space is meaningful there), existing lines the
# agent does not write are untouched, and validation still runs afterwards.
_TRIM_SUFFIXES = frozenset({".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".go", ".py", ".json", ".css", ".scss", ".html", ".yml", ".yaml", ".sql", ".sh"})


def _trim_written_whitespace(path: str, text: str) -> str:
    if Path(path).suffix.lower() not in _TRIM_SUFFIXES:
        return text
    return re.sub(r"[ \t]+$", "", text, flags=re.MULTILINE)
# --- end whitespace-safe edits ---


class RepositoryReplacement(Action):
    find: str = Field(min_length=1, max_length=64_000, description="Exact unique text copied from the authorized file.")
    replacement: str = Field(max_length=64_000, description="The text that replaces find exactly once.")
    # The SDK may attach this advisory classification to a nested tool-call
    # object. It is not ACP policy input and is deliberately ignored here.
    security_risk: str | None = Field(default=None, min_length=1, max_length=32, exclude=True)


class ApplyRepositoryPatchAction(Action):
    path: str
    replacements: list[RepositoryReplacement] | None = Field(default=None, min_length=1, max_length=8, description="Use this for an existing file: one to eight {find, replacement} objects. Never send an empty list or a unified diff.")
    content: str | None = Field(default=None, min_length=1, max_length=64_000, description="Use this only to create an authorized file, with its complete file contents. Do not combine with replacements.")
    append: str | None = Field(default=None, min_length=1, max_length=32_000, description="Use this to add text to the END of an existing authorized file (for example a new test case after the last one) when no find text is needed. Do not combine with replacements or content.")

    @field_validator("replacements", mode="before")
    @classmethod
    def _coerce_stringified_replacements(cls, value: Any) -> Any:
        # The local coding model sometimes sends the list as a string (JSON, or a Python-style repr with single quotes).
        # Accept only a string that parses, as a literal and never as code, to a list; anything else fails validation as before.
        if not isinstance(value, str) or len(value) > 1_100_000:
            return value
        text = value.strip()
        # strict=False accepts raw newlines and tabs inside JSON strings, which a local model often leaves unescaped in code.
        for parse in (lambda candidate: json.loads(candidate, strict=False), ast.literal_eval):
            try:
                parsed = parse(text)
            except (ValueError, SyntaxError, MemoryError, RecursionError):
                continue
            return parsed if isinstance(parsed, list) else value
        return value


def _validation_stale(config) -> str:
    # Every edit makes earlier validation results stale; an earlier run's agent validated before editing and never again.
    commands = ", ".join(sorted(config.commands))
    return f"Validation is now stale: after your last edit, run run_profile_validation for each of {commands} before you finish."


def _shown(text: str) -> str:
    # Non-ASCII characters are named by code point: a model that retypes "–" (U+2013) as "-" cannot see the difference.
    return "".join(ch if ord(ch) < 128 else f"{ch}(U+{ord(ch):04X})" for ch in text)


def _find_mismatch(content: str, find: str, index: int, path: str) -> str:
    """Why replacement `index`'s find text did not match exactly once, written so the model can correct that call (an earlier run's
    coder resent near-identical edits after a bare acp_tool_patch_invalid)."""
    count = content.count(find)
    if count > 1:
        return f"acp_tool_patch_find_ambiguous: replacement {index} find text occurs {count} times in {path}; include more surrounding lines so it matches exactly once"
    low, high = 0, len(find)
    while low < high:  # the longest prefix of find present in the file; a present prefix's own prefixes are present too
        middle = (low + high + 1) // 2
        if find[:middle] in content:
            low = middle
        else:
            high = middle - 1
    if low == 0:
        return f"acp_tool_patch_find_not_found: replacement {index} find text is not in {path}; read the file again and copy find exactly"
    at = content.find(find[:low]) + low
    line = content.count("\n", 0, at) + 1
    wrote, actual = find[low:low + 24], content[at:at + 24]
    return (f"acp_tool_patch_find_not_found: replacement {index} find text matches {path} up to line {line}, then your find has "
            f"{_shown(wrote)!r} where the file has {_shown(actual)!r}; copy find exactly from read_repository_file and resend")


class ApplyRepositoryPatchExecutor(_Executor):
    def __call__(self, action: ApplyRepositoryPatchAction, conversation=None) -> dict[str, dict[str, Any]]:  # noqa: ARG002
        modes = [name for name, value in (("replacements", action.replacements), ("content", action.content), ("append", getattr(action, "append", None))) if value is not None]
        if len(modes) != 1:
            raise ValueError("acp_tool_patch_invalid: send exactly one of replacements (to change an existing file), append (to add text at the end of an existing file) or content (to create a new file)")
        target = self.config.path(action.path, self.config.write, must_exist=action.content is None)
        if modes[0] == "append":
            # A new test case needs no anchor: appending cannot miss, which a find on text read long ago often did .
            existing = target.read_text(encoding="utf-8")
            addition = _trim_written_whitespace(action.path, action.append)
            _WRITES["generation"] += 1
            target.write_text(existing + ("" if existing.endswith("\n") or not existing else "\n") + addition + ("" if addition.endswith("\n") else "\n"), encoding="utf-8")
            return _result({"path": action.path, "appended": True, "nextStep": _validation_stale(self.config)})
        if action.content is not None:
            # Creating a file must not overwrite one: a local model rewrote an existing Go file from memory and broke the build.
            if target.exists():
                raise ValueError("acp_tool_file_exists: this file already exists; change it with replacements (find and replacement), do not recreate it")
            _WRITES["generation"] += 1
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(_trim_written_whitespace(action.path, action.content), encoding="utf-8")
            return _result({"path": action.path, "created": True, "nextStep": _validation_stale(self.config)})
        content = target.read_text(encoding="utf-8")
        for index, replacement in enumerate(action.replacements, start=1):
            find, replacement_value = replacement.find, _trim_written_whitespace(action.path, replacement.replacement)
            if not find:
                raise ValueError(f"acp_tool_patch_find_empty: replacement {index} has an empty find")
            if content.count(find) != 1:
                # Replacements apply in order, so a later find is checked against the text the earlier ones produced.
                raise ValueError(_find_mismatch(content, find, index, action.path))
            content = content.replace(find, replacement_value, 1)
        _WRITES["generation"] += 1
        target.write_text(content, encoding="utf-8")
        return _result({"path": action.path, "applied": len(action.replacements), "nextStep": _validation_stale(self.config)})


_TEST_PATH = re.compile(r"(?:^|/)(?:test|tests|eval|evals)(?:/|$)|\.(?:test|spec|eval)\.[^/]+$|_test\.go$", re.IGNORECASE)


_PLACEHOLDER = re.compile(r"\b(?:mock(?:ed)?|placeholder|stubbed?|for demonstration|for now|for testing purposes|in a real implementation|would typically|hard-?coded|sample data|todo|fixme)\b", re.IGNORECASE)


def _placeholder_lines(config) -> list[str]:
    """Added lines of non-test files that read like a stub (an earlier run: "for demonstration"; an earlier run: "mock list for testing purposes")."""
    result = subprocess.run(["git", "diff", "-U0", "--", *config.write], cwd=config.root, shell=False, check=False, capture_output=True, text=True, timeout=30)
    found: list[str] = []
    path = None
    for line in result.stdout.splitlines():
        if line.startswith("+++ b/"):
            path = line[6:]
        elif path and line.startswith("+") and not line.startswith("+++") and not _TEST_PATH.search(path) and _PLACEHOLDER.search(line):
            found.append(f"{path}: {line[1:].strip()[:110]}")
    return found


def _plan_coverage(config) -> dict[str, Any] | None:
    """What the plan still needs, shown while the agent can act on it: ACP refuses a candidate that leaves an owned file
    unchanged or changes no test (an earlier run's coder passed validation with an unused import and no test)."""
    result = subprocess.run(["git", "status", "--porcelain", "--untracked-files=all", "--", *config.write], cwd=config.root, shell=False, check=False, capture_output=True, text=True, timeout=30)
    changed = {line[3:].strip().split(" -> ")[-1] for line in result.stdout.splitlines() if len(line) > 3}
    unchanged = [path for path in config.write if not path.endswith("/") and path not in changed]
    test_changed = any(_TEST_PATH.search(path) for path in changed)
    placeholders = _placeholder_lines(config)
    if not unchanged and test_changed and not placeholders:
        return None
    gaps = ([f"not yet changed: {', '.join(unchanged)}"] if unchanged else []) + ([] if test_changed else ["no test file changed yet"]) \
        + ([f"placeholder code added ({'; '.join(placeholders[:3])}); write the real implementation"] if placeholders else [])
    return {"unchangedPlannedFiles": unchanged, "testChanged": test_changed, "placeholders": placeholders[:5],
            "nextStep": f"ACP will not deliver this candidate yet ({'; '.join(gaps)}). Make each planned change and add or extend a test, then validate again."}


class InspectGitDiffAction(Action):
    pass


class InspectGitDiffExecutor(_Executor):
    def __call__(self, action: InspectGitDiffAction, conversation=None) -> dict[str, dict[str, Any]]:  # noqa: ARG002
        result = subprocess.run(["git", "diff", "--", *self.config.write], cwd=self.config.root, shell=False, check=False, capture_output=True, text=True, timeout=30)
        coverage = _plan_coverage(self.config)
        return _result({"diff": _redact(f"{result.stdout}{result.stderr}"), **({"planCoverage": coverage} if coverage else {})})


class RunProfileValidationAction(Action):
    command_id: str


_VALIDATED = {}  # command id -> (write generation, result) of its last run


class RunProfileValidationExecutor(_Executor):
    def __call__(self, action: RunProfileValidationAction, conversation=None) -> dict[str, dict[str, Any]]:  # noqa: ARG002
        command = self.config.commands.get(action.command_id)
        if command is None:
            raise ValueError(f"acp_tool_validation_command_unknown: command_id must be exactly one of: {', '.join(sorted(self.config.commands))}")
        last = _VALIDATED.get(action.command_id)
        if last is not None and last[0] == _WRITES["generation"]:
            # Nothing was edited since this command last ran, so running it again only repeats its answer (an earlier run: six identical rounds
            # while the planned test stayed untouched, until the conversation outgrew the request cap).
            coverage = _plan_coverage(self.config)
            return _result({"commandId": action.command_id, "status": last[1], "unchangedSinceLastRun": True,
                            "nextStep": "You have not edited any file since this command last ran, so running it again changes nothing. "
                            + (coverage["nextStep"] if coverage else "Everything it checks was already reported; stop if the plan is covered."),
                            **({"planCoverage": coverage} if coverage else {})})
        cwd = (self.config.root / command.get("workingDirectory", ".")).resolve(strict=True)
        if cwd != self.config.root and self.config.root not in cwd.parents:
            raise ValueError("acp_tool_validation_workdir_forbidden")
        timeout = command.get("timeoutSeconds", 60)
        if not isinstance(timeout, int) or timeout < 1 or timeout > 1800:
            raise ValueError("acp_tool_validation_timeout_invalid")
        # Record new files as intent-to-add (index only, no content) so diff-based
        # validation such as `git diff --check` sees the whole candidate.
        subprocess.run(["git", "add", "--intent-to-add", "--all"], cwd=self.config.root, shell=False, check=False, capture_output=True, text=True, timeout=30)
        result = subprocess.run([command["executable"], *command["arguments"]], cwd=cwd, shell=False, check=False, capture_output=True, text=True, timeout=timeout)
        _VALIDATED[action.command_id] = (_WRITES["generation"], "passed" if result.returncode == 0 else "failed")
        coverage = _plan_coverage(self.config) if result.returncode == 0 else None
        return _result({"commandId": action.command_id, "status": "passed" if result.returncode == 0 else "failed", "diagnostics": (_redact(f"{result.stdout}{result.stderr}") if result.returncode == 0 else _failure_focused(f"{result.stdout}{result.stderr}")), **({"planCoverage": coverage} if coverage else {})})


class ReportBlockerAction(Action):
    category: str = Field(min_length=1, max_length=80)
    summary: str = Field(min_length=1, max_length=500)
    evidence_refs: list[str] = Field(default_factory=list, max_length=20)


class ReportBlockerExecutor(_Executor):
    def __call__(self, action: ReportBlockerAction, conversation=None) -> dict[str, dict[str, Any]]:  # noqa: ARG002
        return _result({"category": action.category, "summary": _redact(action.summary), "evidenceRefs": action.evidence_refs})


class _AcpToolDefinition(ToolDefinition):
    action_cls: ClassVar[type[Action]]
    executor_cls: ClassVar[type[_Executor]]
    description_text: ClassVar[str]

    @classmethod
    def create(cls, conv_state, **params):
        return [cls(description=cls.description_text, action_type=cls.action_cls, observation_type=AcpObservation, executor=cls.executor_cls(_Config.from_state(conv_state, params)))]


class ListRepositoryTreeTool(_AcpToolDefinition):
    action_cls = ListRepositoryTreeAction
    executor_cls = ListRepositoryTreeExecutor
    description_text = "List an authorized repository tree."


class ReadRepositoryFileTool(_AcpToolDefinition):
    action_cls = ReadRepositoryFileAction
    executor_cls = ReadRepositoryFileExecutor
    description_text = "Read an authorized repository file."


class SearchRepositoryTool(_AcpToolDefinition):
    action_cls = SearchRepositoryAction
    executor_cls = SearchRepositoryExecutor
    description_text = "Search authorized repository paths."


class ApplyRepositoryPatchTool(_AcpToolDefinition):
    action_cls = ApplyRepositoryPatchAction
    executor_cls = ApplyRepositoryPatchExecutor
    description_text = "Edit one authorized file. For an existing file send path plus replacements: [{find: exact text read from that file, replacement: new text}]. For a new authorized file send path plus complete content. Send exactly one mode; never send a unified diff, patch field, or empty replacements."


class InspectGitDiffTool(_AcpToolDefinition):
    action_cls = InspectGitDiffAction
    executor_cls = InspectGitDiffExecutor
    description_text = "Inspect the authorized git diff."


class RunProfileValidationTool(_AcpToolDefinition):
    action_cls = RunProfileValidationAction
    executor_cls = RunProfileValidationExecutor
    description_text = "Run an immutable profile validation command by ID."


class ReportBlockerTool(_AcpToolDefinition):
    action_cls = ReportBlockerAction
    executor_cls = ReportBlockerExecutor
    description_text = "Report a bounded execution blocker."

register_tool("list_repository_tree", ListRepositoryTreeTool)
register_tool("read_repository_file", ReadRepositoryFileTool)
register_tool("search_repository", SearchRepositoryTool)
register_tool("apply_repository_patch", ApplyRepositoryPatchTool)
register_tool("inspect_git_diff", InspectGitDiffTool)
register_tool("run_profile_validation", RunProfileValidationTool)
register_tool("report_blocker", ReportBlockerTool)
