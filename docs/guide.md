# Using health-hub

health-hub keeps one person's health records: meals, weight, sleep, workouts, lab results, sessions like sauna, and the goals and notes that give them context. You talk to your AI assistant, and the assistant calls health-hub's tools. If your assistant can read photos and PDFs, it transcribes or estimates from them; health-hub checks the numbers, stores them and does the arithmetic.

You and your assistant can use this guide for more detail. The assistant starts with its connection instructions and tool descriptions. It can call `guide` without arguments to list topics and request a topic when it needs more detail. Parts marked **For the assistant** explain how to use the tools.

A record's **source** is the route it came in by (the assistant, or an import from a watch, phone or earlier diary). Its **basis** is how a value was obtained: device, lab, label, your own report, estimate, or an import that didn't say.

## Logging meals

A meal is a group of **lines**, one per food eaten, under a slot such as breakfast or dinner. The assistant logs meals with `log_intake`, after finding foods with `find_foods`.

> "Dinner: 150 g chicken thigh, 200 g rice, half a pack of tofu, a tablespoon of soy sauce."

For a saved food, an amount must be a unit (g, ml, cup…) or a **named serving** saved with it, like "pack". "A handful" is refused unless the food has a serving by that name, and a food saved by weight can't be logged by volume, or the reverse, without one.

**A recipe** is saved once with its ingredients and what the batch makes (servings, grams or both), and logged in whichever of those it was given.

**The usual.**
> "Log my usual breakfast."

"The usual" is a meal eaten with the same foods at least twice in the last 60 days. Any past meal or line can be copied, scaled: "Same lunch as Tuesday, but half." A copy uses the food's current values, or the line's own if it has no food.

**A restaurant meal or anything without a label.** Describe it or send a photo. The assistant estimates it and logs a line marked as an estimate.

The reply carries the meal's and the day's totals, and progress against any daily nutrient targets.

**For the assistant.** Search the saved foods before every meal and reuse what you find, including named servings. Log a one-off estimate as a line of its own (to also save it as a food, give its amount in g, ml or servings). With no time given, log at "now". Echo back the day, amounts and any material estimate.

## Saving a food

The assistant saves foods with `save_food`.

> "Save this label. Values are per 100 g. A pack is 300 g."

Each nutrient keeps its own basis: the assistant marks a value it fills in, because the label lacks it, as an estimate. health-hub doesn't look foods up online.

Editing a food changes future meals only; past lines keep the numbers they were logged with until you ask for the edit to be **backfilled**, and the assistant previews changes to those lines first. Foods are never deleted, only **archived**: hidden from search, but still working inside recipes and past meals.

**For the assistant.**
- **Keep the food list orderly.** Prefer one generic food ("Rolled oats") over near-duplicates ("Oats", "Oats, big bag"). health-hub does not stop a second food with the same name. Foods imported from an earlier diary may arrive archived: search with archived foods included, and unarchive rather than copy.
- **State true zeros.** A nutrient left out of a food is unknown, not zero, and any line with an unknown nutrient makes the day's total for it incomplete. For sparkling water, give energy, protein, fat and carbohydrate as 0.

## Lab reports

Send the PDF. The assistant matches each printed test name to a test health-hub knows (`find_vocabulary`), adds a test only when none fits (`define`), and previews the report with `record`. **It shows you a check table before it saves.** Check values (especially decimal points), units, results like "<5" kept as "less than 5", the reference range and the lab's **flag** (its high or low mark) where printed, and the collection date and time.

One collection, a **draw**, saves with all its results or not at all, up to 199 results. A unit health-hub can't convert for that test is refused rather than guessed.

**Keep your PDFs**: health-hub doesn't store documents or photos.

**For the assistant.**
- **One draw per collection**, with its results under it and a **source key**: a fixed identifier for the report, made from the lab and the report number, such as `examplelab:R-1234`. Each collection on a report gets its own key. Re-entering the report under that key returns the saved draw; without a key, a second copy is saved.
- **Enter each result once.** A result printed on two pages, entered twice, is stored twice with no warning.
- **Below or above a limit.** "<0.5" is the value 0.5 with the **qualifier** "<", and the printed text "<0.5" as the reported value. Never a plain 0.5. Send the printed value, name and range text in their reported fields, or they aren't kept.
- **Names.** Look printed names up first; a test's display name is not one of its names. Add a new spelling of a known test to its names. An update replaces the whole list: send the existing names too, and leave them alone if the list you were shown was cut short. A different specimen or method is a separate test; a different unit is a conversion.
- **Nutrient names.** Sodium, potassium, calcium, magnesium, phosphorus and iron are also nutrients, and a nutrient can't hold a lab result. Use a lab test with its own key, such as `serum_sodium`, and keep "Sodium" as the reported name.
- **Units.** To add a unit, keep the test's existing conversions and show the new factor and any offset in the check table.
- **A corrected report from the lab** can't be entered again under the same key. Correct each changed result with `amend`, by its id, sending the new value, unit, printed value and qualifier (a new value drops the old ones), and updating or clearing the flag and range (these otherwise stay).
- Ask the person about any cell you can't read before you save.

## Workouts, sessions and measurements

The assistant records these with `record`.

> "Sauna at 8 pm for 20 minutes, 85 °C."
> "Weight 72.4 kg this morning."
> "Played padel for an hour."

Give units. Any workout is a workout with its activity named, so padel needs nothing new. A new kind of session, say a cold shower routine, must first be added with `define`.

A session that starts within two minutes of another of the same kind is still saved, with a possible-duplicate warning naming the other one.

**For the assistant.** On a possible-duplicate warning, read both records (`get_records`), ask the person whether it is a copy, and delete the copy with `amend` if it is. Activity filters match exactly, including capital letters: "Running" and "running" are two activities. Spell them consistently, and check existing spellings before filtering.

## Goals, targets, medications and notes

The assistant keeps these with `set_context`.

> "Set a daily protein target of at least 100 g."
> "My goal is to bring my LDL down."
> "I started a blood pressure medication on 1 November."

Each holds from a start day until an end day, if it gets one. A medication is a note. Tell the assistant when you stop, and it sets the end day. See **Supplements** for products you take daily. A new target for the same nutrient replaces the old one from its start day. When a day's total is incomplete, progress is unknown except when the known amount already meets a target that has only a minimum.

## Supplements

The assistant keeps the supplements you take every day with `set_context`, one item per product from the day you started.

> "Since 1 March I take one vitamin D softgel (800 IU) and two magnesium capsules (75 mg each) a day."
> "From today, three magnesium capsules instead of two."
> "I stopped the herbal tablets last Monday."

Each item holds the daily amount and what that amount provides. Its nutrients count in your daily totals and toward your targets on days with food logged. A day without food logs is still a gap. Totals show the supplement part, and you can ask to see food alone. An item without known nutrients is kept and adds nothing to the totals.

To change an item, state it again under the same name with the first day of the change. Earlier days keep the old amount. Restating an open item with its original start day replaces it from that day. To stop an item, set its end day to the first day it was no longer taken. If an entry was logged by mistake, delete it and state it again with the correct details. Deleting a restatement leaves the earlier item ended until you clear its end day.

**For the assistant.**

- Give each nutrient for the whole daily amount. Two capsules of 75 mg provide 150 mg.
- Health-hub refuses units without a conversion for the nutrient, such as IU for vitamin A. If you can convert using the form named on the label, mark the result as an estimate. Otherwise, leave the nutrient out.
- Before backdating an item, check whether past meals already include it as food. Those days would count it twice.

## What arrives by itself

If an import from a watch or phone has been set up, sleep, workouts, steps, resting heart rate, weight and similar readings arrive through it on the installation's schedule. `overview` shows each source's latest recorded import; it can't show that a phone has stopped sending.

About imported data:
- **Daily totals can change.** A later delivery can revise a step count, even after the day has ended.
- **Workouts include walks the watch detected by itself.** Count "workouts" by filtering on the activity you mean.
- **Short sleeps from the watch are marked as naps** (under three hours). Leave naps out of bedtime and wake-time questions, or one afternoon nap becomes that day's "bedtime".
- **Your edits and deletions stick.** The next import keeps an imported record you edited or deleted as you left it.

## Correcting, deleting, undoing

The assistant finds records with `get_records` and changes them with `amend`.

> "Change yesterday's rice to 150 g."
> "Bring back the lab report I deleted."

Deleting can be undone. Deleting a meal removes its lines, and deleting a draw removes its results. Restoring it brings back what was deleted with it, but not a line or result deleted on its own earlier; restore the meal or draw before anything inside it.

Every change is kept in a history the assistant can read, so a mistake can be found in a later conversation.

**For the assistant.**
- **Changing a line's amount** recalculates the whole line from the food's current values, in a unit the food still accepts.
- **A line without a food** (an estimate or an imported line) can't simply change amount. Delete it and log it again, or link it to a saved food with the new amount.
- **Replacing a line's nutrients** replaces the whole set: any nutrient you leave out becomes unknown. A later amount change recalculates from the food and discards your replacement.
- **Backfilling past lines.** To apply a food's corrected or added nutrients to its past lines, `amend` the food with `backfill: {nutrients}`; each value keeps the food's basis. To replace it, amend the old food with `backfill: {replace_with_food_id}` and archive it. Both reach lines linked to the food and lines without a food under its name or an alias. Preview with `dry_run`, show affected days and what changes in the lines, and ask from which day the values hold (`from_day`). For a skipped unit without a logged weight, use a known serving conversion.
- **A lab result's time** comes from its draw: move the draw, not the result.

**Two different keys.** A **retry token** (`request_key`) makes one write safe to repeat: send a fresh one with each write; repeating the identical call with it after a lost reply returns the first reply instead of writing twice. A preview doesn't use it up. A **source key** (`source_key`) identifies a record from outside, such as a lab report, and stays with that record.

## The day boundary and travel

Days start at 4 am unless another hour was chosen at setup (`overview` shows it), and it can't be changed later. With a 4 am start, a 1 am snack counts toward the previous day, and a night's sleep starting at 00:30 falls on the same day as that evening's sauna.

> "I've landed. I'm on local time here until Friday."
> "I'm home, back to my usual time zone."

Tell the assistant when you change time zone and when you return. The change applies as soon as it's saved. Until then, times given without a zone are read in the old one, can land on the wrong day, and are marked **assumed** (health-hub supplied the zone). If you log something from a trip after you're home, give its time zone or, better, its offset from UTC.

## Asking questions

The assistant answers with `query`.

> "On days I used the sauna after 7 pm, how did I sleep?"
> "Does my step count go with the next night's time asleep?"

A before-and-after question ("since I stopped coffee after noon") compares two periods. Answers give the number of days counted, average, median, lowest, highest and standard deviation. Relating two things adds a rank correlation (Spearman's: whether one tends to be high when the other is) and its number of days. Day-by-day breakdowns cover up to 120 days; for longer, ask by week or month.

### What an answer does not show

**For the assistant**, and worth knowing yourself:
- **A day with no food logged is a gap, not a fast.** It is left out of averages. A day with only breakfast logged looks like a low day, yet can be "complete", which means only that every logged line had that nutrient. Say when totals look partial.
- **"No qualifying record" is not "didn't happen".** Days are grouped by what was recorded, and the group for the rest is named "no qualifying record". An unlogged sauna leaves that day there.
- **Cause, meaning, certainty.** A correlation is a pattern in these days, not an effect, and there are no significance tests. health-hub doesn't decide what "late" or "a bad night" means: pick the cut-off and say which. Few days means a weak answer: report the day counts.
- **Mixed precision.** Answers show the mix of bases: say when a large share is estimated. An average that includes a "<5" treats it as its limit and counts such values: say so.
- **Two sources for one measurement are not merged.** If steps arrive from two places on the same day, a total can count twice; answers warn when this happens.
- **Time in bed is not time asleep.** A sleep session's length runs from start to end; time asleep is a separate measurement, which the watch import supplies only for nights with complete sleep stages.
- **Clock times wrap at the day boundary.** With a 4 am start, 00:30 counts as later than 23:00.
- **No medical interpretation.** Show the reporting lab's range beside each value when the report gave one. Ranges differ between labs; anything worrying goes to a clinician.

## What it won't do

It won't remind you or start a conversation, and it has no dedicated tracking for sets and reps, heart-rate streams, GPS or weekly targets. It serves one person.

## Where your data goes

- The archive lives on one machine, its files readable only by the owner's account there.
- A scheduled nightly job makes and checks a backup on that machine. Backups leave it only if the owner sets up an off-site destination; check that they arrive. Without one, losing the machine loses everything.
- **Data a cloud assistant reads or writes passes through its provider** and falls under that provider's retention rules.
- Deleting a record hides it. health-hub has no command to erase a record for good.
