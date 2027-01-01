# Label documents

With **Box**, click a word or drag over several, and the box fits them. If the class has an
attribute for text, it is filled in with these words. With several, it is the one with the id
`text`, or else the first.

![A photographed invoice with labels on the buyer, the dates, each line item and the amounts. The questions about it are on the right.](../images/label-document.webp)

- **Draw freely:** hold <kbd>Alt</kbd>. Classes that do not snap to words, such as
  pictures, are always drawn freely.
- **Scanned pages** contain no text that can be read. There you draw the box and type the text
  yourself.
- **Upside down or on its side:** <kbd>Shift</kbd>+<kbd>T</kbd> turns the page by a quarter, and
  this browser remembers it. Labels are stored as they lie on the page of the file.
- **Check the texts:** <kbd>Enter</kbd> goes through them one by one. Labels that were made before
  their class had the attribute have no text. **Fill in from the page** above the list of labels
  gives it to all of them.
- **Reading order:** press <kbd>N</kbd>, then click the blocks one after the other. This is only
  there if the project has a relation that can join any two labels.
- **What belongs together**, such as a product, its quantity and its price: see
  [Links between labels](../labeling.md#links-between-labels). When the other end of a link is on
  another page, its name stands next to the selected label. Click it to go there.

## Tables

With **Table** <kbd>T</kbd>, draw a box around a table. Its rows, columns, merged titles and headers
are proposed from the words and the drawn lines of the page, and below the page is the table as it
comes out. Correct it in either of the two: what you choose in one is marked in the other.

- **Move a line:** drag it. The texts beside it follow, except those that somebody typed.
- **Add a line:** click left of the table for a row, above it for a column.
- **Remove a line:** double-click it, or click it and press <kbd>Backspace</kbd>.
- **Merge cells:** drag over them and choose **Merge**. One that goes over several places has
  **Split** there instead.
- **Headers:** choose a cell in the last row of titles, or drag over several rows, then **Header
  rows**. **Header columns** is for names at the left.
- **Correct a text:** choose a cell and type, which replaces it. <kbd>F2</kbd> or a double-click
  changes what is there. <kbd>Enter</kbd> goes to the next cell.
- **Move or resize the table:** drag a corner, or hold <kbd>Ctrl</kbd>, on a Mac <kbd>Cmd</kbd>, and
  drag it. A table that nobody corrected is proposed again for its new box.

On a phone you can read tables, correct texts and move lines.

**On several pages:** draw a table on each page, and join them with the relation **Goes on in** of
the template **Tables in documents**. Exports say which table goes on in which.

**On scans and pictures** a new table is one cell without text. Add the lines yourself and type what
the cells say, or [let a model propose tables](../models.md#use-a-function-of-your-own).

Lines go straight from one side of the table to the other. Turn the box for a table that lies
slanted. Tables with bent lines, as on a crumpled photo, are not supported. A table has up to 5,000
places.

| Keys in a table | What they do |
|---|---|
| <kbd>Enter</kbd> | Go to the first cell, then to the next. <kbd>Shift</kbd>+<kbd>Enter</kbd> goes back |
| <kbd>←</kbd> <kbd>→</kbd> <kbd>↑</kbd> <kbd>↓</kbd> | The cell beside this one, or move the chosen line. With <kbd>Shift</kbd> choose more cells, or move the line further |
| <kbd>Alt</kbd>+<kbd>M</kbd> | Merge the chosen cells, or split one |
| <kbd>Alt</kbd>+<kbd>H</kbd>, <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>H</kbd> | Rows, columns are headers, or not |
| <kbd>F2</kbd> | Change the text instead of replacing it |
| <kbd>Backspace</kbd> | Empty the cells, or remove the chosen line |
| <kbd>Esc</kbd> | Leave the cells |

On a Mac it is <kbd>Ctrl</kbd> instead of <kbd>Alt</kbd>.

## Keys

| Keys | What they do |
|---|---|
| <kbd>PageDown</kbd>, <kbd>PageUp</kbd> | Next, previous page |
| <kbd>Home</kbd>, <kbd>End</kbd> | First, last page |
| <kbd>G</kbd> | Go to a page |
| <kbd>W</kbd> | Fit the width |
| <kbd>Shift</kbd>+<kbd>T</kbd> | Turn this page by a quarter |
| <kbd>Ctrl</kbd>+<kbd>F</kbd> | Find words |
| <kbd>Tab</kbd>, <kbd>Shift</kbd>+<kbd>Tab</kbd> | Next, previous label, also on other pages |
| <kbd>Enter</kbd> | Check the texts one by one, or finish drawing |
| <kbd>N</kbd> | Mark the reading order |
| <kbd>O</kbd>, <kbd>Shift</kbd>+<kbd>O</kbd> | Hide or show all labels, hide all but the selected one |

The tools for [images](images.md#tools) work too, except smart select, and so do the keys for
selecting, copying and zooming.
