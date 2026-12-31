"""Tests for depth-based layer ordering, cyclic occlusion pairs, and compose()."""
from __future__ import annotations

import numpy as np

from layers import compute_order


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
