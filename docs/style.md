# Diagram style

The diagrams are drawn like a transit map: a few thick coloured lines on an
off-white sheet, stations where things happen, and a key in the corner. This
page has the rules, so a new diagram matches the ones in `docs/images/`.

The design is our own. It borrows Harry Beck's rules for the London map and
the line colours, and nothing else: no roundel, no operator's name.

## Lines

A line is one kind of traffic. It keeps its colour in every diagram, and the
diagram's key names it.

| colour | hex | means |
| --- | --- | --- |
| Piccadilly blue | `#003688` | a call: an ordinary request or step, or a service reading and writing its store |
| Central red | `#E32017` | opens an interrupt: a tool call handed out, an approval asked for, a `sub_run` opened |
| District green | `#00782A` | resolves an interrupt: the answer the run was waiting on |
| Elizabeth purple | `#6950A1` | wakes a run |
| Jubilee grey | `#A0A5A9` | a service's lane in a sequence diagram, and at 22% the zone around an application's parts |
| Victoria blue | `#0098D4` | the agent SDK line in "where Junction sits"; edges and message text in Mermaid |
| Overground orange | `#EE7C0E` | the durable execution line in "where Junction sits" |
| Circle yellow | `#FFD300` | a note, at 55%, never a line |

A dashed line is a reply or a stream of events. It takes the colour of what
it carries, so an interrupt event is dashed red and a plain reply is dashed
blue.

The banner uses blue, red, green and yellow only as decoration.

Other colours:

| use | hex |
| --- | --- |
| text, key border, the filled Junction zone | `#0019A8` |
| sheet background | `#FBFAF5` |
| stores (databases), and zones around a block of steps at 60% | `#C9E6F5` |
| station rings | `#000000` on `#FFFFFF` |

Colours left for later kinds of traffic: Bakerloo `#B36305`, Metropolitan
`#9B0056`, Hammersmith & City `#F3A9BB`, Waterloo & City `#95CDBA`, DLR
`#00A4A7`. Give a new kind one of these and add it to the table before using
it.

## Strokes

- Lines run horizontal, vertical or at 45°. Corners are rounded with a
  quadratic curve of about 10px.
- 6px wide in sequence diagrams, 7 to 8px on maps, 10px in the banner.
  Lanes are 3px.
- Direction is an arrowhead 14px long and 18px wide in the line's colour.
  The line stops 14px short of its target so the tip lands on it. A line that
  goes both ways is drawn as two, from the middle out.

## Stations

- A stop on a line is a tick: a short bar across the line with the label
  beside it. In a sequence diagram the tick marks the sender.
- A component, or a place where lines meet, is an interchange: white fill
  with a black ring 3 to 4px wide. One that takes several lines is stretched
  into a capsule.
- A step in a sequence diagram is a numbered station: a white circle with the
  number inside and a ring in the colour of the step's line. A ring on a lane
  with no line is a step the service does on its own.
- A zone is a tinted rounded region with no border. Pale blue zones are
  stores, or the steps inside an `opt`, `alt` or child run; a dashed rule
  splits an `alt` from its `else`. The grey zone groups an application's
  parts. The one solid zone is Junction.

## Key

Every diagram has a white box titled "Key to lines" with a 1.5px `#0019A8`
border. It shows a sample of each line, zone and station the diagram uses,
with one sentence on what it means. No colour appears without an entry.

## Type

```
'Gill Sans','Gill Sans MT','Johnston100','P22 Underground',Calibri,'Trebuchet MS',sans-serif
```

Johnston is proprietary and an SVG in an `<img>` cannot load a web font, so
the stack names faces that are already installed. All text is `#0019A8`,
except white on the Junction zone. Titles are 26 to 28px bold, labels 15 to
17px, key text 12.5px, and small capitals with 2px letter spacing mark the
key title and block labels.

Literal code (paths, queue names, field names) uses
`ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace` at
86% of the surrounding size.

Leave room for wider fallback faces: budget about 8px per character for 15px
labels.

## SVG files

- Hand-written, in `docs/images/`, with a `viewBox`, a `<title>` and a
  `<desc>` that says everything the picture does.
- The first shape is a full-size `#FBFAF5` rect with 18px corners, so the
  diagram reads on GitHub's dark theme.
- No external references: no fonts, images or stylesheets by URL.
- Check a render before committing: `rsvg-convert -w 1100 file.svg -o /tmp/file.png`.

## Mermaid

Each block in `docs/diagrams.md` starts with the same `%%{init}%%` line. It
sets the `base` theme, the font stack, white nodes with black rings, pale
blue notes and grey lanes. Mermaid cannot paint its own background, so
anything that sits straight on the page (edges, sequence messages) is
Victoria blue, which holds up on both the light and the dark GitHub theme.
Copy the line from an existing block when adding one.
