"""Local design evidence. These candidates alone never justify deleting a public contract."""
import ast
from collections.abc import Iterator

from analysis.python.parser.protocol import CodeHealthIssue, SourceLocation


def design_candidates(tree: ast.Module) -> list[CodeHealthIssue]:
    classes = [node for node in tree.body if isinstance(node, ast.ClassDef)]
    models = {node.name: _fields(node) for node in classes if _direct_model(node)}
    records = {node.name: _fields(node) for node in classes if _plain_dataclass(node)}
    functions = {node.name for node in tree.body if isinstance(node, ast.FunctionDef)}
    issues: list[CodeHealthIssue] = []
    for node, call, target in _direct_returns(tree):
        if target in functions and _forwarder(node, call, target):
            issues.append(_candidate(
                node, 'maintainability/pass-through-wrapper',
                f'{node.name} only forwards its arguments to {target}',
                'Check callers before using the target directly. Keep a required signature or adapter.',
            ))
        if target in records and _copies_model(node, call, records[target], models):
            issues.append(_candidate(
                node, 'maintainability/mirrored-model',
                f'{node.name} copies all declared fields into {target} with identical annotations',
                'Reuse the validated model unless consumers need a distinct contract. For repr alone use Field(repr=False).',
            ))
    return issues


def _candidate(node: ast.FunctionDef, rule: str, message: str, guidance: str) -> CodeHealthIssue:
    return CodeHealthIssue(
        rule=rule, location=SourceLocation(node.lineno, node.col_offset + 1),
        severity='warning', symbol=node.name, message=message, guidance=guidance,
        evidence={'confidence': 'review-candidate'},
    )


def _fields(node: ast.ClassDef) -> dict[str, str]:
    return {field.target.id: ast.unparse(field.annotation) for field in node.body
            if isinstance(field, ast.AnnAssign) and isinstance(field.target, ast.Name)}


def _direct_model(node: ast.ClassDef) -> bool:
    # Inherited fields can change the contract even when the local annotations match.
    return len(node.bases) == 1 and ast.unparse(node.bases[0]) in ('BaseModel', 'pydantic.BaseModel')


def _plain_dataclass(node: ast.ClassDef) -> bool:
    names = (ast.unparse(d.func if isinstance(d, ast.Call) else d) for d in node.decorator_list)
    return not node.bases and any(name in ('dataclass', 'dataclasses.dataclass') for name in names)


def _direct_returns(tree: ast.Module) -> Iterator[tuple[ast.FunctionDef, ast.Call, str]]:
    for node in tree.body:
        if not isinstance(node, ast.FunctionDef) or node.decorator_list:
            continue
        if len(node.body) != 1 or not isinstance(node.body[0], ast.Return):
            continue
        call = node.body[0].value
        if isinstance(call, ast.Call) and isinstance(call.func, ast.Name):
            yield node, call, call.func.id


def _forwarder(node: ast.FunctionDef, call: ast.Call, target: str) -> bool:
    args = node.args
    if not node.name.startswith('_') or target == node.name or not args.args or call.keywords:
        return False
    if any((args.defaults, args.kwonlyargs, args.posonlyargs, args.vararg, args.kwarg)):
        return False
    return len(call.args) == len(args.args) and all(
        isinstance(value, ast.Name) and value.id == param.arg
        for value, param in zip(call.args, args.args, strict=True)
    )


def _copies_model(node: ast.FunctionDef, call: ast.Call, fields: dict[str, str],
                  models: dict[str, dict[str, str]]) -> bool:
    if len(fields) < 2 or len(node.args.args) != 1 or call.args:
        return False
    source = node.args.args[0]
    if not isinstance(source.annotation, ast.Name) or models.get(source.annotation.id) != fields:
        return False
    return {item.arg: ast.unparse(item.value) for item in call.keywords} == {
        name: f'{source.arg}.{name}' for name in fields
    }
