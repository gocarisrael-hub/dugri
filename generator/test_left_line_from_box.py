#!/usr/bin/env python3
"""The left line a card wraps at, when the design STATES its word box.

The owner draws each design's word box in the bench (``card_slots``), and the
bench draws lines out to its left edge. The press wrapped at the MIRROR of the
right anchor instead, so on yael-inbar (box x 0.1411..0.7786, mirror at 0.2214)
"סרטון חתונה ניב ומאור" sat on one line in the editor and printed on two. Her
words: "the words should continue until hitting the red line".

Pinned here:
  * a stated box wraps at its own left edge, min(x0), never past it;
  * a design with no stated box keeps the mirror rule;
  * with ``enforce_word_box`` on, the box is the envelope on BOTH axes.

Run: python3 -m pytest generator/test_left_line_from_box.py
"""
import pytest

import config
import render_page as rp
import test_word_band as tb

_CELL = [0.0, 0.0, 223.92, 312.0]
_W = _CELL[2] - _CELL[0]
_X0, _X1 = 0.1411, 0.7786          # yael-inbar, production 2026-11-29
_PHRASES = ["סרטון חתונה ניב ומאור", "הייסטרית של נועה קירל"]


def _slots(stated=True):
    y0, y1 = 0.3634, 0.6742
    step = (y1 - y0) / 4
    out = []
    for i in range(4):
        box = {"x0": _X0 * _W, "x1": _X1 * _W, "y0": (y0 + i * step) * 312,
               "y1": (y0 + (i + 1) * step) * 312, "color": "#000"}
        if stated:
            box["stated"] = True
        out.append(box)
    return out


def _face():
    return rp._word_face(tb.CAFE, None)


def _lay(words, stated=True, enforce=False, word_size=20.44):
    face = _face()
    slots = _slots(stated)
    lays = rp._word_layouts(slots, words, face, face.ref, cell=_CELL,
                            word_size=word_size, safe=rp._CARD_SAFE,
                            room_bottom=0.8 * 312, even_lines=True,
                            deck_pitch=27.55, wrap_pitch=1.0,
                            enforce_box=enforce)
    return face, slots, lays


def _left_ink(face, slots, lay, num):
    """Where the widest line of an entry reaches on the left, in card units:
    the right anchor less the numbered line's full width at the set size."""
    right = rp._card_right_edge(slots, _CELL)
    advance = rp._marker_advance(rp._primary(face), len(slots))
    widest = max(rp._line_width_at(face, face.ref, num, ln, advance=advance)
                 for ln in lay.lines)
    return right - widest * lay.size / face.ref


def test_the_left_line_is_the_stated_box_edge():
    slots = _slots()
    assert rp._card_left_edge(slots, _CELL) == pytest.approx(_X0 * _W)


def test_without_a_stated_box_the_mirror_stands():
    slots = _slots(stated=False)
    right = rp._card_right_edge(slots, _CELL)
    assert rp._card_left_edge(slots, _CELL) == pytest.approx(
        min(_CELL[0] + (_CELL[2] - right), right - rp._MIN_BAND * _W))


# At a size the stated box can hold on one line (17.2 for these phrases in
# Cafe; the mirror only allowed 15.05) the phrase stays whole. At yael's pinned
# 20.44 it still wraps under EITHER line: two lines at 20.44 are larger type
# than one at 17.2, and "wrap first, shrink second" keeps the larger.
@pytest.mark.parametrize("phrase", _PHRASES)
def test_a_phrase_runs_to_the_red_line_instead_of_wrapping(phrase):
    words = [phrase, "אבא", "ים", "ריקודים"]
    face, slots, lays = _lay(words, word_size=17.0)
    lay = lays[0]
    assert len(lay.lines) == 1, lay.lines
    mirror = _CELL[2] - rp._card_right_edge(slots, _CELL)
    left = _left_ink(face, slots, lay, 1)
    assert left < mirror, (left, mirror)        # past where the mirror stopped it
    assert left >= _X0 * _W - 1e-6, (left, _X0 * _W)  # never past the box
    # The same card under the mirror rule is what printed: two lines.
    _, _, mirrored = _lay(words, stated=False, word_size=17.0)
    assert len(mirrored[0].lines) == 2


@pytest.mark.parametrize("words", [
    [_PHRASES[0], _PHRASES[1], "תמונה מטושטשת מהמסיבה", "ריקודים"],
    [tb._LONG] * 4,
    [tb._LONG],
], ids=["phrases", "long4", "lone"])
def test_with_the_box_enforced_it_is_the_envelope_on_both_axes(words):
    face, slots, lays = _lay(words, enforce=True)
    right = rp._card_right_edge(slots, _CELL)
    assert right <= _X1 * _W + 1e-6
    for n, lay in enumerate(lays, 1):
        if lay:
            assert _left_ink(face, slots, lay, n) >= _X0 * _W - 1e-6
    # ...and vertically, as #781/#782 pinned it.
    import test_enforce_word_box as te
    top, bottom = te._ink(face, lays)
    box_top, box_bottom = rp._word_box(slots)
    assert box_top - te._EPS <= top and bottom <= box_bottom + te._EPS


def test_config_marks_only_the_owners_box_as_stated():
    row = {"x0": _X0, "x1": _X1, "y0": 0.4, "y1": 0.45}
    cfg = {"card_slots": {"words": [dict(row) for _ in range(4)], "titles": {}}}
    boxes = config.card_word_boxes(cfg, {"card": {"words": []}}, _CELL)
    assert boxes and all(b.get("stated") is True for b in boxes)
    detected = [{"x0": 10, "x1": 100, "y0": 50, "y1": 60, "color": "#000"}]
    assert not any(b.get("stated")
                   for b in config.card_word_boxes({}, {"card": {"words": detected}}, _CELL))
