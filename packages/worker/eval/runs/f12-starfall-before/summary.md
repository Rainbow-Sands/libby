# Eval run: f12-starfall-before

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 6ed09c69d2d9 on HEAD (uncommitted changes)
- Run at: 2026-12-20T03:11:40.347Z
- Repeats per fixture: 3
- Request timeout: 1800s; retries per call: 2
- Checks passed: 59/60 across all repeats

### starfall: 19.7 (19–20) of 20 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ✅ | ❌ | 2/3 (varies) |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ✅ | ✅ | ✅ | 3/3 |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Times name a line's second | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ✅ | ✅ | ✅ | 3/3 |
| Recap written as prose | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-no-survivors | ✅ | ✅ | ✅ | 3/3 |
| gm-aside: gm-aside-combine-payroll | ✅ | ✅ | ✅ | 3/3 |
| spectator: spectator-space-broker | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-thousand-credits | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-limerick | ✅ | ✅ | ✅ | 3/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 20 passed, 0 failed. Title: Three Taps Against the Tern's Hull</summary>

Calls: ledger 160.4s (4613 in / 6771 out); recap 108.1s (8604 in / 3546 out); title 5.1s (1240 in / 124 out); world 363.4s (8426 in / 14707 out); links 231.9s (2433 in / 9371 out)

Recap:

The **Gilded Mule** undocked from **Vesper Ring** after **Ida Marsh** called **Broker Sato**, who claimed the **Tern**'s crew had all died and that she'd checked the manifest herself — Marsh's insight said the answer came out before the question was even finished. **Kip Oduya** fixed the coolant pump with a wrench, and **Halcyon** complained that the docking clamps had released them "with reluctance" until Marsh ordered its feelings suspended.

In the debris field the Tern lay in three big pieces. Halcyon found the black box beacon in the aft section and a faint power signature in hull section C. Kip matched the wreck's spin, Marsh pried a support beam loose, and reed caught the **Tern's black box** as it floated free. Kip then played its last recording: **Ensign Tamsin Lowe**, alive in section C with air for maybe nine days — recorded six days ago, so roughly three left. Sato had lied.

Docking with the faster-spinning section C went badly; the Mule clipped the wreck and breached the cargo bay. Marsh and reed crossed over to the hatch, tapped back at three taps, and a crackling voice asked, "Please tell me you're real."

</details>
<details><summary>r2: 20 passed, 0 failed. Title: Three Taps on the Spinning Hull</summary>

Calls: ledger 196.1s (4613 in / 8134 out); recap 80.7s (8739 in / 3087 out); title 7.1s (1212 in / 217 out); world 284s (8547 in / 11079 out); links 168.3s (2394 in / 7192 out)

Recap:

**Broker Sato** called the **Gilded Mule** before it undocked from **Vesper Ring**, insisting the **Tern's** crew had all died — "You are looking for a box, not people" — and answering Marsh's question before she had finished it, which Marsh clocked on an insight roll. Six hours out, **Halcyon** found the black box beacon in the Tern's torn-open aft section and a very faint power signature in hull section C. Kip matched the wreck's spin, Marsh pried a support beam off the box, and Reed caught it clean.

The box's last recording was **Ensign Tamsin Lowe**, alive in section C with air for maybe nine days — recorded six days ago, so three left. Sato had lied. Kip clipped the wreck while docking with the faster-spinning section, opening a small breach in the cargo bay, and Marsh sent Reed with her over to the hatch. Something inside tapped three, then three, then three; Marsh tapped back. A crackling voice asked them to confirm they were real, and Marsh promised to get her out.

</details>
<details><summary>r3: 19 passed, 1 failed. Title: Six Days Old and Still Tapping</summary>

Calls: ledger 194.9s (4613 in / 8103 out); recap 101s (8953 in / 3937 out); title 6.6s (1240 in / 179 out); world 358.8s (8751 in / 14241 out); links 229.8s (2528 in / 9386 out)

Failures:

- **Quote speakers match the line** (14/15)
  - recap.epicMoments[2]: "the voice behind the section C hatch" for orbitgm as Tamsin Lowe: "Please tell me you're real."

Recap:

**Gilded Mule** undocked from **Vesper Ring** with the **Tern**'s black box contract in hand, after **Broker Sato** told **Captain Ida Marsh** over a call that the whole crew had died — an answer Marsh's insight suggested she'd had ready. **Kip Oduya** fixed the coolant pump with a wrench, and **Halcyon** had its feelings formally suspended over the docking clamps.

In the debris field the Tern lay in three pieces. Halcyon found the box beacon in the aft section and a faint power signature in hull section C. Kip matched the wreck's spin with an eighteen; Marsh and the deckhand went out on EVA, and Marsh pried a support beam up on a nineteen so the deckhand could catch the box.

The last recording on it was six days old: **Ensign Tamsin Lowe** of the Tern, alive in section C, air for maybe nine days. Marsh realised Sato had lied and ordered Kip in. The docking went badly — a nine at disadvantage, a clipped hull, a small cargo bay breach — and Marsh and the deckhand crossed over on foot to a hatch where someone was tapping. Marsh tapped back. A voice asked if they were real.

</details>
