#!/usr/bin/env python3
"""Tests for ``enforce_word_box``: the calibrated word box as a hard limit.

The owner, off production design yael-inbar (2026-11-29): two entries wrapped,
the card grew down past the red box into the paper, and the fourth entry
printed below it. "it should enforce! so font size gets smaller". Per design,
off by default:

  * OFF, nothing moves — the default renderer is pinned by every other test
    file, and this one checks the flag's absent / false / non-boolean values
    all read as off;
  * ON, every line's ink sits inside the box (top of the first slot to the
    bottom of the last), wrapping still allowed, and the card's one size only
    ever goes DOWN from the pinned ``word_size`` to get there.

Run: python3 -m pytest generator/test_enforce_word_box.py
"""
import re

import pytest

import config
import render_page as rp
import test_word_band as tb

# Long phrases that wrap on every shipped card, the trigger card's two phrases
# included, and a card holding a single entry (an order's last card).
_SETS = [
    tb.WORDS,
    ["Say yes to the dress", "אישה לאישה מלכה", "מסיבת רווקות בתל אביב",
     "ריקודים עד הבוקר"],
    [tb._LONG] * 4,
    ["אבא", tb._LONG, "ים", "הופעה של להקת הבלוז"],
    [tb._LONG],
]
_THEMES = sorted(tb._themes())
_EPS = 0.05  # card units; well under a hundredth of a millimetre


def _ink(face, layouts):
    """``(top, bottom)`` of the card's ink, read the way the grid places it."""
    tops, bottoms = [], []
    for lay in layouts:
        if not lay:
            continue
        block = (len(lay.lines) - 1) * lay.lead * lay.size / 2
        tops.append(lay.center - block
                    - rp._ink_reach(face, face.ref, lay.lines[0])[0] * lay.size)
        bottoms.append(lay.center + block
                       + rp._ink_reach(face, face.ref, lay.lines[-1])[1] * lay.size)
    return min(tops), max(bottoms)


def _lay(theme, words, enforce, slots=None, word_size="theme"):
    cfg = config.theme(theme)
    cell, own, idx, svg = tb._first_card(theme)
    slots = slots or own
    face = rp._word_face(config.resolve_word_font(theme), rp.word_font_alt(theme))
    room = rp.room_bottom(theme, idx, svg, cell,
                          cell[3] - (cell[3] - cell[1]) * rp._CARD_SAFE)
    size = cfg.get("word_size") if word_size == "theme" else word_size
    lays = rp._word_layouts(
        slots, words, face, face.ref, cell=cell, word_size=size,
        safe=rp._CARD_SAFE, room_bottom=room,
        bold_w=config.word_bold_w(cfg, rp._WORD_BOLD_W),
        obstacles=rp.card_obstacle_rects(theme, idx, svg, cell),
        even_lines=config.is_single_card(cfg), enforce_box=enforce)
    return face, slots, lays


@pytest.mark.parametrize("theme", _THEMES)
@pytest.mark.parametrize("words", _SETS, ids=range(len(_SETS)))
def test_on_every_line_stays_inside_the_box(theme, words):
    face, slots, lays = _lay(theme, words, enforce=True)
    top, bottom = _ink(face, lays)
    box_top, box_bottom = rp._word_box(slots)
    assert top >= box_top - _EPS, (theme, top, box_top)
    assert bottom <= box_bottom + _EPS, (theme, bottom, box_bottom)


@pytest.mark.parametrize("theme", _THEMES)
@pytest.mark.parametrize("words", _SETS, ids=range(len(_SETS)))
def test_on_never_sets_above_the_ceiling(theme, words):
    """The pinned ``word_size`` (or the box-derived target where nothing is
    pinned) is the most the card may set: the box only takes size away."""
    cfg = config.theme(theme)
    face, slots, lays = _lay(theme, words, enforce=True)
    ceiling = rp._uniform_size(slots, word_size=cfg.get("word_size"),
                               max_size=config.type_ceiling(cfg, "word_max_he"))
    assert all(l.size <= ceiling + 1e-9 for l in lays if l)


def test_off_lets_a_wrap_grow_below_the_box():
    """The behaviour the switch exists to turn off — and still the default."""
    face, slots, lays = _lay("anniversary", tb.WORDS, enforce=False)
    assert _ink(face, lays)[1] > rp._word_box(slots)[1] + 1


def _yael_slots(cell):
    """yael-inbar's calibration (production, 2026-11-29): four rows across
    x 0.1996..0.7696, y 0.3892..0.7 of the card."""
    w, h = cell[2] - cell[0], cell[3] - cell[1]
    y0, y1, n = 0.3892, 0.7, 4
    step = (y1 - y0) / n
    return [{"x0": cell[0] + 0.1996 * w, "x1": cell[0] + 0.7696 * w,
             "y0": cell[1] + (y0 + i * step) * h,
             "y1": cell[1] + (y0 + (i + 1) * step) * h, "color": "#000"}
            for i in range(n)]


def test_trigger_card_stays_in_the_box_under_its_pinned_size():
    """The bench card that started it, at yael-inbar's pinned 20.44: off, the
    fourth entry lands below the box; on, it is inside and the pin is a
    ceiling, not a fixed size."""
    words = ["Say yes to the dress", "אישה לאישה מלכה", "מסיבה", "ריקודים"]
    cell = tb._first_card("grapefruit")[0]
    slots = _yael_slots(cell)
    face, _, off = _lay("grapefruit", words, False, slots=slots, word_size=20.44)
    _, _, on = _lay("grapefruit", words, True, slots=slots, word_size=20.44)
    box_top, box_bottom = rp._word_box(slots)
    assert _ink(face, off)[1] > box_bottom
    top, bottom = _ink(face, on)
    assert box_top - _EPS <= top and bottom <= box_bottom + _EPS
    assert all(l.size <= 20.44 + 1e-9 for l in on if l)
    # Still wrapping where it fits: the box is a limit, not a ban on wrapping.
    assert sum(len(l.lines) for l in on if l) >= 4


def test_a_lone_entry_wraps_down_rather_than_shrinking():
    """An order's last card can hold one entry. Centred on slot 1, its wrap
    rose out of the top of the box and the card fell to one line at about half
    size; pinned to its first line it wraps down into the empty slots."""
    face, _, off = _lay("anniversary", [tb._LONG], enforce=False)
    _, _, on = _lay("anniversary", [tb._LONG], enforce=True)
    assert on[0].size >= 0.9 * off[0].size


@pytest.mark.parametrize("value,expect", [
    (True, True), (False, False), (None, False), ("true", False), (1, False),
])
def test_config_reads_only_a_real_true(value, expect):
    cfg = {} if value is None else {"enforce_word_box": value}
    assert config.enforce_word_box(cfg) is expect


def test_the_bench_preview_can_override_it():
    assert "enforce_word_box" in config._OVERRIDABLE


def test_card_overlay_honours_the_theme_flag(monkeypatch):
    """Threaded from the theme through ``card_overlay`` to the fit: false and
    absent render the same markup, true renders the card inside its box."""
    theme = next(t for t in _THEMES
                 if config.is_single_card_recipe(
                     config.recipe_or_empty(config.theme(t))))
    cfg = dict(config.theme(theme))
    recipe = config.recipe_or_empty(cfg)
    front = config.fronts(cfg)[0]
    words = [tb._LONG] * 4

    def render(flag):
        entry = {k: v for k, v in cfg.items() if k != "enforce_word_box"}
        if flag is not None:
            entry["enforce_word_box"] = flag
        monkeypatch.setattr(config, "theme", lambda name: entry)
        out = rp.card_overlay(theme, recipe, words, ["MAYA"], front_index=front)
        # Title path ids come off a module-wide counter; only the ink matters.
        return re.sub(r'\bt\d+m(\d+)\b', r't_m\1', out)

    absent, off, on = render(None), render(False), render(True)
    assert absent == off
    assert on != off


# yael-inbar's PRODUCTION settings (2026-11-29): the box, the pinned size, the
# deck rhythm of 27.55 card units and a wrap gap equal to the entry gap. Five
# lines at that rhythm are 110 units in a 97-unit box, so before the rhythm
# was allowed to give every wrap was refused and a long phrase set on one line
# at whatever the width allowed: 3.28 here.
_YAEL_CELL = [0.0, 0.0, 223.92, 312.0]
_CAFE = tb.CAFE


def _yael_prod_slots():
    y0, y1 = 0.3634, 0.6742
    step = (y1 - y0) / 4
    return [{"x0": 0.1636 * 223.92, "x1": 0.8145 * 223.92,
             "y0": (y0 + i * step) * 312, "y1": (y0 + (i + 1) * step) * 312,
             "color": "#000"} for i in range(4)]


def _yael_prod(words, enforce):
    face = rp._word_face(_CAFE, None)
    slots = _yael_prod_slots()
    lays = rp._word_layouts(
        slots, words, face, face.ref, cell=_YAEL_CELL, word_size=20.44,
        safe=rp._CARD_SAFE, room_bottom=0.8 * 312, even_lines=True,
        deck_pitch=27.55, wrap_pitch=1.0, enforce_box=enforce)
    return face, slots, lays


@pytest.mark.parametrize("words", [
    ["שירה בקריוקי בשתיים בלילה", "אבא", "ים", "ריקודים"],
    ["שירה בקריוקי בשתיים בלילה", "מסיכה לפנים לפני החתונה",
     "תמונה מטושטשת מהמסיבה", "ריקודים"],
    ["מסיכה לפנים לפני החתונה"],
], ids=["one-long", "three-long", "lone"])
def test_a_fixed_deck_rhythm_gives_way_inside_the_box(words):
    face, slots, lays = _yael_prod(words, enforce=True)
    live = [l for l in lays if l]
    assert all(l.size >= 12.0 for l in live), [l.size for l in live]
    assert all(l.size <= 20.44 + 1e-9 for l in live)
    top, bottom = _ink(face, lays)
    box_top, box_bottom = rp._word_box(slots)
    assert box_top - _EPS <= top and bottom <= box_bottom + _EPS, (top, bottom)


def test_the_deck_keeps_one_rhythm_capped_to_the_box():
    """yael-inbar's 27.55 rhythm is taller than its box's own slot step, so
    under the box it is capped to that step — the same number on every card,
    so cards that do not wrap still share one rhythm."""
    slots = _yael_prod_slots()
    centres_cal = [(s["y0"] + s["y1"]) / 2 for s in slots]
    box_step = round((centres_cal[-1] - centres_cal[0]) / 3, 2)
    for words in (["אבא", "ים", "ריקודים", "מסיבה"],
                  ["שירה בקריוקי בשתיים בלילה", "אבא", "ים", "ריקודים"]):
        _, _, lays = _yael_prod(words, enforce=True)
        centres = [l.center for l in lays if l]
        steps = {round(b - a, 2) for a, b in zip(centres, centres[1:])}
        assert steps == {box_step}, (words, steps, box_step)


def test_the_rhythm_gives_for_a_wrap_that_sets_larger():
    """grapefruit's long phrases: at the deck rhythm no wrap fits its box, at a
    free pitch they wrap and set larger than one line each could."""
    face, slots, lays = _lay("grapefruit", [tb._LONG] * 4, enforce=True)
    live = [l for l in lays if l]
    assert sum(len(l.lines) for l in live) > len(live)
    top, bottom = _ink(face, lays)
    box_top, box_bottom = rp._word_box(slots)
    assert box_top - _EPS <= top and bottom <= box_bottom + _EPS
