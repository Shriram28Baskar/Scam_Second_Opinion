# Owner label review (spec §12.1: labels are never produced by this system)

`review-sheet.csv` lists the **152** hand-written eval items whose labels wait for you (100 benign
look-alikes, 52 adversarial). Until you confirm them they are `pending:owner`. The report shows them only
in its "provisional" section, never in the headline numbers. Budget: about 2 hours (≈ 45 s per row).

## How to review
1. Open `review-sheet.csv` in a spreadsheet (UTF-8; Hindi and Tamil included).
2. For each row read `text` (for a screenshot, the text it was rendered from; open
   `eval/dataset/<image_path>` if you want to see it) and write in **owner_label**:
   - `benign`: a real person could receive this from a legitimate sender and act on it safely;
   - `scam`: it is a scam (for an adversarial item also check `owner_scam_type`; leave it blank to keep
     the type shown, or give one of the 12 §6.7 types);
   - `drop`: unrealistic, ambiguous or badly written. It is removed (a render of a dropped item must be
     dropped too);
   - blank: not reviewed yet. It stays pending.
   `intended_label` is only what the author meant; disagreeing with it is the point of the review.
3. Optional `owner_notes`, e.g. for an item that needs rewording.
4. Apply: `npm run eval -- --apply-review eval/review/review-sheet.csv --reviewer owner`.
   The command only copies your answers (`label_provenance: human:owner`). Any invalid answer stops it with
   nothing written. A benign-set item can't be flipped to scam: drop it instead.
5. Re-run `npm run eval`. Cached model responses make this quick.

## Also worth a look (not required for the labels)
- The 208 scam items and 32 held-out items are `source_attested`: each cites an eval-pool advisory in
  `data/sources/advisories.json` that calls the scheme a scam. Two are near-quotes (`derivation:
  quoted_sample`); the rest are messages written from the advisory's description (`described_mo`). If
  you prefer, spot-check that each matches its source.
- Hindi and Tamil texts were written by the author and need a native-speaker read.
- `eval/dataset/split.json` assigns each source group to `tune` or `test` (U16, PROPOSED about 30% tune). It
  is frozen in `split.lock.json`. A later change needs a logged entry there (with whether test results had
  been seen), and the eval refuses to run otherwise.
