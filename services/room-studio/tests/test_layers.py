"""Tests for depth-based layer ordering, cyclic occlusion pairs, and compose()."""
from __future__ import annotations

import numpy as np

from layers import _in_front, change, compute_order, extract_thing, shown_layers


def _compose_synthetic(order, front_pairs, layers_rgba):
    """Reference compositor matching layers.compose()."""
    h, w, _ = next(iter(layers_rgba.values())).shape
    out = np.full((h, w, 3), 240.0, np.float32)  # room background
    front_map = {f"{f}_over_{b}": (f, b) for f, b in front_pairs}
    for key in order:
        if key in front_map:
            rgba = layers_rgba[key]
        else:
            rgba = layers_rgba[key]
        c = rgba[..., :3]
        a = rgba[..., 3:4] / 255.0
        out = out * (1.0 - a) + c * a
    return np.clip(out + 0.5, 0, 255).astype(np.uint8)


def test_simple_back_to_front_order():
    H, W = 64, 64
    masks = {
        "back": np.ones((H, W), np.float32),
        "front": np.zeros((H, W), np.float32),
    }
    masks["front"][16:48, 16:48] = 1.0
    depths = {
        "back": np.full((H, W), 50.0, np.float32),
        "front": np.full((H, W), 30.0, np.float32),
    }
    order, fronts = compute_order(["front", "back"], masks, depths, lambda a, b: True, step=1)
    assert order == ["back", "front"]
    assert fronts == []


def test_incompatible_group_options_ignored():
    H, W = 64, 64
    masks = {
        "opt_a": np.ones((H, W), np.float32),
        "opt_b": np.ones((H, W), np.float32),
    }
    depths = {
        "opt_a": np.full((H, W), 40.0, np.float32),
        "opt_b": np.full((H, W), 20.0, np.float32),
    }
    # If opt_a hides opt_b in some pixels and vice-versa, incompatible pair gets no front layer
    depths["opt_a"][:32, :] = 10.0
    order, fronts = compute_order(["opt_a", "opt_b"], masks, depths, lambda a, b: False, step=1)
    assert set(order) == {"opt_a", "opt_b"}
    assert fronts == []


def test_cyclic_mutual_occlusion_generates_front_part_layer():
    H, W = 64, 64
    masks = {
        "a": np.zeros((H, W), np.float32),
        "b": np.zeros((H, W), np.float32),
    }
    masks["a"][8:56, 8:56] = 1.0
    masks["b"][8:56, 8:56] = 1.0

    depths = {
        "a": np.full((H, W), 40.0, np.float32),
        "b": np.full((H, W), 30.0, np.float32),
    }
    # Left strip (cols 8..20): a is in front of b (depth 20 < 30).
    # Right strip (cols 20..56): b is in front of a (depth 30 < 40).
    depths["a"][8:56, 8:20] = 20.0

    order, fronts = compute_order(["a", "b"], masks, depths, lambda x, y: True, step=1)
    assert fronts == [("a", "b")]
    assert order == ["a", "b", "a_over_b"]

    # Verify pixel-exact composition with the front-part layer
    col_a = np.array([200, 40, 40], np.float32)
    col_b = np.array([40, 80, 210], np.float32)

    def make_rgba(mask, color):
        rgba = np.zeros((H, W, 4), np.float32)
        rgba[..., :3] = color
        rgba[..., 3] = mask * 255.0
        return rgba

    front_mask = (masks["b"] > 0.5) & (depths["a"] < depths["b"] - 0.15)
    layers_rgba = {
        "a": make_rgba(masks["a"], col_a),
        "b": make_rgba(masks["b"], col_b),
        "a_over_b": make_rgba(front_mask.astype(np.float32), col_a),
    }
    comp = _compose_synthetic(order, fronts, layers_rgba)

    # Expected: left strip (8..20) shows a; right strip (20..56) shows b
    assert np.allclose(comp[16:48, 10:18], col_a, atol=1)
    assert np.allclose(comp[16:48, 24:50], col_b, atol=1)


def test_shadow_and_glow_fit_on_a_wall_with_another_color():
    old, new = np.full((40, 40, 3), (90.0, 60.0, 120.0), np.float32), np.full((40, 40, 3), (200.0, 180.0, 150.0), np.float32)
    factor = np.ones((40, 40, 1), np.float32)
    factor[:, :10], factor[:, 30:] = 0.6, 1.2  # a shadow left, a glow right
    darker, brighter = change((old + 3.0) * factor - 3.0, old)
    got = new * darker / (1.0 - brighter)
    assert np.abs(got - new * factor).max() < 1.0


def test_thing_keeps_its_own_color_at_a_soft_edge():
    wall = np.full((40, 40, 3), 200.0, np.float32)
    m = np.zeros((40, 40), np.float32)
    m[10:30, 10:30] = 1.0
    m[10:30, 9] = 0.5
    picture = wall * (1.0 - m[..., None]) + 40.0 * m[..., None]
    color, darker, brighter = extract_thing(picture, wall, m)
    assert np.abs(color[m > 0.4] - 40.0).max() < 1.0
    assert darker.min() > 0.99 and brighter.max() < 0.01  # it throws no shadow


def test_shown_layers_needs_all_options_and_takes_the_lit_picture():
    boxes = {"LIGHTS": ["lamp"], "views": {"v": {
        "layers": dict.fromkeys(["room", "room-lit", "U_lamp", "shade_a_on_b"]),
        "stack": [["room", "over", []], ["U_lamp", "color-dodge", ["lamp"]], ["shade_a_on_b", "multiply", ["a", "b"]]],
    }}}
    assert shown_layers(boxes, "v", {"a"}) == [("room", "over")]
    assert shown_layers(boxes, "v", {"a", "b", "lamp"}) == [
        ("room-lit", "over"), ("U_lamp", "color-dodge"), ("shade_a_on_b", "multiply")]


def test_walk_part_covers_person_only_when_mostly_nearer():
    m = np.ones((100, 100), np.float32)
    person = np.full((100, 100), 60.0, np.float32)
    behind = np.full((100, 100), 90.0, np.float32)
    behind[0, :9] = 40.0  # stray edge depths, as seen in real renders
    assert not _in_front(m, behind, m, person)
    assert _in_front(m, np.full((100, 100), 40.0, np.float32), m, person)
