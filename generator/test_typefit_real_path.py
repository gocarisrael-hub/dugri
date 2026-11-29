#!/usr/bin/env python3
"""typefit — the bench's "what the press says" — answers from the REAL card path
when the design holds its words in the box (``enforce_word_box``).

The slot-only fit typefit used does not model the enforced box's rules (the box
as the room, the deck rhythm capped to it, the free-pitch wrap), so with the
switch on the bench's check compared itself against a press that does not
print. Pinned here:

  * switch ON: typefit's size and line counts are exactly what ``card_overlay``
    computes for the same card (spied on, not re-derived);
  * switch OFF: typefit never touches the card path, so its answers are what
    they were.

Run: python3 -m pytest generator/test_typefit_real_path.py
"""
import pytest

import config
import render_page as R
import typefit

_THEME = "grapefruit"
_YAEL_BOX = [{"x0": 0.1411, "y0": 0.3668 + i * 0.1, "x1": 0.7786,
              "y1": 0.4168 + i * 0.1} for i in range(4)]
_CASES = [
    ["סרטון חתונה ניב ומאור", "אבא", "ים", "ריקודים"],
    ["הבדיחה על הנסיעה לאילת"] * 4,
    ["מסיבה", "ריקודים", "צחוקים", "חברים"],
]


@pytest.fixture(autouse=True)
def _clean_overrides():
    config.clear_preview_overrides()
    yield
    config.clear_preview_overrides()


def _overrides(enforce, **extra):
    cs = dict(config.card_slots(config.theme(_THEME)))
    cs["words"] = [dict(b) for b in _YAEL_BOX]
    return {"card_slots": cs, "enforce_word_box": enforce, "word_size": 21.3,
            "word_pitch": 31.2, **extra}


@pytest.mark.parametrize("words", _CASES, ids=["phrase", "long4", "short"])
def test_on_it_answers_what_card_overlay_prints(words, monkeypatch):
    import build
    import card_assets
    ov = _overrides(True)
    got = typefit.typefit(_THEME, words, dict(ov))

    # The press, run the way build runs it, with the same knobs as the theme.
    config.set_typefit_overrides(_THEME, ov)
    cfg = config.theme(_THEME)
    recipe = config.recipe_or_empty(cfg)
    front = config.fronts(cfg)[0]
    svg = card_assets.read_svg(config.card_path(_THEME, front))
    vb = (0, 0, 223.92, 312.0)
    need = R.card_pitch_need(_THEME, recipe, words, front_index=front,
                             card_vb=vb, card_svg=svg)
    pitch = build.deck_pitch_for(cfg, [need] if need else [])
    seen = []
    real = R._word_layouts

    def spy(*a, **kw):
        out = real(*a, **kw)
        seen.append(out)
        return out
    monkeypatch.setattr(R, "_word_layouts", spy)
    R.card_overlay(_THEME, recipe, words, ["MAYA"], front_index=front,
                   card_vb=vb, card_svg=svg, deck_pitch=pitch)
    printed = seen[-1]
    live = [l for l in printed if l]
    assert got["word_size"] == round(max(l.size for l in live), 4)
    assert got["lines"] == [None if l is None else len(l.lines) for l in printed]


def test_off_it_never_takes_the_card_path(monkeypatch):
    def boom(*a, **kw):
        raise AssertionError("the card path ran with the switch off")
    monkeypatch.setattr(typefit, "_real_card", boom)
    monkeypatch.setattr(R, "card_word_layouts", boom)
    for words in _CASES:
        out = typefit.typefit(_THEME, words, _overrides(False))
        assert out["word_size"] > 0


def test_the_override_carries_every_knob_and_lets_the_preview_through():
    config.set_typefit_overrides(_THEME, {"word_pitch": 12.5, "word_bold": True})
    cfg = config.theme(_THEME)
    assert cfg["word_pitch"] == 12.5 and cfg["word_bold"] is True
    config.ensure_calibrated(cfg)      # does not raise for the preview
