# 008: Layouts, a task board, and an interface that stays smooth

## The board cannot be edited

The "Tasks" panel sorts the tasks by progress. Most boards let you drag a card to another column. Here a
card is in "Ready" because the check and the review passed, and dragging it there would not make that
true. So the board is one more view of the log, like every other panel, and there is nothing to keep in
step.

## Layouts depend on the run

"Watch the agents" opens one panel for each task of the newest goal. "Look into a problem" opens the
trace and the task that failed. A fixed arrangement could do neither, so a layout is a small function
and not a saved file. Your own arrangement is still saved as before.

A layout replaces all panels, and a panel is easily closed by accident. Both can be undone. The offer
disappears after a few seconds, but stays in the "Panels" menu, because a few seconds are not enough for
everyone.

## Motion has to say something

Cards glide to their new column, so you see which one moved. What needs you appears with a short
movement. Text from agents never moves. Only `transform` and `opacity` are animated, since the browser
can do that without laying out the page again. If your system asks for less motion, there is none.

The glide is 25 lines: measure before and after a change, start the card at its old place, and let it
move to the new one. The design document lists the library Motion for this. One effect does not justify
it, and the same goes for Tailwind and shadcn/ui.

## Accessibility is part of the tests

The browser tests run axe on every screen they reach, in the light and the dark colors. The first run
found three kinds of problems, and all are fixed:

- Dockview puts a close button inside each tab, where a screen reader cannot offer it. We draw the tabs
  ourselves now. The cross is for the mouse, and the Delete key closes the current tab.
- Long outputs could be scrolled with a mouse but not reached with the keyboard.
- One button was announced with other words than it shows, which breaks voice control.

One more was found by thinking and not by a tool. The "Panels" menu was a select. In a closed select,
the arrow keys pick an option at once on Windows and Linux, so the keyboard could not get past the first
one. It is a list of buttons now. Tools like axe find only part of all problems, and nobody has tried
this with a real screen reader yet.

F6 goes to the next panel. After a panel closes, the focus moves to another one.

## Where the time goes

With six agents at 50 events a second each, on top of 12,000 earlier ones, all in view, the page keeps
60 frames per second in headless Chromium. The profiler still showed two kinds of waste:

- **Layout, six times per frame.** Each list scrolled itself to the end and redrew at once. The next list
  then asked for its height, so the browser had to lay out the page again to answer. Now all lists redraw
  together. Over the same four seconds, layouts went from 1,417 to 438.
- **Measuring whole lists for one new line.** The list got a new function for its keys each time, and
  took that as a sign that every line might have changed. The position of a line is a good key in a log
  that only grows. Time spent in scripts went from 0.83 to 0.44 seconds.

Neither was visible on a fast machine. With the processor slowed down four times, the page drops to about
30 frames per second. The page's own work then takes 10 ms of the 16.7 ms that a frame has. The rest is
probably drawing, which this test machine does without a graphics card.

## Known gaps

- You cannot save several arrangements of your own under names.
- The interface is made for a wide window. It works on a phone, but is not pleasant there.
