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
def test_on_every_front_answers_what_card_overlay_prints(words, monkeypatch):
    import build
    import card_assets
    ov = _overrides(True)
    got = typefit.typefit(_THEME, words, dict(ov))

    # The press, run the way build runs a deck of these words on every front.
    config.set_typefit_overrides(_THEME, ov)
    cfg = config.theme(_THEME)
    recipe = config.recipe_or_empty(cfg)
    vb = (0, 0, 223.92, 312.0)
    svgs = {f: card_assets.read_svg(config.card_path(_THEME, f))
            for f in config.fronts(cfg)}
    wants = [n for n in (R.card_pitch_need(_THEME, recipe, words, front_index=f,
                                           card_vb=vb, card_svg=svg)
                         for f, svg in svgs.items()) if n]
    pitch = build.deck_pitch_for(cfg, wants)
    seen = []
    real = R._word_layouts

    def spy(*a, **kw):
        out = real(*a, **kw)
        seen.append(out)
        return out
    monkeypatch.setattr(R, "_word_layouts", spy)
    assert sorted(got["cards"]) == sorted(str(f) for f in svgs)
    for f, svg in svgs.items():
        R.card_overlay(_THEME, recipe, words, ["MAYA"], front_index=f,
                       card_vb=vb, card_svg=svg, deck_pitch=pitch)
        printed = seen[-1]
        answer = got["cards"][str(f)]
        for slot, lay in zip(answer, printed):
            if lay is None:
                assert slot is None
                continue
            assert slot["lines"] == list(lay.lines)
            assert slot["size"] == round(lay.size, 4)
            assert slot["center"] == round(lay.center, 4)
            assert slot["lead"] == round(lay.lead, 4)
    first = got["cards"][str(next(iter(svgs)))]
    assert got["word_size"] == max(s["size"] for s in first if s)
    assert got["lines"] == [None if s is None else len(s["lines"]) for s in first]


def test_off_it_never_takes_the_card_path(monkeypatch):
    def boom(*a, **kw):
        raise AssertionError("the card path ran with the switch off")
    monkeypatch.setattr(typefit, "_real_cards", boom)
    monkeypatch.setattr(R, "card_word_layouts", boom)
    for words in _CASES:
        out = typefit.typefit(_THEME, words, _overrides(False))
        assert out["word_size"] > 0
        assert "cards" not in out


def test_the_override_carries_every_knob_and_lets_the_preview_through():
    config.set_typefit_overrides(_THEME, {"word_pitch": 12.5, "word_bold": True})
    cfg = config.theme(_THEME)
    assert cfg["word_pitch"] == 12.5 and cfg["word_bold"] is True
    config.ensure_calibrated(cfg)      # does not raise for the preview
