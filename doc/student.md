# Handing a student their own grade

The question a grade provokes is *how*, and the question a mid-term grade
provokes is *what would it take*. Both are arithmetic you have already
written down. This is how to hand a student the arithmetic instead of
answering it one email at a time.

One link does it: **copy student link**, in the bar at the top of the page.
It holds your policy with every student taken out of it and the term's work
written into it, so it is the same link for the whole class: it goes on the
course website and stays there. Student names and student-specific
adjustments (waivers, extra late days, notes) are left out. The policy rides
in the part of the link after the `#`, which a browser never sends to any
server.

Opening it goes straight to a page holding only the student's score sheet:
nothing to download, nothing to drop, and it works on a phone. Neither
gradescope nor canvas gives a student an export of their own grades worth
reading, so the scores come from the student (pasted from their Gradescope
page, or typed), and the policy in the link is what says which scores there
are. The page then shows what they come to: what was late and what it cost,
which scores were dropped, how the categories combined, and the log of how
the number was arrived at.

Your own working file is `policy_PRIVATE.yaml`: it names students, so it is
never handed out.

Nothing is uploaded anywhere. The page runs Python in the browser tab, on
their computer, the same as it does for you.

## Filling it in from Gradescope

Typing a term of scores is the chore, and every one of them is already on
the student's own Gradescope course page. So the sheet offers a paste box:
open the course on Gradescope, Ctrl+A then Ctrl+C (Cmd on a Mac), click the
box and paste. A saved copy of that page (`.html`) dropped on the sheet does
the same. Nothing is fetched; the page reads what was pasted, in the tab.

Each row on the page whose title matches an assignment in the posted policy
(matched as the package matches any name, ignoring case and spaces) fills in
its score, rescaled to the policy's points when Gradescope's differ, and its
days late, from Gradescope's own "6 Days, 4 Hours Late" with the policy's
grace period applied. "No Submission" after the (late) due date is a 0;
before it, and anything not graded yet, stays blank. Only what the page has
a score for is written over, so a score supposed for ungraded work stays.

A version set is one box on the sheet, marked "any version", since a
student sat one version: a group's label (`assignments/versions`), or the
substitute target (quiz3a). A page row matching the group's pattern fills
its box, even a version the policy never listed, as does a row for another
version a substitute leaves out (quiz3b); with several, the best score wins,
with its own days late.

The page then lists what it zeroed, which other versions went into a
question's box, what the policy has that the page did not, and what the
page has that the policy does not. It works best on a laptop: copying a whole page on a phone is
awkward.

## Writing the file

In the browser there is no file to write: the link is built from your policy
each time you copy it, so it cannot go stale against it. Copy it again after
changing the policy, and post the new one.

The command line writes the same public policy as a file, which a student
can drop on the page instead of opening a link:


```bash
finalgrade student scope.csv --policy policy_PRIVATE.yaml
```

which writes `student/policy_PUBLIC.yaml` beside the csv. `-o` puts it
somewhere else.

(`finalgrade grade` seeds and looks for `policy_PRIVATE.yaml` now. A
`policy.yaml` an earlier version wrote is still found and used, so a course
part way through a term has nothing to rename.)

Either way the class is graded first: a policy that would not grade your class
has nothing for a student's copy of it to agree with, so it is refused rather
than written.

## What the posted policy holds, and what it does not

The point of a subset rather than a second document is that a second document
can disagree. The file is rebuilt from your policy section by section, so
nothing travels that this package does not model — a comment cannot carry
what a section could not.

**Kept, because it is the same for everyone:** category weights, drop lowest,
keep highest, the late penalty rate, excused days and grace period, excluded
assignments, substitutions, version groups, extra credit, `override` entries
for `everyone`, letter cutoffs, and the term's work. A version group's
versions are written in as its label, so the copy lists questions, not
versions.

**Left out, because it is keyed by a student:** `waive`, `waive_late`, `max`,
`excuse_day_offset`, and every other `override` entry. Also `note` (your own words about why a grade was
adjusted; it moves no grade, so an estimate has no use for it) and
`email_list` (a roster is a list of the class's email addresses).

The line is not privacy so much as arithmetic: one file is posted once, for
everybody, so it can only hold what is true of everybody. A file that is
right for one student is wrong for the other ninety nine.

**The term's work travels in `assignments/planned`.** Assignment names and
what each is out of are facts about the course, not about anybody in it, so
they go to the class — and without them a student has categories and no idea
what is in them. The section that already means *this exists, and counts for
nobody until a score arrives* is exactly the one a blank sheet wants, so the
roster needs no section of its own. An assignment you had already planned
keeps your max points; yours is the deliberate figure.

**`exclude_complete_thresh` stays behind, and so does what it dropped.** A
completion rate over a class of one is 100% or 0%, so the threshold would
drop every assignment that student has yet to hand in. The assignments it
dropped from your run are not left out either: work not graded yet is the
usual reason a threshold drops something, and a student whose score is
already back should be able to enter it. A student leaves the rest blank,
which counts for nobody, or waives it on their sheet. Anything that should
be left out for everyone goes under `assignments/exclude` by name.

## Blank is not zero

The one thing a student can get wrong. An assignment with no score entered is
treated as never assigned — it weighs on nothing, exactly as a waived
assignment does. So a grade on a half-filled sheet is a grade over the work
that has been entered, which is what makes the sheet useful in week six.

The same holds for keep highest: on the sheet, `keep_high: 2` keeps the
best 2 of what has been entered, so one puzzle at 90% reads 90%, not 45%,
and a category with nothing entered is not counted. Your own run still
averages a student short of the number over zeros.

It also means **leaving a missed assignment blank flatters the estimate**.
Work nobody handed in is a zero in your run; on the sheet it has to be typed
as one. The page says so where the scores are.

## The students you singled out

For everybody the policy singles out for nothing — which is nearly all of
them — a student who types in what they really got reaches exactly their
grade. Not "approximately", and not "recomputed by a second implementation":
the page grades their sheet with the posted policy using the same code that
graded your class. The test suite asserts it over the hundred students of the
example gradebook.

For the handful you did single out, the posted file is **wrong for them until
they say so**, and the tests pin that down too, so that nobody has to
discover it. They were emailed about the waiver or the extra late days, so
they know; the page gives them somewhere to put it.

Their page has the same controls yours does, doing the same things:

- **click a score** to waive that assignment, and again to count it
- **drag one score onto another** to take the best of both
- **days late**, a box per assignment they have entered a score for
- **forgive**, on one they were told was excused
- **extra late days** per category

Each writes the same yaml section your own copy would, so a policy annotated
this way is one the command line reads too.

## Keeping a term's worth of typing

The page keeps what a student types (scores, days late, and any adjustments
they added) in their own browser, filed under the posted policy it was typed
against. Reopening the link, or dropping the same file again, brings it back;
a new posted policy starts a new sheet. *clear my scores*, under the sheet,
forgets it. Nothing is sent anywhere, and a browser that keeps nothing (a
private window) says so.

Students download nothing. A file of their scores would be one more thing to
keep track of for no gain, since the browser already keeps them; on another
browser or device they paste their Gradescope page in again.

The per-student breakdown (every category mean, what was late and what it
cost, what was waived) is yours rather than theirs. It explains what is
already on the screen in front of them, and it records no scores, so it cannot
be read back in; uploading one by mistake gets a message saying which file was
wanted.

An **adjustments** block lists everything the estimate is assuming about them
in particular. It is worth showing even when it is empty — an
empty list is the fact that nothing special is being assumed, and a student
who expected an entry in it has just learned something worth an email.

If they would rather edit the file by hand, the header of the posted policy
shows the sections and how to write them.

## How the arithmetic stays the same arithmetic

What a student types becomes a csv, and that csv is graded by the code that
grades your course. There is no second implementation to disagree with the
first. The sheet is rebuilt from scratch on every keystroke rather than edited
in place, so clearing a box is deleting a key and not undoing an edit.

Days late are their own answer, never inferred from a score: when a score was
handed in is not something the score says, and dropping a penalty along with
it would flatter the estimate. A day entered here is a day late, so your
grace period and excused days then act on it exactly as they would on a real
submission — a category that forgives the first day still forgives it.

Clicking a box selects what is in it, so typing replaces the score rather than
appending to it; and a drag that starts inside a box is still a drag, because
the middle of a chip is where anybody dragging it takes hold.

Work you have not set yet belongs in `assignments/planned` alongside the rest.
Write the whole term's policy in one sitting and a student in week six can ask
what the final is worth to them, because you have already said.

## Should you?

The issue that asked for this ([#33](https://github.com/matthigger/finalgrade/issues/33))
also asked whether it is a good idea — whether this helps students or hands
them a tool for torturing themselves, and whether it teaches them to expect a
precision that grading does not really have.

It is worth noticing that nothing here happens unless you post the file. So
this is a thing you can do for a course where it helps, and not do for one
where it doesn't, which is roughly where a judgement call of this kind
belongs.

The student's page carries no disclaimer next to the number. It is a page
that adds up the scores it was given, and it says so where the scores are
entered; the caveat that an estimate is not a grade belongs in the sentence
you post the file with, where a student will read it.
