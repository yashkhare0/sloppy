"""Local design evidence. These candidates alone never justify deleting a public contract."""
import ast
from collections.abc import Iterator

from analysis.python.parser.protocol import CodeHealthIssue, SourceLocation


def design_candidates(tree: ast.Module) -> list[CodeHealthIssue]:
    classes = [node for node in tree.body if isinstance(node, ast.ClassDef)]
    models = {node.name: _fields(node) for node in classes if _direct_model(node)}
    records = {node.name: _record_fields(node) for node in classes if not node.bases} if models else {}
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
                'Validate once and return the Pydantic model directly unless consumers need a distinct contract. For repr alone use Field(repr=False).',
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


def _record_fields(node: ast.ClassDef) -> dict[str, str]:
    methods = {item.name: item for item in node.body if isinstance(item, ast.FunctionDef)}
    if methods.keys() & {'__new__', '__setattr__', '__post_init__'}:
        return {}
    names = (ast.unparse(d.func if isinstance(d, ast.Call) else d) for d in node.decorator_list)
    if tuple(names) in (('dataclass',), ('dataclasses.dataclass',)):
        return {} if '__init__' in methods else _fields(node)
    if node.decorator_list:
        return {}
    return _assigned_fields(methods['__init__']) if '__init__' in methods else {}


def _statements(node: ast.FunctionDef) -> list[ast.stmt]:
    return node.body[1:] if ast.get_docstring(node, clean=False) is not None else node.body


def _assigned_fields(init: ast.FunctionDef) -> dict[str, str]:
    args = init.args
    if any((init.decorator_list, args.vararg, args.kwarg, args.posonlyargs)) or not args.args:
        return {}
    params = [*args.args[1:], *args.kwonlyargs]
    body = _statements(init)
    if len(body) != len(params):
        return {}
    receiver = args.args[0].arg
    fields: dict[str, str] = {}
    for stmt, param in zip(body, params, strict=True):
        name = param.arg
        if not param.annotation or ast.unparse(stmt) not in (f'{receiver}.{name} = {name}', f'{receiver}._{name} = {name}'):
            return {}
        fields[name] = ast.unparse(param.annotation)
    return fields


def _direct_returns(tree: ast.Module) -> Iterator[tuple[ast.FunctionDef, ast.Call, str]]:
    for node in tree.body:
        if not isinstance(node, ast.FunctionDef) or node.decorator_list:
            continue
        body = _statements(node)
        if not 1 <= len(body) <= 2 or not isinstance(body[-1], ast.Return):
            continue
        call = body[-1].value
        if isinstance(call, ast.Call) and isinstance(call.func, ast.Name):
            yield node, call, call.func.id


def _forwarder(node: ast.FunctionDef, call: ast.Call, target: str) -> bool:
    if len(_statements(node)) != 1:
        return False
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
    source = _model_source(node, call)
    if not source:
        return False
    model, reference = source
    if models.get(model) != fields:
        return False
    return {item.arg: ast.unparse(item.value) for item in call.keywords} == {
        name: f'{reference}.{name}' for name in fields
    }


def _model_source(node: ast.FunctionDef, call: ast.Call) -> tuple[str, str] | None:
    param = node.args.args[0]
    match _statements(node):
        case [ast.Assign(targets=[ast.Name(id=alias)], value=validation), _]:
            reference = alias
        case [_] if call.keywords and isinstance(call.keywords[0].value, ast.Attribute):
            validation = call.keywords[0].value.value
            if isinstance(validation, ast.Name) and isinstance(param.annotation, ast.Name):
                return param.annotation.id, param.arg
            reference = ast.unparse(validation)
        case _:
            return None
    match validation:
        case ast.Call(func=ast.Attribute(value=ast.Name(id=model), attr='model_validate'),
                      args=[ast.Name(id=argument)], keywords=[]) if argument == param.arg:
            return model, reference
        case _:
            return None
