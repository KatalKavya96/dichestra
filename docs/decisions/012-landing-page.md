# 012: The landing page

## The picture is the pipeline

The page shows one object: a metal block with channels, in which two balls roll from "Goal" to "Your
branch". Each part of it is a step that exists. The lanes are the worktrees, the three narrow channels
between them are the task board, facts and messages, the lanes swap sides where the agents review each
other, and the last pin sinks only when the visitor presses the button. A decoration would be easier to
draw, but would explain nothing.

## Only the block has a color

The page itself is black, white and gray, with the system's own typeface. The first version was green all
over, with cards, colored sections and buttons that looked raised. Each part asked for attention, so none
got it. Now each section makes one statement and shows one thing. Copper and steel appear only where they
mean Claude Code and Codex, and once for money that is set aside.

## The position of the page is the only input

Where the balls, the pins and the camera are is a function of how far the page is scrolled
(`site/src/motion.ts`). Nothing is started or remembered, so scrolling back plays everything backwards
and jumping to the middle works. It is the idea behind the replay of a run: state follows from a
position in a log. The one exception is the last pin, because that is a decision.

## Outlines are worked out once, not in every browser

`site/carve.ts` joins the channels and the letters into outlines and saves them. The page only turns them
into surfaces. So visitors load neither a font parser nor a polygon library, and the block looks the same
for all of them.

## The text does not wait for the 3D

The 3D library is most of the code, so it loads after the text. Until then, and in browsers without WebGL,
a picture of the block is shown. All text is in the HTML. If someone prefers less motion, each step is a
still picture. The page draws only when something changes, so it costs no battery while it is being read.

## Speed comes from not doing things

Measured on a slowed-down processor and network, and without a graphics chip, which makes waste easy to see:

- Shadows are drawn again only when a ball or a pin has moved, because the light and the block never do.
- Nothing is drawn that nobody sees: no floor under the block, no walls around flat labels.
- Styles are written only when their value changes, and only on the element that needs them.
- If frames take too long, the block is drawn with fewer pixels while it moves, and sharply again once it
  rests. Fast machines never notice this.
- Shaders are compiled while the picture of the block is still shown, and the 3D code is fetched while the
  page is still being read.

## Layout

One custom property, `--gutter`, sets the space beside the content, and `--column` limits its width to
1040 px. The screenshot is also limited by the window's height, so that its heading and tabs fit with it.
Where a screen is upright, the text stands below the block and the camera moves the block up. The style
sheet and `scene.ts` ask the same question for this, so they cannot disagree.

## It does not claim what nobody measured

There are no speeds, savings or users on the page, because there are none yet. Numbers come from the same
sample data as the pictures in the README and are marked as such. "How far it is" says that no run with real
accounts has happened. Change that after the first one.

## Known gaps

- The pictures of the interface are the ones in `docs/`. On a phone they have to be scrolled sideways.
- `site/src/poster.webp` is a picture of the block. After a visible change to it, take a new one.
