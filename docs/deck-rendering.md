# How the card deck is rendered

**The schema lives elsewhere.** `docs/card-structure-schema.md` is the contract —
asset layout, recipe format, `themes.json` keys — and `docs/photo-card.md` is the
photo-card contract. This document is only about how the generator turns those
assets into the two delivered PDFs, and why it is built the way it is.

## The deck is one document, printed once

v1 screenshotted each page with its own headless-Chrome run and stitched the PNGs
with Pillow. That does not survive v2's 208 pages, and both failure modes were
measured rather than assumed:

- Pillow's PDF writer materialises every page before encoding — a 208-page deck
  at print resolution peaks at **784 MB**. Railway does not have that to give.
- ~106 distinct pages x one Chrome start-up each runs to **minutes**, past the
  server's 120 s `GENERATE_TIMEOUT_MS`.

So the whole deck is assembled as ONE HTML document containing all 208 pages and
printed in a SINGLE `--print-to-pdf` pass (`generator/deck_html.py`). Chrome
paginates it via `@page`; Python never holds a raster at all.

Measured on the real grapefruit export:

| pages   | Chrome     | PDF        | page box            | Python peak RSS |
| ------- | ---------- | ---------- | ------------------- | --------------- |
| 8       | 1.96 s     | 4.4 MB     | 223.92 x 312 pt     | —               |
| 52      | 2.08 s     | 5.5 MB     | 223.92 x 312 pt     | —               |
| **208** | **2.98 s** | **9.4 MB** | **223.92 x 312 pt** | **149 MB**      |

A full order (topup -> pack -> deck + board) runs end to end in **~6 s**.

Three consequences worth knowing:

- **Pages stay vector.** Text is real text, not a resampled bitmap.
- **The page box is the card's physical size in points**, so "print at 100%" is
  literally true. (v1's A4 sheets were declared at 300 DPI over a 1123 px raster,
  i.e. ~190 mm wide rather than 297 mm. v2 does not inherit that.)
- **No `--virtual-time-budget` on the print path.** It makes Chrome sit out the
  whole clock, turning a 3 s deck into minutes. Chrome already waits for webfonts
  before printing. The screenshot path (preview) still needs it.

## Three things the assembler must get right

Each is pinned by tests in `generator/test_deck_html.py`, and each fails
_silently_ — producing a wrong card that still prints, not an error.

1. **Id namespacing.** The nine card SVGs are near-identical Canva exports that
   reuse clip-path and filter ids. Dropped into one document unprefixed, they
   clip each other's artwork. Every id, and every reference to it, is namespaced
   per source file on load. Corollary for anyone editing card artwork: the nine
   files are never rendered in isolation, so id uniqueness within one file is not
   enough.
2. **Payload dedupe.** Each front embeds the same multi-megabyte background. It
   is emitted once into a shared `<defs>` and every card points at it with
   `<use>`.
3. **Art dedupe.** Each of the nine designs is defined once as a `<g>` in
   `<defs>`; a page is a `<use>` of its design plus its own text overlay. A
   208-page deck therefore costs nine copies of the artwork, not 208.

Fonts follow the same rule: `@font-face` is declared once for the document, where
v1 re-embedded it into every page.

## Reading card artwork

Always `card_assets.read_svg(path)`, never `open(path).read()`. De-duplicated
artwork references its images relatively (`../assets/<sha16>.png`), and the
composed SVG is written to the OUTPUT directory rather than next to the artwork —
so a relative reference resolves against the wrong directory and the background
silently vanishes. `read_svg` absolutizes those references as it reads, and is a
no-op on artwork that was never de-duplicated.

## Words that wrap, and the word box

One size per card, wrap first, shrink second (`_word_layouts` / `_fit_card` in
`generator/render_page.py`). Lines are anchored at the box's right edge and wrap
at its left line (`_card_left_edge`): for a design that states its box
(`card_slots`, drawn in the bench) that is the box's own left edge, as the bench
draws it; a design with no stated box wraps at the mirror of its right anchor.
Either way the trim-safe margin is a floor. The first line is pinned to the first calibrated
slot, every line steps by one pitch, and a card that wraps pays for the extra
lines in paper: by default it may grow DOWN past the calibrated word box (the red
box in `admin-bench.html`) to `room_bottom`, the printed frame's interior less
clear air, stopping at any icon or a title below the words.

A design can make the box a hard limit with `enforce_word_box: true` (the "לא
לצאת מהקופסה" switch in the bench, saved through the template settings API).
Then the envelope is the box itself, top of the first slot to the bottom of the
last: an entry still wraps when every line fits inside it, otherwise the whole
card's size shrinks. A pinned `word_size` becomes a ceiling the card may go
under. A card holding a single entry is pinned to its first line and wraps down
into the empty slots, instead of growing both ways out of the top of the box.
A fixed deck rhythm (`word_pitch`) is capped at the box's own slot step, the
same number on every card of the design, so the deck still shares one rhythm.
The rhythm is given up only when a wrap at a free pitch (one pitch for every
line, scaled with the size) sets larger than the rhythm allows.
The bench makes the same choice and draws such a card at that one pitch, so its
wall wraps where the paper does.
With the switch on, the bench's "what the press says" (`generator/typefit.py`)
answers from the real card path (`render_page.card_word_layouts`, the same
preparation and fit as `card_overlay`, at the rhythm `build.deck_pitch_for`
picks), and the wall draws that answer: every front's size, line breaks and
line positions as the press sets them. The bench's own fit is only the instant
picture while a knob moves, until the answer for the new state arrives.
Absent or `false` renders exactly as before. The bench's own fit honours the
switch too, measured against the lines as it draws them.

## The two output artifacts

```
<out>.pdf          the 208-page card deck   (back, front) x 104
<out>.board.pdf    the board, one page
```

The board path is derived from the deck path (`build.board_pdf_path`), so a
caller that knows one knows the other. `order_to_pdf` returns
`(pdf, pages, board)` and prints `board <path>` on its own line; the server
parses it and records **`board_file`** next to `pdf_file` on the production
record. `board_file` is `null` for a v1 order, whose board is still the deck's
last page.

They are two files rather than one because the board is rendered at the board
artwork's own size (A4-ish), not the card's 223.92 x 312 pt. Concatenating them
would mean printing one of the two at the wrong size.

## Deck composition

104 cards, in fixed order, every card preceded by the back so the file prints
duplex: `[back, card1, back, card2, ..., back, card104]`.

- Card 1 is the photo card (`docs/photo-card.md`) — the pawns, on pages 1-2.
  It leads the deck because it is the card the deck is ABOUT, and because it is
  the one sheet the print shop handles differently (it is cut into four discs).
  It used to be card 104, at the bottom of the stack and 207 pages into the PDF.
- The cards after them are word cards, 4 words each — 2..104 on the standard
  deck (412 words), and `pawn_cards + 1`..104 on a bigger one. The front style cycles
  `fronts[i % len(fronts)]` over the WORD cards, giving 13/13/13/13/13/13/13/12
  across eight styles. The count comes from the theme, not a hardcoded 8.

### How many pawn cards (per order)

A pawn card holds four pawns, so a party bigger than four needs more than one.
**The deck is always 104 cards**, so each extra pawn card comes out of the word
cards — the buyer trades four words per four players:

| players | pawn cards | word cards | words |
| ------- | ---------- | ---------- | ----- |
| 4       | 1          | 103        | 412   |
| 8       | 2          | 102        | 408   |
| 12      | 3          | 101        | 404   |
| 16      | 4          | 100        | 400   |

The count is chosen in the pawns step, stored on the collection as `players`
(`db.sanitizePlayers`, 4-16 in steps of 4), and reaches the generator as
`--pawn-cards N` — pawn cards, not players, because that is what the deck is
laid out in. `pack.pack` writes N photo rows at the front and packs the words
into `104 - N` cards — and REFUSES, rather than growing the deck, if it is handed
more words than those cards hold (`pack._refuse_oversize`); `topup.target_for(N)`
fills to that deck's own capacity, and `word-bank.freeze` passes the collection's
own `db.deckWordsFor` so the frozen bank is sized for the deck it will be printed
into, not for the standard one; `build.deck_document` counts the photo rows in
the CSV rather than being told, so the structure has one source. Each pawn card is
its own registered design (`photo1`..`photoN`) and takes four photos in upload
order — the first card takes photos 1-4, the second 5-8, so photo 5 is the first
slot of the second card.

A v1 (8-up sheet) template has no photo card at all, so it IGNORES the count
entirely: `order_to_pdf` normalises `pawn_cards` back to 1 for it, and its deck
is the deck it always was.

The buyer's word ceiling moves with it (`db.deckWordsFor`), which is the only
way raising the count can fail: a list already longer than the smaller deck
holds. That is refused with the numbers rather than trimmed — see
`db.setPlayers`.

Anything that NUMBERS a card for the owner counts in this order, photo card
included — the small-card report (`word_demand.deck_small_cards`, printed as the
`smallcards` line) and the admin note that turns its index into a page as
`index * 2`. Numbered over the word cards alone the two ends disagree by one, and
she scrolls to the front of the card _before_ the small one.

Two deliberate departures from a fixed 104:

- FEWER words than a full deck yields FEWER cards rather than a tail of blank
  ones — only the last word card is blank-padded.
- MORE words yields MORE cards. Every personal word is always kept (the product
  promises no upper limit), so an oversized list grows the deck past 103 instead
  of silently dropping the overflow. Front cycling stays even at any size.

### The deck she asked us not to fill (per order)

`no_topup` on the collection, `--no-topup` on the generator. The buyer declines
the filler entirely: she is writing her own words on the rest of the deck at the
table, so we print hers and leave the rest EMPTY.

She says so by picking the LAST ROW of the pool menu on her sign-off tab — the
one row that names no pool (`wordlist-options.BLANK_ID`, labelled by the owner's
`wordlists.blank_label`, empty = not offered). It is a row and not a control
beside the menu because it answers the same question the menu asks, so picking a
list is what takes it back; and it only ever appears alongside at least one list,
since a radio group cannot be un-picked.

It reverses the first departure above and nothing else. The deck keeps its full
103 + 1 — what she bought is 104 cards, and "don't fill it" is a decision about
the words, not the size — so the shortfall becomes blank cards
(`pack.pack(min_cards=…)`) rather than a short deck. Those cards still print
`1. 2. 3. 4.` in the card's own digit column, at the same size and on the same
baselines as a written card (`render_page._blank_lines`), because she is going
to write beside those numbers.

The numbering of empty lines is opt-in for exactly that reason: a slot is empty
on ordinary decks too (a group seam, the last card of an oversized list) and
those have always printed the lines they have and no others.

The seed pool she may have picked earlier is left stored and simply never read,
so the row she was on is still there when she comes back. The frozen word bank is
discarded on the change and re-freezes as her words alone.

### Which words share a card (per order)

The owner picks this per order, in the admin order dialog beside the seed pool
(`card_order` on the collection, `--order` on the generator, `pack.ORDERS`):

| choice           | what a card may hold                                         |
| ---------------- | ------------------------------------------------------------ |
| _(default)_      | anything — one shuffled blend, as every deck was before this |
| `personal-first` | her own words open the deck; the filler follows, never mixed |
| `by-script`      | Hebrew cards and Latin cards, never one card of both         |

Underneath all three, unchanged: **phrases are spread evenly**, so every card is
within one multi-word entry of the deck average (four words on a card render at
one size, and a card of four phrases prints tiny). Grouping only decides which
words a card may draw from — each group is dealt by the same balanced deal.

The cost is one card. A group whose size is not a multiple of four ends on a
short card (2 or 3 words), so a grouped deck can run one card longer than the
same words blended. Filling that card from the next group is the one thing the
option exists to prevent, and the last card of every deck has always been short.

Changing it does **not** discard a frozen word bank — the same 412 words print
either way — so it can be switched after a deck is produced and simply re-run.
