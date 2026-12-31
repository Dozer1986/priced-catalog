"""Tests for the single boolean expression evaluator (Python, CSS, JS)."""
from __future__ import annotations

import itertools

import pytest

from schema import eval_expr, expr_vars, to_css


def _eval_css_like(css_str: str, on: set[str]) -> bool:
    """Minimal recursive evaluator for :has(#id:checked), concatenation, :is(...), :not(...)."""
    def parse_seq(s: str, pos: int) -> tuple[bool, int]:
        res = True
        while pos < len(s) and s[pos] not in ",)":
            if s.startswith(":has(#", pos):
                end = s.index(":checked)", pos)
                oid = s[pos + 6 : end]
                res = res and (oid in on)
                pos = end + 9
            elif s.startswith(":is(", pos):
                pos += 4
                opts = []
                while True:
                    v, pos = parse_seq(s, pos)
                    opts.append(v)
                    if s[pos] == ",":
                        pos += 1
                    else:
                        assert s[pos] == ")"
                        pos += 1
                        break
                res = res and any(opts)
            elif s.startswith(":not(", pos):
                pos += 5
                v, pos = parse_seq(s, pos)
                assert s[pos] == ")"
                pos += 1
                res = res and (not v)
            else:
                raise AssertionError(f"Unexpected CSS token at {pos}: {s[pos:]}")
        return res, pos

    val, end_pos = parse_seq(css_str, 0)
    assert end_pos == len(css_str)
    return val


@pytest.mark.parametrize(
    "expr",
    [
        "a",
        "not a",
        "a and b",
        "a or b",
        "a and (b or not c)",
        "not (a and b) or (c and not d)",
        "(a or b) and (c or d) and not (a and d)",
    ],
)
def test_expr_truth_table_python_and_css(expr: str):
    vars_ = sorted(expr_vars(expr))
    css_sel = to_css(expr)
    for bits in itertools.product((False, True), repeat=len(vars_)):
        on = {v for v, b in zip(vars_, bits) if b}
        expected = eval_expr(expr, on)
        assert _eval_css_like(css_sel, on) is expected


def test_expr_rejects_unsafe_constructs():
    for bad in ("", "a == b", "len(a)", "1 + 1", "a.b", "lambda: a"):
        with pytest.raises(ValueError):
            eval_expr(bad, set())
