# Label documents

A model can read the pages first: it finds the headings, paragraphs, lists, tables, formulas and
pictures, the order in which they are read, and what is written in them. People correct it, and the
document comes out as Markdown, HTML or JSON. Without a model, everything here is done by hand.

To see all of this on finished pages first, add the sample project **Pages of papers** on the start
page. It needs no model.

## From pages to text

1. **Start the models**: `just up --models`, or [connect a model server](../models.md). Finding
   blocks runs on a processor, in about 2 seconds a page. Tables, formulas and the text of scans
   need a [model that reads](../../services/ml/README.md#reading-pages), which wants a graphics card.
2. **Make a project** from the template *Document layout*, or with classes of your own. A class gets
   the text of its blocks if it has an attribute for text. The order needs a relation with the
   meaning **Comes right after**, and a paragraph that goes on over the page needs one with **Same
   thing**. The template has all of them. Tables become [tables](#tables) with rows, columns and
   cells if their class is marked with the tool **Table**, as in the template. If it is marked with a
   box and has an attribute for text, they are HTML in that text.
3. **Say what the blocks become.** The project page **Models** lists what the model finds, and which
   of your classes each becomes. This is guessed by the names: look at it once and correct it. What
   your project has no class for is left out.
4. **Have the pages read.** For all documents, start a run on the project page **Models**. For the
   page that is open, press <kbd>Shift</kbd>+<kbd>G</kbd>, or choose **Read this page**. Blocks come
   first, and their texts a moment later. What somebody labeled already stays as it is.
5. **Correct it.** Blocks are suggestions like all others. <kbd>Shift</kbd>+<kbd>D</kbd> shows the
   text of the document beside the page, in the order of reading. Click a block there to go to its
   box, and click it again to correct what it says. Click a cell of a table to go to it on the page
   and in the [table below](#tables), where you correct it.
6. **Export** it as Markdown, HTML or [JSON](../data.md#export-labels).

![A page of a paper with a box around each block, and beside it the text of the document with its formulas.](../images/document-text.webp)

*[Direct Preference Optimization](https://arxiv.org/abs/2305.18290), Rafael Rafailov and others, CC BY 4.0*

- **Wrong order:** press <kbd>N</kbd>, then click the blocks one after the other. What has no place
  in the order stands at the end of the text, under a heading that says so. When you remove a block,
  the ones before and after it follow each other.
- **Wrong box:** correct it, then choose **Read it again** in the menu **⋯** of the selected label.
- **Merged cells and headers** of tables are in all three formats. In Markdown, a table that has
  merged cells, or headers of several rows, is written as HTML, because Markdown has no signs for
  them.
- **Texts one by one:** <kbd>A</kbd> goes through them, large enough to read, and begins with the one
  that the model was least sure of. <kbd>Enter</kbd> keeps a text and goes on.
- **Headers, footers and page numbers** are left out of the text. To have them in Markdown and HTML,
  tick it when you export.
- **Pictures** are a gap with their caption.

### Scans

A scan is only a picture. When a model server is connected, it finds the words of new scans as soon
as they are added, so boxes close in on them and take what they say, and searching finds the
document. For scans that were there before, choose **Find words** below the page.

## Boxes by hand

With **Box**, click a word or drag over several, and the box fits them. If the class has an
attribute for text, it is filled in with these words. With several, it is the one with the id
`text`, or else the first.

![A photographed invoice with labels on each line item, the amounts and the account. What was read stands on the right, and below it the questions about the invoice.](../images/label-document.webp)

- **Draw freely:** hold <kbd>Alt</kbd>. Classes that do not snap to words, such as
  pictures, are always drawn freely.
- **Scanned pages** without [words of their own](#scans) have nothing to fit. There you draw the
  box and type the text yourself.
- **Upside down or on its side:** <kbd>Shift</kbd>+<kbd>T</kbd> turns the page by a quarter, and
  this browser remembers it. Labels are stored as they lie on the page of the file.
- **Without text:** labels that were made before their class had the attribute have none. **Fill in**,
  below the page or behind the button for models at the left, gives it to all of them.
- **Reading order:** press <kbd>N</kbd>, then click the blocks one after the other. To move one,
  click what it comes after and then the block: the others stay in order. This is only there if the
  project has a relation with the meaning **Comes right after**.
- **What belongs together**, such as a product, its quantity and its price: see
  [Links between labels](../labeling.md#links-between-labels). When the other end of a link is on
  another page, its name stands in the bar below the page while the label is selected. Click it to go there.

## Tables

![A page of a paper with its table marked, and below it the same table with its rows, columns and merged cells.](../images/label-table.webp)

*[Perceived Indoor Environment and Occupants’ Comfort](https://doi.org/10.3390/ijerph13050444), Ioannis A. Sakellaris and others, CC BY 4.0*

With **Table** <kbd>T</kbd>, draw a box around a table. Its rows, columns, merged titles and headers
are proposed from the words and the drawn lines of the page, and below the page is the table as it
comes out. Correct it in either of the two: what you choose in one is marked in the other.

With a [model that reads](../../services/ml/README.md#reading-pages), this proposal is only the first
answer. The model reads the table in your box within some seconds, and its rows, columns and texts
take the place of the proposal. What you change before that stays, and the model's answer does not
come. To have it after all, choose **Read it again** in the menu **⋯** of the table. Undo brings the proposal back.
<kbd>Shift</kbd>+<kbd>G</kbd> finds and reads all tables of the page.

How many of 200 tables from medical and scientific articles were right without any correction:

| | Right | Corrections in the others, median |
|---|---|---|
| Proposal from the words of a PDF | 127 | 6 |
| Model that reads, in a PDF | 150 | 4 |
| Model that reads, in a picture of the page | 148 | 4 |

Most of what is left to do is to merge cells. Look at the signs in numbers where you have only the
proposal: some PDFs show a minus and hold a 2, so that -0.25 is proposed as 20.25. Then the model
writes what it sees.

- **Move a line:** drag it. The texts beside it follow, except those that somebody typed.
- **Add a line:** click left of the table for a row, above it for a column.
- **Remove a line:** double-click it, or click it and press <kbd>Backspace</kbd>.
- **Merge cells:** drag over them and choose **Merge** in the bar between the page and the table. One that goes over several places has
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

**On scans** a model that reads finds the rows and columns too. Without one, choose **Find words**
below the page: tables are then proposed from these words. Those you drew before get their lines with
**Fill in**. **On pictures** a new table is one cell without text. Add the lines yourself and type what
the cells say, or
[let a model of your own propose tables](../models.md#use-a-function-of-your-own).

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
| <kbd>Tab</kbd>, <kbd>Shift</kbd>+<kbd>Tab</kbd> | Next, previous label in the reading order, also on other pages |
| <kbd>Enter</kbd> | Keep a suggestion and go to the next one, or finish drawing |
| <kbd>A</kbd> | Check the texts one by one |
| <kbd>N</kbd> | Mark the reading order |
| <kbd>Shift</kbd>+<kbd>G</kbd> | Have a model read this page, or find its tables where a project has only those |
| <kbd>Shift</kbd>+<kbd>D</kbd> | Show the text of the document, or hide it |
| <kbd>O</kbd>, <kbd>Shift</kbd>+<kbd>O</kbd> | Hide or show all labels, hide all but the selected one |

The tools for [images](images.md#tools) work too, except smart select, and so do the keys for
selecting, copying and zooming.
