"""Runs ACP's real restricted tool executors against a workspace for the local-coder eval, without the OpenHands SDK.

Usage: python3 -I tools_bridge.py <acp_restricted_tools.py> <workspace-parent> <config.json>
Reads one JSON request per line on stdin ({"id", "tool", "args"}) and writes one JSON reply per line ({"id", "payload"} or
{"id", "error"}). The SDK and pydantic are stubbed exactly as in test/support/openhands_tools_behavior.py, so the tool code (path
policy, find-mismatch errors, append, the repeat-validation guard, plan coverage) is what ships; only pydantic's field validation
is not applied, and the eval's own schema check stands in for it.
"""
import importlib.util, json, sys, types
from types import SimpleNamespace

class _Base:
    pass

sdk = types.ModuleType("openhands.sdk")
for name in ("Action", "Observation", "ToolDefinition"):
    setattr(sdk, name, type(name, (_Base,), {}))
sdk.ImageContent = sdk.TextContent = _Base
tool = types.ModuleType("openhands.sdk.tool")
tool.ToolExecutor = type("ToolExecutor", (_Base,), {})
tool.register_tool = lambda *a, **k: None
pydantic = types.ModuleType("pydantic")
pydantic.Field = lambda default=None, **k: default
pydantic.field_validator = lambda *a, **k: (lambda function: function)
for module_name, module in (("openhands", types.ModuleType("openhands")), ("openhands.sdk", sdk), ("openhands.sdk.tool", tool), ("pydantic", pydantic)):
    sys.modules[module_name] = module

spec = importlib.util.spec_from_file_location("acp_restricted_tools", sys.argv[1])
tools = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tools)

config = json.load(open(sys.argv[3]))
cfg = tools._Config.from_state({"workspace": {"working_dir": sys.argv[2]}}, {
    "allowed_read_paths": config["allowedReadPaths"], "allowed_write_paths": config["allowedWritePaths"], "validation_commands": config["validationCommands"],
        **({"read_output_chars": config["readOutputChars"]} if config.get("readOutputChars") else {})})

executors = {
    "list_repository_tree": tools.ListRepositoryTreeExecutor(cfg),
    "search_repository": tools.SearchRepositoryExecutor(cfg),
    "read_repository_file": tools.ReadRepositoryFileExecutor(cfg),
    "apply_repository_patch": tools.ApplyRepositoryPatchExecutor(cfg),
    "inspect_git_diff": tools.InspectGitDiffExecutor(cfg),
    "run_profile_validation": tools.RunProfileValidationExecutor(cfg),
}
if hasattr(tools, "ReportBlockerExecutor"):
    executors["report_blocker"] = tools.ReportBlockerExecutor(cfg)

def action(tool_name, args):
    if tool_name == "list_repository_tree":
        return SimpleNamespace(path=args.get("path", "."), depth=args.get("depth", 2))
    if tool_name == "search_repository":
        return SimpleNamespace(query=args["query"], path_bounds=args.get("path_bounds"), result_limit=args.get("result_limit", 20))
    if tool_name == "read_repository_file":
        return SimpleNamespace(path=args["path"], start_line=args.get("start_line"), end_line=args.get("end_line"))
    if tool_name == "apply_repository_patch":
        replacements = args.get("replacements")
        return SimpleNamespace(path=args["path"], content=args.get("content"), append=args.get("append"),
                               replacements=None if replacements is None else [SimpleNamespace(find=r["find"], replacement=r["replacement"]) for r in replacements])
    if tool_name == "inspect_git_diff":
        return SimpleNamespace()
    if tool_name == "run_profile_validation":
        return SimpleNamespace(command_id=args["command_id"])
    if tool_name == "report_blocker":
        return SimpleNamespace(category=args["category"], summary=args["summary"], evidence_refs=args.get("evidence_refs", []))
    raise ValueError(f"unknown_tool:{tool_name}")

for line in sys.stdin:
    request = json.loads(line)
    try:
        executor = executors.get(request["tool"])
        if executor is None:
            raise ValueError(f"acp_tool_unknown: {request['tool']}")
        result = executor(action(request["tool"], request["args"]))
        reply = {"id": request["id"], "payload": result["payload"] if isinstance(result, dict) and "payload" in result else result}
    except Exception as exc:  # noqa: BLE001
        reply = {"id": request["id"], "error": str(exc)}
    sys.stdout.write(json.dumps(reply) + "\n")
    sys.stdout.flush()
